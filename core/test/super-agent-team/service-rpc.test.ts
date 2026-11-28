import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { TeamStore, type TeamArtifact, type TeamAttempt, type TeamEvent, type TeamMessage, type TeamSnapshot, type TeamTask } from "../../src/dsh/plugins/packages/super-agent-team/store.ts";
import { expectRpcError, startContractHarness, type ContractClient } from "../api-contract/harness.ts";

const moduleId = "super-agent-team";
const eventName = "modules.team.event";
const alphaTitle = "甲兼容性资料";
const betaTitle = "乙兼容性资料";
const askProgress = "查甲和乙刚才各自的原话及工作进度";
const askOnlyBeta = "只引用乙的原话，简述甲的进展";
const alphaQuote = "甲已经列出兼容性清单，正在核对每个插件声明的依赖版本和 Windows 支持范围。";
const betaQuote = "乙已经读完资料页，正在把 Windows 支持依据和未确认的问题整理进摘要。";
const sharedProgress = "正在检查公共依赖。";
const alphaCheckpoint = "甲进度：初步清单已整理，待核对版本。" + sharedProgress;
const betaCheckpoint = "乙进度：资料页已读，待写摘要。" + sharedProgress;

const act = <T = unknown>(client: ContractClient, action: string, params: Record<string, unknown> = {}) =>
	client.call<T>("modules.action", { id: moduleId, action, ...params });

type SendReceipt = { version: 1; sessionId: string; turnId: string; messageId: string };
type TaskDetail = { task: TeamTask; messages: TeamMessage[]; artifacts: TeamArtifact[] };
type WorkerStatus = TaskDetail & { attempts: TeamAttempt[] };
type EventPage = { cursor: number; events: TeamEvent[] };

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

async function waitForAbort(signal?: AbortSignal): Promise<void> {
	assert.ok(signal, "fixture provider must receive the DSH abort signal");
	if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

function toolNames(context: TranscriptContext): string[] {
	return context.messages.flatMap((message) =>
		message.role === "system" ? (message.toolsAdded ?? []).map((tool) => tool.name) : []);
}

async function teamEvent(client: ContractClient, predicate: (event: TeamEvent) => boolean): Promise<TeamEvent> {
	const found = await client.waitForEvent(eventName, (message) => message.id === moduleId && predicate(message.record as TeamEvent));
	return found.record as TeamEvent;
}

test("authenticated task history continues past the detail page without mixing other messages", async t => {
	const api = await startContractHarness(t);
	await api.call("plugins.install", { id: moduleId });
	let time = Date.now();
	const store = TeamStore.open(join(api.core.paths.dataDir, "modules", moduleId), () => ++time);
	try {
		const task = store.createTask({ id: "history-task", title: "Readouts", instructions: "Collect progress." });
		const attempt = store.startAttempt(task.id, { model: "faux/faux-1", workspace: "workspaces/history-attempt" });
		const child = store.createTask({ id: "history-child", title: "Independent readouts", instructions: "Collect child progress.",
			parentTaskId: task.id, parentAttemptId: attempt.id });
		const childAttempt = store.startAttempt(child.id, { model: "faux/faux-1", workspace: "workspaces/child-history" });
		for (let n = 0; n < 38; n++) {
			store.recordMessage({ id: `readout-${n}`, role: "worker", lease: attempt, text: `Status ${n}`,
				state: n === 0 ? "streaming" : "completed" });
			store.recordMessage({ id: `child-${n}`, role: "worker", lease: childAttempt, text: `Child ${n}` });
		}
		const original = store.getMessage("readout-0")!;
		store.recordMessage({ id: original.id, role: "worker", lease: attempt, text: "Final first readout" });
		const reference = store.recordMessage({ id: "parent-reference", role: "router", text: "Original readout available",
			sourceMessageIds: [original.id] });
		store.finishAttempt(childAttempt, { status: "completed" });
		store.finishAttempt(attempt, { status: "completed" });

		const detail = await act<TaskDetail>(api, "task", { taskId: task.id });
		assert.equal(detail.messages.length, 30);
		assert.equal(detail.messages.at(-1)?.id, "readout-8");
		type HistoryPage = { version: 1; messages: TeamMessage[] };
		const first = await act<HistoryPage>(api, "history", { taskId: task.id, limit: 30 });
		assert.equal(first.version, 1);
		assert.deepEqual(first.messages, detail.messages);
		const next = await act<HistoryPage>(api, "history", { taskId: task.id, before: first.messages.at(-1)!.createdSeq, limit: 5 });
		const last = await act<HistoryPage>(api, "history", { taskId: task.id, before: next.messages.at(-1)!.createdSeq });
		const combined = [...first.messages, ...next.messages, ...last.messages];
		assert.deepEqual(combined.map(message => message.id), Array.from({ length: 38 }, (_, n) => `readout-${37 - n}`));
		assert.ok(combined.every(message => message.taskId === task.id));
		assert.equal(last.messages.at(-1)?.createdSeq, original.createdSeq);
		assert.equal(last.messages.at(-1)?.text, "Final first readout");
		const empty = await act<HistoryPage>(api, "history", { taskId: task.id, before: original.createdSeq });
		assert.deepEqual(empty.messages, []);
		const all = await act<HistoryPage>(api, "history", { limit: 2 });
		assert.deepEqual(all.messages.map(message => message.id), [reference?.id, "child-37"]);
		assert.deepEqual(all.messages[0].sourceMessageIds, [original.id]);
		await expectRpcError(act(api, "history", { taskId: "missing-task" }), "not_found");
		await expectRpcError(act(api, "history", { taskId: null }), "bad_request");
	} finally { store.close(); }
	assert.equal(api.faux.state.callCount, 0);
});

test("authenticated client can follow two live Workers, reconnect, pause, and reopen the same team", { timeout: 40_000 }, async (t) => {
	const first = await startContractHarness(t, { dshWorkbench: true });
	await first.call("plugins.install", { id: moduleId });
	const observer = await first.connect();
	const initial = await act<TeamSnapshot>(observer, "open");
	assert.equal(initial.tasks.length, 0);
	const readSource = await act<{ source: { id: string } }>(first, "source.add", {
		commandId: "source-read", name: "乙资料.txt", content: "来源注明 Windows 支持。",
	});
	const unusedSource = await act<{ source: { id: string } }>(first, "source.add", {
		commandId: "source-unread", name: "备用材料.txt", content: "这份资料本轮未读取。",
	});

	const releaseBeta = deferred();
	t.after(releaseBeta.resolve);
	let alphaId: string, betaId: string;
	let liveStatuses: WorkerStatus[] = [];
	let alphaRounds = 0;
	let betaRounds = 0;
	const script = async (context: TranscriptContext, { signal }: { signal?: AbortSignal } = {}) => {
		const tools = toolNames(context);
		const input = JSON.stringify(context.messages.filter((message) => message.role === "user"));
		const result = context.messages.findLast((message) => message.role === "toolResult");
		if (tools.includes("team_dispatch")) {
			assert.ok(!tools.includes("write_artifact"));
			if (input.includes(askProgress) || input.includes(askOnlyBeta)) {
				if (!result) {
					assert.ok(alphaId && betaId);
					return fauxAssistantMessage([
						fauxToolCall("team_status", { taskId: alphaId }),
						fauxToolCall("team_status", { taskId: betaId }),
					], { stopReason: "toolUse" });
				}
				const statuses = context.messages.flatMap((message) => {
					if (message.role !== "toolResult" || message.toolName !== "team_status") return [];
					assert.equal(message.isError, false);
					const content = message.content[0];
					assert.equal(content.type, "text");
					return [JSON.parse(content.text) as WorkerStatus];
				});
				assert.deepEqual(statuses.map(({ task }) => task.id).sort(), [alphaId, betaId].sort());
				const quotes = [
					{ id: alphaId, quote: alphaQuote, checkpoint: alphaCheckpoint },
					{ id: betaId, quote: betaQuote, checkpoint: betaCheckpoint },
				].map(({ id, quote, checkpoint }) => {
					const status = statuses.find(({ task }) => task.id === id)!;
					const [attempt] = status.attempts;
					assert.equal(status.task.status, "running");
					assert.deepEqual(status.artifacts, []);
					assert.equal(status.attempts.length, 1);
					assert.equal(attempt.taskId, id);
					assert.equal(attempt.generation, status.task.generation);
					assert.equal(attempt.status, "running");
					assert.equal(attempt.phase, "model");
					assert.ok(attempt.phaseSince >= attempt.startedAt);
					assert.ok(attempt.lastActivityAt >= attempt.lastProgressAt);
					const streaming = status.messages.filter((message) => message.state === "streaming");
					assert.equal(streaming.length, 1);
					assert.equal(streaming[0].text, quote);
					assert.ok(attempt.lastProgressAt >= streaming[0].updatedAt);
					assert.equal(status.messages.find((message) => message.text === checkpoint)?.state, "completed");
					assert.deepEqual(status.messages.map((message) => message.text).sort(), [quote, checkpoint].sort());
					for (const message of status.messages) {
						assert.equal(message.role, "worker");
						assert.equal(message.taskId, id);
						assert.equal(message.attemptId, attempt.id);
						assert.ok(message.createdAt >= attempt.startedAt && message.updatedAt >= message.createdAt);
					}
					return streaming[0].text;
				});
				liveStatuses = statuses;
				if (input.includes(askOnlyBeta))
					return fauxAssistantMessage("甲正在整理资料。乙说：“" + quotes[1] + "” 两人都提过“" + sharedProgress + "”");
				return fauxAssistantMessage(quotes.join("\n"));
			}
			if (result) return fauxAssistantMessage("已分别派工，两项可同时进行。");
			return fauxAssistantMessage([
				fauxToolCall("team_dispatch", { title: alphaTitle, instructions: "检查甲插件的资料是否给出 Windows 支持。" }),
				fauxToolCall("team_dispatch", { title: betaTitle, instructions: "核对乙插件资料并交付摘要。" }),
			], { stopReason: "toolUse" });
		}
		assert.ok(tools.includes("write_artifact"));
		if (input.includes(alphaTitle)) {
			alphaRounds++;
			if (alphaRounds === 1) return fauxAssistantMessage([
				fauxText(alphaQuote),
				fauxToolCall("checkpoint", { summary: alphaCheckpoint }),
			], { stopReason: "toolUse" });
			await waitForAbort(signal);
			return fauxAssistantMessage("", { stopReason: "aborted" });
		}
		assert.match(input, new RegExp(betaTitle));
		betaRounds++;
		if (betaRounds === 1) {
			return fauxAssistantMessage([
				fauxText(betaQuote),
				fauxToolCall("read_workspace_text", { path: "01-乙资料.txt" }),
				fauxToolCall("checkpoint", { summary: betaCheckpoint }),
			], { stopReason: "toolUse" });
		}
		if (betaRounds === 2) {
			assert.match(JSON.stringify(context), /来源注明 Windows 支持/);
			await Promise.race([releaseBeta.promise, waitForAbort(signal)]);
			if (signal?.aborted) return fauxAssistantMessage("", { stopReason: "aborted" });
			return fauxAssistantMessage([
				fauxToolCall("write_artifact", { name: "乙的核对.md", content: "乙插件资料列出 Windows 支持。" }),
			], { stopReason: "toolUse" });
		}
		return fauxAssistantMessage("乙的摘要已交付。");
	};
	first.respond(...Array.from({ length: 14 }, () => script));

	const command = {
		commandId: "fixture-submit-1", text: "分别检查甲和乙的 Windows 兼容性资料",
		sourceIds: [readSource.source.id, unusedSource.source.id],
	};
	const ack = await act<SendReceipt>(first, "send", command);
	assert.equal(ack.sessionId, "team-router");
	assert.deepEqual(await act(observer, "send", command), ack);
	await expectRpcError(act(observer, "send", { ...command, text: "改变同条请求" }), "conflict");
	const started = async (title: string) => teamEvent(observer,
		(event) => event.type === "attempt.started" && (event.data.task as TeamTask).title === title);
	const [alphaStart, betaStart] = await Promise.all([started(alphaTitle), started(betaTitle)]);
	alphaId = alphaStart.taskId!;
	betaId = betaStart.taskId!;
	assert.notEqual(alphaId, betaId);
	const [, partial] = await Promise.all([
		{ start: alphaStart, quote: alphaQuote, checkpoint: alphaCheckpoint },
		{ start: betaStart, quote: betaQuote, checkpoint: betaCheckpoint },
	].map(async ({ start, quote, checkpoint }) => {
		const nextMessage = (text: (message: TeamMessage) => boolean) => teamEvent(observer, (event) => {
			const message = event.data.message as TeamMessage | undefined;
			return event.type === "message.updated" && event.taskId === start.taskId &&
				event.attemptId === start.attemptId && message?.role === "worker" && text(message);
		});
		const [early, full, saved] = await Promise.all([
			nextMessage((message) => message.state === "streaming" && !!message.text && message.text !== quote && quote.startsWith(message.text)),
			nextMessage((message) => message.state === "streaming" && message.text === quote),
			nextMessage((message) => message.state === "completed" && message.text === checkpoint),
		]);
		assert.ok(start.seq < early.seq && early.seq < full.seq);
		assert.equal((early.data.message as TeamMessage).id, (full.data.message as TeamMessage).id);
		assert.notEqual((full.data.message as TeamMessage).id, (saved.data.message as TeamMessage).id);
		return full;
	}));
	const during = await act<TeamSnapshot>(observer, "open");
	assert.equal(during.tasks.find((task) => task.id === betaId)?.status, "running");
	assert.equal(during.tasks.find((task) => task.id === alphaId)?.status, "running");
	await observer.close();

	const resumeWindow = await first.connect();
	const replay = await act<EventPage>(resumeWindow, "events", { after: partial.seq - 1, limit: 1 });
	assert.deepEqual(replay.events, [partial]);
	const progress = await act<SendReceipt>(resumeWindow, "send", { commandId: "fixture-progress", text: askProgress });
	const replyEvent = await teamEvent(resumeWindow, (event) => {
		const message = event.data.message as TeamMessage | undefined;
		return event.type === "message.updated" && message?.turnId === progress.turnId && message.role === "router"
			&& message.state !== "streaming";
	});
	const reply = replyEvent.data.message as TeamMessage;
	assert.equal(reply.state, "completed", reply.text);
	assert.equal(reply.text, [alphaQuote, betaQuote].join("\n"));
	const alphaMessage = liveStatuses.find(({ task }) => task.id === alphaId)!.messages.find(({ text }) => text === alphaQuote)!;
	const betaMessage = liveStatuses.find(({ task }) => task.id === betaId)!.messages.find(({ text }) => text === betaQuote)!;
	assert.deepEqual(reply.sourceMessageIds, [progress.messageId, alphaMessage.id, betaMessage.id]);
	const onlyBeta = await act<SendReceipt>(resumeWindow, "send", { commandId: "fixture-only-beta", text: askOnlyBeta });
	const onlyBetaEvent = await teamEvent(resumeWindow, event => {
		const message = event.data.message as TeamMessage | undefined;
		return event.type === "message.updated" && message?.turnId === onlyBeta.turnId && message.role === "router"
			&& message.state !== "streaming";
	});
	const onlyBetaReply = onlyBetaEvent.data.message as TeamMessage;
	assert.equal(onlyBetaReply.state, "completed", onlyBetaReply.text);
	assert.deepEqual(onlyBetaReply.sourceMessageIds, [onlyBeta.messageId, betaMessage.id]);
	const { message: original } = await act<{ message: TeamMessage }>(resumeWindow, "message", { messageId: betaMessage.id });
	assert.equal(original.taskId, betaId);
	assert.equal(original.text, betaQuote);
	assert.equal(original.state, "streaming");
	const changed = await act<{ task: TeamTask }>(resumeWindow, "task.priority", {
		taskId: betaId, priority: 9, commandId: "fixture-priority",
	});
	assert.equal(changed.task.priority, 9);
	const pause = { taskId: alphaId, commandId: "fixture-pause" };
	assert.equal((await act<{ task: TeamTask }>(resumeWindow, "task.pause", pause)).task.status, "pausing");
	await teamEvent(resumeWindow, (event) => event.taskId === alphaId && event.type === "task.status"
		&& (event.data.task as TeamTask).status === "paused");

	releaseBeta.resolve();
	await teamEvent(resumeWindow, (event) => event.taskId === betaId && event.type === "task.status"
		&& (event.data.task as TeamTask).status === "completed");
	const beta = await act<TaskDetail>(resumeWindow, "task", { taskId: betaId });
	assert.equal(beta.artifacts.length, 1);
	assert.deepEqual(beta.artifacts[0].consumes, [readSource.source.id]);
	assert.equal((await act<{ content: string }>(resumeWindow, "artifact", { artifactId: beta.artifacts[0].id })).content,
		"乙插件资料列出 Windows 支持。");
	const snapshot = await act<TeamSnapshot>(resumeWindow, "open");
	assert.equal(snapshot.tasks.length, 2);
	assert.ok(snapshot.edges.some((edge) => edge.kind === "provided" && edge.from === unusedSource.source.id && edge.to === betaId));
	assert.ok(snapshot.edges.some((edge) => edge.kind === "consumes" && edge.from === readSource.source.id && edge.to === beta.artifacts[0].id));
	assert.equal(snapshot.edges.some((edge) => edge.kind === "consumes" && edge.from === unusedSource.source.id), false);
	assert.equal(alphaRounds, 2);
	assert.equal(betaRounds, 3);
	await first.close();
	await resumeWindow.close();
	await first.core.shutdown();

	const reopened = await startContractHarness(t, { dshWorkbench: true }, first.dir);
	try {
		const restarted = await act<TeamSnapshot>(reopened, "open");
		assert.ok(restarted.cursor >= snapshot.cursor);
		assert.equal(restarted.tasks.find((task) => task.id === alphaId)?.status, "paused");
		assert.equal(restarted.tasks.find((task) => task.id === betaId)?.status, "completed");
		assert.deepEqual(await act(reopened, "send", command), ack);
		const history = await act<{ messages: TeamMessage[] }>(reopened, "history");
		assert.ok(history.messages.some((message) => message.id === ack.messageId && message.text === command.text));
		assert.deepEqual(history.messages.find(({ id }) => id === onlyBetaReply.id)?.sourceMessageIds,
			[onlyBeta.messageId, betaMessage.id]);
		assert.equal(reopened.faux.state.callCount, 0);

		const resumedStart = deferred(), resumeFinish = deferred();
		t.after(resumeFinish.resolve);
		reopened.respond(async (_context, options) => {
			resumedStart.resolve();
			await Promise.race([resumeFinish.promise, waitForAbort(options?.signal)]);
			assert.equal(options?.signal?.aborted, false, "a replayed pause must not abort a newer attempt");
			return fauxAssistantMessage("甲的核对工作已完成。");
		});
		await act(reopened, "task.resume", { taskId: alphaId, commandId: "fixture-resume" });
		await resumedStart.promise;
		await act(reopened, "task.pause", pause);
		resumeFinish.resolve();
		await teamEvent(reopened, (event) => event.taskId === alphaId && event.type === "task.status"
			&& (event.data.task as TeamTask).status === "completed");
		const alpha = await act<TaskDetail>(reopened, "task", { taskId: alphaId });
		assert.equal(alpha.task.status, "completed");
		assert.equal(alpha.task.id, alphaId);
		assert.ok(alpha.task.generation > 1);
	} finally {
		await reopened.close();
		await reopened.core.shutdown();
	}
	if (process.env.DF_TEST_TEAM_ROUTER_RECEIPT === "1") {
		const workers = [{ label: "甲", id: alphaId }, { label: "乙", id: betaId }].map(({ label, id }) => {
			const { task, attempts: [attempt], messages } = liveStatuses.find(({ task }) => task.id === id)!;
			const message = messages.find(({ state }) => state === "streaming")!;
			return {
				label, taskId: task.id, attemptId: attempt.id, role: message.role, status: task.status,
				phase: attempt.phase, tool: attempt.tool ?? null, publicText: message.text,
				checkpoint: messages.find(({ state }) => state === "completed")!.text, updatedAt: message.updatedAt,
				phaseSince: attempt.phaseSince, lastProgressAt: attempt.lastProgressAt,
			};
		});
		t.diagnostic("DF_TEST_TEAM_ROUTER_RECEIPT " + JSON.stringify({
			version: 1, scenario: "authenticated-loopback-faux", bothRunning: workers.every(({ status }) => status === "running"),
			workers, router: { text: reply.text, updatedAt: reply.updatedAt },
		}));
	}
});

test("two parent Workers share a child seat and a retried parent reuses the child's registered result", { timeout: 40_000 }, async (t) => {
	const first = await startContractHarness(t, { dshWorkbench: true });
	await first.call("plugins.install", { id: moduleId });
	const source = await act<{ source: { id: string } }>(first, "source.add", {
		commandId: "child-input", name: "evidence.txt", content: "Original evidence for both child tasks.",
	});
	const childRelease = deferred(), alphaWaiting = deferred();
	const childRuns: string[] = [];
	const brief = (label: string) => ({ title: "Child evidence " + label, instructions: "Read the supplied evidence and register one finding." });
	const toolReply = (name: string, input: Parameters<typeof fauxToolCall>[1]) =>
		fauxAssistantMessage([fauxToolCall(name, input)], { stopReason: "toolUse" });
	const script = async (context: TranscriptContext, { signal }: { signal?: AbortSignal } = {}) => {
		const tools = toolNames(context);
		const input = JSON.stringify(context.messages.filter((message) => message.role === "user"));
		const result = context.messages.findLast((message) => message.role === "toolResult");
		if (tools.includes("team_dispatch")) {
			if (result) return fauxAssistantMessage("Started both independent teams.");
			return fauxAssistantMessage(["Alpha", "Beta"].map((label) => fauxToolCall("team_dispatch", {
				title: "Parent work " + label, instructions: "Ask for one child finding and prepare a combined result.",
			})), { stopReason: "toolUse" });
		}
		const label = /(?:Parent work|Child evidence) (Alpha|Beta)/.exec(input)?.[1];
		assert.ok(label);
		if (tools.includes("spawn_child")) {
			if (!result) return toolReply("spawn_child", brief(label));
			if (result.toolName === "spawn_child") {
				const received = JSON.stringify(result.content);
				assert.equal(result.isError, false);
				assert.match(received, new RegExp("Child reported " + label));
				assert.match(received, new RegExp("Verified evidence from " + label));
				assert.match(received, new RegExp(source.source.id));
				if (label === "Alpha") {
					alphaWaiting.resolve();
					await waitForAbort(signal);
					return fauxAssistantMessage("", { stopReason: "aborted" });
				}
				return toolReply("write_artifact", { name: "combined.txt", content: "Parent incorporated " + label });
			}
			return fauxAssistantMessage("Combined findings for " + label);
		}
		assert.ok(tools.includes("write_artifact"));
		if (!result) {
			childRuns.push(label);
			if (childRuns.length === 1) await Promise.race([childRelease.promise, waitForAbort(signal)]);
			if (signal?.aborted) return fauxAssistantMessage("", { stopReason: "aborted" });
			return toolReply("read_workspace_text", { path: "01-evidence.txt" });
		}
		if (result.toolName === "read_workspace_text") {
			assert.match(JSON.stringify(result.content), /Original evidence for both child tasks/);
			return toolReply("write_artifact", { name: "finding.txt", content: "Verified evidence from " + label });
		}
		return fauxAssistantMessage("Child reported " + label);
	};
	first.respond(...Array.from({ length: 23 }, () => script));
	await act(first, "send", { commandId: "spawn-both", text: "Run two independent reviews and collect their child findings.", sourceIds: [source.source.id] });
	const taskEvent = (title: string, type: string) => teamEvent(first, (event) => event.type === type && (event.data.task as TeamTask).title === title);
	await Promise.all(["Alpha", "Beta"].map((label) => taskEvent("Child evidence " + label, "task.created")));
	await teamEvent(first, (event) => event.type === "attempt.started" && Boolean((event.data.task as TeamTask).parentTaskId));
	const busy = await act<TeamSnapshot>(first, "open");
	const parentAlpha = busy.tasks.find((task) => task.title === "Parent work Alpha")!;
	const parentBeta = busy.tasks.find((task) => task.title === "Parent work Beta")!;
	assert.equal(parentAlpha.status, "running");
	assert.equal(parentBeta.status, "running");
	assert.deepEqual(busy.tasks.filter((task) => task.parentTaskId).map((task) => task.status).sort(), ["queued", "running"]);
	childRelease.resolve();

	await alphaWaiting.promise;
	await teamEvent(first, (event) => event.type === "task.status" && event.taskId === parentBeta.id && (event.data.task as TeamTask).status === "completed");
	assert.deepEqual([...childRuns].sort(), ["Alpha", "Beta"]);
	const beta = await act<TaskDetail>(first, "task", { taskId: parentBeta.id });
	const childAlphaId = busy.tasks.find((task) => task.parentTaskId === parentAlpha.id)!.id;
	const childBetaId = busy.tasks.find((task) => task.parentTaskId === parentBeta.id)!.id;
	const childBeta = await act<TaskDetail>(first, "task", { taskId: childBetaId });
	assert.deepEqual(childBeta.artifacts[0].consumes, [source.source.id]);
	assert.deepEqual(beta.artifacts[0].consumes, [childBeta.artifacts[0].id]);
	await act(first, "task.pause", { taskId: parentAlpha.id, commandId: "pause-after-child" });
	await teamEvent(first, (event) => event.type === "task.status" && event.taskId === parentAlpha.id && (event.data.task as TeamTask).status === "paused");
	await first.close();
	await first.core.shutdown();

	const reopened = await startContractHarness(t, { dshWorkbench: true }, first.dir);
	try {
		const childAlpha = await act<TaskDetail>(reopened, "task", { taskId: childAlphaId });
		assert.equal(childAlpha.task.status, "completed");
		const childArtifact = childAlpha.artifacts[0];
		reopened.respond(
			(context) => {
				assert.ok(toolNames(context).includes("spawn_child"));
				return toolReply("spawn_child", brief("Alpha"));
			},
			(context) => {
				const result = context.messages.findLast((message) => message.role === "toolResult");
				assert.equal(result?.isError, false);
				assert.match(JSON.stringify(result?.content), new RegExp(childArtifact.id));
				return toolReply("write_artifact", { name: "combined.txt", content: "Parent incorporated Alpha after restarting." });
			},
			fauxAssistantMessage("Combined findings for Alpha"),
		);
		await act(reopened, "task.resume", { taskId: parentAlpha.id, commandId: "resume-after-child" });
		await teamEvent(reopened, (event) => event.type === "task.status" && event.taskId === parentAlpha.id && (event.data.task as TeamTask).status === "completed");
		assert.equal(reopened.faux.state.callCount, 3);
		const after = await act<TeamSnapshot>(reopened, "open");
		assert.equal(after.tasks.filter((task) => task.parentTaskId === parentAlpha.id).length, 1);
		assert.equal(after.attempts.filter((attempt) => attempt.taskId === childAlphaId).length, 1);
		assert.deepEqual(after.artifacts.filter((artifact) => artifact.taskId === parentAlpha.id)[0].consumes, [childArtifact.id]);
	} finally {
		await reopened.close();
		await reopened.core.shutdown();
	}
});

test("pausing a parent wakes its own waiting tool and stops the in-flight child", { timeout: 25_000 }, async (t) => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	await api.call("plugins.install", { id: moduleId });
	const childStarted = deferred(), childAbort = deferred();
	const script = async (context: TranscriptContext, { signal }: { signal?: AbortSignal } = {}) => {
		const tools = toolNames(context);
		const result = context.messages.findLast((message) => message.role === "toolResult");
		if (tools.includes("team_dispatch")) {
			if (result) return fauxAssistantMessage("Dispatched the review.");
			return fauxAssistantMessage([fauxToolCall("team_dispatch", { title: "Pause parent", instructions: "Delegate a child review." })], { stopReason: "toolUse" });
		}
		if (tools.includes("spawn_child")) {
			if (result) {
				assert.equal(result.isError, true);
				assert.match(JSON.stringify(result.content), /paused/);
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "The required child is paused." });
			}
			return fauxAssistantMessage([fauxToolCall("spawn_child", { title: "Pause child", instructions: "Review the assigned evidence." })], { stopReason: "toolUse" });
		}
		childStarted.resolve();
		await waitForAbort(signal);
		childAbort.resolve();
		return fauxAssistantMessage("", { stopReason: "aborted" });
	};
	api.respond(...Array.from({ length: 10 }, () => script));
	await act(api, "send", { commandId: "spawn-for-pause", text: "Start the review." });
	const started = await teamEvent(api, (event) => event.type === "attempt.started" && (event.data.task as TeamTask).title === "Pause child");
	await childStarted.promise;
	const childId = started.taskId!;
	const child = await act<TaskDetail>(api, "task", { taskId: childId });
	const parentId = child.task.parentTaskId!;
	assert.equal((await act<{ task: TeamTask }>(api, "task.pause", { taskId: parentId, commandId: "stop-both" })).task.status, "pausing");
	await childAbort.promise;
	const status = (taskId: string, expected: string) => teamEvent(api, (event) => event.taskId === taskId &&
		event.type === "task.status" && (event.data.task as TeamTask).status === expected);
	await Promise.all([status(parentId, "paused"), status(childId, "paused")]);
	await act(api, "task.resume", { taskId: parentId, commandId: "retry-with-child-paused" });
	await status(parentId, "failed");
	const after = await act<TeamSnapshot>(api, "open");
	assert.equal(after.tasks.filter((task) => task.parentTaskId === parentId).length, 1);
	assert.equal(after.attempts.filter((attempt) => attempt.taskId === childId).length, 1);
});

test("a follow-up retries the original failed task with its image and cannot grant the image to a new task", { timeout: 25_000 }, async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	await api.call("plugins.install", { id: moduleId });
	const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
	const { source } = await act<{ source: { id: string } }>(api, "source.add", {
		commandId: "original-image", kind: "image", name: "screen.png", mimeType: "image/png", content: image,
	});
	const initial = "请核对这张图。";
	const retry = "重新试一次。";
	const whileRunning = "原工单还在运行，可以重试吗？";
	const afterCompletion = "这张任务已结束，请检查重复重试。";
	const started = deferred();
	const finish = deferred();
	t.after(finish.resolve);
	let taskId: string;
	let originId: string;
	const originalImages: string[] = [];
	const workerImages: string[][] = [];
	const toolUse = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
	const tryAgain = () => fauxToolCall("team_control", { action: "retry", taskId });
	const script = async (context: TranscriptContext, { signal }: { signal?: AbortSignal } = {}) => {
		const inputs = context.messages.flatMap(message => message.role === "user" && Array.isArray(message.content) ? message.content : []);
		const input = inputs.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
		const images = inputs.flatMap(block => block.type === "image" ? [block.data] : []);
		if (toolNames(context).includes("write_artifact")) {
			workerImages.push(images);
			if (workerImages.length === 1) return fauxAssistantMessage("", { stopReason: "error", errorMessage: "图片检查中断" });
			started.resolve();
			await Promise.race([finish.promise, waitForAbort(signal)]);
			return fauxAssistantMessage("图片检查完成。");
		}
		const results = context.messages.filter(message => message.role === "toolResult");
		if (input.includes(initial)) {
			if (!results.length) {
				originalImages.push(...images);
				return toolUse(fauxToolCall("team_dispatch", { title: "原图检查", instructions: "检查指派的图片。" }));
			}
			assert.equal(results[0]?.isError, false);
			return fauxAssistantMessage("已派出原工单。");
		}
		assert.deepEqual(images, []);
		if (input.includes(retry)) {
			if (!results.length) {
				const system = context.messages.filter(message => message.role === "system");
				assert.match(JSON.stringify(system), /先用 team_status.*team_control 的 retry/);
				return toolUse(fauxToolCall("team_status", {}));
			}
			if (results.length === 1) {
				const [content] = results[0]!.content;
				assert.equal(content?.type, "text");
				const { tasks } = JSON.parse(content.text) as { tasks: TeamTask[] };
				const original = tasks.find(task => task.id === taskId);
				assert.equal(original?.status, "failed");
				assert.equal(original.sourceMessageId, originId);
				return toolUse(tryAgain());
			}
			if (results.length === 2) {
				assert.equal(results[1]?.isError, false);
				await Promise.race([started.promise, waitForAbort(signal)]);
				return toolUse(tryAgain());
			}
			assert.equal(results[2]?.isError, false);
			assert.deepEqual(results[2]?.content, results[1]?.content);
			return fauxAssistantMessage("原工单已重新开工。");
		}
		if (input.includes(whileRunning)) {
			if (!results.length) return toolUse(tryAgain());
			assert.equal(results[0]?.isError, true);
			return fauxAssistantMessage("工单仍在运行。");
		}
		assert.ok(input.includes(afterCompletion));
		if (!results.length) return toolUse(tryAgain(), fauxToolCall("team_dispatch", {
			title: "越权复用图片", instructions: "检查上一轮图片。", sourceIds: [source.id],
		}));
		assert.equal(results[0]?.isError, true);
		assert.equal(results[1]?.isError, true);
		assert.match(JSON.stringify(results[1]?.content), /仅能派发本轮/);
		return fauxAssistantMessage("没有重复创建工单。");
	};
	api.respond(...Array.from({ length: 15 }, () => script));
	const waitForRouter = async (turnId: string, text: string) => {
		const event = await teamEvent(api, event => {
			const m = event.data.message as TeamMessage | undefined;
			return m?.turnId === turnId && m.role === "router" && m.state !== "streaming";
		});
		const reply = event.data.message as TeamMessage;
		assert.equal(reply.state, "completed", reply.error);
		assert.equal(reply.text, text);
	};
	const sent = await act<SendReceipt>(api, "send", { commandId: "send-original", text: initial, sourceIds: [source.id] });
	originId = sent.messageId;
	await waitForRouter(sent.turnId, "已派出原工单。");
	const failed = await teamEvent(api, event => event.type === "task.status" && (event.data.task as TeamTask).status === "failed");
	taskId = (failed.data.task as TeamTask).id;
	const retried = await act<SendReceipt>(api, "send", { commandId: "retry-original", text: retry });
	await waitForRouter(retried.turnId, "原工单已重新开工。");
	const running = await act<SendReceipt>(api, "send", { commandId: "retry-while-running", text: whileRunning });
	await waitForRouter(running.turnId, "工单仍在运行。");
	finish.resolve();
	await teamEvent(api, event => event.type === "task.status" && event.taskId === taskId && (event.data.task as TeamTask).status === "completed");
	const done = await act<SendReceipt>(api, "send", { commandId: "verify-completed", text: afterCompletion });
	await waitForRouter(done.turnId, "没有重复创建工单。");
	const state = await act<TeamSnapshot>(api, "open");
	assert.deepEqual(state.tasks.map(task => [task.id, task.sourceMessageId, task.sourceIds]), [[taskId, originId, [source.id]]]);
	assert.deepEqual(state.attempts.map(attempt => attempt.status).sort(), ["completed", "failed"]);
	assert.equal(originalImages.length, 1);
	assert.deepEqual(workerImages, [originalImages, originalImages]);
});

test("supports image sources, router cancellation, usage tracking, and failure error details", { timeout: 25_000 }, async (t) => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	await api.call("plugins.install", { id: moduleId });
	const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
	const imgCmd = { commandId: "img-src-1", kind: "image", name: "screen.png", mimeType: "image/png", content: png1x1 };
	const added = await act<{ source: { id: string; kind?: string; mimeType?: string } }>(api, "source.add", imgCmd);
	assert.equal(added.source.kind, "image");
	assert.equal(added.source.mimeType, "image/png");
	assert.deepEqual(await act(api, "source.add", imgCmd), added);
	const readBack = await act<{ source: { kind?: string }; content: string }>(api, "source", { sourceId: added.source.id });
	assert.equal(readBack.source.kind, "image");
	assert.equal(readBack.content, png1x1);

	await act(api, "source.add", { commandId: "bad-img-1", kind: "image", name: "bad.bmp", mimeType: "image/bmp", content: png1x1 })
		.then(() => assert.fail("expected rejection"), () => {});

	// 1. Router failure keeps partial text AND records concrete error
	api.respond(
		() => fauxAssistantMessage([fauxText("部分进度文本"), fauxToolCall("team_dispatch", { title: "Bad", instructions: "Try invalid profile", profile: { model: "missing/model" } })], { stopReason: "toolUse" }),
		() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "模型配置校验失败详情" }),
	);
	const failAck = await act<SendReceipt>(api, "send", { commandId: "fail-turn", text: "试一下报错透传", sourceIds: [added.source.id] });
	const failEvent = await teamEvent(api, event => {
		const message = event.data.message as TeamMessage | undefined;
		return event.type === "message.updated" && message?.turnId === failAck.turnId && message.role === "router" && message.state === "failed";
	});
	const failedMessage = failEvent.data.message as TeamMessage;
	assert.equal(failedMessage.text, "部分进度文本");
	assert.match(failedMessage.error ?? "", /模型配置校验失败详情/);

	// A proxy's HTML response must not become an assistant reply or persisted error page.
	api.respond(fauxAssistantMessage("", { stopReason: "error",
		errorMessage: "df-local API error (513): 513\n<!DOCTYPE html><html><style>body { color: red }</style></html>" }));
	const proxyAck = await act<SendReceipt>(api, "send", { commandId: "proxy-error", text: "核对服务的错误提示" });
	const proxyEvent = await teamEvent(api, event => {
		const m = event.data.message as TeamMessage | undefined;
		return event.type === "message.updated" && m?.turnId === proxyAck.turnId && m.state === "failed";
	});
	const proxyMessage = proxyEvent.data.message as TeamMessage;
	assert.equal(proxyMessage.error, "模型服务返回 HTTP 513，请稍后重试。");
	assert.equal(proxyMessage.text, proxyMessage.error);

	api.respond(fauxAssistantMessage("", { stopReason: "error", errorMessage: "socket terminated" }));
	const networkAck = await act<SendReceipt>(api, "send", { commandId: "network-error", text: "核对连接中断" });
	const networkEvent = await teamEvent(api, event => {
		const m = event.data.message as TeamMessage | undefined;
		return event.type === "message.updated" && m?.turnId === networkAck.turnId && m.state === "failed";
	});
	assert.equal((networkEvent.data.message as TeamMessage).error, "与模型服务的连接中断，请稍后重试。");

	// 2. Successful Router turn records usage and snapshot exposes routerUsage
	api.respond(fauxAssistantMessage("正常回答。"));
	const okAck = await act<SendReceipt>(api, "send", { commandId: "ok-turn", text: "正常问答" });
	await teamEvent(api, event => {
		const message = event.data.message as TeamMessage | undefined;
		return event.type === "message.updated" && message?.turnId === okAck.turnId && message.role === "router" && message.state === "completed";
	});
	const snap = await act<TeamSnapshot>(api, "open");
	assert.ok(snap.routerUsage && snap.routerUsage.contextWindow > 0 && snap.routerUsage.totalTokens >= 0);

	// 3. The live model and tool stages replay without any reasoning text or tool output.
	const secret = "Private reasoning is not part of the team transcript.";
	const started = deferred();
	api.respond(fauxAssistantMessage([fauxThinking(secret), fauxToolCall("team_status", {})], { stopReason: "toolUse" }), async (_ctx, options) => {
		started.resolve();
		await waitForAbort(options?.signal);
		return fauxAssistantMessage("", { stopReason: "aborted" });
	}, fauxAssistantMessage("排队消息已回复。"));
	const beforeCancel = await act<TeamSnapshot>(api, "open");
	const cancelAck = await act<SendReceipt>(api, "send", { commandId: "cancel-turn", text: "长时间思考" });
	await started.promise;
	const queuedAck = await act<SendReceipt>(api, "send", { commandId: "queued-turn", text: "上一轮后回复" });
	const live = await act<TeamSnapshot>(api, "open");
	const routerReply = (message: TeamMessage) => message.turnId === cancelAck.turnId && message.role === "router";
	const queuedReply = (message: TeamMessage) => message.turnId === queuedAck.turnId && message.role === "router";
	assert.deepEqual(live.messages.find(routerReply)?.progress, { phase: "model" });
	assert.deepEqual(live.messages.find(queuedReply)?.progress, { phase: "queued" });
	const replay = await act<EventPage>(api, "events", { after: beforeCancel.cursor });
	const progressed = replay.events.flatMap(event => event.type === "message.updated" && routerReply(event.data.message as TeamMessage)
		? [event.data.message as TeamMessage] : []);
	assert.deepEqual(progressed.map(m => m.progress), [
		{ phase: "queued" }, { phase: "starting" }, { phase: "model" }, { phase: "reasoning" },
		{ phase: "tool", tool: "team_status" }, { phase: "starting" }, { phase: "model" },
	]);
	assert.ok(progressed.every(m => m.text === ""));
	assert.ok(!JSON.stringify(progressed).includes(secret));
	assert.equal((await act<{ cancelled: boolean }>(api, "router.cancel", { turnId: queuedAck.turnId })).cancelled, false);
	const cancelled = await act<{ cancelled: boolean }>(api, "router.cancel", { turnId: cancelAck.turnId });
	assert.equal(cancelled.cancelled, true);
	const stopping = await teamEvent(api, event => {
		const message = event.data.message as TeamMessage;
		return event.type === "message.updated" && routerReply(message) && message.progress?.phase === "stopping";
	});
	assert.equal((stopping.data.message as TeamMessage).text, "");
	const interrupted = await teamEvent(api, event => {
		const message = event.data.message as TeamMessage;
		return event.type === "message.updated" && routerReply(message) && message.state === "interrupted";
	});
	assert.equal((interrupted.data.message as TeamMessage).progress, undefined);
	await teamEvent(api, event => {
		const message = event.data.message as TeamMessage;
		return event.type === "message.updated" && queuedReply(message) && message.state === "completed";
	});
});
