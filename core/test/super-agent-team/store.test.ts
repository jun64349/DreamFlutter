import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { TeamStore } from "../../src/dsh/plugins/packages/super-agent-team/store.ts";
import { routerHistory } from "../../src/dsh/plugins/packages/super-agent-team/service-history.ts";

const worker = { model: "fixture/worker", workspace: "fixture-workspace" };

test("a smaller Router window limits history excerpts and keeps the original messages available", t => {
	const { store } = inMemory(t);
	for (let i = 0; i < 30; i++) {
		store.recordMessage({ id: "past-" + i, role: i % 2 === 0 ? "user" : "router", text: "科研材料".repeat(500) + i });
	}
	const question = store.recordMessage({ id: "current", role: "user", text: "科研材料找到了吗？" })!;
	const unrestricted = routerHistory(store, question);
	const bounded = routerHistory(store, question, 16_384);
	assert.ok(Buffer.byteLength(JSON.stringify(unrestricted)) > 16_384);
	assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 4096);
	assert.equal(bounded.recent.at(-1)?.messageId, "past-29");
	assert.equal(store.getMessage("past-0")?.text, "科研材料".repeat(500) + "0");
});

function inMemory(t: { after(fn: () => void): void }) {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	let time = 100;
	return { db, store: new TeamStore(db, () => time), advance: (ms: number) => { time += ms; } };
}

test("router references can only be appended when a streaming answer completes", t => {
	const { store } = inMemory(t);
	const user = store.recordMessage({ role: "user", text: "Read the current progress" })!;
	const task = store.createTask({ title: "Read notes", instructions: "Review the notes" });
	const lease = store.startAttempt(task.id, worker);
	const evidence = store.recordMessage({ role: "worker", lease, text: "One page left" })!;
	const initial = { id: "answer", role: "router" as const, text: "One page left", sourceMessageIds: [user.id] };
	const streaming = store.recordMessage({ ...initial, state: "streaming" })!;
	const citations = [user.id, evidence.id];
	assert.throws(() => store.recordMessage({ ...initial, state: "streaming", sourceMessageIds: citations }), { code: "conflict" });
	assert.throws(() => store.recordMessage({ ...initial, state: "failed", sourceMessageIds: citations }), { code: "conflict" });
	assert.throws(() => store.recordMessage({ ...initial, sourceMessageIds: [evidence.id] }), { code: "conflict" });
	const done = store.recordMessage({ ...initial, state: "completed", sourceMessageIds: citations })!;
	assert.equal(done.createdSeq, streaming.createdSeq);
	assert.deepEqual(done.sourceMessageIds, citations);
	assert.throws(() => store.recordMessage(initial), { code: "conflict" });
	assert.throws(() => store.recordMessage({ ...initial, text: "Rewritten", sourceMessageIds: citations }), { code: "conflict" });
	const failed = { ...initial, id: "failed", state: "failed" as const };
	store.recordMessage(failed);
	assert.throws(() => store.recordMessage({ ...failed, state: "completed", sourceMessageIds: citations }), { code: "conflict" });
});

test("companion state and events commit together, observer can read and reenter, and commands deduplicate", (t) => {
	const { db, store } = inMemory(t);
	const notified: number[] = [];
	let replayed = false;
	store.onEvent = (event) => {
		notified.push(event.seq);
		if (event.type === "task.created") {
			assert.equal(store.getTask(event.taskId!)?.title, "Compare documents");
			if (!replayed) {
				replayed = true;
				store.notifySourcesChanged("notes_attachment");
			}
		}
	};
	const args = { id: "compare", commandId: "request-1", title: "Compare documents", instructions: "Compare two local reports" };
	const original = store.createTask(args);
	const cursor = store.cursor();
	assert.deepEqual(notified, [1, 2, 3]);
	assert.deepEqual(store.events(0, 1).map((event) => event.type), ["edge.added"]);
	assert.deepEqual(store.events(1, 1).map((event) => event.type), ["task.created"]);
	assert.deepEqual(store.events(2, 1).map((event) => event.type), ["source.changed"]);
	store.notifySourcesChanged("notes_attachment");
	assert.equal(store.cursor(), cursor);
	assert.deepEqual(store.createTask({ ...args }), original);
	assert.throws(() => store.createTask({ ...args, title: "Different title" }), { code: "conflict" });

	// Event insert failure must also roll back the preceding task, edges and command receipt.
	db.exec(`CREATE TRIGGER reject_event BEFORE INSERT ON super_agent_team_events
		BEGIN SELECT RAISE(ABORT, 'test event failure'); END`);
	const blocked = { ...args, id: "rolled-back", commandId: "request-2", dependencies: [original.id] };
	assert.throws(() => store.createTask(blocked), /test event failure/);
	assert.equal(store.getTask(blocked.id), undefined);
	assert.equal(store.cursor(), cursor);
	assert.deepEqual(store.snapshot().edges.map((edge) => edge.to), ["compare"]);
	db.exec("DROP TRIGGER reject_event");
	assert.equal(store.createTask(blocked).id, blocked.id);
	assert.deepEqual(store.events(cursor, 3).map((event) => event.seq), [cursor + 1, cursor + 2, cursor + 3]);
});

test("pause acknowledges stopped execution, then generations fence old replies", (t) => {
	const { store } = inMemory(t);
	const task = store.createTask({ title: "Read notes", instructions: "Summarize local notes" });
	const first = store.startAttempt(task.id, worker);
	assert.equal(store.controlTask(task.id, { action: "pause", commandId: "pause-1" }).status, "pausing");
	assert.throws(() => store.controlTask(task.id, { action: "resume" }), { code: "conflict" });
	assert.throws(() => store.recordIntent(first, { kind: "artifact" }), { code: "conflict" });
	assert.equal(store.finishAttempt(first, { status: "paused", summary: "Read page 1" })?.status, "paused");
	assert.equal(store.getTask(task.id)?.status, "paused");
	assert.equal(store.controlTask(task.id, { action: "pause", commandId: "pause-1" }).status, "pausing");
	assert.equal(store.controlTask(task.id, { action: "resume" }).status, "queued");
	const second = store.startAttempt(task.id, worker);
	assert.notEqual(second.attemptId, first.attemptId);
	assert.ok(second.generation > first.generation);
	assert.equal(store.recordActivity(first, { text: "Delayed output" }), null);
	assert.equal(store.finishAttempt(first, { status: "completed" }), null);
	assert.equal(store.recordMessage({ role: "worker", text: "Delayed output", lease: first }), null);
	assert.throws(() => store.recordIntent(first, { kind: "artifact" }), { code: "stale" });
	store.controlTask(task.id, { action: "cancel" });
	assert.equal(store.finishAttempt(second, { status: "completed" }), null);
	assert.equal(store.getTask(task.id)?.status, "cancelled");
	assert.deepEqual(store.attemptsForTask(task.id).map((item) => item.status).sort(), ["cancelled", "paused"]);
});

test("real database reopen reconciles an existing file operation without replaying it", (t) => {
	const root = mkdtempSync(join(tmpdir(), "df-team-store-"));
	const before = TeamStore.open(root);
	t.after(() => { before.close(); rmSync(root, { recursive: true, force: true }); });
	const request = { id: "user-1", replyId: "router-1", commandId: "send-1", text: "Summarize my notes", turnId: "turn-1", sourceIds: ["source-note"] };
	const turn = before.acceptRouterTurn(request);
	assert.equal(turn.reply.state, "streaming");
	before.recordMessage({ id: "router-1", role: "router", text: "I will assign", turnId: "turn-1", state: "streaming", sourceMessageIds: ["user-1"] });
	const task = before.createTask({ title: "Summarize", instructions: "Summarize notes", outputName: "notes.txt", sourceMessageId: "user-1", sourceIds: ["source-note"] });
	const attempt = before.startAttempt(task.id, worker);
	before.recordMessage({ id: "worker-1", role: "worker", lease: attempt, text: "Read page", state: "streaming" });
	const content = "A durable deliverable produced just before the interruption.";
	const digest = createHash("sha256").update(content).digest("hex");
	const metadata = { id: "notes-file-1", name: "notes.txt", path: "deliverables/notes.txt", digest };
	const operation = before.recordIntent(attempt, { key: "write-notes", kind: "artifact", target: metadata.path });
	mkdirSync(join(root, "deliverables"));
	writeFileSync(join(root, metadata.path), content, { flag: "wx" });
	const secondOperation = before.recordIntent(attempt, { key: "optional-summary", kind: "artifact", target: "optional.txt" });
	const oldCursor = before.cursor();
	before.close();

	const after = TeamStore.open(root);
	try {
		assert.equal(after.getOperation(operation.id)?.status, "pending");
		assert.deepEqual(after.recover().map((item) => item.status), ["needs_recovery"]);
		assert.equal(after.getMessage("router-1")?.state, "interrupted");
		assert.equal(after.getMessage("worker-1")?.state, "interrupted");
		assert.equal(after.getAttempt(attempt.id)?.status, "interrupted");
		assert.equal(after.getOperation(operation.id)?.status, "unknown");
		assert.equal(after.getOperation(secondOperation.id)?.status, "unknown");
		assert.equal(after.recordReceipt(attempt, operation.id, { status: "applied" }), null);
		assert.throws(() => after.controlTask(task.id, { action: "resume" }), { code: "conflict" });
		assert.deepEqual(after.acceptRouterTurn(request), turn);
		assert.deepEqual(after.getTask(task.id)?.sourceIds, ["source-note"]);
		assert.equal(after.getTask(task.id)?.outputName, "notes.txt");
		assert.deepEqual(after.getMessage("router-1")?.sourceMessageIds, ["user-1"]);

		assert.throws(() => after.reconcileArtifact(operation.id, { ...metadata, path: "different.txt" }), { code: "scope" });
		assert.equal(after.getArtifact(metadata.id), undefined);
		const artifact = after.reconcileArtifact(operation.id, metadata);
		assert.equal(after.getOperation(operation.id)?.status, "applied");
		assert.equal(after.getTask(task.id)?.status, "needs_recovery");
		assert.deepEqual(after.reconcileArtifact(operation.id, metadata), artifact);
		after.reconcileOperation(secondOperation.id, { status: "not_applied", evidence: "Confirmed absent" });
		assert.equal(after.getTask(task.id)?.status, "queued");
		const retry = after.startAttempt(task.id, worker);
		assert.throws(() => after.recordIntent(retry, { key: "write-notes", kind: "artifact", target: metadata.path }), { code: "conflict" });
		assert.equal(readFileSync(join(root, metadata.path), "utf8"), content);
		assert.equal(after.recordIntent(retry, { key: "optional-summary", kind: "artifact", target: "optional.txt" }).status, "pending");
		assert.ok(after.events(oldCursor).length > 0);
		const historyBefore = after.cursor();
		after.recordMessage({ role: "user", text: "Send the summary" });
		const mostRecent = after.messageHistory({ limit: 2 });
		assert.ok(mostRecent[0].createdSeq > historyBefore);
		assert.deepEqual(after.messageHistory({ before: mostRecent[1].createdSeq }).map((msg) => msg.id), ["router-1", "user-1"]);
	} finally {
		after.close();
	}
});

test("a failed or cancelled dependency has a visible impact on queued descendants", (t) => {
	const { store } = inMemory(t);
	const input = { title: "Review", instructions: "Review the available notes" };
	const upstream = store.createTask(input);
	const dependent = store.createTask({ ...input, dependencies: [upstream.id] });
	const downstream = store.createTask({ ...input, dependencies: [dependent.id] });
	const attempt = store.startAttempt(upstream.id, worker);
	store.finishAttempt(attempt, { status: "failed", error: "Input was unavailable" });
	assert.equal(store.getTask(dependent.id)?.status, "failed");
	assert.equal(store.getTask(dependent.id)?.failedDependencyId, upstream.id);
	assert.equal(store.getTask(downstream.id)?.failedDependencyId, dependent.id);
	assert.throws(() => store.controlTask(dependent.id, { action: "resume" }), { code: "dependency" });
	store.controlTask(upstream.id, { action: "resume" });
	store.finishAttempt(store.startAttempt(upstream.id, worker), { status: "completed" });
	assert.equal(store.controlTask(dependent.id, { action: "resume" }).status, "queued");
	store.controlTask(dependent.id, { action: "cancel" });
	const alreadyBlocked = store.createTask({ ...input, dependencies: [dependent.id] });
	assert.equal(alreadyBlocked.status, "failed");
	assert.equal(alreadyBlocked.failedDependencyId, dependent.id);
});

test("disable waits for stop and re-enable preserves the user's explicit pause", (t) => {
	const { store } = inMemory(t);
	const active = store.createTask({ title: "Active", instructions: "Read a report" });
	const paused = store.createTask({ title: "Paused", instructions: "Summarize a report" });
	store.controlTask(paused.id, { action: "pause" });
	const queued = store.createTask({ title: "Queued", instructions: "Index a report" });
	const pinned = store.createTask({ title: "Pinned later", instructions: "Read another report" });
	const lease = store.startAttempt(active.id, worker);
	assert.deepEqual(store.setAvailable(false, "memory"), { available: false, reason: "memory" });
	assert.equal(store.getTask(active.id)?.status, "pausing");
	assert.equal(store.getTask(queued.id)?.status, "paused");
	assert.equal(store.controlTask(pinned.id, { action: "pause" }).autoResume, false);
	assert.deepEqual(store.tasksReady(), []);
	assert.throws(() => store.startAttempt(active.id, worker), { code: "unavailable" });
	assert.equal(store.finishAttempt(lease, { status: "paused" })?.status, "paused");
	assert.deepEqual(store.setAvailable(true), { available: true });
	assert.equal(store.getTask(paused.id)?.status, "paused");
	assert.equal(store.getTask(active.id)?.status, "queued");
	assert.equal(store.getTask(queued.id)?.status, "queued");
	assert.equal(store.getTask(pinned.id)?.status, "paused");
	assert.equal(store.recordActivity(lease, { text: "Late reply" }), null);
});

test("pause survives an interrupted operation and cancel fences receipts across subsequent recovery", (t) => {
	const { store } = inMemory(t);
	const task = store.createTask({ title: "Prepare summary", instructions: "Prepare a file" });
	const lease = store.startAttempt(task.id, worker);
	const operation = store.recordIntent(lease, { kind: "artifact", target: "summary.txt" });
	assert.equal(store.controlTask(task.id, { action: "pause", commandId: "manual-pause" }).status, "pausing");
	assert.equal(store.recover()[0].status, "needs_recovery");
	assert.equal(store.controlTask(task.id, { action: "pause", commandId: "manual-pause" }).status, "pausing");
	assert.equal(store.getTask(task.id)?.status, "needs_recovery");
	store.reconcileOperation(operation.id, { status: "not_applied", evidence: "File absent" });
	assert.equal(store.getTask(task.id)?.status, "paused");
	assert.equal(store.getAttempt(lease.id)?.status, "interrupted");
	assert.equal(store.finishAttempt(lease, { status: "completed" }), null);
	store.controlTask(task.id, { action: "resume" });
	const next = store.startAttempt(task.id, worker);
	const nextOp = store.recordIntent(next, { kind: "artifact", target: "summary.txt" });
	store.controlTask(task.id, { action: "cancel", commandId: "manual-cancel" });
	assert.deepEqual(store.recover(), []);
	assert.equal(store.recordReceipt(next, nextOp.id, { status: "applied" }), null);
	store.reconcileOperation(nextOp.id, { status: "applied", evidence: "File confirmed after stop" });
	assert.equal(store.getTask(task.id)?.status, "cancelled");
});

test("history search sees older originals and compares literal text regardless of case", (t) => {
	const { store } = inMemory(t);
	const old = store.recordMessage({ role: "user", text: "ÄPFEL_50% 与纸蝶编号" })!;
	for (let index = 0; index < 90; index++) store.recordMessage({ role: "user", text: `New message ${index}` });
	const newMatch = store.recordMessage({ role: "router", text: "Found the attached äpfel_50% sample" })!;
	assert.equal(store.snapshot({ messageLimit: 80 }).messages.some((message) => message.id === old.id), false);
	assert.deepEqual(store.searchMessages("äpfel_50%").map((message) => message.id), [newMatch.id, old.id]);
	assert.deepEqual(store.searchMessages("ÄPFEL_50%", 1).map((message) => message.id), [newMatch.id]);
	assert.deepEqual(store.searchMessages("%_").map((message) => message.id), []);
	assert.deepEqual(store.searchMessages("纸蝶").map((message) => message.id), [old.id]);
});

test("dependencies, scoped child attempts and artifact version edges preserve task identity", (t) => {
	const { store } = inMemory(t);
	const producer = store.createTask({ id: "source", title: "Read report", instructions: "Read the source report" });
	const consumer = store.createTask({
		title: "Compare", instructions: "Use the report excerpt", dependencies: [producer.id], limits: { maxParallel: 2 }, priority: 3,
	});
	assert.throws(() => store.startAttempt(consumer.id, worker), { code: "dependency" });
	const unrelated = store.createTask({ title: "Unrelated", instructions: "Analyze other evidence" });
	const unrelatedAttempt = store.startAttempt(unrelated.id, worker);
	const privateArtifact = store.publishArtifact(unrelatedAttempt, { name: "private.txt", path: "private.txt" });
	const source = store.startAttempt(producer.id, worker);
	const notes = store.publishArtifact(source, { name: "notes.txt", path: "first.txt" });
	assert.equal(store.recordRead(source, notes.id), true);
	const revised = store.publishArtifact(source, { name: "notes.txt", path: "second.txt", consumes: [notes.id] });
	assert.equal(revised.version, 2);
	store.finishAttempt(source, { status: "completed" });
	assert.equal(store.tasksReady()[0]?.id, consumer.id);
	assert.throws(() => store.startAttempt(consumer.id, {
		...worker, scope: { readArtifactIds: [privateArtifact.id] },
	}), { code: "scope" });
	const parent = store.startAttempt(consumer.id, { ...worker, scope: { tools: ["read"] } });
	assert.deepEqual(new Set(parent.scope?.readArtifactIds), new Set([notes.id, revised.id]));
	assert.throws(() => store.startAttempt(consumer.id, {
		...worker, parentAttemptId: parent.id, scope: { tools: ["write"] },
	}), { code: "scope" });
	const child = store.startAttempt(consumer.id, {
		...worker, parentAttemptId: parent.id, scope: { readArtifactIds: [revised.id] },
	});
	assert.equal(child.parentAttemptId, parent.id);
	assert.deepEqual(child.scope?.tools, ["read"]);
	assert.throws(() => store.startAttempt(consumer.id, { ...worker, parentAttemptId: parent.id }), { code: "budget" });
	assert.throws(() => store.finishAttempt(parent, { status: "completed" }), { code: "conflict" });
	assert.throws(() => store.publishArtifact(child, { name: "bad.txt", path: "bad.txt", consumes: [notes.id] }), { code: "scope" });
	assert.throws(() => store.recordRead(child, notes.id), { code: "scope" });
	assert.throws(() => store.publishArtifact(child, { name: "unread.txt", path: "unread.txt", consumes: [revised.id] }), { code: "scope" });
	assert.equal(store.recordRead(child, revised.id), true);
	const result = store.publishArtifact(child, { name: "result.txt", path: "result.txt", consumes: [revised.id] });
	store.finishAttempt(child, { status: "completed" });
	store.finishAttempt(parent, { status: "completed" });
	assert.equal(store.getTask(consumer.id)?.status, "completed");
	const edges = store.snapshot().edges;
	assert.ok(edges.some((edge) => edge.kind === "delegated" && edge.from === parent.id && edge.to === child.id));
	assert.ok(edges.some((edge) => edge.kind === "provided" && edge.from === notes.id && edge.to === parent.id));
	assert.equal(edges.some((edge) => edge.kind === "consumes" && edge.from === notes.id && edge.to === parent.id), false);
	assert.ok(edges.some((edge) => edge.kind === "consumes" && edge.from === revised.id && edge.to === child.id));
	assert.ok(edges.some((edge) => edge.kind === "consumes" && edge.from === revised.id && edge.to === result.id));
});

test("watchdog distinguishes slow calls and approvals from stalls, repetitions and usage limits", (t) => {
	const { store, advance } = inMemory(t);
	const task = store.createTask({ title: "Review notes", instructions: "Inspect local notes", limits: { maxTokens: 30 } });
	const attempt = store.startAttempt(task.id, worker);
	const watchdog = { idleMs: 10, modelMs: 50, toolMs: 100, thresholdRepeats: 3 };
	store.recordActivity(attempt, { phase: "approval" });
	advance(500);
	assert.deepEqual(store.inspectWatchdog(watchdog), []);
	store.recordActivity(attempt, { phase: "tool", tool: "read" });
	advance(75);
	assert.deepEqual(store.inspectWatchdog(watchdog), []);
	store.recordActivity(attempt, { phase: "model" });
	advance(25);
	assert.deepEqual(store.inspectWatchdog(watchdog), []);
	advance(30);
	assert.deepEqual(store.inspectWatchdog(watchdog).map((issue) => issue.kind), ["no_progress"]);
	assert.deepEqual(store.inspectWatchdog(watchdog), []);
	store.recordActivity(attempt, { text: "Found a relevant section", model: "fixture/other" });
	for (let count = 0; count < 3; count++) store.recordActivity(attempt, { phase: "tool", tool: "read", operationKey: "same-section" });
	assert.deepEqual(store.inspectWatchdog(watchdog).map((issue) => issue.kind), ["repeated_operation"]);
	store.recordActivity(attempt, { usage: { tokens: 30 } });
	assert.deepEqual(store.inspectWatchdog(watchdog).map((issue) => issue.kind), ["budget"]);
	assert.throws(() => store.assertRunnable(attempt), { code: "budget" });
	assert.equal(store.getAttempt(attempt.id)?.model, "fixture/other");
	assert.ok(store.snapshot().edges.some((edge) => edge.kind === "inspected" && edge.to === attempt.id));
});

test("a missing price stays distinct from a zero charge and blocks additional cost-limited rounds", (t) => {
	const { store } = inMemory(t);
	const task = store.createTask({ title: "Review notes", instructions: "Read the attached notes", limits: { maxCostMicros: 500 } });
	const attempt = store.startAttempt(task.id, worker);
	store.recordActivity(attempt, { usage: { tokens: 100, rounds: 1, costMicros: 0 } });
	assert.deepEqual(store.getTask(task.id)?.usage, { tokens: 100, rounds: 1, costMicros: 0 });
	assert.equal(store.assertRunnable(attempt).id, attempt.id);
	store.recordActivity(attempt, { usage: { tokens: 50, rounds: 1, costMicros: 125 } });
	store.recordActivity(attempt, { usage: { tokens: 25, rounds: 1, unpricedRounds: 1 } });
	assert.deepEqual(store.getTask(task.id)?.usage, { tokens: 175, rounds: 3, costMicros: 125, unpricedRounds: 1 });
	assert.throws(() => store.assertRunnable(attempt), { code: "budget", message: /without a price receipt/ });
});

test("frontend recovery replay fixture matches the SQLite pause, restart and reconciliation events", (t) => {
	const fixture = new URL("../../../docs/api/examples/super-agent-team-recovery.json", import.meta.url);
	const root = mkdtempSync(join(tmpdir(), "df-team-replay-"));
	let time = 1_795_420_800_000;
	let store = TeamStore.open(root, () => time);
	t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
	const taskId = "fixture-task-notes", attemptId = "fixture-attempt-notes", operationId = "fixture-operation-notes";
	store.createTask({ id: taskId, title: "整理兼容性摘要", instructions: "提取 Windows 支持结论，保存 notes.md。", outputName: "notes.md" });
	const attempt = store.startAttempt(taskId, { ...worker, id: attemptId, workspace: "workspaces/fixture-attempt-notes" });
	store.recordIntent(attempt, { id: operationId, kind: "artifact.write", target: "artifacts/fixture-notes" });
	const open = { ...store.snapshot(), sessionId: "team-router", sources: [] };
	let after = open.cursor;
	const step = (trigger: string, expected: string) => {
		const more = { version: 1, cursor: store.cursor(), events: store.events(after) };
		assert.ok(more.events.length > 0);
		assert.deepEqual(more.events.map((event) => event.seq), Array.from({ length: more.cursor - after }, (_, index) => after + index + 1));
		after = more.cursor;
		const status = store.getTask(taskId)?.status;
		assert.equal(status, expected);
		return { trigger, status, replay: more };
	};
	time += 1_000;
	store.controlTask(taskId, { action: "pause", commandId: "fixture-pause" });
	const pause = step("task.pause", "pausing");
	time += 1_000;
	store.close();
	store = TeamStore.open(root, () => time);
	store.recover();
	assert.equal(store.getAttempt(attemptId)?.status, "interrupted");
	assert.equal(store.getOperation(operationId)?.status, "unknown");
	const restart = step("backend_restart", "needs_recovery");
	time += 1_000;
	store.reconcileOperation(operationId, { status: "not_applied", actor: "user", evidence: "确认尚未生成这份文件。" });
	const resolve = step("recovery.resolve", "paused");
	time += 1_000;
	store.controlTask(taskId, { action: "resume", commandId: "fixture-resume" });
	const resume = step("task.resume", "queued");
	const replay = {
		version: 1,
		context: "SQLite 确定性回放。本地模拟写入意图和重启，使用固定时间与编号，未调用模型。",
		moduleId: "super-agent-team",
		eventName: "modules.team.event",
		open,
		steps: [pause, restart, resolve, resume],
	};
	const serialized = JSON.stringify(replay, null, 2) + "\n";
	if (process.env.DF_UPDATE_TEAM_RECOVERY_FIXTURE === "1") writeFileSync(fixture, serialized);
	assert.deepEqual(JSON.parse(readFileSync(fixture, "utf8")), replay);
});
