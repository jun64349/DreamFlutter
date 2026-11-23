import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { RpcError, type Core } from "../../../../core.ts";
import { json, parseJson } from "../../../../db.ts";
import { readSessionSnapshot } from "../../../session-legacy.ts";
import { digest } from "../../../../modules/autonomy/folders.ts";
import { appContainerGoalPath, goalPath } from "../../../../modules/goals/acceptance.ts";
import { appContainerFileAccess } from "../../../../sandbox/appcontainer-fs.ts";
import type { Run } from "../../../../runs.ts";
import type { Slot } from "../../../../slots/slot.ts";
import { redact } from "../../../../security/redaction.ts";
import { resolveSandboxEnv } from "../../../../agent/state.ts";
import { posix } from "node:path";

const PREFIX = "butterfly-resume:";
const READ_ONLY = new Set(["read", "ls", "find", "grep", "pwd", "web_search", "web_fetch", "job_output", "goal_status", "read_skill", "session_search"]);
type Resolution = "completed" | "not_executed";
type Operation = { id: string; callId: string; tool: string; action?: string; fingerprint: string; outcome?: Resolution; jobId?: string; write?: { path: string; sha: string } };
type Progress = {
	id: string; runId: string | null; taskId: string | null; goalId?: string; sessionFile: string | null; sessionId?: string;
	resumeGoal?: boolean;
	sandboxed: boolean; state: "running" | "paused" | "resuming"; operations: Operation[];
};

function signature(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(signature);
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
		.map(([key, item]) => [key, signature(item)]));
	return value;
}

function fingerprint(tool: string, input: unknown): string {
	return createHash("sha256").update(json([tool, signature(input)])).digest("hex");
}

function actionLabel(args: Record<string, unknown> | undefined): string | undefined {
	const target = args?.path ?? args?.file_path ?? args?.recipient;
	if (typeof target === "string") return redact(target, true).replace(/\s+/g, " ").slice(0, 180);
	if (typeof args?.url === "string") {
		try { const { hostname, pathname } = new URL(args.url); return redact(hostname + pathname, true).slice(0, 180); }
		catch { return "网络请求"; }
	}
	if (typeof args?.command === "string") return redact(args.command.trim().match(/^[\w.-]{1,40}(?=\s|$)/)?.[0] ?? "终端命令", true);
	return undefined;
}

/** Preserve the existing conversation and goal record. Store only the information needed to verify uncertain tool calls. */
export class ButterflyRecovery {
	private readonly core: Core;
	private readonly live = new Map<string, Progress>();
	private readonly resumed = new Map<string, Progress>();
	constructor(core: Core) { this.core = core; }

	private save(progress: Progress): void {
		this.core.db.run("INSERT OR REPLACE INTO app_flags(key,value,at) VALUES(?,?,?)", PREFIX + progress.id, json(progress), Date.now());
	}
	private remove(progress: Progress): void {
		this.core.db.run("DELETE FROM app_flags WHERE key=?", PREFIX + progress.id);
	}
	private all(): Progress[] {
		return this.core.db.all<{ value: string }>("SELECT value FROM app_flags WHERE key LIKE ? ORDER BY at,rowid", PREFIX + "%")
			.map(row => parseJson<Progress>(row.value, null as never)).filter(Boolean);
	}

	started(slot: Slot, run: Run, goalId?: string): void {
		if (slot.incognito || !run.sessionFile) return;
		const previous = this.resumed.get(slot.slotId) ?? (goalId ? this.all().find(item => item.goalId === goalId && item.state === "resuming") : undefined);
		const progress: Progress = { id: run.id, runId: run.id, taskId: run.taskId, goalId, sessionFile: run.sessionFile,
			...(run.sessionId && { sessionId: run.sessionId }),
			sandboxed: slot.sandboxed, state: "running", operations: previous?.operations.filter(item => item.outcome === "completed") ?? [] };
		this.core.db.transaction(() => {
			if (previous) this.remove(previous);
			this.save(progress);
		});
		this.resumed.delete(slot.slotId);
		this.live.set(slot.slotId, progress);
	}

	event(slot: Slot, event: AgentSessionEvent): void {
		const progress = this.live.get(slot.slotId);
		if (!progress) return;
		if (event.type === "tool_execution_start") {
			if (READ_ONLY.has(event.toolName)) return;
			const args = event.args as Record<string, unknown> | undefined;
			const rawPath = args?.path ?? args?.file_path;
			const provider = progress.sandboxed ? this.core.sandboxProvider?.() : undefined;
			const cwdRecord = slot.session.sessionManager.getBranch().findLast(entry => entry.type === "custom" && entry.customType === "df.cwd");
			const cwd = cwdRecord?.type === "custom" ? (cwdRecord.data as { cwd?: string } | undefined)?.cwd : undefined;
			const writePath = provider && typeof rawPath === "string"
				? provider.appContainer ? appContainerGoalPath(provider, rawPath, cwd)?.logical
					: resolveSandboxEnv(provider).resolve(cwd ?? provider.workspaceDir ?? "/workspace", rawPath)
				: undefined;
			const write = event.toolName === "write" && typeof rawPath === "string" && typeof args?.content === "string"
				&& writePath ? { path: writePath, sha: createHash("sha256").update(args.content).digest("hex") } : undefined;
			const id = `${progress.runId}:${event.toolCallId}`;
			if (progress.operations.some(item => item.id === id)) return;
			const action = actionLabel(args);
			progress.operations.push({ id, callId: event.toolCallId, tool: event.toolName, action, fingerprint: fingerprint(event.toolName, event.args), write });
			this.save(progress);
		} else if (event.type === "tool_execution_end") {
			const operation = progress.operations.find(item => item.id === `${progress.runId}:${event.toolCallId}`);
			if (!operation) return;
			const jobId = (event.result as { details?: { jobId?: unknown } } | undefined)?.details?.jobId;
			if (typeof jobId === "string" && this.core.db.get("SELECT 1 FROM jobs WHERE id=?", jobId)) operation.jobId = jobId;
			else if (!event.isError) operation.outcome = "completed";
			this.save(progress);
		}
	}

	finished(slot: Slot, run: Run): void {
		const progress = this.live.get(slot.slotId);
		if (!progress) return;
		this.live.delete(slot.slotId);
		if (run.status === "done" || progress.state === "running") this.remove(progress);
		else this.save(progress);
	}

	pause(slots: readonly Slot[], goalIds: readonly string[]): void {
		this.core.db.transaction(() => {
			for (const slot of slots) {
				const progress = this.live.get(slot.slotId);
				if (!progress) continue;
				progress.state = "paused";
				this.save(progress);
			}
			for (const goalId of goalIds) {
				const existing = this.all().find(progress => progress.goalId === goalId);
				if (existing) {
					const progress = [...this.live.values()].find(item => item.id === existing.id) ?? existing;
					progress.resumeGoal = true;
					this.save(progress);
				} else this.save({ id: `goal:${goalId}`, runId: null, taskId: null, sessionFile: null, goalId, resumeGoal: true,
					sandboxed: false, state: "paused", operations: [] });
			}
		});
	}

	completedBeforeResume(slot: Slot, tool: string, input: unknown): boolean {
		const progress = this.live.get(slot.slotId) ?? this.resumed.get(slot.slotId);
		if (!progress) return false;
		const key = fingerprint(tool, input);
		return progress.operations.some(item => item.outcome === "completed" && !item.id.startsWith(`${progress.runId}:`) && item.fingerprint === key);
	}

	skipped(slot: Slot, callId: string): void {
		const progress = this.live.get(slot.slotId);
		const operation = progress?.operations.find(item => item.id === `${progress.runId}:${callId}`);
		if (!progress || !operation || operation.outcome) return;
		operation.outcome = "not_executed";
		this.save(progress);
	}

	waitsForRecovery(slot: Slot): boolean {
		const file = slot.info().sessionFile;
		return !!file && this.all().some(item => item.state === "paused" && item.sessionFile === file);
	}

	blocksGoal(goalId: string): boolean {
		return this.all().some(item => item.state === "paused" && item.goalId === goalId);
	}

	list() {
		return { items: this.all().filter(progress => progress.state === "paused").flatMap(progress => progress.operations.filter(item => !item.outcome)
			.map(({ id, tool, action }) => ({ id, runId: progress.runId, taskId: progress.taskId, sessionFile: progress.sessionFile, tool, action,
				reason: "上次停用时没有收到这项操作的回执，无法确认它是否已经生效。" }))) };
	}

	resolve(id: string, outcome: Resolution): void {
		const progress = this.all().find(item => item.state === "paused" && item.operations.some(op => op.id === id));
		const operation = progress?.operations.find(item => item.id === id);
		if (!progress || !operation) throw new RpcError("not_found", "这项操作已处理或不存在。");
		if (operation.outcome && operation.outcome !== outcome) throw new RpcError("conflict", "这项操作已有核对结果。");
		operation.outcome = outcome;
		this.core.db.transaction(() => {
			this.core.autonomy.effects.resolveUncertain(`deliver:${id}`, outcome === "completed", "用户已核对");
			this.save(progress);
		});
	}

	private async verify(progress: Progress, operation: Operation): Promise<Resolution | undefined> {
		if (operation.jobId) {
			const job = this.core.db.get<{ status: string }>("SELECT status FROM jobs WHERE id=?", operation.jobId);
			return job?.status === "completed" ? "completed" : undefined;
		}
		const effect = this.core.autonomy.effects.get(`deliver:${operation.id}`);
		if (effect?.state === "completed") return "completed";
		if (effect) {
			const receipt = await this.core.autonomy.checkEffectReceipt(effect);
			if (receipt) {
				this.core.autonomy.effects.resolveUncertain(effect.key, true, receipt);
				return "completed";
			}
		}
		if (progress.sessionFile) {
			try {
				const history = readSessionSnapshot(progress.sessionFile);
				if ((!progress.sessionId || history.getSessionId() === progress.sessionId) && history.getEntries().some(entry => entry.type === "message" && entry.message.role === "toolResult" &&
					entry.message.toolCallId === operation.callId && entry.message.toolName === operation.tool && !entry.message.isError)) return "completed";
			} catch { /* The provider's record may still be available. */ }
		}
		if (operation.write && progress.sandboxed) {
			const { path, sha } = operation.write;
			const scope = { partition: "butterfly" as const, sandbox: true, cwd: this.core.paths.butterflyDir };
			try {
				const provider = this.core.sandboxProvider?.();
				if (provider?.appContainer) {
					const location = appContainerGoalPath(provider, path);
					if (location && createHash("sha256").update((await appContainerFileAccess(provider.appContainer).read(location.native)).data).digest("hex") === sha) return "completed";
				} else if (provider) {
					const root = (provider.workspaceDir ?? "/workspace").replaceAll("\\", "/");
					const local = await goalPath(this.core, scope, posix.resolve(root, path));
					const stat = local && await lstat(local);
					if (stat && stat.isFile() && stat.nlink === 1 && await digest(local) === sha) return "completed";
				}
			} catch { /* Missing data does not prove this action was never executed. */ }
		}
		return undefined;
	}

	async resume(launch: (progress: Progress) => Promise<"removed" | "pending" | "retry">): Promise<void> {
		for (const saved of this.all()) {
			if (!this.core.builtinActive.butterfly || this.core.maintenance) break;
			if (saved.state !== "paused") continue;
			const checked = new Map<string, Resolution>();
			for (const operation of saved.operations) {
				if (operation.outcome) continue;
				const result = await this.verify(saved, operation);
				if (result) checked.set(operation.id, result);
			}
			if (!this.core.builtinActive.butterfly || this.core.maintenance) break;
			const progress = this.all().find(current => current.id === saved.id);
			if (!progress || progress.state !== "paused") continue;
			for (const operation of progress.operations) operation.outcome = checked.get(operation.id) ?? operation.outcome;
			if (progress.operations.some(item => !item.outcome)) {
				if (checked.size) this.save(progress);
				continue;
			}
			progress.state = "resuming";
			this.save(progress);
			try {
				const status = await launch(progress);
				if (status === "removed") this.remove(progress);
				if (status === "retry") { progress.state = "paused"; this.save(progress); }
			} catch (error) {
				progress.state = "paused";
				this.save(progress);
				this.core.log.warn("蝶君未能恢复保存的任务", error);
			}
		}
	}

	prepareResume(slot: Slot, progress: Progress): void { this.resumed.set(slot.slotId, progress); }

	recoverInterrupted(): void {
		for (const progress of this.all()) {
			if (progress.state === "resuming") { progress.state = "paused"; this.save(progress); continue; }
			if (progress.state !== "running") continue;
			const run = progress.runId ? this.core.runs.get(progress.runId) : undefined;
			if (run?.status === "interrupted" && !this.core.builtinActive.butterfly) { progress.state = "paused"; this.save(progress); }
			else this.remove(progress);
		}
	}
}
