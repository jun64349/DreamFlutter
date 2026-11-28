import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { minimumTeamContextTokens } from "./context-budget.ts";
import type {
	AcceptTeamRouterTurn, CreateTeamTask, FinishTeamAttempt, PublishTeamArtifact, RecordTeamActivity, RecordTeamIntent, RecordTeamMessage,
	StartTeamAttempt, TeamAlert, TeamAlertKind, TeamArtifact, TeamAttempt, TeamAttemptLease, TeamAvailability,
	TeamEdge, TeamEvent, TeamLimits, TeamLimitsPatch, TeamMessage, TeamOperation, TeamProfile, TeamProfileKey, TeamProfilePatch, TeamProfiles, TeamReceipt, TeamSnapshot, TeamTask, TeamTaskControl,
	TeamTaskLimits, TeamUsage, TeamWatchdogOptions,
} from "./store-types.ts";

export type * from "./store-types.ts";

type Entities = {
	task: TeamTask;
	attempt: TeamAttempt;
	operation: TeamOperation;
	artifact: TeamArtifact;
	message: TeamMessage;
	edge: TeamEdge;
	alert: TeamAlert;
};
type EntityKind = keyof Entities;
type EntityRow = { payload: string };
type StoreErrorCode = "bad_request" | "not_found" | "conflict" | "unavailable" | "dependency" | "scope" | "budget" | "stale";

export class TeamStoreError extends Error {
	readonly code: StoreErrorCode;
	constructor(code: StoreErrorCode, message: string) {
		super(message);
		this.name = "TeamStoreError";
		this.code = code;
	}
}

const EMPTY_USAGE: TeamUsage = { tokens: 0, costMicros: 0, rounds: 0 };
const MAX_PAGE = 500;
const WATCHDOG_ID = "watchdog";
const ROUTER_ID = "router";
const MODEL_PROFILES_KEY = "model_profiles";
const TEAM_LIMITS_KEY = "team_limits";
const DEFAULT_TEAM_LIMITS: TeamLimits = { workerMaxRounds: 24, maxParallel: 2 };
const DEFAULT_PARALLEL = 3;
const MINUTE = 60_000;

function requireText(value: string, field: string): void {
	if (typeof value !== "string" || !value.trim()) throw new TeamStoreError("bad_request", `${field} is required`);
}

function requireInteger(value: number, field: string, minimum = 0): void {
	if (!Number.isSafeInteger(value) || value < minimum) throw new TeamStoreError("bad_request", `Invalid ${field}`);
}

function requireProfile(profile: TeamProfile): void {
	if (typeof profile !== "object" || profile === null || Array.isArray(profile)) {
		throw new TeamStoreError("bad_request", "Invalid task model profile");
	}
	if (profile.model !== undefined) requireText(profile.model, "task model");
	if (profile.reasoningEffort !== undefined) requireText(profile.reasoningEffort, "task reasoning effort");
	if (profile.contextTokens !== undefined) requireInteger(profile.contextTokens, "task context budget", minimumTeamContextTokens);
}

function storedProfile(profile: TeamProfile = {}): TeamProfile {
	if (profile.contextTokens !== 1) return profile;
	const { contextTokens: _discarded, ...rest } = profile;
	return rest;
}

function patchProfile(profile: TeamProfile, patch: TeamProfilePatch): TeamProfile {
	const next = { ...profile };
	for (const key of ["model", "reasoningEffort", "contextTokens"] as const) {
		if (patch[key] === null) delete next[key];
	}
	if (patch.model != null) next.model = patch.model;
	if (patch.reasoningEffort != null) next.reasoningEffort = patch.reasoningEffort;
	if (patch.contextTokens != null) next.contextTokens = patch.contextTokens;
	return next;
}

function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, item: unknown) => {
		if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
		return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
	});
}

function unique(values: string[] = []): string[] {
	return [...new Set(values)];
}

function isTerminal(task: TeamTask): boolean {
	return task.status === "completed" || task.status === "failed" || task.status === "cancelled";
}

function limitReached(task: TeamTask): boolean {
	const { maxCostMicros, maxRounds, maxTokens } = task.limits;
	return (maxCostMicros !== undefined && (task.usage.costMicros >= maxCostMicros || (task.usage.unpricedRounds ?? 0) > 0))
		|| (maxTokens !== undefined && task.usage.tokens >= maxTokens)
		|| (maxRounds !== undefined && task.usage.rounds >= maxRounds);
}

function addUsage(current: TeamUsage, delta: Partial<TeamUsage>): TeamUsage {
	const unpricedRounds = (current.unpricedRounds ?? 0) + (delta.unpricedRounds ?? 0);
	requireInteger(delta.unpricedRounds ?? 0, "unpricedRounds");
	const result: TeamUsage = {
		tokens: current.tokens + (delta.tokens ?? 0),
		costMicros: current.costMicros + (delta.costMicros ?? 0),
		rounds: current.rounds + (delta.rounds ?? 0),
		...(unpricedRounds > 0 ? { unpricedRounds } : {}),
	};
	for (const key of Object.keys(result) as (keyof TeamUsage)[]) {
		requireInteger(delta[key] ?? 0, key);
		requireInteger(result[key]!, key);
	}
	return result;
}

export class TeamStore {
	readonly #db: DatabaseSync;
	readonly #now: () => number;
	#ownsDatabase = false;
	#pendingEvents: TeamEvent[] = [];
	#notifications: TeamEvent[] = [];
	#notifying = false;
	onEvent?: (event: TeamEvent) => void;

	constructor(db: DatabaseSync, now: () => number = Date.now) {
		this.#db = db;
		this.#now = now;
		db.function("super_agent_team_lower", { deterministic: true }, (value) => typeof value === "string" ? value.toLowerCase() : null);
		db.exec(`
			PRAGMA busy_timeout = 5000;
			CREATE TABLE IF NOT EXISTS super_agent_team_state (
				kind TEXT NOT NULL,
				id TEXT NOT NULL,
				owner TEXT,
				status TEXT,
				updated_at INTEGER NOT NULL,
				payload TEXT NOT NULL CHECK (json_valid(payload)),
				PRIMARY KEY (kind, id)
			) STRICT;
			CREATE INDEX IF NOT EXISTS super_agent_team_owner ON super_agent_team_state(kind, owner, updated_at, id);
			CREATE INDEX IF NOT EXISTS super_agent_team_status ON super_agent_team_state(kind, status, updated_at, id);
			CREATE INDEX IF NOT EXISTS super_agent_team_recent ON super_agent_team_state(kind, updated_at, id);
			CREATE INDEX IF NOT EXISTS super_agent_team_message_order ON super_agent_team_state(CAST(json_extract(payload, '$.createdSeq') AS INTEGER)) WHERE kind = 'message';
			CREATE INDEX IF NOT EXISTS super_agent_team_edge_target ON super_agent_team_state(json_extract(payload, '$.kind'), json_extract(payload, '$.to')) WHERE kind = 'edge';
			CREATE TABLE IF NOT EXISTS super_agent_team_events (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				payload TEXT NOT NULL CHECK (json_valid(payload))
			) STRICT;
			CREATE TABLE IF NOT EXISTS super_agent_team_commands (
				id TEXT PRIMARY KEY,
				request TEXT NOT NULL,
				result TEXT NOT NULL CHECK (json_valid(result))
			) STRICT;
			CREATE TABLE IF NOT EXISTS super_agent_team_meta (
				key TEXT PRIMARY KEY,
				payload TEXT NOT NULL CHECK (json_valid(payload))
			) STRICT;
		`);
	}

	static open(root: string, now?: () => number): TeamStore {
		mkdirSync(root, { recursive: true });
		const db = new DatabaseSync(join(root, "team.db"));
		try {
			db.exec("PRAGMA journal_mode = WAL");
			const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
			if (version > 1) throw new TeamStoreError("conflict", "Team data requires a newer module version");
			const store = new TeamStore(db, now);
			if (version === 0) db.exec("PRAGMA user_version = 1");
			store.#ownsDatabase = true;
			return store;
		} catch (error) {
			db.close();
			throw error;
		}
	}

	close(): void {
		if (!this.#ownsDatabase) return;
		this.#ownsDatabase = false;
		this.#db.close();
	}

	availability(): TeamAvailability {
		const row = this.#db.prepare("SELECT payload FROM super_agent_team_meta WHERE key = 'availability'").get() as EntityRow | undefined;
		return row ? JSON.parse(row.payload) as TeamAvailability : { available: true };
	}

	modelProfiles(): TeamProfiles {
		const row = this.#db.prepare("SELECT payload FROM super_agent_team_meta WHERE key = ?").get(MODEL_PROFILES_KEY) as EntityRow | undefined;
		const stored = row ? JSON.parse(row.payload) as Partial<TeamProfiles> : {};
		return {
			router: storedProfile(stored.router ?? {}),
			worker: storedProfile(stored.worker ?? {}),
			research: storedProfile(stored.research ?? {}),
			coding: storedProfile(stored.coding ?? {}),
		};
	}

	updateModelProfile(
		key: TeamProfileKey,
		patch: TeamProfilePatch,
		validate: (next: TeamProfiles, current: TeamProfiles) => void,
	): TeamProfiles {
		return this.#transaction(() => {
			const current = this.modelProfiles();
			const next = { ...current, [key]: patchProfile(current[key], patch) };
			requireProfile(next[key]);
			validate(next, current);
			if (canonical(next[key]) !== canonical(current[key])) {
				this.#db.prepare(`INSERT INTO super_agent_team_meta (key, payload) VALUES (?, ?)
					ON CONFLICT(key) DO UPDATE SET payload = excluded.payload`)
					.run(MODEL_PROFILES_KEY, JSON.stringify(next));
				this.#emit("settings.changed", { profile: key });
			}
			return next;
		});
	}

	teamLimits(): TeamLimits {
		const row = this.#db.prepare("SELECT payload FROM super_agent_team_meta WHERE key = ?").get(TEAM_LIMITS_KEY) as EntityRow | undefined;
		const stored = row ? JSON.parse(row.payload) as Partial<TeamLimits> : {};
		return {
			workerMaxRounds: typeof stored.workerMaxRounds === "number" && Number.isSafeInteger(stored.workerMaxRounds) && stored.workerMaxRounds >= 4 && stored.workerMaxRounds <= 60
				? stored.workerMaxRounds
				: DEFAULT_TEAM_LIMITS.workerMaxRounds,
			maxParallel: typeof stored.maxParallel === "number" && Number.isSafeInteger(stored.maxParallel) && stored.maxParallel >= 1 && stored.maxParallel <= 4
				? stored.maxParallel
				: DEFAULT_TEAM_LIMITS.maxParallel,
		};
	}

	updateTeamLimits(patch: TeamLimitsPatch): TeamLimits {
		return this.#transaction(() => {
			if (patch.workerMaxRounds !== undefined && (!Number.isSafeInteger(patch.workerMaxRounds) || patch.workerMaxRounds < 4 || patch.workerMaxRounds > 60)) {
				throw new TeamStoreError("bad_request", "单任务最大轮次须为 4 到 60 之间的整数。");
			}
			if (patch.maxParallel !== undefined && (!Number.isSafeInteger(patch.maxParallel) || patch.maxParallel < 1 || patch.maxParallel > 4)) {
				throw new TeamStoreError("bad_request", "最大并行工位须为 1 到 4 之间的整数。");
			}
			const current = this.teamLimits();
			const next: TeamLimits = {
				workerMaxRounds: patch.workerMaxRounds ?? current.workerMaxRounds,
				maxParallel: patch.maxParallel ?? current.maxParallel,
			};
			if (canonical(next) !== canonical(current)) {
				this.#db.prepare(`INSERT INTO super_agent_team_meta (key, payload) VALUES (?, ?)
					ON CONFLICT(key) DO UPDATE SET payload = excluded.payload`)
					.run(TEAM_LIMITS_KEY, JSON.stringify(next));
				this.#emit("settings.changed", { limits: true });
			}
			return next;
		});
	}

	getTask(id: string): TeamTask | undefined { return this.#get("task", id); }
	getAttempt(id: string): TeamAttempt | undefined { return this.#get("attempt", id); }
	getArtifact(id: string): TeamArtifact | undefined { return this.#get("artifact", id); }
	getMessage(id: string): TeamMessage | undefined { return this.#get("message", id); }
	getOperation(id: string): TeamOperation | undefined { return this.#get("operation", id); }

	notifySourcesChanged(sourceId: string): void {
		requireText(sourceId, "source id");
		this.#transaction(() => {
			const insert = this.#db.prepare("INSERT OR IGNORE INTO super_agent_team_meta (key, payload) VALUES (?, '1')")
				.run(`source:${sourceId}`);
			if (Number(insert.changes) === 1) this.#emit("source.changed", { sourceId });
		});
	}

	attemptsForTask(taskId: string): TeamAttempt[] { return this.#list("attempt", { owner: taskId }); }
	artifactsForTask(taskId: string): TeamArtifact[] { return this.#list("artifact", { owner: taskId }); }
	operationsForTask(taskId: string): TeamOperation[] { return this.#list("operation", { owner: taskId }); }
	operationsByStatus(status: TeamOperation["status"]): TeamOperation[] { return this.#list("operation", { status }); }

	childTaskCount(taskId: string): number {
		return Number(this.#db.prepare("SELECT COUNT(*) AS total FROM super_agent_team_state WHERE kind = 'task' AND owner = ?")
			.get(taskId)?.total);
	}

	recentTasks(limit = 50): TeamTask[] {
		return this.#list("task", { limit: this.#pageLimit(limit), newest: true });
	}

	recentAlerts(limit = 10): TeamAlert[] {
		return this.#list("alert", { limit: this.#pageLimit(limit), newest: true });
	}

	recentMessages({ taskId, role, before, limit = 50 }: {
		taskId?: string;
		role?: TeamMessage["role"];
		before?: { updatedAt: number; id: string };
		limit?: number;
	} = {}): TeamMessage[] {
		return this.#list("message", { owner: taskId, status: role, before, limit: this.#pageLimit(limit), newest: true });
	}

	messageHistory({ before, limit = 50, taskId }: { before?: number; limit?: number; taskId?: string } = {}): TeamMessage[] {
		if (before !== undefined) requireInteger(before, "message cursor", 1);
		return this.#history(before, this.#pageLimit(limit), true, taskId);
	}

	searchMessages(query: string, limit = 24): TeamMessage[] {
		requireText(query, "message query");
		const rows = this.#db.prepare(`SELECT payload FROM super_agent_team_state WHERE kind = 'message'
			AND instr(super_agent_team_lower(json_extract(payload, '$.text')), ?) > 0
			ORDER BY CAST(json_extract(payload, '$.createdSeq') AS INTEGER) DESC LIMIT ?`)
			.all(query.toLowerCase(), this.#pageLimit(limit)) as EntityRow[];
		return rows.map((row) => JSON.parse(row.payload) as TeamMessage);
	}

	tasksReady(): TeamTask[] {
		if (!this.availability().available) return [];
		return this.#list("task", { status: "queued" })
			.filter((task) => this.canStartTask(task))
			.map(task => this.#restoreLegacyTaskContext(task))
			.sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	}

	canStartTask(task: TeamTask): boolean {
		return task.status === "queued" && this.#dependenciesReady(task) && !limitReached(task);
	}

	#restoreLegacyTaskContext(task: TeamTask): TeamTask {
		if (task.profile?.contextTokens !== 1) return task;
		const profiles = this.modelProfiles();
		const key = task.taskKind === "research" || task.taskKind === "coding" ? task.taskKind : "worker";
		const inherited = profiles[key].contextTokens ?? profiles.worker.contextTokens;
		const profile = storedProfile(task.profile);
		if (inherited !== undefined) profile.contextTokens = inherited;
		task.profile = profile;
		return task;
	}

	cursor(): number {
		return Number(this.#db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM super_agent_team_events").get()?.seq);
	}

	events(after = 0, limit = 100): TeamEvent[] {
		requireInteger(after, "event cursor");
		const rows = this.#db.prepare("SELECT seq, payload FROM super_agent_team_events WHERE seq > ? ORDER BY seq LIMIT ?")
			.all(after, this.#pageLimit(limit)) as (EntityRow & { seq: number })[];
		return rows.map(({ seq, payload }) => ({ ...JSON.parse(payload), seq } as TeamEvent));
	}

	snapshot({ messageLimit }: { messageLimit?: number } = {}): TeamSnapshot {
		return this.#transaction(() => ({
			version: 1,
			cursor: this.cursor(),
			availability: this.availability(),
			tasks: this.#list("task"),
			attempts: this.#list("attempt"),
			operations: this.#list("operation"),
			artifacts: this.#list("artifact"),
			messages: messageLimit === undefined ? this.#history() : this.messageHistory({ limit: messageLimit }).reverse(),
			edges: this.#list("edge"),
			alerts: this.#list("alert"),
		}), false);
	}

	getCreatedTask(commandId: string, commandRequest: unknown): TeamTask | undefined {
		return this.#commandResult(commandId, canonical(["task.create", commandRequest]));
	}

	createTask(input: CreateTeamTask, commandRequest: unknown = input): TeamTask {
		return this.#transaction(() => this.#command(input.commandId, "task.create", commandRequest, () => {
			this.#ensureAvailable();
			requireText(input.title, "task title");
			requireText(input.instructions, "task instructions");
			if (input.outputName !== undefined) requireText(input.outputName, "deliverable name");
			if (input.taskKind !== undefined && input.taskKind !== "general"
				&& input.taskKind !== "research" && input.taskKind !== "coding") {
				throw new TeamStoreError("bad_request", "Invalid task kind");
			}
			if (input.profile !== undefined) requireProfile(input.profile);
			const id = input.id ?? randomUUID();
			requireText(id, "task id");
			if (this.getTask(id)) throw new TeamStoreError("conflict", "Task id already exists");
			const dependencies = unique(input.dependencies);
			const inputArtifactIds = unique(input.inputArtifactIds);
			for (const dependency of dependencies) this.#require("task", dependency);
			for (const artifact of inputArtifactIds) this.#require("artifact", artifact);
			const sourceIds = unique(input.sourceIds);
			if (input.sourceMessageId !== undefined) this.#require("message", input.sourceMessageId);
			const parentAttempt = input.parentAttemptId === undefined ? undefined : this.#require("attempt", input.parentAttemptId);
			const parentTaskId = input.parentTaskId ?? parentAttempt?.taskId;
			if (parentTaskId !== undefined) this.#require("task", parentTaskId);
			if (parentAttempt && (parentAttempt.taskId !== parentTaskId || parentAttempt.status !== "running")) {
				throw new TeamStoreError("scope", "Child task requires an active parent attempt in the parent task");
			}
			if (parentAttempt && inputArtifactIds.some((artifactId) => !parentAttempt.scope?.readArtifactIds?.includes(artifactId))) {
				throw new TeamStoreError("scope", "Child task cannot read an artifact outside its parent's scope");
			}
			if (parentAttempt && sourceIds.some((sourceId) => !parentAttempt.scope?.readSourceIds?.includes(sourceId))) {
				throw new TeamStoreError("scope", "Child task cannot read a source outside its parent's scope");
			}
			const limits: TeamTaskLimits = input.limits ?? {};
			for (const [field, value] of Object.entries(limits)) requireInteger(value, field, 1);
			const priority = input.priority ?? 0;
			requireInteger(priority, "priority", Number.MIN_SAFE_INTEGER);
			const at = this.#now();
			const task: TeamTask = {
				id, title: input.title, instructions: input.instructions, status: "queued", priority,
				...(input.outputName !== undefined ? { outputName: input.outputName } : {}),
				...(input.taskKind !== undefined ? { taskKind: input.taskKind } : {}),
				...(input.profile !== undefined ? { profile: input.profile } : {}),
				limits, usage: { ...EMPTY_USAGE }, generation: 0, dependencies, inputArtifactIds,
				sourceMessageId: input.sourceMessageId, sourceIds, parentTaskId, parentAttemptId: parentAttempt?.id, createdAt: at, updatedAt: at,
			};
			const failedDependency = this.#failedDependency(task);
			if (failedDependency) this.#markFailedDependency(task, failedDependency, at);
			this.#saveTask(task);
			for (const dependency of dependencies) this.#edge("depends_on", id, dependency);
			for (const fileId of [...inputArtifactIds, ...sourceIds]) this.#edge("provided", fileId, id);
			if (parentTaskId) this.#edge("delegated", parentAttempt?.id ?? parentTaskId, id);
			else this.#edge("assigned", ROUTER_ID, id);
			this.#emit("task.created", { task }, id);
			return task;
		}));
	}

	startAttempt(taskId: string, input: StartTeamAttempt): TeamAttempt {
		return this.#transaction(() => {
			this.#ensureAvailable();
			const task = this.#require("task", taskId);
			const parent = input.parentAttemptId === undefined ? undefined : this.#require("attempt", input.parentAttemptId);
			if (parent && (parent.taskId !== taskId || parent.status !== "running" || task.status !== "running")) {
				throw new TeamStoreError("scope", "Parent attempt is outside the active task");
			}
			if (!parent && task.status !== "queued") throw new TeamStoreError("conflict", "Task is not queued");
			if (!this.#dependenciesReady(task)) throw new TeamStoreError("dependency", "Task dependencies are incomplete");
			if (this.#unresolved(taskId).length) throw new TeamStoreError("conflict", "Task has unresolved operations");
			if (limitReached(task)) throw new TeamStoreError("budget", "Task budget reached");
			const active = this.attemptsForTask(taskId).filter((attempt) => attempt.status === "running");
			if (active.length >= (task.limits.maxParallel ?? DEFAULT_PARALLEL)) {
				throw new TeamStoreError("budget", "Task concurrency limit reached");
			}
			requireText(input.model, "worker model");
			requireText(input.workspace, "worker workspace");
			const id = input.id ?? randomUUID();
			requireText(id, "attempt id");
			if (this.getAttempt(id)) throw new TeamStoreError("conflict", "Attempt id already exists");
			const allowedArtifacts = parent?.scope?.readArtifactIds ?? this.#taskArtifacts(task);
			const readArtifactIds = unique(input.scope?.readArtifactIds ?? (parent ? [] : allowedArtifacts));
			if (readArtifactIds.some((artifactId) => !allowedArtifacts.includes(artifactId))) {
				throw new TeamStoreError("scope", "Worker cannot read an artifact outside its assigned scope");
			}
			const allowedSources = parent?.scope?.readSourceIds ?? task.sourceIds;
			const readSourceIds = unique(input.scope?.readSourceIds ?? (parent ? [] : allowedSources));
			if (readSourceIds.some((sourceId) => !allowedSources.includes(sourceId))) {
				throw new TeamStoreError("scope", "Worker cannot read a source outside its assigned scope");
			}
			const tools = input.scope?.tools === undefined ? parent?.scope?.tools : unique(input.scope.tools);
			if (parent?.scope?.tools && tools?.some((tool) => !parent.scope!.tools!.includes(tool))) {
				throw new TeamStoreError("scope", "Child Worker cannot acquire tools outside its parent's scope");
			}
			const at = this.#now();
			const attempt: TeamAttempt = {
				id, attemptId: id, generation: task.generation + 1, taskId, role: "worker",
				model: input.model, workspace: input.workspace, parentAttemptId: parent?.id,
				scope: { ...input.scope, readArtifactIds, readSourceIds, tools }, status: "running", phase: "starting", phaseSince: at,
				lastActivityAt: at, lastProgressAt: at, repeatedOperations: 0, usage: { ...EMPTY_USAGE }, startedAt: at,
			};
			this.#put("attempt", id, attempt, { owner: taskId, status: attempt.status, at });
			task.generation = attempt.generation;
			task.status = "running";
			task.updatedAt = at;
			this.#restoreLegacyTaskContext(task);
			this.#saveTask(task);
			this.#edge("assigned", taskId, id);
			if (parent) this.#edge("delegated", parent.id, id);
			this.#edge("workspace", id, input.workspace);
			for (const fileId of [...readArtifactIds, ...readSourceIds]) this.#edge("provided", fileId, id);
			this.#emit("attempt.started", { attempt, task }, taskId, id);
			return attempt;
		});
	}

	recordRead(lease: TeamAttemptLease, fileId: string): boolean {
		return this.#transaction(() => {
			const attempt = this.#active(lease);
			if (!attempt) return false;
			const scoped = attempt.scope?.readSourceIds?.includes(fileId) || attempt.scope?.readArtifactIds?.includes(fileId);
			if (!scoped && this.getArtifact(fileId)?.attemptId !== attempt.id) {
				throw new TeamStoreError("scope", "Worker cannot read this file");
			}
			this.#edge("consumes", fileId, attempt.id);
			return true;
		});
	}

	recordChildResult(lease: TeamAttemptLease, childTaskId: string, artifactIds: string[]): void {
		this.#transaction(() => {
			const parent = this.assertRunnable(lease);
			const child = this.#require("task", childTaskId);
			if (child.parentTaskId !== parent.taskId || child.status !== "completed") {
				throw new TeamStoreError("scope", "Child result is outside this Worker’s completed assignments");
			}
			for (const id of unique(artifactIds)) {
				if (this.#require("artifact", id).taskId !== child.id) {
					throw new TeamStoreError("scope", "Artifact does not belong to the completed child task");
				}
				this.#edge("consumes", id, parent.id);
			}
			this.#edge("delegated", parent.id, child.id);
			this.#edge("consumes", child.id, parent.id);
		});
	}

	recordActivity(lease: TeamAttemptLease, input: RecordTeamActivity): TeamAttempt | null {
		return this.#transaction(() => {
			const attempt = this.#active(lease);
			if (!attempt) return null;
			const task = this.#require("task", attempt.taskId);
			const at = Math.max(input.now ?? this.#now(), attempt.lastActivityAt);
			requireInteger(at, "activity time");
			const progressed = input.progress ?? Boolean(input.text);
			const toolChanged = input.tool !== undefined && input.tool !== attempt.tool;
			if ((input.phase && input.phase !== attempt.phase) || toolChanged) attempt.phaseSince = at;
			if (input.phase) attempt.phase = input.phase;
			if (input.phase && input.phase !== "tool") delete attempt.tool;
			if (input.tool !== undefined) attempt.tool = input.tool;
			if (input.model !== undefined) {
				requireText(input.model, "worker model");
				attempt.model = input.model;
			}
			if (progressed) {
				attempt.lastProgressAt = at;
				attempt.repeatedOperations = 0;
				delete attempt.operationKey;
			}
			if (input.operationKey !== undefined) {
				attempt.repeatedOperations = attempt.operationKey === input.operationKey ? attempt.repeatedOperations + 1 : 1;
				attempt.operationKey = input.operationKey;
			}
			attempt.lastActivityAt = at;
			if (input.usage) {
				attempt.usage = addUsage(attempt.usage, input.usage);
				task.usage = addUsage(task.usage, input.usage);
				task.updatedAt = at;
				this.#saveTask(task);
			}
			this.#put("attempt", attempt.id, attempt, { owner: task.id, status: attempt.status, at });
			this.#emit("attempt.activity", { attempt, ...(input.usage ? { task } : {}) }, task.id, attempt.id);
			return attempt;
		});
	}

	assertRunnable(lease: TeamAttemptLease): TeamAttempt {
		const attempt = this.#active(lease);
		if (!attempt) throw new TeamStoreError("stale", "Worker attempt is no longer active");
		this.#ensureAvailable();
		const task = this.#require("task", attempt.taskId);
		if (task.status !== "running") throw new TeamStoreError("conflict", "Task is stopping");
		if (limitReached(task)) {
			const unpriced = task.limits.maxCostMicros !== undefined && (task.usage.unpricedRounds ?? 0) > 0;
			throw new TeamStoreError("budget", unpriced ? "Task cost budget cannot be checked without a price receipt" : "Task budget reached");
		}
		return attempt;
	}

	finishAttempt(lease: TeamAttemptLease, input: FinishTeamAttempt): TeamAttempt | null {
		return this.#transaction(() => {
			const attempt = this.#active(lease);
			if (!attempt) return null;
			const task = this.#require("task", attempt.taskId);
			if (this.attemptsForTask(task.id).some((child) => child.parentAttemptId === attempt.id && child.status === "running")) {
				throw new TeamStoreError("conflict", "Child Worker must stop before its parent");
			}
			const status = task.status === "pausing" ? "paused" : input.status;
			this.#endAttempt(attempt, status, input.summary, input.error);
			if (attempt.parentAttemptId) return attempt;
			task.summary = input.summary ?? task.summary;
			task.error = input.error;
			task.status = status;
			this.#settleTask(task);
			return attempt;
		});
	}

	controlTask(taskId: string, input: TeamTaskControl): TeamTask {
		return this.#transaction(() => this.#command(input.commandId, "task.control", { taskId, ...input }, () => {
			const task = this.#require("task", taskId);
			switch (input.action) {
				case "priority":
					requireInteger(input.priority!, "priority", Number.MIN_SAFE_INTEGER);
					if (isTerminal(task)) throw new TeamStoreError("conflict", "Task is already terminal");
					if (task.priority === input.priority) return task;
					task.priority = input.priority!;
					break;
				case "pause":
					if (task.pauseReason === "user" && (task.status === "paused" || task.status === "pausing" || task.status === "needs_recovery")) return task;
					if (isTerminal(task)) {
						throw new TeamStoreError("conflict", "Task cannot pause in its current state");
					}
					if (task.status === "queued") task.status = "paused";
					else if (task.status === "running") task.status = "pausing";
					task.pauseReason = "user";
					task.autoResume = false;
					break;
				case "retry":
				case "resume":
					this.#ensureAvailable();
					if (input.action === "retry" && task.status !== "failed") {
						throw new TeamStoreError("conflict", "只能重试失败工单。请先核对原工单状态。");
					}
					if (task.status === "queued") return task;
					if (task.status !== "paused" && task.status !== "failed" && task.status !== "needs_recovery") {
						throw new TeamStoreError("conflict", "Task has not stopped");
					}
					if (this.#unresolved(taskId).length) throw new TeamStoreError("conflict", "Task has unresolved operations");
					if (limitReached(task)) throw new TeamStoreError("budget", "Task budget reached");
					if (this.#failedDependency(task)) throw new TeamStoreError("dependency", "A task dependency failed or was cancelled");
					// Older builds allowed a one-token override to be snapshotted. Repair
					// only that field after the normal resume checks. Keep prior receipts.
					this.#restoreLegacyTaskContext(task);
					task.status = "queued";
					delete task.pauseReason;
					delete task.autoResume;
					delete task.error;
					delete task.failedDependencyId;
					break;
				case "cancel":
					if (task.status === "cancelled") return task;
					if (isTerminal(task)) throw new TeamStoreError("conflict", "Task is already terminal");
					for (const attempt of this.attemptsForTask(taskId)) {
						if (attempt.status === "running") this.#endAttempt(attempt, "cancelled");
					}
					task.status = "cancelled";
					delete task.autoResume;
					break;
				default:
					throw new TeamStoreError("bad_request", "Unknown task control");
			}
			task.updatedAt = this.#now();
			this.#saveTask(task);
			this.#emit("task.control", { action: input.action, commandId: input.commandId, task }, taskId);
			if (task.status === "cancelled") this.#failDependents(task.id);
			return task;
		}));
	}

	setAvailable(available: boolean, reason?: string): TeamAvailability {
		return this.#transaction(() => {
			const next: TeamAvailability = { available, ...(available ? {} : { reason: reason ?? "unavailable" }) };
			const before = this.availability();
			if (before.available === next.available && before.reason === next.reason) return before;
			this.#db.prepare(`INSERT INTO super_agent_team_meta (key, payload) VALUES ('availability', ?)
				ON CONFLICT(key) DO UPDATE SET payload = excluded.payload`).run(JSON.stringify(next));
			this.#emit("team.availability", { availability: next });
			if (available) {
				for (const task of this.#list("task", { status: "paused" })) {
					if (!task.autoResume) continue;
					this.#settleTask(task);
				}
			} else {
				for (const status of ["queued", "running"] as const) {
					for (const task of this.#list("task", { status })) {
						task.status = status === "queued" ? "paused" : "pausing";
						task.pauseReason = next.reason;
						task.autoResume = true;
						task.updatedAt = this.#now();
						this.#saveTask(task);
						this.#emit("task.status", { task }, task.id);
					}
				}
			}
			return next;
		});
	}

	recover(): TeamTask[] {
		return this.#transaction(() => {
			const affected = new Set<string>();
			for (const attempt of this.#list("attempt", { status: "running" })) {
				this.#endAttempt(attempt, "interrupted");
				affected.add(attempt.taskId);
			}
			for (const operation of this.#list("operation", { status: "pending" })) {
				this.#saveReceipt(operation, { status: "unknown", evidence: "No receipt recorded before restart" }, "recovery");
				affected.add(operation.taskId);
			}
			const streaming = this.#db.prepare(`SELECT payload FROM super_agent_team_state
				WHERE kind = 'message' AND json_extract(payload, '$.state') = 'streaming'`).all() as EntityRow[];
			for (const row of streaming) {
				const message = JSON.parse(row.payload) as TeamMessage;
				delete message.progress;
				this.#saveMessage({ ...message, state: "interrupted", updatedAt: this.#now() });
			}
			const changed: TeamTask[] = [];
			for (const taskId of affected) {
				const task = this.#require("task", taskId);
				if (isTerminal(task) || task.status === "needs_recovery") continue;
				task.status = task.status === "pausing" || !this.availability().available ? "paused" : "queued";
				this.#settleTask(task);
				changed.push(task);
			}
			return changed;
		});
	}

	recordIntent(lease: TeamAttemptLease, input: RecordTeamIntent): TeamOperation {
		return this.#transaction(() => {
			const attempt = this.assertRunnable(lease);
			requireText(input.kind, "operation kind");
			const id = input.id ?? randomUUID();
			const key = input.key ?? input.id ?? canonical([input.kind, input.target]);
			requireText(id, "operation id");
			requireText(key, "operation key");
			if (this.getOperation(id)) throw new TeamStoreError("conflict", "Operation id already exists");
			// A past non-effect can be retried under a fresh operation id. A pending, unknown,
			// or applied intent with the same work key can never authorize this call.
			if (this.operationsForTask(attempt.taskId).some((op) => op.key === key && op.status !== "not_applied")) {
				throw new TeamStoreError("conflict", "Operation is already registered");
			}
			const at = this.#now();
			const operation: TeamOperation = {
				id, taskId: attempt.taskId, attemptId: attempt.id, generation: lease.generation, key, kind: input.kind,
				target: input.target, details: input.details, status: "pending", createdAt: at, updatedAt: at,
			};
			this.#put("operation", id, operation, { owner: attempt.taskId, status: operation.status, at });
			this.#emit("operation.intent", { operation }, operation.taskId, attempt.id);
			return operation;
		});
	}

	recordReceipt(lease: TeamAttemptLease, operationId: string, receipt: TeamReceipt): TeamOperation | null {
		return this.#transaction(() => {
			if (!this.#active(lease)) return null;
			const operation = this.#require("operation", operationId);
			if (operation.attemptId !== lease.attemptId || operation.generation !== lease.generation) {
				throw new TeamStoreError("scope", "Operation belongs to another attempt");
			}
			if (operation.status !== "pending") {
				if (operation.status === receipt.status && operation.evidence === receipt.evidence) return operation;
				throw new TeamStoreError("conflict", "Operation already has a receipt");
			}
			return this.#saveReceipt(operation, receipt);
		});
	}

	reconcileOperation(operationId: string, receipt: TeamReceipt & { actor?: string }): TeamOperation {
		return this.#transaction(() => {
			const operation = this.#require("operation", operationId);
			if (operation.status === receipt.status && operation.evidence === receipt.evidence) return operation;
			this.#assertCanReconcile(operation);
			const updated = this.#saveReceipt(operation, receipt, receipt.actor ?? "user");
			this.#afterReconcile(operation.taskId);
			return updated;
		});
	}

	publishArtifact(lease: TeamAttemptLease, input: PublishTeamArtifact): TeamArtifact {
		return this.#transaction(() => {
			const attempt = this.#active(lease);
			if (!attempt) throw new TeamStoreError("stale", "Worker attempt is no longer active");
			return this.#publish(attempt, input);
		});
	}

	reconcileArtifact(operationId: string, metadata: PublishTeamArtifact & { id: string; digest: string }): TeamArtifact {
		return this.#transaction(() => {
			const operation = this.#require("operation", operationId);
			const attempt = this.#require("attempt", operation.attemptId);
			const sameReceipt = operation.status === "applied" && operation.evidence === `${metadata.id}:${metadata.digest}`;
			if (!sameReceipt) this.#assertCanReconcile(operation);
			if (operation.target !== undefined && operation.target !== metadata.path) {
				throw new TeamStoreError("scope", "Artifact path differs from the operation target");
			}
			requireText(metadata.digest, "artifact digest");
			const artifact = this.#publish(attempt, metadata);
			if (!sameReceipt) {
				this.#saveReceipt(operation, { status: "applied", evidence: `${artifact.id}:${artifact.digest}` }, "recovery");
				this.#afterReconcile(operation.taskId);
			}
			return artifact;
		});
	}

	acceptRouterTurn(input: AcceptTeamRouterTurn): { message: TeamMessage; reply: TeamMessage } {
		return this.#transaction(() => this.#command(input.commandId, "router.accept", input, () => {
			this.#ensureAvailable();
			requireText(input.turnId, "turn id");
			requireText(input.text, "user message");
			if (input.id === input.replyId || this.getMessage(input.id) || this.getMessage(input.replyId)) {
				throw new TeamStoreError("conflict", "Turn already exists");
			}
			const message = this.#recordMessage({ ...input, role: "user" })!;
			const reply = this.#recordMessage({
				id: input.replyId, role: "router", turnId: input.turnId, text: "", state: "streaming", sourceMessageIds: [message.id],
				progress: { phase: "queued" },
			})!;
			return { message, reply };
		}));
	}

	recordMessage(input: RecordTeamMessage): TeamMessage | null {
		return this.#transaction(() => this.#command(input.commandId, "message.record", input, () => this.#recordMessage(input)));
	}

	#recordMessage(input: RecordTeamMessage): TeamMessage | null {
		const attempt = input.lease ? this.#active(input.lease) : undefined;
		if (input.lease && !attempt) return null;
		if (input.role === "worker" && !attempt) throw new TeamStoreError("scope", "Worker message requires an active attempt");
		if (attempt && input.role !== "worker") throw new TeamStoreError("scope", "Worker cannot post as another role");
		if (attempt && input.taskId !== undefined && input.taskId !== attempt.taskId) {
			throw new TeamStoreError("scope", "Worker cannot post to another task");
		}
		const taskId = attempt?.taskId ?? input.taskId;
		if (taskId !== undefined) this.#require("task", taskId);
		const id = input.id ?? randomUUID();
		requireText(id, "message id");
		const prior = this.getMessage(id);
		const state = input.state ?? "completed";
		const turnId = input.turnId ?? prior?.turnId;
		const sourceIds = unique(input.sourceIds ?? prior?.sourceIds);
		const sourceMessageIds = unique(input.sourceMessageIds ?? prior?.sourceMessageIds);
		for (const sourceId of sourceMessageIds) {
			if (sourceId === id) throw new TeamStoreError("bad_request", "Message cannot cite itself");
			this.#require("message", sourceId);
		}
		const nextError = state === "completed" ? undefined : (input.error !== undefined ? input.error : prior?.error);
		const nextUsage = input.usage ?? prior?.usage;
		const progress = input.role === "router" && state === "streaming" ? input.progress ?? prior?.progress : undefined;
		if (prior) {
			const appendsRouterReferences = prior.role === "router" && prior.state === "streaming" && state === "completed"
				&& prior.sourceMessageIds.every((sourceId, index) => sourceMessageIds[index] === sourceId);
			if (prior.role !== input.role || prior.taskId !== taskId || prior.attemptId !== attempt?.id || prior.turnId !== turnId
				|| canonical(prior.sourceIds) !== canonical(sourceIds)
				|| (!appendsRouterReferences && canonical(prior.sourceMessageIds) !== canonical(sourceMessageIds))) {
				throw new TeamStoreError("conflict", "Message identity differs from its original message");
			}
			if (prior.state === state && prior.text === input.text && prior.error === nextError
				&& canonical(prior.usage) === canonical(nextUsage) && canonical(prior.progress) === canonical(progress)) return prior;
			if (prior.state !== "streaming") throw new TeamStoreError("conflict", "Message is no longer streaming");
		}
		const at = this.#now();
		const message: TeamMessage = {
			id, commandId: input.commandId ?? prior?.commandId, taskId, attemptId: attempt?.id, turnId,
			role: input.role, state, text: input.text, sourceIds, sourceMessageIds,
			...(nextError !== undefined ? { error: nextError } : {}),
			...(nextUsage !== undefined ? { usage: nextUsage } : {}),
			...(progress !== undefined ? { progress } : {}),
			createdSeq: prior?.createdSeq ?? this.cursor() + 1, createdAt: prior?.createdAt ?? at, updatedAt: at,
		};
		this.#saveMessage(message);
		return message;
	}

	inspectWatchdog(options: TeamWatchdogOptions = {}): TeamAlert[] {
		return this.#transaction(() => {
			const at = options.now ?? this.#now();
			const idleMs = options.idleMs ?? 2 * MINUTE;
			const modelMs = options.modelMs ?? 8 * MINUTE;
			const toolMs = options.toolMs ?? 15 * MINUTE;
			const threshold = options.thresholdRepeats ?? 4;
			requireInteger(at, "watchdog time");
			requireInteger(idleMs, "idle timeout", 1);
			requireInteger(modelMs, "model timeout", 1);
			requireInteger(toolMs, "tool timeout", 1);
			requireInteger(threshold, "repeat count", 2);
			const alerts: TeamAlert[] = [];
			const tasks = [...this.#list("task", { status: "running" }), ...this.#list("task", { status: "pausing" })];
			const activeAttempts = this.#list("attempt", { status: "running" });
			for (const task of tasks) {
				const attempts = activeAttempts.filter((attempt) => attempt.taskId === task.id);
				const root = attempts.find((attempt) => !attempt.parentAttemptId);
				if (!root) {
					this.#alert(alerts, "state_conflict", task, at, "Task has no live root attempt", String(task.generation));
					continue;
				}
				if (limitReached(task)) {
					this.#alert(alerts, "budget", task, at, "Task reached its configured budget", String(task.generation), root);
				}
				for (const attempt of attempts) {
					this.#edge("inspected", WATCHDOG_ID, attempt.id);
					if (attempt.parentAttemptId && !attempts.some((parent) => parent.id === attempt.parentAttemptId)) {
						this.#alert(alerts, "state_conflict", task, at, "Live child has no live parent", attempt.id, attempt);
					}
					if (attempt.repeatedOperations >= threshold) {
						this.#alert(alerts, "repeated_operation", task, at,
							`Operation ${attempt.operationKey} repeated ${attempt.repeatedOperations} times without progress`,
							canonical([attempt.lastProgressAt, attempt.operationKey]), attempt);
					}
					if (attempt.phase === "approval") continue;
					const timeout = attempt.phase === "model" ? modelMs : attempt.phase === "tool" ? toolMs : idleMs;
					const lastProgress = Math.max(attempt.lastProgressAt, attempt.phaseSince);
					if (at - lastProgress >= timeout) {
						this.#alert(alerts, "no_progress", task, at,
							`No progress for ${at - lastProgress} ms in ${attempt.phase}`, canonical([attempt.phase, lastProgress]), attempt);
					}
				}
			}
			for (const attempt of activeAttempts) {
				if (tasks.some((task) => task.id === attempt.taskId)) continue;
				const task = this.#require("task", attempt.taskId);
				this.#alert(alerts, "state_conflict", task, at, `Live Worker belongs to a ${task.status} task`, task.status, attempt);
			}
			return alerts;
		});
	}

	#alert(
		alerts: TeamAlert[], kind: TeamAlertKind, task: TeamTask, at: number, evidence: string, episode: string, attempt?: TeamAttempt,
	): void {
		const id = canonical([kind, task.id, attempt?.id, episode]);
		if (this.#get("alert", id)) return;
		const alert: TeamAlert = { id, kind, taskId: task.id, attemptId: attempt?.id, evidence, at };
		this.#put("alert", id, alert, { owner: task.id, status: kind, at });
		this.#emit("watchdog.alert", { alert }, task.id, attempt?.id);
		alerts.push(alert);
	}

	#ensureAvailable(): void {
		if (!this.availability().available) throw new TeamStoreError("unavailable", "Team execution is unavailable");
	}

	#dependenciesReady(task: TeamTask): boolean {
		return task.dependencies.every((id) => this.getTask(id)?.status === "completed");
	}

	#failedDependency(task: TeamTask): string | undefined {
		return task.dependencies.find((id) => {
			const status = this.getTask(id)?.status;
			return status === "failed" || status === "cancelled";
		});
	}

	#markFailedDependency(task: TeamTask, dependency: string, at: number): void {
		task.status = "failed";
		task.failedDependencyId = dependency;
		task.error = `上游任务 ${dependency} 未完成。`;
		task.updatedAt = at;
	}

	#failDependents(dependencyId: string): void {
		const pending = [dependencyId];
		for (const id of pending) {
			const rows = this.#db.prepare(`SELECT json_extract(payload, '$.from') AS task_id FROM super_agent_team_state
				WHERE kind = 'edge' AND json_extract(payload, '$.kind') = 'depends_on' AND json_extract(payload, '$.to') = ?`)
				.all(id) as { task_id: string }[];
			for (const { task_id } of rows) {
				const task = this.#require("task", task_id);
				if (task.status !== "queued" && task.status !== "paused") continue;
				this.#markFailedDependency(task, id, this.#now());
				this.#saveTask(task);
				this.#emit("task.status", { task }, task.id);
				pending.push(task.id);
			}
		}
	}

	#taskArtifacts(task: TeamTask): string[] {
		return unique([...task.inputArtifactIds, ...task.dependencies.flatMap((id) => this.artifactsForTask(id).map((artifact) => artifact.id))]);
	}

	#active(lease: TeamAttemptLease): TeamAttempt | undefined {
		const attempt = this.getAttempt(lease.attemptId);
		return attempt?.status === "running" && attempt.generation === lease.generation ? attempt : undefined;
	}

	#unresolved(taskId: string): TeamOperation[] {
		return this.operationsForTask(taskId).filter((operation) => operation.status === "pending" || operation.status === "unknown");
	}

	#saveTask(task: TeamTask): void {
		this.#put("task", task.id, task, { owner: task.parentTaskId, status: task.status, at: task.updatedAt });
	}

	#settleTask(task: TeamTask): void {
		if (this.#unresolved(task.id).length) {
			task.status = "needs_recovery";
		} else if (task.status === "paused" && task.autoResume && this.availability().available) {
			task.status = "queued";
			delete task.pauseReason;
			delete task.autoResume;
		}
		task.updatedAt = this.#now();
		this.#saveTask(task);
		this.#emit("task.status", { task }, task.id);
		if (task.status === "failed") this.#failDependents(task.id);
	}

	#endAttempt(attempt: TeamAttempt, status: Exclude<TeamAttempt["status"], "running">, summary?: string, error?: string): void {
		const at = this.#now();
		attempt.status = status;
		attempt.summary = summary;
		attempt.error = error;
		attempt.endedAt = at;
		this.#put("attempt", attempt.id, attempt, { owner: attempt.taskId, status, at });
		for (const operation of this.operationsForTask(attempt.taskId)) {
			if (operation.attemptId !== attempt.id || operation.status !== "pending") continue;
			this.#saveReceipt(operation, { status: "unknown", evidence: "Attempt stopped before a receipt was recorded" }, "recovery");
		}
		const streams = this.#db.prepare(`SELECT payload FROM super_agent_team_state WHERE kind = 'message' AND owner = ?
			AND json_extract(payload, '$.attemptId') = ? AND json_extract(payload, '$.state') = 'streaming'`)
			.all(attempt.taskId, attempt.id) as EntityRow[];
		for (const row of streams) {
			const message = JSON.parse(row.payload) as TeamMessage;
			const state = status === "failed" ? "failed" : "interrupted";
			this.#saveMessage({ ...message, state, ...(state === "failed" && error ? { error } : {}), updatedAt: at });
		}
		this.#emit("attempt.finished", { attempt }, attempt.taskId, attempt.id);
	}

	#saveReceipt(operation: TeamOperation, receipt: TeamReceipt, actor?: string): TeamOperation {
		if (receipt.status !== "applied" && receipt.status !== "not_applied" && receipt.status !== "unknown") {
			throw new TeamStoreError("bad_request", "Unknown operation receipt status");
		}
		const updated: TeamOperation = {
			...operation, status: receipt.status, evidence: receipt.evidence, actor, updatedAt: this.#now(),
		};
		this.#put("operation", updated.id, updated, { owner: updated.taskId, status: updated.status, at: updated.updatedAt });
		this.#emit("operation.receipt", { operation: updated }, updated.taskId, updated.attemptId);
		return updated;
	}

	#assertCanReconcile(operation: TeamOperation): void {
		if (operation.status !== "unknown") throw new TeamStoreError("conflict", "Operation is not awaiting reconciliation");
		if (this.getAttempt(operation.attemptId)?.status === "running") {
			throw new TeamStoreError("conflict", "Operation belongs to a live Worker");
		}
	}

	#afterReconcile(taskId: string): void {
		const task = this.#require("task", taskId);
		if (task.status !== "needs_recovery" || this.#unresolved(taskId).length) return;
		task.status = task.pauseReason === "user" || !this.availability().available ? "paused" : "queued";
		this.#settleTask(task);
	}

	#publish(attempt: TeamAttempt, input: PublishTeamArtifact): TeamArtifact {
		requireText(input.name, "artifact name");
		requireText(input.path, "artifact path");
		const id = input.id ?? randomUUID();
		requireText(id, "artifact id");
		const consumes = unique(input.consumes);
		for (const consumedId of consumes) {
			if (consumedId === id || !this.#get("edge", canonical(["consumes", consumedId, attempt.id]))) {
				throw new TeamStoreError("scope", "The Worker has no read receipt for this source or artifact");
			}
		}
		const prior = this.getArtifact(id);
		if (prior) {
			if (prior.attemptId !== attempt.id || prior.name !== input.name || prior.path !== input.path
				|| prior.digest !== input.digest || canonical(prior.consumes) !== canonical(consumes)) {
				throw new TeamStoreError("conflict", "Artifact id already refers to different metadata");
			}
			return prior;
		}
		const at = this.#now();
		const version = 1 + this.artifactsForTask(attempt.taskId)
			.filter((artifact) => artifact.name === input.name).reduce((max, artifact) => Math.max(max, artifact.version), 0);
		const artifact: TeamArtifact = {
			id, taskId: attempt.taskId, attemptId: attempt.id, name: input.name, path: input.path,
			digest: input.digest, version, consumes, createdAt: at,
		};
		this.#put("artifact", id, artifact, { owner: attempt.taskId, at });
		this.#edge("produced", attempt.id, id);
		for (const consumedId of consumes) this.#edge("consumes", consumedId, id);
		this.#emit("artifact.published", { artifact }, attempt.taskId, attempt.id);
		return artifact;
	}

	#saveMessage(message: TeamMessage): void {
		this.#put("message", message.id, message, { owner: message.taskId, status: message.role, at: message.updatedAt });
		this.#emit("message.updated", { message }, message.taskId, message.attemptId);
	}

	#history(before = Number.MAX_SAFE_INTEGER, limit = -1, newest = false, taskId?: string): TeamMessage[] {
		const scope = taskId === undefined ? "" : "AND owner = ?";
		const params = taskId === undefined ? [before, limit] : [taskId, before, limit];
		const rows = this.#db.prepare(`SELECT payload FROM super_agent_team_state
			WHERE kind = 'message' ${scope} AND CAST(json_extract(payload, '$.createdSeq') AS INTEGER) < ?
			ORDER BY CAST(json_extract(payload, '$.createdSeq') AS INTEGER) ${newest ? "DESC" : "ASC"} LIMIT ?`)
			.all(...params) as EntityRow[];
		return rows.map((row) => JSON.parse(row.payload) as TeamMessage);
	}

	#edge(kind: TeamEdge["kind"], from: string, to: string): void {
		const id = canonical([kind, from, to]);
		if (this.#get("edge", id)) return;
		const edge: TeamEdge = { id, kind, from, to };
		this.#put("edge", id, edge, { at: this.#now() });
		this.#emit("edge.added", { edge });
	}

	#get<K extends EntityKind>(kind: K, id: string): Entities[K] | undefined {
		const row = this.#db.prepare("SELECT payload FROM super_agent_team_state WHERE kind = ? AND id = ?")
			.get(kind, id) as EntityRow | undefined;
		return row ? JSON.parse(row.payload) as Entities[K] : undefined;
	}

	#require<K extends EntityKind>(kind: K, id: string): Entities[K] {
		const row = this.#get(kind, id);
		if (!row) throw new TeamStoreError("not_found", `Unknown ${kind}: ${id}`);
		return row;
	}

	#list<K extends EntityKind>(kind: K, options: {
		owner?: string;
		status?: string;
		before?: { updatedAt: number; id: string };
		limit?: number;
		newest?: boolean;
	} = {}): Entities[K][] {
		const clauses = ["kind = ?"];
		const params: (number | string)[] = [kind];
		if (options.owner !== undefined) {
			clauses.push("owner = ?");
			params.push(options.owner);
		}
		if (options.status !== undefined) {
			clauses.push("status = ?");
			params.push(options.status);
		}
		if (options.before !== undefined) {
			requireInteger(options.before.updatedAt, "message cursor time");
			requireText(options.before.id, "message cursor id");
			clauses.push("(updated_at, id) < (?, ?)");
			params.push(options.before.updatedAt, options.before.id);
		}
		const order = options.newest ? "DESC" : "ASC";
		const limit = options.limit === undefined ? "" : "LIMIT ?";
		if (options.limit !== undefined) params.push(options.limit);
		const rows = this.#db.prepare(`SELECT payload FROM super_agent_team_state WHERE ${clauses.join(" AND ")}
			ORDER BY updated_at ${order}, id ${order} ${limit}`).all(...params) as EntityRow[];
		return rows.map((row) => JSON.parse(row.payload) as Entities[K]);
	}

	#put<K extends EntityKind>(kind: K, id: string, value: Entities[K], options: { owner?: string; status?: string; at: number }): void {
		this.#db.prepare(`INSERT INTO super_agent_team_state (kind, id, owner, status, updated_at, payload)
			VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET owner = excluded.owner,
			status = excluded.status, updated_at = excluded.updated_at, payload = excluded.payload`)
			.run(kind, id, options.owner ?? null, options.status ?? null, options.at, JSON.stringify(value));
	}

	#commandResult<T>(id: string, request: string): T | undefined {
		requireText(id, "command id");
		const prior = this.#db.prepare("SELECT request, result FROM super_agent_team_commands WHERE id = ?")
			.get(id) as { request: string; result: string } | undefined;
		if (prior) {
			if (prior.request !== request) throw new TeamStoreError("conflict", "Command id was used for a different request");
			return JSON.parse(prior.result) as T;
		}
	}

	#command<T>(id: string | undefined, action: string, input: unknown, execute: () => T): T {
		if (id === undefined) return execute();
		const request = canonical([action, input]);
		const prior = this.#commandResult<T>(id, request);
		if (prior !== undefined) return prior;
		const result = JSON.stringify(execute());
		this.#db.prepare("INSERT INTO super_agent_team_commands (id, request, result) VALUES (?, ?, ?)")
			.run(id, request, result);
		return JSON.parse(result) as T;
	}

	#emit(type: string, data: Record<string, unknown>, taskId?: string, attemptId?: string): void {
		const payload = JSON.stringify({ version: 1, type, at: this.#now(), taskId, attemptId, data });
		const { lastInsertRowid } = this.#db.prepare("INSERT INTO super_agent_team_events (payload) VALUES (?)").run(payload);
		this.#pendingEvents.push({ ...JSON.parse(payload), seq: Number(lastInsertRowid) } as TeamEvent);
	}

	#pageLimit(limit: number): number {
		requireInteger(limit, "page size", 1);
		return Math.min(limit, MAX_PAGE);
	}

	#transaction<T>(execute: () => T, write = true): T {
		this.#db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
		let result: T;
		try {
			result = execute();
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			this.#pendingEvents = [];
			throw error;
		}
		const events = this.#pendingEvents;
		this.#pendingEvents = [];
		if (this.onEvent) this.#notifications.push(...events);
		if (this.#notifying || !this.#notifications.length) return result;
		this.#notifying = true;
		try {
			// A listener can issue another command. Drain the earlier commit's events first.
			for (const event of this.#notifications) {
				try { this.onEvent?.(event); } catch { /* Durable events remain available through events(). */ }
			}
		} finally {
			this.#notifications = [];
			this.#notifying = false;
		}
		return result;
	}
}
