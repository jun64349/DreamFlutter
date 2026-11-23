import { cp, lstat, mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join, posix, win32 } from "node:path";
import type { Core, CoreModule } from "../core.ts";
import { normalizeCwd, RpcError, requireStr, samePath } from "../core.ts";
import { now } from "../db.ts";
import type { Run } from "../runs.ts";
import { resolveSandboxEnv } from "../agent/state.ts";
import { SANDBOX_WORKSPACE } from "../sandbox/sandbox.ts";
import type { Slot } from "../slots/slot.ts";
import type { Material, TasksModule } from "./tasks.ts";
import type { Task } from "./tasks.ts";
import { parseJsonAnswer, type Llm } from "./llm.ts";
import { createHash, randomUUID } from "node:crypto";
import { ButterflyChatWorkflow, type ChatManifest } from "./goals/chat-workflow.ts";
import { chatTask, type ChatInput } from "./goals/chat-task.ts";
import { digest } from "./autonomy/folders.ts";
import { appContainerFileAccess, type AppContainerFileAccess, type AppContainerListedFile } from "../sandbox/appcontainer-fs.ts";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { GoalsModule } from "./goals.ts";
import { SchedulerModule } from "./scheduler.ts";
import { ButterflyRecovery } from "../dsh/plugins/packages/butterfly/recovery.ts";
import { readSessionSnapshot } from "../dsh/session-legacy.ts";

export const INBOX = `${SANDBOX_WORKSPACE}/inbox`;
export const OUTBOX = `${SANDBOX_WORKSPACE}/outbox`;
const MOVED_FLAG = "desk_moved_to_butterfly";
/** Outbox entries listed at most (the window shows them in a column). */
const OUTBOX_LIMIT = 200;

interface Intent {
	id: string; slot_id: string; task_id: string; goal: string; restatement: string; plan: string;
	state: "waiting" | "needs_input" | "starting" | "started" | "cancelled" | "failed";
	created_at: number; start_at: number | null; missing: string | null; error: string | null;
}

export function butterflyStatus(status: Task["status"]): "in_progress" | "waiting" | "completed" | "failed" {
	if (["needs_input", "interrupted"].includes(status)) return "waiting";
	if (["done", "no_change"].includes(status)) return "completed";
	return status === "failed" ? "failed" : "in_progress";
}

export interface OutboxFile {
	/** Path under the outbox, with forward slashes. */
	name: string;
	/** Where this machine opens it (\\wsl.localhost\...). */
	path: string;
	size: number;
	modifiedAt: number;
}

/**
 * 蝶君 (roadmap 3.5): a role whose sessions run in the WSL sandbox. Its
 * sessions open in its own home folder, so they never show up among the
 * workbench's sessions; its 「工作」 is the old desk (notes, materials, cards)
 * moved over once. Materials go into the sandbox's inbox as copies when a
 * note is handed over; results come back through the outbox.
 */
export class ButterflyModule implements CoreModule {
	private readonly core: Core;
	private readonly tasks: TasksModule;
	readonly home: string;
	readonly chat: ButterflyChatWorkflow;
	/** Outbox contents after the last sandboxed run, to tell new deliveries apart. */
	private known: Map<string, number> | undefined;
	private llm?: Llm;
	private timer?: NodeJS.Timeout;
	private stopping = false;
	private recoveryWork?: Promise<void>;
	private readonly recovery: ButterflyRecovery;
	private progressSignal = new AbortController();
	private inFlight = new Set<Promise<unknown>>();
	private questions = new Map<string, AbortController>();
	private preparing = new Set<string>();

	constructor(core: Core, tasks: TasksModule, llm?: Llm) {
		this.core = core;
		this.tasks = tasks;
		this.llm = llm;
		this.recovery = new ButterflyRecovery(core);
		this.home = core.paths.butterflyDir;
		mkdirSync(this.home, { recursive: true });
		this.moveDesk();
		this.chat = new ButterflyChatWorkflow(core, {
			prepare: (...args) => this.prepareChatInputs(...args),
			discard: (...args) => this.discardChatInputs(...args),
			nativeArtifact: (path) => this.nativeChatArtifact(path),
		});
		core.declareBackup({ id: "butterfly-intents", title: "蝶君开工计划", tables: ["butterfly_intents"] });
		this.register();
	}

	start(): void {
		this.core.db.run("UPDATE butterfly_intents SET state='needs_input',error='开工时后台中断，请确认后继续' WHERE state='starting'");
		this.recovery.recoverInterrupted();
		if (this.core.builtinActive.butterfly) this.resumeProduct();
		else this.stopping = true;
	}
	resumeProduct(): void {
		this.stopping = false;
		this.progressSignal = new AbortController();
		this.chat.resume();
		this.core.autonomy.resumeProduct();
		this.core.persona.proactive.resumeProduct();
		clearInterval(this.timer);
		this.timer = setInterval(() => { void this.tick().catch(error => this.core.log.warn("无法处理蝶君任务", error)); }, 1000); this.timer.unref();
	}
	async stop(): Promise<void> {
		this.stopping = true; clearInterval(this.timer);
		this.progressSignal.abort();
		for (const q of this.questions.values()) q.abort();
		await this.chat.drain();
		await this.recoveryWork;
	}
	async suspendProduct(): Promise<void> {
		const goals = this.core.module(GoalsModule);
		const slots = this.core.sessionSlots().filter(slot => slot.sandboxed || goals?.executor.butterflyGoalForSlot(slot.slotId));
		this.recovery.pause(slots, []);
		this.recovery.pause([], goals?.executor.suspendButterfly() ?? []);
		const jobs = this.core.db.all<{ id: string; slot_id: string; sandboxed: number }>("SELECT id,slot_id,sandboxed FROM jobs WHERE status='running'");
		const stopping = this.stop();
		const outcomes = await Promise.allSettled([
			stopping, this.core.autonomy.suspendProduct(), this.core.suspendButterflyBackground(),
			...slots.map(async slot => {
				if (!slot.started) { await this.core.closeSlot(slot.slotId); return; }
				slot.clearActiveQueue();
				slot.ui.cancelAll();
				await slot.abortActive();
			}),
			...jobs.filter(job => job.sandboxed || slots.some(slot => slot.slotId === job.slot_id))
				.map(job => this.core.call("jobs.stop", { id: job.id })),
		]);
		const failure = outcomes.find(item => item.status === "rejected");
		if (failure) {
			this.core.log.warn("蝶君停用时部分工作还未确认停止", failure.reason);
			throw new RpcError("busy", "蝶君正在停止，请稍后重试。");
		}
	}
	assertRecoveryReady(slot: Slot): void {
		if (this.recovery.waitsForRecovery(slot)) throw new RpcError("conflict", "先核对这条蝶君对话中断时的操作。");
	}
	blocksGoalRecovery(goalId: string): boolean { return this.recovery.blocksGoal(goalId); }
	wasCompletedBeforeResume(slot: Slot, tool: string, input: unknown): boolean {
		return this.recovery.completedBeforeResume(slot, tool, input);
	}
	toolSkipped(slot: Slot, callId: string): void { this.recovery.skipped(slot, callId); }
	private assertActive(): void {
		if (this.stopping || !this.core.builtinActive.butterfly) throw new RpcError("unavailable", "蝶君已停用。");
	}
	private ask(intent: Intent, slot: Slot): void {
		if (this.questions.has(intent.id) || intent.start_at !== null && intent.state !== "needs_input") return;
		const controller = new AbortController(); this.questions.set(intent.id, controller);
		const ui = slot.ui.context();
		const answer = intent.state === "needs_input" && intent.missing
			? ui.input("蝶君等你补充信息", intent.missing, { signal: controller.signal })
			: ui.confirm("蝶君准备开工", `${intent.restatement}\n${intent.plan}`, { signal: controller.signal });
		void answer.then(async (value) => {
			if (this.stopping || controller.signal.aborted) return;
			const current = this.core.db.get<Intent>("SELECT * FROM butterfly_intents WHERE id=?", intent.id);
			if (!current || !["needs_input", "waiting"].includes(current.state)) return;
			if (typeof value === "string" && value.trim()) await this.prepare(slot.slotId, `${intent.goal}\n用户补充：${value}`);
			else if (value === true) {
				this.core.db.run("UPDATE butterfly_intents SET state='waiting',start_at=NULL WHERE id=?", intent.id);
				await this.begin(intent.id);
			} else if (value === false) this.cancel(intent.id);
		}).catch(error => {
			if (!this.stopping) this.core.log.warn("butterfly: answer failed", error);
		}).finally(() => { if (this.questions.get(intent.id) === controller) this.questions.delete(intent.id); });
	}
	onSlotChanged(slot: Slot): void {
		if (this.stopping || !slot.sandboxed || slot.running || this.preparing.has(slot.slotId)) return;
		for (const intent of this.core.db.all<Intent>("SELECT * FROM butterfly_intents WHERE slot_id=? AND state IN ('waiting','needs_input')", slot.slotId)) this.ask(intent, slot);
	}
	private view(task: Task) {
		const status = butterflyStatus(task.status);
		const intent = this.core.db.get<Intent>("SELECT * FROM butterfly_intents WHERE task_id=? AND state IN ('waiting','needs_input','starting') ORDER BY created_at DESC LIMIT 1", task.id);
		return { ...task, status: intent?.state === "needs_input" || intent?.start_at === null ? "waiting" : status,
			progress: intent ? intent.state === "needs_input" ? "等你补充信息" : "已复述任务，等待开工" : task.currentStep ?? (status === "completed" ? "已完成" : status === "failed" ? "这次没有做成" : status === "waiting" ? "等你处理" : "正在处理任务"),
			delivery: status === "completed" ? { summary: task.result ?? "", files: this.tasks.listArtifacts({ taskId: task.id }), cost: task.cost, durationMs: task.durationMs } : null, intent };
	}
	private cancel(id: string): void {
		const intent = this.core.db.get<Intent>("SELECT * FROM butterfly_intents WHERE id=? AND state IN ('waiting','needs_input')", id);
		if (!intent) return;
		this.questions.get(id)?.abort();
		this.core.db.transaction(() => {
			this.core.db.run("UPDATE butterfly_intents SET state='cancelled' WHERE id=?", id);
			this.core.db.run("UPDATE tasks SET status='failed',error='已取消',ended_at=?,updated_at=? WHERE id=?", Date.now(), Date.now(), intent.task_id);
		});
		this.core.broadcast({ event: "tasks.changed", taskId: intent.task_id });
	}
	async prepare(slotId: string, goal: string): Promise<Intent> {
		this.assertActive();
		if (this.stopping || this.core.maintenance) throw new RpcError("busy", "正在维护数据，请稍后开工");
		if (this.preparing.has(slotId)) throw new RpcError("busy", "正在复述这项任务，请稍后");
		const slot = this.core.slot(slotId);
		if (!slot.sandboxed || slot.running || !goal.trim()) throw new RpcError("bad_request", "请在空闲的蝶君对话中写下要做的事");
		this.preparing.add(slotId);
		const previous = this.core.db.get<Intent>("SELECT * FROM butterfly_intents WHERE slot_id=? AND state IN ('waiting','needs_input') ORDER BY created_at DESC LIMIT 1", slotId);
		if (previous) {
			this.core.db.run("UPDATE butterfly_intents SET state='needs_input',start_at=NULL WHERE id=?", previous.id);
			this.questions.get(previous.id)?.abort();
		}
		try { return await this.preparePlan(slotId, goal); }
		catch (error) {
			if (previous && !this.stopping) {
				this.core.db.run("UPDATE butterfly_intents SET error=? WHERE id=?", "新的任务复述没有完成，请确认原计划后再开工", previous.id);
				this.core.broadcast({ event: "tasks.changed", taskId: previous.task_id });
			}
			throw error;
		} finally { this.preparing.delete(slotId); }
	}
	private async preparePlan(slotId: string, goal: string): Promise<Intent> {
		if (this.stopping || this.core.maintenance) throw new RpcError("busy", "正在维护数据，请稍后开工");
		const slot = this.core.slot(slotId);
		if (!slot.sandboxed || slot.incognito || slot.isSideConversation) throw new RpcError("bad_request", "请在蝶君的普通对话中交办任务");
		if (slot.running) throw new RpcError("busy", "蝶君正在处理这个对话，请稍后再交办");
		if (!goal.trim()) throw new RpcError("bad_request", "请写下要做的事");
		if (!this.llm) throw new RpcError("not_configured", "任务复述模型尚未就绪");
		const signal = this.progressSignal.signal;
		const answer = await this.llm.complete(goal.slice(0, 12000), { system: '用用户的语言，用一两句话复述理解的任务和计划。只输出 JSON：{"restatement":"任务理解","plan":"打算怎么做","missing":[]}。只有缺少无法合理推断、会阻止开工的关键信息才在 missing 写问题，不问风格偏好。这里仅制定计划，不执行任何操作。', maxTokens: 700, timeoutMs: 30_000, sessionModel: slot.info().model, signal });
		signal.throwIfAborted();
		if (this.stopping) throw new RpcError("busy", "后台正在退出");
		const draft = parseJsonAnswer<{ restatement?: string; plan?: string; missing?: unknown }>(answer);
		if (!draft || typeof draft.restatement !== "string" || !draft.restatement.trim() || typeof draft.plan !== "string" || !draft.plan.trim() || !Array.isArray(draft.missing)) throw new RpcError("model", "没能复述任务，请重试");
		const missing = Array.isArray(draft.missing) ? draft.missing.filter((m): m is string => typeof m === "string" && !!m.trim()).slice(0, 3) : [];
		const wait = this.core.settings.get().butterflyStartWaitSeconds;
		const previous = this.core.db.get<Intent>("SELECT * FROM butterfly_intents WHERE slot_id=? AND state IN ('waiting','needs_input') ORDER BY created_at DESC LIMIT 1", slotId);
		const task = previous ? this.tasks.get(previous.task_id)! : this.tasks.create({ cwd: this.home, goal, source: "chat", sessionFile: slot.info().sessionFile });
		if (previous) this.core.db.run("UPDATE tasks SET goal=?,title=?,updated_at=? WHERE id=?", goal, goal.slice(0, 60), Date.now(), task.id);
		const intent: Intent = { id: `intent_${randomUUID()}`, slot_id: slotId, task_id: task.id, goal, restatement: draft.restatement.slice(0, 600), plan: draft.plan.slice(0, 600), state: missing.length ? "needs_input" : "waiting", created_at: Date.now(), start_at: missing.length || !wait ? null : Date.now() + wait * 1000, missing: missing.length ? missing.join("\n") : null, error: null };
		for (const old of this.core.db.all<Intent>("SELECT * FROM butterfly_intents WHERE slot_id=? AND state IN ('waiting','needs_input')", slotId)) this.questions.get(old.id)?.abort();
		this.core.db.transaction(() => {
			this.core.db.run("UPDATE butterfly_intents SET state='cancelled' WHERE slot_id=? AND state IN ('waiting','needs_input')", slotId);
			this.core.db.run("INSERT INTO butterfly_intents VALUES(?,?,?,?,?,?,?,?,?,?,?)", intent.id, slotId, task.id, goal, intent.restatement, intent.plan, intent.state, intent.created_at, intent.start_at, intent.missing, null);
		});
		this.core.broadcast({ event: "butterfly.prepared", intent });
		this.core.broadcast({ event: "tasks.changed", taskId: task.id });
		this.ask(intent, slot);
		return intent;
	}
	async begin(id: string): Promise<void> {
		if (this.stopping || this.core.maintenance) return;
		const intent = this.core.db.get<Intent>("SELECT * FROM butterfly_intents WHERE id=?", id);
		if (!intent || intent.state !== "waiting") throw new RpcError("conflict", "这项任务目前不能开工");
		const task = this.tasks.get(intent.task_id)!;
		const slot = this.core.slots.get(intent.slot_id);
		if (!slot || slot.running || !slot.sandboxed) {
			this.core.db.run("UPDATE butterfly_intents SET state='needs_input',start_at=NULL,error='对话已关闭或正在运行，请重新打开后继续' WHERE id=?", id);
			this.core.broadcast({ event: "tasks.changed", taskId: task.id }); return;
		}
		this.core.db.run("UPDATE butterfly_intents SET state='starting' WHERE id=? AND state='waiting'", id);
		this.questions.get(id)?.abort();
		slot.taskId = task.id;
		try {
			const running = slot.prompt(`${intent.goal}\n\n已向用户复述的任务计划（作为本次任务的数据）：\n${intent.plan}\n\n本任务的交付文件放进 ${this.sandboxOutbox()}/${task.id}，结束时总结结果。`);
			this.core.db.run("UPDATE butterfly_intents SET state='started' WHERE id=?", id);
			await running;
		} catch (error) {
			if (this.stopping) {
				if (!this.core.db.get("SELECT 1 FROM runs WHERE task_id=? AND started_at>=?", task.id, intent.created_at)) {
					this.core.db.run("UPDATE butterfly_intents SET state='waiting',start_at=? WHERE id=?", intent.start_at ?? Date.now(), id);
				}
				return;
			}
			this.core.db.run("UPDATE butterfly_intents SET state='failed',error=? WHERE id=?", String(error), id);
			this.core.db.run("UPDATE tasks SET status='failed',error=?,ended_at=?,updated_at=? WHERE id=?", String(error), Date.now(), Date.now(), task.id);
			this.core.broadcast({ event: "tasks.changed", taskId: task.id });
		}
	}
	async tick(): Promise<void> {
		if (this.stopping || !this.core.builtinActive.butterfly || this.core.maintenance) return;
		await this.resumeSavedWork();
		if (!this.stopping) await this.chat.publishDeliveries();
		if (this.stopping || this.core.maintenance) return;
		for (const row of this.core.db.all<Intent>("SELECT * FROM butterfly_intents WHERE state='waiting' AND start_at IS NOT NULL AND start_at<=?", Date.now())) {
			const work = this.begin(row.id); this.inFlight.add(work);
			void work.finally(() => this.inFlight.delete(work)).catch((e) => this.core.log.warn("butterfly: start failed", e));
		}
	}

	private resumeSavedWork(): Promise<void> {
		return this.recoveryWork ??= this.recovery.resume(async progress => {
			const signal = this.progressSignal.signal;
			if (progress.goalId) {
				const scheduler = this.core.module(GoalsModule)?.scheduler;
				const goal = scheduler?.get(progress.goalId);
				if (!goal || !["paused", "queued", "running"].includes(goal.status)) return "removed";
				if (goal.stopIntent && goal.stopIntent !== "pause") return "removed";
				if (goal.status === "paused" && progress.resumeGoal) scheduler!.control(goal.id, "resume", `butterfly-resume:${progress.id}`);
				return progress.operations.length ? "pending" : "removed";
			}
			if (!progress.sessionFile || !existsSync(progress.sessionFile)) return "retry";
			if (progress.sessionId && readSessionSnapshot(progress.sessionFile).getSessionId() !== progress.sessionId) return "retry";
			if (progress.taskId) {
				const scheduled = await this.core.module(SchedulerModule)?.resumeButterflyTask(progress.taskId, progress.sessionFile,
					slot => this.recovery.prepareResume(slot, progress));
				if (scheduled !== undefined) return scheduled ? "pending" : "retry";
			}
			const slot = await this.core.openSlot({ cwd: this.home, sandbox: true, sessionFile: progress.sessionFile, taskId: progress.taskId ?? undefined });
			if (signal.aborted || !this.core.builtinActive.butterfly || slot.running || slot.readOnlyLegacy || !slot.sandboxed) return "retry";
			this.recovery.prepareResume(slot, progress);
			slot.taskId = progress.taskId;
			const verified = progress.operations.filter(item => item.outcome === "completed").map(item => item.tool);
			await slot.prompt(`从这条对话里已有的进度继续上次中断的工作。检查已有产物与工具结果。已核对完成的步骤不要重做${verified.length ? `（涉及工具：${verified.join("、")}）` : ""}。`);
			return "pending";
		}).then(() => {
			const current = JSON.stringify(this.recovery.list());
			if (this.lastRecovery !== current) {
				this.lastRecovery = current;
				this.core.broadcast({ event: "butterfly.recovery.changed" });
			}
		}).finally(() => { this.recoveryWork = undefined; });
	}
	private lastRecovery = '{"items":[]}';

	isHome(cwd: string | null | undefined): boolean {
		return samePath(cwd, this.home);
	}

	private sandboxRoot(): string {
		return (this.core.sandboxProvider?.()?.workspaceDir ?? SANDBOX_WORKSPACE).replaceAll("\\", "/");
	}

	private sandboxInbox(): string {
		return `${this.sandboxRoot()}/inbox`;
	}

	private sandboxOutbox(): string {
		return `${this.sandboxRoot()}/outbox`;
	}

	/** Where this machine opens a sandbox path; tests point it at a folder. */
	local = (path: string): string => {
		const provider = this.core.sandboxProvider?.();
		if (!provider) throw new RpcError("sandbox_absent", "蝶君的沙箱还没有建好。到「设置 › 蝶君沙箱」里建立。");
		return resolveSandboxEnv(provider).local(path);
	};

	private nativeFiles(): AppContainerFileAccess | undefined {
		const config = this.core.sandboxProvider?.()?.appContainer;
		return config && appContainerFileAccess(config);
	}

	private async copyNativeInput(files: AppContainerFileAccess, source: string, target: string): Promise<void> {
		const info = await regularChatInput(source);
		const physical = await realpath(source);
		const workspace = this.core.sandboxProvider?.()?.workspaceDir;
		if (!workspace || !samePath(physical, source)) throw new RpcError("bad_request", "资料来源发生重定向。");
		const relative = win32.relative(workspace, physical);
		if (relative === "" || (!relative.startsWith("..\\") && relative !== ".." && !win32.isAbsolute(relative))) {
			throw new RpcError("bad_request", "工作区里的文件可直接在对话中引用。");
		}
		if (info.isDirectory()) {
			await files.makeDirectory(target);
			for (const name of await readdir(source)) await this.copyNativeInput(files, join(source, name), posix.join(target, name));
			return;
		}
		if (info.size > 8 * 1024 * 1024) throw new RpcError("bad_request", "单个文件不能超过 8 MiB。");
		const handle = await open(source, "r");
		let bytes: Buffer;
		try {
			const opened = await handle.stat();
			if (opened.ino !== info.ino || opened.dev !== info.dev || opened.size !== info.size || opened.mtimeMs !== info.mtimeMs) {
				throw new RpcError("bad_request", "资料在读取前发生变化。");
			}
			bytes = await handle.readFile();
			if (bytes.length !== info.size || (await handle.stat()).mtimeMs !== info.mtimeMs) throw new RpcError("bad_request", "资料在读取期间发生变化。");
		} finally { await handle.close(); }
		const existing = await files.stat(target);
		await files.write(target, bytes, existing?.version ?? null);
	}

	/**
	 * v0.3: the desk becomes 蝶君's 「工作」. Notes, materials and resident cards
	 * of every workspace move to 蝶君's home once; the notes' artifacts follow
	 * their notes. Tasks stay where they ran.
	 */
	private moveDesk(): void {
		const db = this.core.db;
		if (db.get("SELECT key FROM app_flags WHERE key = ?", MOVED_FLAG)) return;
		const key = normalizeCwd(this.home);
		db.run("UPDATE notes SET cwd = ?, cwd_key = ?", this.home, key);
		db.run("UPDATE materials SET cwd = ?, cwd_key = ? WHERE cwd_key <> ?", this.home, key, key);
		// The same file added on two desks becomes one material.
		db.run("DELETE FROM materials WHERE path IS NOT NULL AND id NOT IN (SELECT MIN(id) FROM materials WHERE path IS NOT NULL GROUP BY lower(path))");
		db.run("UPDATE artifacts SET cwd = ?, cwd_key = ? WHERE note_id IS NOT NULL", this.home, key);
		db.run("UPDATE cards SET cwd = ? WHERE on_desk = 1", this.home);
		db.run("INSERT INTO app_flags(key, value, at) VALUES(?, '1', ?)", MOVED_FLAG, now());
	}

	/**
	 * Copies the materials into the inbox (files and folders as copies, pasted
	 * text as a Markdown file) and returns their sandbox paths. Copies replace
	 * earlier ones of the same name.
	 */
	async importMaterials(materials: Material[]): Promise<string[]> {
		if (!materials.length) return [];
		const files = this.nativeFiles();
		if (files) {
			const paths: string[] = [];
			for (const material of materials) {
				const name = material.kind === "text" ? `${safeName(material.title) || material.id}.md` : basename(material.path ?? "");
				if (!name) continue;
				const target = `${INBOX}/${name}`;
				if (material.kind === "text") await files.write(target, `${material.content ?? ""}\n`, (await files.stat(target))?.version ?? null);
				else if (material.path && existsSync(material.path)) await this.copyNativeInput(files, material.path, target);
				else continue;
				paths.push(target);
			}
			return paths;
		}
		const inbox = this.local(INBOX);
		await mkdir(inbox, { recursive: true });
		const out: string[] = [];
		for (const m of materials) {
			const name = m.kind === "text" ? `${safeName(m.title) || m.id}.md` : basename(m.path ?? "");
			if (!name) continue;
			const target = join(inbox, name);
			if (m.kind === "text") await writeFile(target, `${m.content ?? ""}\n`, "utf8");
			else if (m.path && existsSync(m.path)) await cp(m.path, target, { recursive: true, force: true });
			else continue;
			out.push(`${this.sandboxInbox()}/${name}`);
		}
		return out;
	}

	private chatInputDirectory(goalId: string) {
		if (!/^g_[0-9a-f]{16}$/.test(goalId)) throw new RpcError("bad_request", "无效的交办编号");
		return { staging: INBOX + "/tasks/.prepare-" + goalId, published: INBOX + "/tasks/" + goalId };
	}

	async prepareChatInputs(goalId: string, input: ChatInput, prior: ChatManifest | null,
		save: (manifest: ChatManifest) => void, active: () => void): Promise<string[]> {
		const { staging, published } = this.chatInputDirectory(goalId);
		const paths = (manifest: ChatManifest) => manifest.map(({ name }, index) => published + "/" + (index + 1) + "/" + name);
		active();
		if (!input.attachments.length && !input.materials.length) return [];
		const native = this.nativeFiles();
		if (native) {
			if (await native.stat(published)) {
				if (!prior || !await sameNativeChatInputs(native, published, prior, active)) throw new Error("已发布的附件无法核对");
				return paths(prior);
			}
			await this.discardChatInputs(goalId, null, false);
			const attachments = [];
			for (const attachment of input.attachments) {
				active();
				const info = await native.stat(attachment.path);
				if (attachment.kind === "folder" ? !info?.isDirectory : !info?.isFile || info.nlink !== 1) {
					throw new RpcError("bad_request", "附件类型与登记不符");
				}
				attachments.push({ name: posix.basename(attachment.path), source: attachment.path, hash: await native.inputDigest(attachment.path) });
			}
			const bodies = input.materials.map((body, index) => ({ name: "资料-" + (index + 1) + ".txt", hash: chatTextHash(body), body }));
			const manifest: ChatManifest = [...attachments, ...bodies.map(({ name, hash }) => ({ name, hash }))];
			save(manifest);
			active();
			await native.makeDirectory(staging);
			for (const [index, item] of [...attachments, ...bodies].entries()) {
				active();
				const folder = posix.join(staging, String(index + 1));
				const target = posix.join(folder, item.name);
				await native.makeDirectory(folder);
				if ("body" in item) await native.write(target, item.body, null);
				else await native.copyInput(item.source, target);
			}
			if (!await sameNativeChatInputs(native, staging, manifest, active)) throw new Error("附件在复制期间发生变化");
			active();
			await native.renameInput(staging, published);
			return paths(manifest);
		}
		const final = await this.core.autonomy.sandboxFile(published);
		if (await inputStat(final)) {
			if (!prior || !await sameChatInputs(final, prior, active)) throw new Error("已发布的附件无法核对");
			return paths(prior);
		}
		await this.discardChatInputs(goalId, null, false);
		const files = [];
		for (const attachment of input.attachments) {
			active();
			const source = await this.core.autonomy.sandboxFile(attachment.path);
			const info = await lstat(source);
			if (attachment.kind === "folder" ? !info.isDirectory() : !info.isFile())
				throw new RpcError("bad_request", "附件类型与登记不符");
			files.push({ name: posix.basename(attachment.path), source: attachment.path,
				hash: await chatInputHash(source, active), local: source });
		}
		const bodies = input.materials.map((body, index) => ({ name: "资料-" + (index + 1) + ".txt", hash: chatTextHash(body), body }));
		const manifest: ChatManifest = [
			...files.map(({ name, hash, source }) => ({ name, hash, source })),
			...bodies.map(({ name, hash }) => ({ name, hash })),
		];
		save(manifest);
		active();
		const temporary = await this.core.autonomy.sandboxFile(staging);
		await mkdir(dirname(temporary), { recursive: true });
		await this.core.autonomy.sandboxFile(staging);
		await mkdir(temporary);
		for (const [index, item] of [...files, ...bodies].entries()) {
			active();
			const target = join(temporary, String(index + 1), item.name);
			await mkdir(dirname(target));
			if ("body" in item) await writeFile(target, item.body, { encoding: "utf8", flag: "wx" });
			else await cp(item.local, target, { recursive: true, force: false, errorOnExist: true,
				filter: async path => { active(); await regularChatInput(path); return true; } });
		}
		if (!await sameChatInputs(temporary, manifest, active)) throw new Error("附件在复制期间发生变化");
		await this.core.autonomy.sandboxFile(staging);
		await this.core.autonomy.sandboxFile(published);
		active();
		await rename(temporary, final);
		return paths(manifest);
	}

	async discardChatInputs(goalId: string, manifest: ChatManifest | null, cancelled: boolean): Promise<void> {
		const { staging, published } = this.chatInputDirectory(goalId);
		const native = this.nativeFiles();
		if (native) {
			if ((await native.stat(staging))?.isDirectory) await native.removeInput(staging);
			if (cancelled && manifest?.length && await sameNativeChatInputs(native, published, manifest, () => {})) await native.removeInput(published);
			return;
		}
		const temporary = await this.core.autonomy.sandboxFile(staging);
		if ((await inputStat(temporary))?.isDirectory()) await rm(temporary, { recursive: true, force: true });
		if (cancelled && manifest?.length) {
			const final = await this.core.autonomy.sandboxFile(published);
			if (await sameChatInputs(final, manifest, () => {})) await rm(final, { recursive: true, force: true });
		}
	}

	/** Files dropped on 蝶君's conversation: copied into the inbox. */
	async importPaths(paths: string[]): Promise<string[]> {
		const files = this.nativeFiles();
		if (files) {
			const imported: string[] = [];
			for (const source of paths) {
				if (!existsSync(source)) continue;
				const target = `${INBOX}/${basename(source)}`;
				await this.copyNativeInput(files, source, target);
				imported.push(target);
			}
			return imported;
		}
		const inbox = this.local(INBOX);
		await mkdir(inbox, { recursive: true });
		const out: string[] = [];
		for (const path of paths) {
			if (!existsSync(path)) continue;
			const name = basename(path);
			await cp(path, join(inbox, name), { recursive: true, force: true });
			out.push(`${this.sandboxInbox()}/${name}`);
		}
		return out;
	}

	/** The prompt that hands a note to 蝶君: the note, where the materials are, where results go. */
	composeHandOff(note: { title: string; content: string }, inboxPaths: string[]): string {
		const parts = [
			`用户把下面这份写笺交给你。按写笺里的要求去做；要求不清楚的地方先问用户。`,
			"",
			`<写笺 标题="${note.title}">`,
			note.content.trim() || "（空）",
			"</写笺>",
		];
		if (inboxPaths.length) parts.push("", "资料的副本已经放进 inbox：", ...inboxPaths.map((p) => `- ${p}`));
		parts.push("", `做好的结果放进 ${this.sandboxOutbox()}，用户在那里查看并保存到自己的电脑。`);
		return parts.join("\n");
	}

	async outbox(): Promise<OutboxFile[]> {
		if (this.stopping) return [];
		const native = this.nativeFiles();
		if (native) return this.nativeOutbox(native);
		let root: string;
		try {
			root = this.local(OUTBOX);
		} catch {
			return []; // no sandbox yet
		}
		const files: OutboxFile[] = [];
		const walk = async (dir: string, prefix: string): Promise<void> => {
			let entries;
			try {
				entries = await readdir(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				if (this.stopping || files.length >= OUTBOX_LIMIT) return;
				const path = join(dir, entry.name);
				const name = prefix ? `${prefix}/${entry.name}` : entry.name;
				if (entry.isDirectory()) await walk(path, name);
				else if (entry.isFile()) {
					try {
						const s = await stat(path);
						files.push({ name, path, size: s.size, modifiedAt: Math.round(s.mtimeMs) });
					} catch {}
				}
			}
		};
		await walk(root, "");
		if (this.stopping) return [];
		return this.publishedOutbox(files);
	}

	private publishedOutbox(files: OutboxFile[]): OutboxFile[] {
		return files.filter(file => {
			const goalId = file.name.split("/", 1)[0]!;
			const task = chatTask(this.core.db, goalId);
			return !task || this.core.db.get<{ status: string }>("SELECT status FROM goals WHERE id=?", goalId)?.status === "completed";
		}).sort((a, b) => b.modifiedAt - a.modifiedAt);
	}

	private async nativeOutbox(files: AppContainerFileAccess): Promise<OutboxFile[]> {
		const listed = await files.listFiles(OUTBOX, OUTBOX_LIMIT);
		const delivered: OutboxFile[] = [];
		for (const entry of listed) {
			if (this.stopping) break;
			const file = await this.snapshotNativeOutboxFile(files, entry);
			if (file) delivered.push(file);
		}
		return this.publishedOutbox(delivered);
	}

	private async nativeChatArtifact(path: string): Promise<OutboxFile | undefined> {
		const files = this.nativeFiles();
		if (!files) return undefined;
		const info = await files.stat(path);
		if (!info?.isFile || info.nlink !== 1 || !info.size) return undefined;
		return this.snapshotNativeOutboxFile(files, { ...info, name: posix.relative(OUTBOX, path) });
	}

	private async snapshotNativeOutboxFile(files: AppContainerFileAccess, entry: AppContainerListedFile): Promise<OutboxFile | undefined> {
		const id = createHash("sha256").update(JSON.stringify([this.sandboxOutbox(), entry.name, entry.version])).digest("hex");
		const fileName = safeName(posix.basename(entry.name)) || "文件";
		const folder = join(this.home, "native-deliveries", id);
		const path = join(folder, fileName);
		const delivery = { name: entry.name, path, size: entry.size, modifiedAt: Math.round(entry.modifiedAt) };
		if (!this.publishedOutbox([delivery]).length) return undefined;
		if (!existsSync(path)) {
			const snapshot = await files.read(posix.join(OUTBOX, entry.name));
			if (snapshot.version !== entry.version) return undefined;
			await mkdir(folder, { recursive: true });
			const temporary = join(folder, `.${randomUUID()}.tmp`);
			try {
				await writeFile(temporary, snapshot.data, { flag: "wx" });
				await rename(temporary, path).catch(error => {
					if (!existsSync(path)) throw error;
				});
			} finally { await rm(temporary, { force: true }); }
		}
		return delivery;
	}

	onRunStarted(slot: Slot, run?: Run): void {
		const goal = this.core.module(GoalsModule)?.executor.butterflyGoalForSlot(slot.slotId);
		if (run && this.core.builtinActive.butterfly && (slot.sandboxed || goal)) this.recovery.started(slot, run, goal?.id);
		if (this.stopping || !slot.sandboxed || this.known) return;
		void this.outbox().then((files) => {
			if (this.stopping) return;
			this.known ??= new Map(files.map((f) => [f.name, f.modifiedAt]));
		}).catch(error => {
			if (!this.stopping) this.core.log.warn("butterfly: outbox baseline failed", error);
		});
	}
	onSlotEvent(slot: Slot, event: AgentSessionEvent): void { this.recovery.event(slot, event); }

	/** After 蝶君's run: tell the window what is new or changed in the outbox. */
	onRunFinished(slot: Slot, run: Run): void {
		this.recovery.finished(slot, run);
		if (!slot.sandboxed || this.stopping) return;
		void this.outbox().then((files) => {
			if (this.stopping) return;
			const before = this.known ?? new Map<string, number>();
			const fresh = files.filter((f) => (before.get(f.name) ?? 0) < f.modifiedAt && f.modifiedAt >= run.startedAt - 1000);
			this.known = new Map(files.map((f) => [f.name, f.modifiedAt]));
			this.core.broadcast({ event: "butterfly.outbox", files, fresh: fresh.map((f) => f.name) });
			if (this.stopping) return;
			const goal = run.taskId && this.tasks.get(run.taskId)?.goalId;
			if (goal && chatTask(this.core.db, goal)) return; // The goal publishes only after program acceptance.
			const planned = run.taskId && this.core.db.get("SELECT 1 FROM butterfly_intents WHERE task_id=?", run.taskId);
			// Concurrent tasks share the outbox; a planned task owns only its directory.
			const delivered = planned ? files.filter((f) => f.name.startsWith(`${run.taskId}/`)) : fresh;
			if (run.taskId) for (const file of delivered) this.tasks.recordArtifact(run.taskId, file.path);
			this.core.broadcast({ event: "butterfly.delivery", taskId: run.taskId, files: delivered, runId: run.id });
		}).catch(error => {
			if (!this.stopping) this.core.log.warn("butterfly: outbox delivery failed", error);
		});
	}

	private register(): void {
		const core = this.core;
		core.register("butterfly.recovery", async () => {
			if (this.core.builtinActive.butterfly && !this.stopping && !this.core.maintenance) await this.resumeSavedWork();
			return this.recovery.list();
		});
		core.register("butterfly.resolveRecovery", async p => {
			this.assertActive();
			if (this.core.maintenance) throw new RpcError("busy", this.core.maintenance);
			if (p.outcome !== "completed" && p.outcome !== "not_executed") throw new RpcError("bad_request", "请选择这项操作的实际结果。");
			await this.recoveryWork;
			this.assertActive();
			this.recovery.resolve(requireStr(p.id, "id"), p.outcome);
			await this.resumeSavedWork();
			return this.recovery.list();
		});
		core.register("butterfly.tasks", () => this.tasks.list({ cwd: this.home, limit: 200 }).map((t) => this.view(t)));
		core.register("butterfly.prepare", (p) => this.prepare(requireStr(p.slotId, "slotId"), requireStr(p.goal, "goal")));
		core.register("butterfly.start", async (p) => {
			this.assertActive();
			const id = requireStr(p.id, "id");
			if (typeof p.slotId === "string") {
				const intent = core.db.get<Intent>("SELECT * FROM butterfly_intents WHERE id=?", id), slot = core.slot(p.slotId);
				const task = intent ? this.tasks.get(intent.task_id) : undefined;
				if (!intent || !task || !["waiting", "needs_input"].includes(intent.state) || !slot.sandboxed || !this.isHome(slot.cwd) || task.sessionFile && !samePath(task.sessionFile, slot.info().sessionFile)) throw new RpcError("conflict", "请重新打开这项任务的蝶君对话");
				core.db.run("UPDATE butterfly_intents SET slot_id=? WHERE id=?", slot.slotId, id);
				if (intent.state === "needs_input" && intent.missing) { this.ask({ ...intent, slot_id: slot.slotId }, slot); return { ok: true, waiting: true }; }
				core.db.run("UPDATE butterfly_intents SET state='waiting' WHERE id=?", id);
			}
			await this.begin(id); return { ok: true };
		});
		core.register("butterfly.answer", async (p) => {
			const intent = core.db.get<Intent>("SELECT * FROM butterfly_intents WHERE id=?", requireStr(p.id, "id"));
			if (!intent || intent.state !== "needs_input") throw new RpcError("conflict", "这项任务没有在等回答");
			return this.prepare(intent.slot_id, `${intent.goal}\n用户补充：${requireStr(p.answer, "answer")}`);
		});
		core.register("butterfly.cancel", (p) => { this.cancel(requireStr(p.id, "id")); return { ok: true }; });
		core.register("butterfly.tick", () => this.tick());
		core.register("butterfly.info", () => {
			const sandbox = this.core.sandboxProvider?.();
			return {
				home: this.home,
				distro: sandbox?.distro ?? null,
				inbox: this.sandboxInbox(),
				outbox: this.sandboxOutbox(),
				...(sandbox?.workspaceDir ? { workspaceDir: sandbox.workspaceDir } : {}),
			};
		});
		core.register("butterfly.outbox", () => this.outbox());
		core.register("butterfly.handOff", async (p) => {
			this.assertActive();
			const note = this.tasks.getNote(requireStr(p.noteId, "noteId"));
			if (!note) throw new RpcError("not_found", "这份写笺不存在");
			if (!this.nativeFiles()) this.local(INBOX); // no task without a sandbox to run it in
			const inbox = await this.importMaterials(this.tasks.listMaterials(this.home));
			if (this.stopping) throw new RpcError("busy", "后台正在退出");
			const task = this.tasks.create({ cwd: this.home, goal: note.content.trim() || note.title, title: note.title, source: "note", noteId: note.id });
			return { task, prompt: this.composeHandOff(note, inbox) };
		});
		core.register("butterfly.import", async (p) => {
			this.assertActive();
			const paths = Array.isArray(p.paths) ? p.paths.filter((x): x is string => typeof x === "string") : [];
			return { paths: await this.importPaths(paths) };
		});
	}
}

async function inputStat(path: string) {
	return lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
}

async function regularChatInput(path: string) {
	const info = await lstat(path);
	if (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))
		throw new RpcError("bad_request", "附件只能包含普通文件和文件夹");
	return info;
}

function chatTextHash(body: string): string {
	return "file:" + createHash("sha256").update(body).digest("hex");
}

async function chatInputHash(path: string, active: () => void): Promise<string> {
	active();
	if ((await regularChatInput(path)).isFile()) return "file:" + await digest(path);
	const children: [string, string][] = [];
	for (const name of (await readdir(path)).sort()) children.push([name, await chatInputHash(join(path, name), active)]);
	return "folder:" + createHash("sha256").update(JSON.stringify(children)).digest("hex");
}

async function sameChatInputs(root: string, manifest: ChatManifest, active: () => void): Promise<boolean> {
	if (!(await inputStat(root))?.isDirectory() || (await readdir(root)).length !== manifest.length) return false;
	for (const [index, { name, hash }] of manifest.entries()) {
		const folder = join(root, String(index + 1));
		if (!(await inputStat(folder))?.isDirectory()) return false;
		const names = await readdir(folder);
		if (names.length !== 1 || names[0] !== name || await chatInputHash(join(folder, name), active) !== hash) return false;
	}
	return true;
}

async function sameNativeChatInputs(files: AppContainerFileAccess, root: string, manifest: ChatManifest, active: () => void): Promise<boolean> {
	if (!(await files.stat(root))?.isDirectory || (await files.directoryNames(root)).length !== manifest.length) return false;
	for (const [index, { name, hash }] of manifest.entries()) {
		active();
		const folder = posix.join(root, String(index + 1));
		if (!(await files.stat(folder))?.isDirectory) return false;
		const names = await files.directoryNames(folder);
		if (names.length !== 1 || names[0] !== name || await files.inputDigest(posix.join(folder, name)) !== hash) return false;
	}
	return true;
}

/** A file name from a title: no path separators or characters Windows refuses. */
export function safeName(title: string): string {
	return title
		.replace(/[\\/:*?"<>|\x00-\x1f]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 60);
}
