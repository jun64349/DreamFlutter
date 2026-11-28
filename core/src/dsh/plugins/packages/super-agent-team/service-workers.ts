import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { RpcError } from "../../../../core.ts";
import { teamFailureMessage, type TeamExecution, type TeamModelUsage } from "./execution.ts";
import { TeamFiles, fileName, fileText, fingerprint } from "./service-files.ts";
import { TeamStore, type TeamAlert, type TeamAttempt, type TeamTask, type TeamMessageState } from "./store.ts";

type Running = { abort: AbortController; done: Promise<void> };
type WorkerRun = Running & { child: boolean };
const MAX_CHILD_WORKERS = 1;
const MAX_CHILDREN = 3;
const CHILD_RESULT_FILES = 2;
const CHILD_RESULT_CHARS = 1_800;

function tokenCount(value: number | undefined): number | undefined {
	return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function streamWriter(commit: (text: string, state: TeamMessageState) => void) {
	let last = "", latest = "", lastAt = 0, timer: NodeJS.Timeout | undefined;
	const flush = () => {
		timer = undefined;
		if (last === latest) return;
		last = latest;
		lastAt = Date.now();
		commit(last, "streaming");
	};
	return {
		text(text: string) {
			latest = text;
			if (text === last) return;
			if (Date.now() - lastAt >= 150) { clearTimeout(timer); flush(); }
			else timer ??= setTimeout(flush, 150);
		},
		end(text: string, state: TeamMessageState) {
			clearTimeout(timer);
			commit(text || latest, state);
		},
	};
}

/** Workers only receive the inputs bound to this job. Later attempts can inspect prior local receipts. */
export class TeamWorkers {
	private readonly store: TeamStore;
	private readonly files: TeamFiles;
	private readonly engine: TeamExecution;
	private readonly available: () => boolean;
	private readonly warn: (error: unknown) => void;
	private readonly priceMicros: (ledgerId: string) => number | undefined;
	private readonly running = new Map<string, WorkerRun>();
	private readonly awaitingChildren = new Map<string, Set<AbortSignal>>();
	private readonly inspections = new Map<string, Running>();
	private pending = false;

	constructor(store: TeamStore, files: TeamFiles, engine: TeamExecution, available: () => boolean, warn: (error: unknown) => void,
		priceMicros: (ledgerId: string) => number | undefined = () => undefined) {
		this.store = store; this.files = files; this.engine = engine; this.available = available; this.warn = warn;
		this.priceMicros = priceMicros;
	}
	kick(): void {
		if (this.pending || !this.available()) return;
		this.pending = true;
		setImmediate(() => {
			this.pending = false;
			if (!this.available()) return;
			try {
				const maxRootWorkers = this.store.teamLimits().maxParallel;
				let children = [...this.running.values()].filter((run) => run.child).length;
				let roots = this.running.size - children;
				for (const task of this.store.tasksReady()) {
					if (this.running.has(task.id)) continue;
					const child = Boolean(task.parentTaskId);
					// Keep a child seat open even when both top-level Workers are awaiting tool results.
					if (child) {
						if (children >= MAX_CHILD_WORKERS || ![...this.awaitingChildren.get(task.id) ?? []].some((signal) => !signal.aborted)) continue;
						children++;
					} else {
						if (roots >= maxRootWorkers) continue;
						roots++;
					}
					const abort = new AbortController();
					const done = this.run(task, abort.signal).catch(this.warn).finally(() => {
						this.running.delete(task.id);
						this.kick();
					});
					this.running.set(task.id, { abort, done, child });
				}
			} catch (error) { this.warn(error); }
		});
	}
	stopTask(id: string): void { this.running.get(id)?.abort.abort(); }
	async stopAll(): Promise<void> {
		const all = [...this.running.values(), ...this.inspections.values()];
		for (const live of all) live.abort.abort();
		await Promise.allSettled(all.map(live => live.done));
	}
	watch(): void {
		if (!this.available()) return;
		this.store.inspectWatchdog();
		if (this.inspections.size) return;
		const alerts = this.store.recentAlerts(100);
		for (const alert of alerts) {
			if (this.inspections.size || this.store.getMessage("watch-" + alert.id)) continue;
			const abort = new AbortController();
			const done = this.inspect(alert, abort.signal).catch(this.warn).finally(() => this.inspections.delete(alert.id));
			this.inspections.set(alert.id, { abort, done });
		}
	}
	private async inspect(alert: TeamAlert, signal: AbortSignal): Promise<void> {
		const task = this.store.getTask(alert.taskId);
		const readout = { kind: alert.kind, evidence: alert.evidence, at: alert.at, state: task?.status };
		const result = await this.engine.runWatchdog({ sessionId: "watchdog", runId: alert.id, input: JSON.stringify(readout), signal });
		if (signal.aborted || !this.available()) return;
		this.store.recordMessage({ id: "watch-" + alert.id, role: "watchdog", taskId: alert.taskId,
			text: result.text || alert.evidence, state: result.status === "completed" ? "completed" : "failed" });
	}

	private async run(task: TeamTask, signal: AbortSignal): Promise<void> {
		const id = fingerprint(randomUUID());
		const upstreamIds = task.dependencies.flatMap(dep => this.store.artifactsForTask(dep).map(a => a.id));
		const readIds = [...new Set([...task.inputArtifactIds, ...upstreamIds])];
		const attempt = this.store.startAttempt(task.id, { id, model: "pending", workspace: "workspaces/" + id, scope: { readArtifactIds: readIds } });
		let latestError: string | undefined;
		const posted = streamWriter((text, state) => {
			if (state === "streaming" && (signal.aborted || !this.available())) return;
			this.store.recordMessage({
				id: "worker-" + id,
				role: "worker",
				taskId: task.id,
				lease: attempt,
				text,
				state,
				...(state === "failed" && latestError !== undefined ? { error: latestError } : {}),
			});
			if (state === "streaming") this.store.recordActivity(attempt, {progress:true});
		});
		try {
			const allSources = task.sourceIds.map(sourceId => this.files.source(sourceId));
			const documents = allSources.filter(s => s.kind !== "image").map(s => ({ id: s.id, name: s.name, content: s.content }));
			const images = allSources.filter(s => s.kind === "image").map(s => ({ id: s.id, name: s.name, mimeType: s.mimeType ?? "image/png", content: s.content }));
			const artifacts = readIds.map(artifactId => {
				const a = this.store.getArtifact(artifactId);
				if (!a) throw new RpcError("not_found", "任务指定的成果已丢失。");
				return { id: a.id, name: a.name, content: this.files.readArtifact(a) };
			});
			const prepared = this.files.prepare(id, [...documents, ...artifacts]);
			const used = new Set<string>();
			const metered = new Set<string>();
			const prior = this.store.artifactsForTask(task.id).map(a => ({id:a.id,name:a.name,version:a.version}));
			const notes = this.store.recentMessages({taskId:task.id, role:"worker", limit:6})
				.map(m => ({id:m.id,text:m.text.slice(-900),state:m.state}));
			const prompt = JSON.stringify({
				title: task.title,
				instructions: task.instructions,
				outputName: task.outputName,
				inputs: prepared.files,
				...(images.length ? { attachedImages: images.map(img => ({ id: img.id, name: img.name, mimeType: img.mimeType })) } : {}),
				existingDeliverables: prior,
				priorProgress: notes,
			});
			const maxSteps = this.store.teamLimits().workerMaxRounds;
			const result = await this.engine.runWorker({
				profile: task.profile,
				sessionId: task.id, runId: id, input: prompt, maxSteps, workspace: prepared.workspace, signal,
				...(images.length ? { images: images.map(img => ({ name: img.name, mimeType: img.mimeType, data: img.content })) } : {}),
				onModel: model => { this.store.recordActivity(attempt, { model, phase:"model" }); },
				onUsage: usage => this.meter(attempt, usage, metered),
				onRead: path => {
					const file = prepared.files.find(f => f.path === path);
					if (!file) return;
					used.add(file.id);
					this.store.recordRead(attempt,file.id);
				},
				onText: text => { if (!signal.aborted) posted.text(text); },
				onTool: evt => {
					if (signal.aborted) return;
					this.store.recordActivity(attempt, evt.phase === "started" ?
						{phase:"tool",tool:evt.name,operationKey:evt.fingerprint} : {phase:"model",progress:evt.phase === "completed" && evt.name === "write_artifact"});
				},
				checkBudget: () => {
					if (!this.available() || signal.aborted) return "任务已暂停。";
					try { this.store.assertRunnable(attempt); return undefined; } catch (e) { return String(e); }
				},
				writeArtifact: ({name,content}, toolSignal, callId) => {
					toolSignal.throwIfAborted();
					return this.write(attempt, fileName(name), fileText(content), [...used], callId);
				},
				checkpoint: (summary, toolSignal, callId) => {
					toolSignal.throwIfAborted();
					this.store.assertRunnable(attempt);
					const message = this.store.recordMessage({ id:fingerprint(id + callId),role:"worker",lease:attempt,text:summary });
					this.store.recordActivity(attempt,{text:summary,progress:true});
					return {messageId:message?.id};
				},
				...(!task.parentTaskId && { spawnChild: (brief, toolSignal) => this.waitForChild(
					task, attempt, brief, used, AbortSignal.any([signal, toolSignal]),
				) }),
			});
			const cancelled = signal.aborted || result.status === "cancelled";
			if (!cancelled && result.status === "completed" && task.outputName &&
				!this.store.artifactsForTask(task.id).some(artifact => artifact.name === task.outputName)) {
				throw new RpcError("conflict", "缺少指定交付文件的回执：" + task.outputName);
			}
			const status = cancelled ? "paused" : result.status === "completed" ? "completed" : "failed";
			latestError = status === "failed" ? result.error : undefined;
			posted.end(result.text || result.error || "", cancelled ? "interrupted" : status === "failed" ? "failed" : "completed");
			this.store.finishAttempt(attempt, { status,summary: result.text, error: result.error });
		} catch (error) {
			const message = teamFailureMessage(error instanceof Error ? error.message : "执行中断。");
			latestError = signal.aborted ? undefined : message;
			posted.end(message, signal.aborted ? "interrupted" : "failed");
			this.store.finishAttempt(attempt, {status:signal.aborted ? "paused":"failed",error:message});
		}
	}

	private meter(attempt: TeamAttempt, usage: TeamModelUsage, metered: Set<string>): void {
		const id = usage.ledgerId;
		if (id && metered.has(id)) return;
		if (id) metered.add(id);
		const sum = (tokenCount(usage.inputTokens) ?? 0) + (tokenCount(usage.outputTokens) ?? 0);
		const tokens = tokenCount(usage.totalTokens) ?? tokenCount(sum) ?? 0;
		const cost = id === undefined ? undefined : tokenCount(this.priceMicros(id));
		this.store.recordActivity(attempt, { usage: { tokens, rounds: 1, ...(cost === undefined ? { unpricedRounds: 1 } : { costMicros: cost }) } });
	}

	private async waitForChild(
		task: TeamTask, parent: TeamAttempt, brief: { title: string; instructions: string }, used: Set<string>, signal: AbortSignal,
	) {
		signal.throwIfAborted();
		this.store.assertRunnable(parent);
		const title = brief.title.trim().slice(0, 180);
		const instructions = brief.instructions.replace(/\r\n/g, "\n").trim().slice(0, 12_000);
		const childId = fingerprint(JSON.stringify(["child", task.id, title, instructions]));
		const previous = this.store.getTask(childId);
		if (previous?.parentTaskId !== task.id && previous) throw new RpcError("conflict", "子任务编号与工单归属不一致。");
		if (!previous) {
			if (this.store.childTaskCount(task.id) >= MAX_CHILDREN) throw new RpcError("budget", "该任务的子任务已达到上限。");
			this.store.createTask({ id: childId, title, instructions, parentTaskId: task.id, parentAttemptId: parent.id,
				taskKind: task.taskKind, profile: task.profile,
				inputArtifactIds: parent.scope?.readArtifactIds, sourceIds: parent.scope?.readSourceIds, sourceMessageId: task.sourceMessageId,
				limits: { maxParallel: 1, maxRounds: 24, maxTokens: 160_000 } });
		}
		const waiters = this.awaitingChildren.get(childId) ?? new Set<AbortSignal>();
		waiters.add(signal);
		this.awaitingChildren.set(childId, waiters);
		this.kick();
		try {
			for (;;) {
				signal.throwIfAborted();
				if (!this.available()) throw new RpcError("unavailable", "团队已暂停，子任务等待已结束。");
				this.store.assertRunnable(parent);
				const child = this.store.getTask(childId);
				if (!child) throw new RpcError("not_found", "找不到子任务 " + childId);
				if (child.status === "completed") return this.collectChildResult(parent, child, used);
				if (child.status !== "queued" && child.status !== "running") {
					throw new RpcError("conflict", `子任务 ${childId} 已停止（${child.status}）。${child.error?.slice(0, 400) ?? ""}`);
				}
				if (child.status === "queued" && !this.store.canStartTask(child)) {
					throw new RpcError("budget", "子任务已达到运行额度：" + childId);
				}
				await delay(50, undefined, { signal });
			}
		} finally {
			waiters.delete(signal);
			if (!waiters.size) {
				this.awaitingChildren.delete(childId);
				// If the parent can no longer collect an active child, quiesce it and retain its receipts.
				if (this.available() && this.store.getTask(childId)?.status === "running") {
					this.store.controlTask(childId, { action: "pause" });
					this.stopTask(childId);
				}
			}
		}
	}

	private collectChildResult(parent: TeamAttempt, child: TeamTask, used: Set<string>) {
		const artifacts = this.store.artifactsForTask(child.id).slice(-CHILD_RESULT_FILES).map((artifact) => {
			const content = this.files.readArtifact(artifact);
			return { id: artifact.id, name: artifact.name, version: artifact.version, sourceIds: artifact.consumes,
				content: content.slice(0, CHILD_RESULT_CHARS), truncated: content.length > CHILD_RESULT_CHARS };
		});
		this.store.recordChildResult(parent, child.id, artifacts.map((artifact) => artifact.id));
		for (const artifact of artifacts) used.add(artifact.id);
		const original = this.store.recentMessages({ taskId: child.id, role: "worker", limit: 10 })
			.find((message) => message.id.startsWith("worker-") && message.state === "completed");
		return { taskId: child.id, status: child.status, summary: child.summary?.slice(0, CHILD_RESULT_CHARS) ?? "",
			summaryMessageId: original?.id, artifacts };
	}

	private write(attempt: TeamAttempt, name: string, content: string, consumes: string[], callId: string) {
		this.store.assertRunnable(attempt);
		const digest = fingerprint(content);
		const old = this.store.artifactsForTask(attempt.taskId).findLast(a => a.name === name && a.digest === digest);
		if (old) { this.files.readArtifact(old); return old; }
		const id = fingerprint(attempt.id + ":" + callId);
		const metadata = {id,name,digest,consumes,path:"artifacts/"+id};
		const op = this.store.recordIntent(attempt,{id:"write:"+id,key:"write:"+name+":"+digest,kind:"artifact.write",target:metadata.path,details:metadata});
		try {
			this.files.writeArtifact(id,content);
			const result = this.store.publishArtifact(attempt,metadata);
			this.store.recordReceipt(attempt,op.id,{status:"applied",evidence:id+":"+digest});
			return result;
		} catch (error) {
			this.store.recordReceipt(attempt,op.id,{status:this.files.hasArtifact(id) ? "unknown":"not_applied",evidence:"写入未能正常结束。"});
			throw error;
		}
	}
	recoverFiles(): void {
		for (const op of this.store.operationsByStatus("unknown")) {
			if (op.status !== "unknown" || op.kind !== "artifact.write") continue;
			const data = op.details;
			if (!data || typeof data.id !== "string" || typeof data.digest !== "string" || typeof data.name !== "string") continue;
			try {
				if (!this.files.hasArtifact(data.id)) {
					this.store.reconcileOperation(op.id,{status:"not_applied",actor:"recovery",evidence:"未生成该编号对应的文件。"});
				} else {
					this.files.readArtifact({id:data.id,digest:data.digest});
					this.store.reconcileArtifact(op.id,{id:data.id,digest:data.digest,name:fileName(data.name),path:"artifacts/"+data.id,
						consumes:Array.isArray(data.consumes) ? data.consumes.filter((v):v is string=>typeof v==="string") : []});
				}
			} catch (error) { this.warn(error); }
		}
	}
}
