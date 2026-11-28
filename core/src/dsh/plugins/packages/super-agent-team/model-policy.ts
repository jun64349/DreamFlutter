import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Params } from "../../../../core.ts";
import type { Llm } from "../../../../modules/llm.ts";
import { minimumTeamContextTokens } from "./context-budget.ts";
import { TeamStore, TeamStoreError, type TeamLimitsPatch, type TeamProfile, type TeamProfileKey, type TeamProfilePatch, type TeamProfiles } from "./store.ts";

export type { TeamProfile, TeamProfileKey, TeamTaskKind } from "./store.ts";

type ModelSource = Pick<Llm, "runtime" | "modelFor">;
type BaseProfileKey = "router" | "worker";
type NormalizeModel = (model: Model<Api>) => Model<Api>;
const identityModel: NormalizeModel = model => model;
const labels: Record<TeamProfileKey, string> = { router: "总协调", worker: "执行者", research: "研究任务", coding: "编程任务" };
const keys = Object.keys(labels) as TeamProfileKey[];
const items = keys.map(key => ({ key, label: labels[key] }));
const fields = ["model", "reasoningEffort", "contextTokens"] as const;

function baseKey(key: TeamProfileKey): BaseProfileKey {
	return key === "router" ? "router" : "worker";
}

function purpose(key: TeamProfileKey): "title" | "analysis" {
	return key === "router" ? "title" : "analysis";
}

function modelId(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

function profileFrom(profiles: TeamProfiles, key: TeamProfileKey, override?: TeamProfile): TeamProfile {
	const profile = { ...profiles[baseKey(key)], ...profiles[key] };
	if (override?.model !== undefined) profile.model = override.model;
	if (override?.reasoningEffort !== undefined) profile.reasoningEffort = override.reasoningEffort;
	if (override?.contextTokens !== undefined) profile.contextTokens = override.contextTokens;
	return profile;
}

function parsePatch(input: unknown): TeamProfilePatch {
	if (typeof input !== "object" || input === null || Array.isArray(input) || Object.keys(input).some(key => !fields.some(field => field === key))) {
		throw new TeamStoreError("bad_request", "模型配置补丁无效。");
	}
	const { model, reasoningEffort, contextTokens } = input as Record<string, unknown>;
	if (model != null && (typeof model !== "string" || !model.trim() || model.includes("\0"))) {
		throw new TeamStoreError("bad_request", "模型编号无效。");
	}
	if (reasoningEffort != null && (typeof reasoningEffort !== "string" || !reasoningEffort.trim() || reasoningEffort.includes("\0"))) {
		throw new TeamStoreError("bad_request", "思考档无效。");
	}
	if (contextTokens != null && (typeof contextTokens !== "number" || !Number.isSafeInteger(contextTokens) || contextTokens < minimumTeamContextTokens)) {
		throw new TeamStoreError("bad_request", "上下文预算须为至少 2 个 token 的整数。沿用设置时请省略该字段。");
	}
	return { model, reasoningEffort, contextTokens };
}

function parseOverride(input: unknown): TeamProfile | undefined {
	if (input === undefined) return;
	const { model, reasoningEffort, contextTokens } = parsePatch(input);
	if (model === null || reasoningEffort === null || contextTokens === null) {
		throw new TeamStoreError("bad_request", "单次模型配置需省略继承的字段。");
	}
	return { model, reasoningEffort, contextTokens };
}

function parseLimitsPatch(input: unknown): TeamLimitsPatch {
	if (typeof input !== "object" || input === null || Array.isArray(input)
		|| Object.keys(input).some(key => key !== "workerMaxRounds" && key !== "maxParallel")) {
		throw new TeamStoreError("bad_request", "执行上限配置无效。");
	}
	const { workerMaxRounds, maxParallel } = input as Record<string, unknown>;
	if (workerMaxRounds !== undefined && (typeof workerMaxRounds !== "number" || !Number.isSafeInteger(workerMaxRounds) || workerMaxRounds < 4 || workerMaxRounds > 60)) {
		throw new TeamStoreError("bad_request", "单任务最大轮次须为 4 到 60 之间的整数。");
	}
	if (maxParallel !== undefined && (typeof maxParallel !== "number" || !Number.isSafeInteger(maxParallel) || maxParallel < 1 || maxParallel > 4)) {
		throw new TeamStoreError("bad_request", "最大并行工位须为 1 到 4 之间的整数。");
	}
	return { workerMaxRounds, maxParallel };
}

function profileProblem(
	profile: TeamProfile, model: Model<Api> | undefined, unavailable: "bad_request" | "unavailable",
): TeamStoreError | undefined {
	if (!model) {
		if (profile.model !== undefined) return new TeamStoreError(unavailable, `模型 ${profile.model} 当前不可用。`);
		if (profile.reasoningEffort !== undefined || profile.contextTokens !== undefined) {
			return new TeamStoreError("unavailable", "当前没有可用模型，无法核对思考档和上下文预算。");
		}
		return;
	}
	if (profile.reasoningEffort !== undefined && !getSupportedThinkingLevels(model).some(level => level === profile.reasoningEffort)) {
		return new TeamStoreError("bad_request", `模型 ${modelId(model)} 不支持思考档 ${profile.reasoningEffort}。`);
	}
	const tokens = profile.contextTokens;
	if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens < minimumTeamContextTokens || tokens > model.contextWindow)) {
		return new TeamStoreError("bad_request", `模型 ${modelId(model)} 的上下文预算必须在 ${minimumTeamContextTokens} 到 ${model.contextWindow} 之间。`);
	}
}

/** Select against the same authenticated runtime that will execute this run. */
export async function selectTeamModel(
	llm: ModelSource, key: TeamProfileKey, profile: TeamProfile, runtime: ModelRuntime, signal?: AbortSignal,
	normalize: NormalizeModel = identityModel,
): Promise<Model<Api> | undefined> {
	signal?.throwIfAborted();
	const selected = profile.model === undefined
		? await llm.modelFor(purpose(key), runtime)
		: (await runtime.getAvailable(undefined, { signal })).find(candidate => modelId(candidate) === profile.model);
	signal?.throwIfAborted();
	const model = selected && normalize(selected);
	const problem = profileProblem(profile, model, "unavailable");
	if (problem) throw problem;
	return model;
}

export class TeamModelPolicy {
	private readonly store: TeamStore;
	private readonly llm: ModelSource;
	private readonly normalize: NormalizeModel;

	constructor(store: TeamStore, llm: ModelSource, normalize: NormalizeModel = identityModel) {
		this.store = store;
		this.llm = llm;
		this.normalize = normalize;
	}

	async settings(params: Params, signal?: AbortSignal) {
		signal?.throwIfAborted();
		let update: { key: TeamProfileKey; patch: TeamProfilePatch } | undefined;
		if (params.profile !== undefined || params.patch !== undefined) {
			const key = keys.find(candidate => candidate === params.profile);
			if (key === undefined) throw new TeamStoreError("bad_request", "未知的团队配置项。");
			update = { key, patch: parsePatch(params.patch) };
		}
		const limitsPatch = params.limits === undefined ? undefined : parseLimitsPatch(params.limits);
		const runtime = await this.llm.runtime(signal);
		const [available, router, worker] = await Promise.all([
			runtime.getAvailable(undefined, { signal }),
			this.llm.modelFor("title", runtime),
			this.llm.modelFor("analysis", runtime),
		]);
		signal?.throwIfAborted();
		const catalog = new Map(available.map(model => [modelId(model), this.normalize(model)]));
		const defaults = { router: router && this.normalize(router), worker: worker && this.normalize(worker) };
		let profiles: TeamProfiles;
		if (update) {
			const { key, patch } = update;
			const clearsOnly = Object.values(patch).every(value => value == null);
			profiles = this.store.updateModelProfile(key, patch, (next, current) => {
				for (const candidate of keys) {
					const before = profileFrom(current, candidate);
					const after = profileFrom(next, candidate);
					if (candidate !== key && fields.every(field => before[field] === after[field])) continue;
					const check = (profile: TeamProfile) => profileProblem(profile,
						profile.model === undefined ? defaults[baseKey(candidate)] : catalog.get(profile.model), "bad_request");
					const problem = check(after);
					// A catalog change can invalidate a saved configuration. Let users clear those fields
					// one at a time, even if another field also needs resetting.
					if (problem && !(clearsOnly && check(before))) throw problem;
				}
			});
		} else {
			profiles = this.store.modelProfiles();
		}
		const limits = limitsPatch ? this.store.updateTeamLimits(limitsPatch) : this.store.teamLimits();
		return {
			version: 1 as const,
			profiles,
			limits,
			models: [...catalog].map(([id, model]) => ({
				id,
				label: model.name,
				reasoningEfforts: getSupportedThinkingLevels(model),
				contextWindow: model.contextWindow,
				supportsImages: model.input.includes("image"),
			})),
			defaults: { ...(router && { router: modelId(router) }), ...(worker && { worker: modelId(worker) }) },
			items,
		};
	}

	async resolve(key: TeamProfileKey, override?: unknown, signal?: AbortSignal): Promise<TeamProfile> {
		signal?.throwIfAborted();
		const profile = profileFrom(this.store.modelProfiles(), key, parseOverride(override));
		if (fields.some(field => profile[field] !== undefined)) {
			await selectTeamModel(this.llm, key, profile, await this.llm.runtime(signal), signal, this.normalize);
		}
		return profile;
	}

	/** Record the selected model and explicit controls when a work order is issued. */
	async snapshot(key: TeamProfileKey, override?: unknown, signal?: AbortSignal): Promise<TeamProfile> {
		signal?.throwIfAborted();
		const profile = profileFrom(this.store.modelProfiles(), key, parseOverride(override));
		const model = await selectTeamModel(this.llm, key, profile, await this.llm.runtime(signal), signal, this.normalize);
		return model ? { ...profile, model: modelId(model) } : profile;
	}
}
