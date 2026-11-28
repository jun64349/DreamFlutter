import { RpcError, type Core, type Params } from "../../../../core.ts";
import type { Llm } from "../../../../modules/llm.ts";
import { userSpecifiedContextBudget } from "./context-budget.ts";
import { TeamExecution, teamFailureMessage, type RouterAction } from "./execution.ts";
import { TeamModelPolicy } from "./model-policy.ts";
import { TeamFiles, fileName, fileText, fingerprint } from "./service-files.ts";
import { routerHistory } from "./service-history.ts";
import { TeamWorkers, streamWriter } from "./service-workers.ts";
import { TeamStore, TeamStoreError, type TeamEvent, type TeamMessage, type TeamMessageUsage, type TeamRouterProgress, type TeamTaskControl } from "./store.ts";

const sessionId = "team-router";
type Memory = { available(): boolean; context(prompt: string): string };
const strField = { type: "string" },
	strList = { type: "array", items: strField };
const schema = (properties: Record<string, unknown>, required: string[] = []): RouterAction["parameters"] => ({
	type: "object",
	properties,
	required,
	additionalProperties: false,
});
const profileFields = {
	model: { type: "string", description: "使用 team_models 返回的完整模型 ID，例如 provider/model。" },
	reasoningEffort: { type: "string", description: "使用 team_models 返回的、该模型支持的思考档。" },
	contextTokens: {
		type: "integer",
		description: "上下文总预算，单位为 token，包含输入和预留输出。至少 2，且仅在本轮用户明确指定具体 token 数时填写。自动或继承时省略。",
	},
};
const nullable = (field: object) => ({ anyOf: [field, { type: "null" }] });
const profileSchema = schema(Object.fromEntries(Object.entries(profileFields).map(([key, field]) => [key, nullable(field)])));
const inheritedProfileValue = new Set(["", "auto", "default", "inherit", "自动", "默认", "继承", "沿用"]);

function string(p: Params, key: string, max = 150): string {
	const v = p[key];
	if (typeof v !== "string" || !v.trim() || v.length > max || v.includes("\0"))
		throw new RpcError("bad_request", "字段无效：" + key);
	return v;
}
function imagePayload(v: unknown): string {
	if (typeof v !== "string" || !v.length || v.length > 12 * 1024 * 1024 || v.includes("\0"))
		throw new RpcError("bad_request", "需要 8 MiB 以内的有效图片数据。");
	return v;
}
function integer(v: unknown, fallback: number, min: number, max: number): number {
	if (v === undefined) return fallback;
	if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max)
		throw new RpcError("bad_request", "数值超出范围。");
	return v;
}
function ids(v: unknown): string[] {
	if (v === undefined) return [];
	if (!Array.isArray(v) || v.length > 24 || v.some((id) => typeof id !== "string" || !id.length || id.length > 150))
		throw new RpcError("bad_request", "资料或任务编号列表无效。");
	return [...new Set(v as string[])];
}
function requestedProfile(input: unknown, text: string, saveDefault = false): unknown {
	if (!input || typeof input !== "object" || Array.isArray(input) || !("contextTokens" in input)) return input;
	const { contextTokens, ...rest } = input;
	return userSpecifiedContextBudget(text, contextTokens, saveDefault) ? input : rest;
}
function dispatchProfile(input: unknown, text: string): unknown {
	if (input == null) return;
	const profile = requestedProfile(input, text);
	if (typeof profile !== "object" || profile === null || Array.isArray(profile)) return profile;
	const { model, reasoningEffort, contextTokens, ...rest } = profile as Params;
	const inherit = (value: unknown) => value == null || typeof value === "string" && inheritedProfileValue.has(value.trim().toLowerCase());
	return {
		...rest,
		...(!inherit(model) && { model }),
		...(!inherit(reasoningEffort) && { reasoningEffort }),
		...(contextTokens != null && { contextTokens }),
	};
}
function requireFound<T>(value: T | undefined, label: string): T {
	if (value === undefined) throw new RpcError("not_found", "找不到" + label + "。");
	return value;
}
function memoryValues(snapshot: string): string[] {
	// The host emits one JSON item per line. Keep private values separate for the dispatch filter.
	return snapshot.split("\n").flatMap((line) => {
		if (!line.startsWith("{")) return [];
		try {
			const item = JSON.parse(line);
			return typeof item.content === "string" ? [item.content] : [];
		} catch {
			return [];
		}
	});
}

type StatusExcerpt = Pick<TeamMessage, "id" | "role" | "text">;

// Old archives may contain the entire provider error page in both fields.
// Preserve a genuine partial reply and compact only the failure for model reads.
function statusMessage(message: TeamMessage): TeamMessage {
	if (message.state !== "failed") return message;
	const error = message.error && teamFailureMessage(message.error);
	const text = message.text === message.error || /^\s*\S+ API error \(\d{3}\):/i.test(message.text)
		? teamFailureMessage(message.text) : message.text;
	return { ...message, text, ...(error && { error }) };
}

function quotedMessageIds(text: string, readouts: ReadonlyMap<string, Set<string>>): string[] {
	const quotes = new Set(
		Array.from(text.matchAll(/“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"\n]+)"|^>[ \t]+([^\n]+)/gm),
			(match) => (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]).trim()).filter(Boolean),
	);
	const lines = new Set(text.split(/\r?\n/u).map(line => line.trim()));
	for (const excerpts of readouts.values()) {
		// A verbatim excerpt on its own line is also a direct quotation.
		for (const excerpt of excerpts) if (lines.has(excerpt)) quotes.add(excerpt);
	}
	const sources = new Set<string>();
	for (const quote of quotes) {
		const matches = [...readouts].filter(([, excerpts]) => [...excerpts].some(excerpt => excerpt.includes(quote)));
		if (matches.length === 1) sources.add(matches[0]![0]);
	}
	return [...sources];
}

/** One persistent conversation controls independent task runs. All RPC work below returns before inference. */
export class TeamService {
	private readonly store: TeamStore;
	private readonly files: TeamFiles;
	private readonly workers: TeamWorkers;
	private readonly engine: TeamExecution;
	private readonly policy: TeamModelPolicy;
	private readonly memory: Memory;
	private readonly warn: (e: unknown) => void;
	private readonly queue: TeamMessage[] = [];
	private router?: { abort: AbortController; done: Promise<void>; message: TeamMessage };
	private timer?: NodeJS.Timeout;
	private active = false;
	private closed = false;
	private drained?: Promise<void>;

	constructor(core: Core, llm: Llm, root: string, emit: (e: TeamEvent) => void, memory: Memory) {
		this.files = new TeamFiles(root);
		this.store = TeamStore.open(root);
		this.store.onEvent = emit;
		this.memory = memory;
		this.warn = (e) => core.log.warn("super-agent-team", e);
		this.engine = new TeamExecution(core, llm);
		this.policy = new TeamModelPolicy(this.store, llm, model => core.resolveModel(model));
		this.workers = new TeamWorkers(
			this.store,
			this.files,
			this.engine,
			() => this.active && this.memory.available(),
			this.warn,
			ledgerId => {
				const row = core.db.get<{ amount: number | null; currency: string | null }>(
					"SELECT amount, currency FROM request_ledger WHERE id = ?", ledgerId,
				);
				return row?.currency === "USD" && row.amount !== null && Number.isFinite(row.amount) && row.amount >= 0
					? Math.round(row.amount * 1_000_000) : undefined;
			},
		);
	}
	activate(): void {
		if (this.active || this.closed) return;
		this.active = true;
		this.store.recover();
		for (const source of this.files.list()) this.store.notifySourcesChanged(source.id);
		this.workers.recoverFiles();
		this.refreshAvailability();
		this.workers.kick();
		this.timer = setInterval(() => {
			try {
				this.refreshAvailability();
				this.workers.watch();
				this.workers.kick();
			} catch (e) {
				this.warn(e);
			}
		}, 2_000);
		this.timer.unref();
	}
	private refreshAvailability(): void {
		const available = this.memory.available();
		if (this.store.availability().available !== available) {
			this.store.setAvailable(available, "memory");
			if (!available) {
				this.abortConversation();
				void this.workers.stopAll();
			}
		}
	}
	private abortConversation(): void {
		this.router?.abort.abort();
		for (const user of this.queue.splice(0))
			this.store.recordMessage({
				id: "reply-" + user.id,
				role: "router",
				turnId: user.turnId,
				text: "本轮已中断。",
				state: "interrupted",
				sourceMessageIds: [user.id],
			});
	}
	private stop(): Promise<void> {
		if (this.drained) return this.drained;
		this.active = false;
		clearInterval(this.timer);
		this.abortConversation();
		const router = this.router?.done;
		this.drained = Promise.allSettled([router, this.workers.stopAll()]).then(() => {});
		return this.drained;
	}
	deactivate(): Promise<void> {
		if (!this.closed && this.active) this.store.setAvailable(false, "module_disabled");
		return this.stop();
	}
	async close(): Promise<void> {
		if (this.closed) return;
		if (this.active) this.store.setAvailable(false, "shutdown");
		await this.stop();
		if (!this.closed) {
			this.closed = true;
			this.store.onEvent = undefined;
			this.store.close();
		}
	}
	snapshot() {
		const base = this.store.snapshot({ messageLimit: 80 });
		const routerUsage = [...base.messages].reverse().find((m) => m.role === "router" && m.usage)?.usage;
		return {
			...base,
			sessionId,
			sources: this.files.list(),
			...(routerUsage !== undefined ? { routerUsage } : {}),
		};
	}
	async settings(p: Params) {
		try {
			return await this.policy.settings(p);
		} catch (error) {
			if (error instanceof TeamStoreError) throw new RpcError(error.code, error.message);
			throw error;
		}
	}
	action(p: Params): object {
		try {
			return this.route(p);
		} catch (e) {
			if (e instanceof TeamStoreError) throw new RpcError(e.code, e.message);
			throw e;
		}
	}
	private route(p: Params): object {
		const name = string(p, "action");
		switch (name) {
			case "open":
				return this.snapshot();
			case "events": {
				const after = integer(p.after, 0, 0, Number.MAX_SAFE_INTEGER),
					cursor = this.store.cursor();
				if (after > cursor) throw new RpcError("conflict", "本地记录已改变，请重新取全貌。");
				return { version: 1, cursor, events: this.store.events(after, integer(p.limit, 100, 1, 500)) };
			}
			case "history": {
				const before = p.before === undefined ? undefined : integer(p.before, 1, 1, Number.MAX_SAFE_INTEGER);
				const taskId = p.taskId === undefined ? undefined : string(p, "taskId");
				if (taskId !== undefined) requireFound(this.store.getTask(taskId), "任务");
				return { version: 1, messages: this.store.messageHistory({ before, taskId, limit: integer(p.limit, 50, 1, 500) }) };
			}
			case "task": {
				const id = string(p, "taskId");
				return { ...this.detail(id), messages: this.store.messageHistory({ taskId: id, limit: 30 }) };
			}
			case "message":
				return { version: 1, message: requireFound(this.store.getMessage(string(p, "messageId")), "消息") };
			case "artifact": {
				const artifact = requireFound(this.store.getArtifact(string(p, "artifactId")), "成果");
				return { version: 1, artifact, content: this.files.readArtifact(artifact) };
			}
			case "source.add": {
				const key = string(p, "commandId"),
					name = fileName(p.name);
				const kind = p.kind === undefined ? "text" : p.kind;
				if (kind !== "text" && kind !== "image") {
					throw new RpcError("bad_request", "未知的资料类型。");
				}
				const source =
					kind === "image"
						? this.files.addImage(key, name, imagePayload(p.content), string(p, "mimeType", 64))
						: this.files.add(key, name, fileText(p.content));
				this.store.notifySourcesChanged(source.id);
				return { version: 1, source };
			}
			case "source": {
				const { content, ...source } = this.files.source(string(p, "sourceId"));
				return { version: 1, source, content };
			}
			case "send":
				return this.send(p);
			case "router.cancel": {
				const turnId = p.turnId === undefined ? undefined : string(p, "turnId");
				const router = this.router;
				if (!router || (turnId !== undefined && turnId !== router.message.turnId)) return { version: 1, cancelled: false };
				if (!router.abort.signal.aborted) {
					if (!this.routerProgress(router.message, { phase: "stopping" })) return { version: 1, cancelled: false };
					router.abort.abort();
				}
				return { version: 1, cancelled: true };
			}
			case "task.priority":
			case "task.pause":
			case "task.resume":
			case "task.cancel":
				return this.control(p, name.slice(5), string(p, "commandId"));
			case "recovery.resolve": {
				const id = string(p, "operationId");
				if (p.outcome !== "applied" && p.outcome !== "not_applied")
					throw new RpcError("bad_request", "请确认这项操作是否已完成。");
				const operation = this.store.reconcileOperation(id, {
					status: p.outcome,
					actor: "user",
					evidence: string(p, "evidence", 1200),
				});
				this.workers.kick();
				return { version: 1, operation };
			}
			default:
				throw new RpcError("bad_request", "未知的团队操作。");
		}
	}
	private detail(id: string) {
		return {
			version: 1,
			task: requireFound(this.store.getTask(id), "任务"),
			attempts: this.store.attemptsForTask(id),
			artifacts: this.store.artifactsForTask(id),
			operations: this.store.operationsForTask(id),
		};
	}
	private control(p: Params, action: string, commandId: string) {
		if (!["pause", "resume", "retry", "priority", "cancel"].includes(action))
			throw new RpcError("bad_request", "未知的任务操作。");
		if (action === "resume" || action === "retry") this.requireReady();
		if (action === "priority" && p.priority === undefined) throw new RpcError("bad_request", "缺少 priority。");
		const id = string(p, "taskId");
		const task = this.store.controlTask(id, {
			commandId,
			action: action as TeamTaskControl["action"],
			...(action === "priority" && { priority: integer(p.priority, 0, -100, 100) }),
		});
		const current = this.store.getTask(id);
		if (
			(action === "pause" && current?.status === "pausing") ||
			(action === "cancel" && current?.status === "cancelled")
		)
			this.workers.stopTask(id);
		this.workers.kick();
		return { version: 1, task };
	}
	private requireReady() {
		if (!this.active) throw new RpcError("unavailable", "模块已停用。");
		this.refreshAvailability();
		if (!this.memory.available()) throw new RpcError("unavailable", "请先恢复记忆，再使用团队助手。");
	}
	private send(p: Params) {
		const commandId = string(p, "commandId"),
			text = string(p, "text", 48_000),
			sourceIds = ids(p.sourceIds);
		const id = fingerprint("turn:" + commandId),
			turnId = id;
		const ack = { version: 1, sessionId, turnId, messageId: id };
		const previous = this.store.getMessage(id);
		if (previous) {
			if (previous.text !== text || JSON.stringify(previous.sourceIds) !== JSON.stringify(sourceIds))
				throw new RpcError("conflict", "同一请求编号的内容发生了改变。");
			return ack;
		}
		this.requireReady();
		for (const source of sourceIds) requireFound(this.files.has(source) ? true : undefined, "附件");
		if (this.queue.length >= 64) throw new RpcError("busy", "总协调的待收消息过多，请稍后重试。");
		const { message: user } = this.store.acceptRouterTurn({
			id,
			turnId,
			replyId: "reply-" + id,
			text,
			sourceIds,
			commandId: "send:" + commandId,
		});
		this.queue.push(user);
		this.nextRouter();
		return ack;
	}
	private nextRouter(): void {
		if (this.router || !this.active || !this.memory.available()) return;
		const user = this.queue.shift();
		if (!user) return;
		const abort = new AbortController();
		const done = Promise.resolve()
			.then(() => this.answer(user, abort.signal))
			.catch(this.warn)
			.finally(() => {
				this.router = undefined;
				this.nextRouter();
			});
		this.router = { abort, done, message: user };
	}
	private routerProgress(user: TeamMessage, progress: TeamRouterProgress): boolean {
		const reply = this.store.getMessage("reply-" + user.id);
		if (reply?.state !== "streaming") return false;
		this.store.recordMessage({ id: reply.id, role: "router", state: reply.state, text: reply.text, progress });
		return true;
	}
	private async answer(user: TeamMessage, signal: AbortSignal) {
		const readouts = new Map<string, Set<string>>();
		const rememberStatus = (messages: readonly StatusExcerpt[]) => {
			for (const message of messages) {
				const excerpt = message.text.trim();
				if (message.role !== "worker" || !excerpt) continue;
				const excerpts = readouts.get(message.id) ?? new Set<string>();
				excerpts.add(excerpt);
				readouts.set(message.id, excerpts);
			}
		};
		let latestError: string | undefined;
		let latestUsage: TeamMessageUsage | undefined;
		const posted = streamWriter((text, state) => {
			if (state === "streaming" && signal.aborted) return;
			this.store.recordMessage({
				id: "reply-" + user.id,
				role: "router",
				turnId: user.turnId,
				text,
				state,
				...(state === "failed" && latestError !== undefined ? { error: latestError } : {}),
				...(latestUsage !== undefined ? { usage: latestUsage } : {}),
				sourceMessageIds: state === "completed" ? [user.id, ...quotedMessageIds(text, readouts)] : [user.id],
			});
		});
		try {
			signal.throwIfAborted();
			this.routerProgress(user, { phase: "starting" });
			const profile = this.store.modelProfiles().router;
			const history = routerHistory(this.store, user, profile.contextTokens);
			const sourceCatalog = new Map(this.files.list().map((s) => [s.id, s]));
			const sources = user.sourceIds.map((id) => {
				const meta = sourceCatalog.get(id);
				return { id, name: meta?.name, ...(meta?.kind ? { kind: meta.kind } : {}) };
			});
			const images = user.sourceIds.flatMap((id) => {
				const meta = sourceCatalog.get(id);
				if (meta?.kind !== "image") return [];
				const loaded = this.files.source(id);
				return [{ name: loaded.name, mimeType: loaded.mimeType ?? "image/png", data: loaded.content }];
			});
			const result = await this.engine.runRouter({
				profile,
				sessionId,
				runId: user.id,
				input: user.text,
				...(images.length ? { images } : {}),
				signal,
				history: JSON.stringify({ history, attachedSources: sources }),
				memory: memoryValues(this.memory.context(user.text)),
				actions: this.actions(user, rememberStatus),
				onProgress: (progress) => this.routerProgress(user, progress),
				onText: (text) => posted.text(text),
				onUsage: (usage) => {
					const inputTokens = usage.inputTokens ?? 0;
					const outputTokens = usage.outputTokens ?? 0;
					const totalTokens = usage.totalTokens ?? inputTokens + outputTokens;
					latestUsage = {
						inputTokens,
						outputTokens,
						totalTokens,
						contextWindow: usage.contextWindow ?? 0,
						model: usage.model,
					};
				},
				checkBudget: () => (this.active && this.memory.available() ? undefined : "助手已暂停。"),
			});
			latestError = result.status === "failed" ? result.error : undefined;
			posted.end(
				result.text || result.error || "",
				result.status === "completed" ? "completed" : result.status === "failed" ? "failed" : "interrupted",
			);
		} catch (e) {
			const err = teamFailureMessage(e instanceof Error ? e.message : "总协调未能完成本轮。");
			latestError = signal.aborted ? undefined : err;
			posted.end(signal.aborted ? "" : err, signal.aborted ? "interrupted" : "failed");
		}
	}
	private actions(user: TeamMessage, rememberStatus: (messages: readonly StatusExcerpt[]) => void): RouterAction[] {
		// Models may issue a settings change and a dispatch in one tool-call batch.
		let preceding = Promise.resolve();
		const inOrder = (execute: RouterAction["execute"]): RouterAction["execute"] => (params, signal, op) => {
			const result = preceding.then(() => {
				signal.throwIfAborted();
				this.requireReady();
				return execute(params, signal, op);
			});
			preceding = result.then(() => {}, () => {});
			return result;
		};
		return [
			{
				name: "team_models",
				description: "查看本模块的角色和任务默认配置、可选模型、思考档位和窗口上限。传空对象查看全部，只有按名称筛选时填写 query。",
				parameters: schema({ query: nullable({ type: "string", maxLength: 160, description: "可选的模型名称或 ID 片段，空白表示不筛选。" }) }),
				execute: inOrder(async (p, signal) => {
					const { query } = p;
					if (query != null && (typeof query !== "string" || query.length > 160 || query.includes("\0")))
						throw new RpcError("bad_request", "query 需为模型名称或编号的一部分。查询全部请省略 query。");
					const filter = query?.trim().toLowerCase() ?? "";
					const { profiles, models, defaults } = await this.policy.settings({}, signal);
					const matches = models.filter(m => (m.id + " " + m.label).toLowerCase().includes(filter));
					return { profiles, defaults, models: matches.slice(0, 30), total: matches.length };
				}),
			},
			{
				name: "team_configure",
				description: "按用户明确的长期要求改团队默认设置。仅更改 patch 中的项，null 表示恢复继承。总协调从下一轮生效，Worker 从新派工单生效。仅限本次工单的要求请用 team_dispatch 的 profile。",
				parameters: schema({
					profile: { type: "string", enum: ["router", "worker", "research", "coding"] },
					patch: profileSchema,
				}, ["profile", "patch"]),
				execute: inOrder(async (p, signal) => {
					const patch = requestedProfile(p.patch, user.text, true);
					const result = await this.policy.settings({ ...p, patch }, signal);
					return { profiles: result.profiles, defaults: result.defaults, appliesTo: "nextRouterTurnOrNewTask",
						...(patch !== p.patch && { contextBudgetNotice: "本轮没有要求长期使用对应的上下文预算，已保留原设置。" }) };
				}),
			},
			{
				name: "team_dispatch",
				description:
					"派一项独立工作给 Worker。taskKind 选择常规、调研或编程的预设，后台自动取该类工单的团队设置。沿用团队设置时省略 profile。用户指定这单的模型、思考档或明确授权你选择时，先用 team_models 核对，再在 profile 填写对应的字段。上下文预算仅在用户指定具体 token 数时填写。需要交付文件时用 outputName，资料编号取自本轮附件。",
				parameters: schema(
					{
						title: strField,
						instructions: strField,
						outputName: strField,
						priority: { type: "integer" },
						dependencies: strList,
						inputArtifactIds: strList,
						sourceIds: strList,
						taskKind: { type: "string", enum: ["general", "research", "coding"] },
						profile: nullable(profileSchema),
					},
					["title", "instructions"],
				),
				execute: inOrder(async (p, signal, op) => {
					const sources = p.sourceIds === undefined ? user.sourceIds : ids(p.sourceIds);
					if (sources.some((s) => !user.sourceIds.includes(s)))
						throw new RpcError("scope", "仅能派发本轮明确交给团队的原始资料。");
					const taskKind = p.taskKind === undefined ? "general" : p.taskKind;
					if (taskKind !== "general" && taskKind !== "research" && taskKind !== "coding")
						throw new RpcError("bad_request", "未知的工单类型。");
					const order = {
						commandId: "dispatch:" + user.id + ":" + op,
						title: string(p, "title", 180),
						...(p.outputName !== undefined && { outputName: fileName(p.outputName) }),
						instructions: string(p, "instructions", 12_000),
						sourceIds: sources,
						sourceMessageId: user.id,
						inputArtifactIds: ids(p.inputArtifactIds),
						dependencies: ids(p.dependencies),
						priority: integer(p.priority, 0, -100, 100),
						limits: { maxParallel: 1 },
					};
					const intent = { ...order, taskKind, override: p.profile };
					let task = this.store.getCreatedTask(order.commandId, intent);
					if (!task) {
						const profile = await this.policy.snapshot(taskKind === "general" ? "worker" : taskKind, dispatchProfile(p.profile, user.text), signal);
						signal.throwIfAborted();
						this.requireReady();
						task = this.store.createTask({ ...order, taskKind, profile }, intent);
					}
					this.workers.kick();
					return { taskId: task.id, status: task.status, title: task.title, taskKind: task.taskKind, profile: task.profile };
				}),
			},
			{
				name: "team_status",
				description: "查已有任务、Worker 的可见原话、时间、成果及旧对话。没有指定编号时列出最近任务。引用 Worker 原话时，请用引号逐字摘录本轮查到的字句，以便关联原文。",
				parameters: schema({ taskId: strField, messageId: strField, artifactId: strField, query: strField }),
				execute: (p, signal) => {
					signal.throwIfAborted();
					if (p.messageId) {
						const message = statusMessage(requireFound(this.store.getMessage(string(p, "messageId")), "消息"));
						rememberStatus([message]);
						return { version: 1, message };
					}
					if (p.query) {
						const messages = this.store.searchMessages(string(p, "query", 180), 12)
							.map(statusMessage)
							.map((m) => ({ id: m.id, role: m.role, at: m.createdAt, text: m.text.slice(0, 800) }));
						rememberStatus(messages);
						return { messages };
					}
					if (p.artifactId) {
						const r = this.route({ ...p, action: "artifact" }) as { artifact: unknown; content: string };
						return { artifact: r.artifact, content: r.content.slice(0, 12000) };
					}
					if (p.taskId) {
						const d = this.detail(string(p, "taskId"));
						const messages = this.store.recentMessages({ taskId: d.task.id, limit: 5 }).map(statusMessage).map((m) => ({ ...m, text: m.text.slice(-1400) }));
						rememberStatus(messages);
						return {
							task: { ...d.task, ...(d.task.error && { error: teamFailureMessage(d.task.error) }) },
							attempts: d.attempts.slice(-5).map(a => ({ ...a, ...(a.error && { error: teamFailureMessage(a.error) }) })),
							messages,
							artifacts: d.artifacts,
						};
					}
					return {
						tasks: this.store
							.recentTasks(45)
							.map((t) => ({
								id: t.id,
								title: t.title,
								status: t.status,
							sourceMessageId: t.sourceMessageId,
								updatedAt: t.updatedAt,
								summary: t.summary?.slice(0, 450),
							})),
						alerts: this.store.recentAlerts(8),
					};
				},
			},
			{
				name: "team_control",
				description: "暂停、恢复、取消一项任务，或改变优先级。仅用 retry 重试失败的原工单，沿用该工单获准使用的原始资料。",
				parameters: schema(
					{
						taskId: strField,
						action: { enum: ["pause", "resume", "retry", "priority", "cancel"], type: "string" },
						priority: { type: "integer" },
					},
					["taskId", "action"],
				),
				execute: (p, signal, op) => {
					signal.throwIfAborted();
					const action = string(p, "action");
					const commandId = action === "retry"
						? "router-retry:" + user.id + ":" + string(p, "taskId")
						: "router-control:" + user.id + ":" + op;
					return this.control(p, action, commandId);
				},
			},
		];
	}
}
