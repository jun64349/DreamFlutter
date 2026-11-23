import { randomUUID } from "node:crypto";
import { createUserMessage, type ContentBlock } from "@deepseek-ai/dsh-llm";
import { SessionSeq, type SessionEvent, type TurnEndReason } from "@deepseek-ai/dsh-session";
import type { Core } from "../../../core.ts";
import type { Llm } from "../../../modules/llm.ts";
import { seedSystemHead } from "../../session.ts";
import { conversationDataVersion, conversationInterfaceVersion, type ConversationRuntime, type ReplayTurn, type RuntimeRequest,
	type RuntimeSelection, type TurnStatus } from "./contracts.ts";
import { contentText } from "./history.ts";

declare module "@deepseek-ai/dsh-llm" {
	interface MessageSourceMap {
		"dreamflutter-module-history": { kind: "dreamflutter-module-history" };
	}
}

export const dshRuntimeSelection = { id: "dreamflutter.dsh", version: "1.0.0" } as const;

/** Use the same local DSH AgentLoop and Gateway as the desktop, with a private set of tools. */
export class DshConversationRuntime implements ConversationRuntime {
	readonly id: string;
	readonly version: string;
	readonly interfaceVersion = conversationInterfaceVersion;
	readonly dataVersions = [conversationDataVersion];
	readonly supportsImages = true;
	readonly acceptsToolHistory: ConversationRuntime["acceptsToolHistory"];
	private readonly core: Core;
	private readonly llm: Llm;

	constructor(core: Core, llm: Llm, selection: RuntimeSelection = dshRuntimeSelection,
		acceptsToolHistory: ConversationRuntime["acceptsToolHistory"] = (_name, version) => version === 1) {
		this.core = core;
		this.llm = llm;
		this.id = selection.id;
		this.version = selection.version;
		this.acceptsToolHistory = acceptsToolHistory;
	}

	validateReplay(history: readonly ReplayTurn[]): void { makeSeed(history); }

	async run(request: RuntimeRequest): Promise<{ status: TurnStatus; error?: string }> {
		const persisted = this.core.dshBackend?.sessions;
		const sessions = persisted?.temporary;
		if (!sessions) throw new Error("本地对话运行时尚未准备好。");
		const runtime = await this.llm.runtime(request.signal);
		const model = await this.llm.modelFor("analysis", runtime);
		if (!model) throw new Error("没有可用的分析模型。");
		await sessions.refreshModels();
		request.signal.throwIfAborted();
		const outputBudget = Math.min(model.maxTokens, 2_500, Math.floor(model.contextWindow / 4));
		const history = this.trimHistory(request, model.contextWindow - outputBudget);
		const toolVersions = new Map(request.resource.tools.map(tool => [tool.definition.name, tool.historyVersion]));
		const calls = new Map<string, string>();
		const committed: string[] = [];
		let partial: string[] = [];
		let end: TurnEndReason | undefined;
		let blocked: string | undefined;
		let steps = 0;
		const appendText = (pending: string[]) => request.text([...committed, pending.filter(Boolean).join("\n")].filter(Boolean).join("\n"));
		const session = await sessions.open({
			id: randomUUID(), cwd: this.core.paths.dataDir, resume: false,
			model: { provider: model.provider, model: model.id },
			maxTokens: outputBudget,
			...(history.length && { seed: makeSeed(history) }),
			content: request.attachments,
			ledgerContext: () => ({ purpose: "conversation", workspace: `module:${request.moduleId}`, sessionId: request.sessionId, runId: request.turnId }),
			modelRuntime: () => runtime,
			setup: (ctx, agent) => {
				ctx.systemPrompt.section({ name: "dreamflutter-module-conversation", order: 0, complete: true, interpolate: false,
					text: () => request.resource.system });
				for (const tool of request.resource.tools) ctx.tools.register(tool.definition);
				ctx.on("agent/pre-step", async ({ agent: source, signal }, next) => {
					if (source !== agent) return next();
					signal.throwIfAborted();
					const settings = this.core.settings.get();
					const midnight = new Date();
					midnight.setHours(0, 0, 0, 0);
					const monthStart = new Date(midnight.getFullYear(), midnight.getMonth(), 1);
					const limit = settings.maxTurnsPerRun > 0 ? Math.min(8, settings.maxTurnsPerRun) : 8;
					if (++steps > limit) blocked = "本轮已达到工具循环上限，可以继续追问。";
					else if (settings.dailyBudgetUsd > 0 && this.core.runs.costSince(midnight.getTime()) >= settings.dailyBudgetUsd) {
						blocked = "今天的总花费已到上限。";
					} else if (settings.monthlyBudgetUsd > 0 && this.core.runs.costSince(monthStart.getTime()) >= settings.monthlyBudgetUsd) {
						blocked = "本月的总花费已到上限。";
					}
					return blocked ? { kind: "reject" } : next();
				});
			},
			onEvent: event => {
				switch (event.type) {
					case "assistant/message":
						request.record({ kind: "assistant", event });
						committed.push(contentText(event.data.message.content));
						partial = [];
						appendText(partial);
						break;
					case "tool/call":
						calls.set(event.data.callId, event.data.name);
						break;
					case "tool/result": {
						const name = calls.get(event.data.message.toolCallId) ?? "unknown";
						request.record({ kind: "tool", name, historyVersion: toolVersions.get(name) ?? 0, event });
						break;
					}
					case "turn/end": end = event.data.reason; break;
				}
			},
			onStream: frame => {
				if (frame.type === "start") { partial = []; return; }
				if (frame.type !== "chunk") return;
				const chunk = frame.chunk;
				if (chunk.type === "text-delta") partial[chunk.index] = (partial[chunk.index] ?? "") + chunk.text;
				else if (chunk.type === "block-end" && chunk.block.type === "text") partial[chunk.index] = chunk.block.text;
				else return;
				appendText(partial);
			},
			onStatus: () => {},
		});
		const abort = () => session.agent.cancel({ kind: "user" });
		request.signal.addEventListener("abort", abort, { once: true });
		try {
			request.signal.throwIfAborted();
			session.send(request.input, false);
			await session.agent.whenIdle();
			if (end?.kind === "completed") return { status: "completed" };
			if (end?.kind === "aborted" || request.signal.aborted) return { status: "cancelled" };
			return { status: "failed", error: blocked ?? (end?.kind === "error" ? end.error.message
				: end?.kind === "max-tokens" ? "模型回复已达到长度上限。" : "本轮对话未能完成。") };
		} finally {
			request.signal.removeEventListener("abort", abort);
			await session.dispose();
		}
	}

	private trimHistory(request: RuntimeRequest, contextWindow: number): ReplayTurn[] {
		const meter = this.core.cordis.tokenMeter;
		const forText = (text: string) => this.estimate([{ type: "text", text }]);
		let available = Math.min(32_000, Math.floor(contextWindow * 0.8)) - forText(request.resource.system)
			- this.estimate(request.input) - forText(JSON.stringify(request.resource.tools.map(tool => tool.definition.parameters)));
		if (available < 0) throw new Error("分析模型上下文不足以容纳当前问题。");
		const selected: ReplayTurn[] = [];
		for (const turn of [...request.history].reverse()) {
			const cost = this.estimate(turn.input) + turn.steps.reduce((total, step) => total
				+ (step.assistant ? meter.estimateMessage(step.assistant) : 0)
				+ step.tools.reduce((sum, tool) => sum + meter.estimateMessage(tool), 0)
				+ step.historicalText.reduce((sum, item) => sum + forText(item), 0), 0);
			if ((available -= cost) < 0) break;
			selected.unshift(turn);
		}
		return selected;
	}

	private estimate(content: readonly ContentBlock[]): number {
		return this.core.cordis.tokenMeter.estimateMessage(createUserMessage({ content, source: { kind: "user" } }));
	}
}

function makeSeed(history: readonly ReplayTurn[]): SessionEvent[] {
	const events: SessionEvent[] = [];
	const seq = () => SessionSeq(events.length);
	for (const [index, previous] of history.entries()) {
		const turn = index + 1;
		const time = previous.steps[0]?.time ?? Date.now();
		events.push({ type: "turn/start", seq: seq(), time, data: { turn } });
		const steps = previous.steps.length ? previous.steps : [{ time, tools: [], historicalText: [] }];
		for (const [stepIndex, record] of steps.entries()) {
			const step = stepIndex + 1;
			events.push({ type: "step/start", seq: seq(), time: record.time, data: { turn, step } });
			if (turn === 1 && step === 1) events.push(seedSystemHead(seq(), time));
			if (step === 1) events.push({ type: "user/message", time, seq: seq(), surfaceOp: "append",
				data: createUserMessage({ content: previous.input, source: { kind: "user" } }) });
			if ("assistant" in record && record.assistant) {
				events.push({ type: "assistant/message", seq: seq(), time: record.time, surfaceOp: "append",
					data: { turn, step, message: record.assistant, stream: [] } });
				for (const block of record.assistant.content) {
					if (block.type === "tool-call") events.push({ type: "tool/call", seq: seq(), time: record.time,
						data: { turn, step, callId: block.id, name: block.name, arguments: block.arguments } });
				}
			}
			for (const message of record.tools) {
				events.push({ type: "tool/result", seq: seq(), time: record.time, surfaceOp: "append", data: { turn, step, message } });
			}
			for (const text of record.historicalText) {
				events.push({ type: "user/message", seq: seq(), time: record.time, surfaceOp: "append",
					data: createUserMessage({ content: [{ type: "text", text }], source: { kind: "dreamflutter-module-history" } }) });
			}
			events.push({ type: "step/end", seq: seq(), time: record.time, data: { turn, step } });
		}
		events.push({ type: "turn/end", seq: seq(), time, data: { turn, reason: { kind: "completed" } } });
	}
	return events;
}
