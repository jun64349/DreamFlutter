import { LlmError } from "@deepseek-ai/dsh-llm";
import { getSupportedThinkingLevels, type Api, type Context, type Message, type Model } from "@earendil-works/pi-ai";
import type { PrepareDshModelCall } from "../../../models.ts";
import type { TeamProfile } from "./model-policy.ts";
import { minimumTeamContextTokens } from "./context-budget.ts";

export function validateExecutionProfile(model: Model<Api>, profile: TeamProfile) {
	const { reasoningEffort, contextTokens } = profile;
	const key = `${model.provider}/${model.id}`;
	if (reasoningEffort !== undefined && !getSupportedThinkingLevels(model).some(level => level === reasoningEffort)) {
		throw new LlmError(`模型 ${key} 不支持思考档「${reasoningEffort}」。`, "UNSUPPORTED_REASONING_EFFORT");
	}
	if (contextTokens === undefined) return;
	if (!Number.isSafeInteger(contextTokens) || contextTokens <= 0) {
		throw new LlmError("团队上下文窗口需要是正整数。", "INVALID_MODEL_CONTEXT");
	}
	if (contextTokens < minimumTeamContextTokens) {
		throw new LlmError("团队上下文预算至少需要 2 个 token 才能分配输入和输出。", "INVALID_MODEL_CONTEXT");
	}
	if (!Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0) {
		throw new LlmError(`无法确认模型 ${key} 的上下文窗口。`, "INVALID_MODEL_CONTEXT");
	}
	if (contextTokens > model.contextWindow) {
		throw new LlmError(`模型 ${key} 的上下文窗口上限为 ${model.contextWindow}，无法使用 ${contextTokens}。`, "INVALID_MODEL_CONTEXT");
	}
}

export function modelCallForProfile(
	profile: TeamProfile, maxOutputTokens: number, resolveModel: (model: Model<Api>) => Model<Api>,
): PrepareDshModelCall {
	return ({ model, context, reasoning, maxTokens, routedWindow }) => {
		const effective = routedWindow === undefined ? resolveModel(model) : { ...model, contextWindow: routedWindow };
		validateExecutionProfile(effective, profile);
		if (profile.reasoningEffort !== undefined && reasoning !== profile.reasoningEffort) {
			throw new LlmError(`模型 ${model.provider}/${model.id} 未采用指定的思考档「${profile.reasoningEffort}」。`, "UNSUPPORTED_REASONING_EFFORT");
		}
		const window = profile.contextTokens;
		if (window === undefined) return { context };
		// Reserve up to a quarter of the configured window, bounded by both the
		// role's output limit and the actual model's response limit.
		const outputLimit = Math.min(maxOutputTokens, maxTokens ?? Infinity, Math.max(1, Math.floor(window / 4)));
		return { context: fitInput(context, window, outputLimit), outputLimit, contextWindow: effective.contextWindow };
	};
}

// The team transport is text-only. Price one token per UTF-8 byte of projected
// content and schemas, plus framing headroom. This is deliberately conservative
// across tokenizers and Unicode. Provider-side token accounting can differ.
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

function messageCost(message: Message): number {
	if (message.role === "assistant") {
		// Usage and transport timestamps are never model input. Keep the actual
		// assistant blocks, including replay signatures and tool arguments.
		return 16 + bytes(message.content);
	}
	if (message.role === "user" && Array.isArray(message.content)) {
		const contentCost = message.content.reduce((sum, block) => (
			block.type === "image" ? sum + 1_600 : sum + bytes(block)
		), 0);
		return 48 + contentCost;
	}
	return 16 + bytes(message);
}

interface Batch {
	indices: number[];
	cost: number;
	pending: Set<string>;
}

function fitInput(context: Context, window: number, outputLimit: number): Context {
	let required = 64 + bytes(context.systemPrompt ?? "") + bytes(context.tools ?? []);
	const batches: Batch[] = [];
	let batch: Batch | undefined;
	const kept = new Set<number>();
	const badPair = () => new LlmError("工具调用与结果未能配对，无法安全地整理团队上下文。", "INVALID_REPLAY_STATE");
	for (const [index, message] of context.messages.entries()) {
		const cost = messageCost(message);
		if (message.role === "assistant") {
			if (batch?.pending.size) throw badPair();
			const calls = message.content.flatMap(block => block.type === "toolCall" ? [block.id] : []);
			const pending = new Set(calls);
			if (pending.size !== calls.length) throw badPair();
			batch = { indices: [index], cost, pending };
			batches.push(batch);
		} else if (message.role === "toolResult") {
			if (!batch?.pending.delete(message.toolCallId)) throw badPair();
			batch.indices.push(index);
			batch.cost += cost;
		} else {
			kept.add(index);
			required += cost;
		}
	}
	if (batch?.pending.size) throw badPair();
	const available = window - outputLimit;
	if (required > available || required + (batch?.cost ?? 0) > available) {
		const minimum = required + (batch?.cost ?? 0) + outputLimit;
		const toolResult = batch ? "及最近的工具调用和结果" : "";
		throw new LlmError(`团队上下文窗口 ${window} 不足。保留任务要求、系统指令、工具定义${toolResult}并预留 ${outputLimit} 个输出 token，估计至少需要 ${minimum} 个 token。`, "INVALID_REQUEST");
	}
	// Keep a contiguous suffix of complete model steps. Pending results and the
	// newest tool batch must be present, even if older batches are discarded.
	for (const item of batches.reverse()) {
		if (required + item.cost > available) break;
		required += item.cost;
		for (const index of item.indices) kept.add(index);
	}
	return kept.size === context.messages.length ? context : {
		...context, messages: context.messages.filter((_message, index) => kept.has(index)),
	};
}
