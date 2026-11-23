import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import type { Job } from "../../src/backup/backup.ts";
import { applyPendingRestore } from "../../src/backup/switch.ts";
import { ModuleConversations } from "../../src/dsh/capabilities/conversation/index.ts";
import type { ConversationRuntime, ConversationSnapshot, ModuleConversationHandle } from "../../src/dsh/capabilities/conversation/contracts.ts";
import type { ModuleHost } from "../../src/dsh/plugins/desktop-module.ts";
import { PomodoroTimer } from "../../src/dsh/plugins/packages/pomodoro/timer.ts";
import type { Report, Source } from "../../src/dsh/plugins/packages/research-dossier/evidence.ts";
import { expectRpcError, startContractHarness, type ContractClient } from "../api-contract/harness.ts";

const moduleId = "research-dossier";
const publicFixture = [
	{ name: "台架甲.md", text: "负载较高时排队延迟 42 ms，温度为 24 ℃。" },
	{ name: "台架乙.md", text: "负载较低时排队延迟 26 ms，温度为 24 ℃。" },
];
const image = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAE0lEQVQImWP4z8DwnwGM/zMwAAAf7gP9qS/A4gAAAABJRU5ErkJggg==" };

interface Snapshot {
	version: 1;
	moduleId: string;
	sessionId: string;
	resourceId: string;
	revision: number;
	activeTurnId: string | null;
	lastTurn: { turnId: string; status: string; error?: string } | null;
	messages: { text: string; role: string; attachments?: { attachmentId: string }[]; toolResults?: { eventId: string; name: string }[] }[];
}

async function createReport(api: ContractClient, label: string, fixture = publicFixture) {
	const { sources } = await api.call<{ sources: Source[] }>("modules.action", {
		id: moduleId, action: "import", files: fixture,
	});
	const { reports } = await api.call<{ reports: Report[] }>("modules.research", {
		id: moduleId, question: label, sourceIds: sources.slice(-fixture.length).map(source => source.id),
	});
	return reports[0]!;
}

const open = (api: ContractClient, resourceId: string, owner = moduleId) =>
	api.call<Snapshot>("modules.conversation.open", { moduleId: owner, resourceId });
const send = (api: ContractClient, session: Snapshot, text: string, turnId = randomUUID(), images?: unknown[]) =>
	api.call<Snapshot>("modules.conversation.send", { moduleId: session.moduleId, sessionId: session.sessionId, turnId, text, images });
const finish = async (api: ContractClient, turnId: string) =>
	(await api.waitForEvent("module.conversation", event => event.kind === "finished" && event.turnId === turnId)).snapshot as Snapshot;

test("the report has its own authenticated conversation, scoped tools and durable follow-ups", { timeout: 60_000 }, async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	const stranger = await api.connect();
	const mock = t.mock.method(api.core.cordis.llm, "stream");
	await api.call("plugins.install", { id: moduleId });
	const report = await createReport(api, "排队延迟差异");
	const otherReport = await createReport(api, "另一组排队延迟", [
		{ name: "私有试验甲.md", text: "排队延迟标注 SECRET_FIXTURE_A：134 ms。" },
		{ name: "私有试验乙.md", text: "排队延迟标注 SECRET_FIXTURE_B：136 ms。" },
	]);
	await open(stranger, otherReport.id);
	const initial = await open(api, report.id);
	assert.deepEqual(initial, { version: 1, moduleId, resourceId: report.id, sessionId: initial.sessionId,
		revision: 0, messages: [], activeTurnId: null, lastTurn: null });
	assert.equal(api.faux.state.callCount, 0);
	await expectRpcError(api.call("modules.conversation.open", { moduleId, resourceId: randomUUID() }), "not_found");

	const supervisor = api.core.module(ModuleConversations)!;
	supervisor.bind("independent-fixture", { resource: () => ({ system: "第二个消费方。", tools: [] }) });
	const independent = await open(stranger, report.id, "independent-fixture");
	assert.notEqual(independent.sessionId, initial.sessionId);
	await expectRpcError(stranger.call("modules.conversation.cancel", { moduleId: "independent-fixture", sessionId: initial.sessionId, turnId: randomUUID() }), "not_found");

	const turn1 = randomUUID();
	api.respond(
		context => {
			const tools = getCurrentTools(context.messages);
			assert.deepEqual(tools?.map(tool => tool.name).sort(), ["research_read_evidence", "research_read_report"]);
			return fauxAssistantMessage([fauxToolCall("research_read_report", {})], { stopReason: "toolUse" });
		},
		context => {
			assert.match(JSON.stringify(context.messages.at(-1)), /\[1\.1\]/);
			assert.doesNotMatch(JSON.stringify(context), /SECRET_FIXTURE/);
			return fauxAssistantMessage([fauxToolCall("research_read_evidence", { reference: "[1.1]" })], { stopReason: "toolUse" });
		},
		context => {
			const msg = context.messages.at(-1);
			assert.equal(msg?.role, "toolResult");
			if (msg?.role === "toolResult") {
				const citation = report.findings[0]!.citations[0]!;
				const block = msg.content[0]!;
				assert.ok(block.type === "text");
				assert.deepEqual(JSON.parse(block.text), { reference: "[1.1]", reportId: report.id, ...citation });
			}
			return fauxAssistantMessage("第一轮：排队延迟有差异。[1.1]");
		},
	);
	const pending = await send(api, initial, "两组差在哪？", turn1, [image]);
	assert.equal(pending.activeTurnId, turn1);
	const first = await finish(api, turn1);
	assert.equal(first.lastTurn?.status, "completed", first.lastTurn?.error);
	assert.deepEqual(first.messages.map(message => message.text), ["两组差在哪？", "第一轮：排队延迟有差异。[1.1]"]);
	const pushes = api.events.filter(event => event.event === "module.conversation" && event.turnId === turn1);
	assert.ok(pushes.some(event => event.kind === "delta" && typeof event.text === "string" && event.text.length > 0));
	assert.ok(pushes.every((event, index) => Number(event.revision) > Number(pushes[index - 1]?.revision ?? pending.revision)));
	assert.equal(stranger.events.some(event => event.event === "module.conversation" && event.sessionId === first.sessionId), false);
	assert.equal((await send(api, first, "两组差在哪？", turn1)).revision, first.revision);
	await expectRpcError(send(api, first, "换了一条消息", turn1), "conflict");
	const evidence = first.messages[1]!.toolResults!.find(event => event.name === "research_read_evidence")!;
	const wire = { moduleId, sessionId: first.sessionId, turnId: turn1, eventId: evidence.eventId };
	assert.match(JSON.stringify(await api.call("modules.conversation.toolResult", wire)), /research_read_evidence/);
	assert.equal(api.core.ledger!.entries().filter(entry => entry.session_id === first.sessionId && entry.run_id === turn1 && entry.workspace === "module:research-dossier").length, 3);
	assert.equal(mock.mock.callCount(), 0, "independent conversations run in their own temporary Cordis context");

	await api.close();
	await stranger.close();
	await api.core.shutdown();
	const reopened = await startContractHarness(t, { dshWorkbench: true }, api.dir);
	try {
		const resumed = await open(reopened, report.id);
		assert.deepEqual(resumed, first);
		const id = resumed.messages[0]!.attachments![0]!.attachmentId;
		const attachment = await reopened.call<{ mimeType: string; base64: string }>("modules.conversation.attachment",
			{ moduleId, sessionId: resumed.sessionId, attachmentId: id });
		assert.equal(attachment.mimeType, "image/png");
		assert.ok(Buffer.from(attachment.base64, "base64").length > 0);
		await expectRpcError(reopened.call("modules.conversation.attachment",
			{ moduleId, sessionId: (await open(reopened, otherReport.id)).sessionId, attachmentId: id }), "not_found");
		reopened.respond(context => {
			const messages = JSON.stringify(context.messages);
			assert.match(messages, /两组差在哪？/);
			assert.match(messages, /第一轮：排队延迟有差异/);
			assert.ok(context.messages.some(message => message.role === "toolResult"));
			assert.ok(context.messages.some(message => message.role === "user" && Array.isArray(message.content) && message.content.some(block => block.type === "image")));
			return fauxAssistantMessage("第二轮：两份资料的温度相同。[1.1]");
		});
		const turn2 = randomUUID();
		await send(reopened, resumed, "温度一样吗？", turn2);
		const second = await finish(reopened, turn2);
		assert.equal(second.lastTurn?.status, "completed", second.lastTurn?.error);
		assert.equal(second.sessionId, resumed.sessionId);
		assert.equal(second.messages.at(-1)?.text, "第二轮：两份资料的温度相同。[1.1]");
		assert.equal(reopened.faux.state.callCount, 1, "historical tools were never executed again");
	} finally {
		await reopened.close();
		await reopened.core.shutdown();
	}
});

test("one module can cancel independently and runtime candidates cannot erase old tools or attachments", { timeout: 60_000 }, async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	await api.call("plugins.install", { id: moduleId });
	const report = await createReport(api, "准备运行时替换");
	const initial = await open(api, report.id);
	const service = api.core.module(ModuleConversations)!;
	service.bind("independent-fixture", { resource: () => ({ system: "另一个模块", tools: [] }) });
	const other = await open(api, report.id, "independent-fixture");
	let requestStarted!: () => void;
	const requested = new Promise<void>(resolve => { requestStarted = resolve; });
	let signalAborted!: () => void;
	const aborted = new Promise<void>(resolve => { signalAborted = resolve; });
	api.respond(
		async (_context, options) => {
			requestStarted();
			assert.ok(options?.signal);
			const { signal } = options;
			if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
			signalAborted();
			return fauxAssistantMessage("这个回答不会完成");
		},
		fauxAssistantMessage("独立模块正常回答"),
	);
	const turnId = randomUUID();
	await send(api, initial, "请等待取消。", turnId);
	await requested;
	const otherTurn = randomUUID();
	await send(api, other, "独立会话问题", otherTurn);
	const cancelled = await api.call<Snapshot>("modules.conversation.cancel", { moduleId, sessionId: initial.sessionId, turnId });
	await aborted;
	assert.equal(cancelled.lastTurn?.status, "cancelled");
	assert.equal((await finish(api, otherTurn)).messages.at(-1)?.text, "独立模块正常回答");

	const seeded = randomUUID();
	api.respond(fauxAssistantMessage([fauxToolCall("research_read_report", {})], { stopReason: "toolUse" }),
		fauxAssistantMessage("旧版读取了报告。[1.1]"));
	await send(api, initial, "先读旧报告", seeded, [image]);
	const old = await finish(api, seeded);
	assert.equal(old.lastTurn?.status, "completed", old.lastTurn?.error);
	const event = old.messages.at(-1)!.toolResults![0]!;
	const fallback = service.status(moduleId)!.runtime;
	const bad: ConversationRuntime = {
		id: "test.incompatible", version: "1", interfaceVersion: 99, dataVersions: [1], supportsImages: true,
		acceptsToolHistory: () => false, run: async () => { throw new Error("incompatible should not run"); },
	};
	service.registerRuntime(bad);
	service.selectRuntime(moduleId, bad);
	assert.deepEqual(service.status(moduleId)?.runtime, fallback);
	assert.match(service.status(moduleId)?.rejectedRuntime?.reason ?? "", /接口版本/);
	const noImages = { ...bad, id: "test.no-attachments", interfaceVersion: 1, supportsImages: false };
	service.registerRuntime(noImages);
	service.selectRuntime(moduleId, noImages);
	assert.match(service.status(moduleId)?.rejectedRuntime?.reason ?? "", /图片附件/);
	assert.deepEqual(service.status(moduleId)?.runtime, fallback);

	let validated = false;
	const brokenReplay = { ...bad, id: "test.failed-replay", interfaceVersion: 1, validateReplay: () => {
		validated = true;
		throw new Error("old receipt couldn't be decoded");
	} };
	const beforeValidation = api.faux.state.callCount;
	service.registerRuntime(brokenReplay);
	const beforeFailure = api.events.length;
	service.selectRuntime(moduleId, brokenReplay);
	await api.waitForEvent("plugins.changed", event => event.id === moduleId, beforeFailure);
	assert.ok(validated);
	assert.equal(api.faux.state.callCount, beforeValidation);
	assert.match(service.status(moduleId)?.rejectedRuntime?.reason ?? "", /未能读取现有会话记录/);
	assert.deepEqual(service.status(moduleId)?.runtime, fallback);
	await api.call("plugins.disable", { id: moduleId });
	await api.call("plugins.enable", { id: moduleId });
	const management = await api.call<{ plugins: { id: string; conversation?: { rejectedRuntime?: { id: string; reason: string } } }[] }>("plugins.list");
	assert.equal(management.plugins.find(plugin => plugin.id === moduleId)?.conversation?.rejectedRuntime?.id, brokenReplay.id);

	const next = { id: "test.dsh.next", version: "2" };
	service.registerDshRuntime(next, () => false);
	const beforeSwitch = api.events.length;
	service.selectRuntime(moduleId, next);
	await api.waitForEvent("plugins.changed", event => event.id === moduleId, beforeSwitch);
	assert.deepEqual(service.status(moduleId)?.runtime, { id: next.id, version: next.version });
	assert.deepEqual(service.status("independent-fixture")?.runtime, fallback);
	api.respond(context => {
		const messages = JSON.stringify(context.messages);
		assert.ok(context.messages.every(message => message.role !== "toolResult"));
		assert.match(messages, /historical_tool_result/);
		assert.match(messages, new RegExp(initial.sessionId));
		assert.match(messages, new RegExp(event.eventId));
		assert.ok(context.messages.some(message => message.role === "user" && Array.isArray(message.content) && message.content.some(block => block.type === "image")));
		return fauxAssistantMessage("新运行时继续回答。[1.1]");
	});
	const runtimeTurn = randomUUID();
	await send(api, initial, "换运行时继续读", runtimeTurn);
	const replaced = await finish(api, runtimeTurn);
	assert.equal(replaced.lastTurn?.status, "completed", replaced.lastTurn?.error);
	assert.equal(replaced.sessionId, old.sessionId);
	assert.equal(replaced.messages.at(-1)?.text, "新运行时继续回答。[1.1]");
	assert.deepEqual(replaced.messages.slice(0, old.messages.length), old.messages);
	assert.ok(await api.call("modules.conversation.toolResult", { moduleId, sessionId: initial.sessionId, turnId: seeded, eventId: event.eventId }));
});

test("product modules get a default owned conversation and the optional installed memory", async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	await api.call("plugins.install", { id: "pomodoro" });
	await api.call("plugins.install", { id: "learning-assistant" });
	const list = await api.call<{ plugins: { id: string; conversation?: { defaultResourceId?: string; memory?: string } }[] }>("plugins.list");
	for (const owner of ["workbench", "butterfly", "pomodoro"]) {
		assert.deepEqual(list.plugins.find(plugin => plugin.id === owner)?.conversation?.defaultResourceId, "module");
		await expectRpcError(open(api, "other", owner), "not_found");
	}
	const workbench = await open(api, "module", "workbench");
	const tomato = await open(api, "module", "pomodoro");
	const memory = (session: Snapshot) => ({ moduleId: session.moduleId, sessionId: session.sessionId });
	await api.call("modules.conversation.memory.remember", { ...memory(workbench), content: "我喜欢简洁中文", kind: "preference" });
	await api.call("modules.conversation.memory.remember", { ...memory(tomato), content: "番茄钟标记 TIMER_PRIVATE_XYZ", scope: "module" });
	assert.match(JSON.stringify(await api.call("modules.conversation.memory.list", memory(tomato))), /TIMER_PRIVATE_XYZ/);
	assert.doesNotMatch(JSON.stringify(await api.call("modules.conversation.memory.list", memory(workbench))), /TIMER_PRIVATE_XYZ/);
	const memorySnapshot = async (session: Snapshot) =>
		api.call<{ text: string }>("modules.conversation.memory.snapshot", { ...memory(session), query: "番茄钟标记 TIMER_PRIVATE_XYZ" });
	assert.match((await memorySnapshot(tomato)).text, /TIMER_PRIVATE_XYZ/);
	assert.doesNotMatch((await memorySnapshot(workbench)).text, /TIMER_PRIVATE_XYZ/);
	assert.equal(api.faux.state.callCount, 0);
	await api.call("settings.update", { memoryEnabled: false });
	await expectRpcError(memorySnapshot(tomato), "unavailable");
	await api.call("settings.update", { memoryEnabled: true });

	await api.call("plugins.disable", { id: "workbench" });
	await expectRpcError(open(api, "module", "workbench"), "unavailable");
	api.respond(context => {
		assert.deepEqual(getCurrentTools(context.messages), []);
		assert.match(JSON.stringify(context), /番茄钟/);
		return fauxAssistantMessage("番茄钟默认对话可用。");
	});
	const turnId = randomUUID();
	await send(api, tomato, "请简短说说番茄钟。", turnId);
	assert.equal((await finish(api, turnId)).lastTurn?.status, "completed");
	await api.call("plugins.enable", { id: "workbench" });
	assert.equal((await open(api, "module", "workbench")).sessionId, workbench.sessionId);
});

test("a mounted module's backend can start, read and stop its own default conversation", { timeout: 30_000 }, async t => {
	const api = await startContractHarness(t, { builtinModules: [], dshWorkbench: true });
	const mounts: { handle: ModuleConversationHandle; session: Promise<ConversationSnapshot> }[] = [];
	const originalActivate = PomodoroTimer.prototype.activate;
	t.mock.method(PomodoroTimer.prototype, "activate", function (this: PomodoroTimer) {
		originalActivate.call(this);
		// Observe the host passed by the real Cordis package mount.
		const { conversations: handle } = Reflect.get(this, "host") as ModuleHost;
		mounts.push({ handle, session: handle.open("module") });
	});
	await api.call("plugins.install", { id: "pomodoro" });
	const granted = mounts[0]!;
	assert.ok(granted);
	const { handle } = granted;
	const session = await granted.session;
	assert.equal(session.moduleId, "pomodoro");
	assert.equal(api.faux.state.callCount, 0);
	await api.call("plugins.install", { id: moduleId });
	const report = await createReport(api, "研究报告只供自己的会话读取");
	const foreign = await open(api, report.id);
	await assert.rejects(handle.snapshot(foreign.sessionId), { code: "not_found" });
	await assert.rejects(handle.memory.snapshot(foreign.sessionId), { code: "not_found" });
	await assert.rejects(handle.open(report.id), { code: "not_found" });
	await assert.rejects(handle.cancel(foreign.sessionId, randomUUID()), { code: "not_found" });
	await assert.rejects(handle.send({ sessionId: foreign.sessionId, turnId: randomUUID(), text: "越界" }), { code: "not_found" });

	const { sessionId } = session;
	const marker = "番茄钟后台任务专用规则";
	await handle.memory.remember(sessionId, { content: marker, scope: "module" });
	assert.match((await handle.memory.snapshot(sessionId, marker)).text, /番茄钟后台任务专用规则/);
	assert.ok((await handle.memory.list(sessionId)).some(item => item.content === marker));
	api.respond(context => {
		assert.match(JSON.stringify(context), /番茄钟后台任务专用规则/);
		return fauxAssistantMessage("后台任务收到答复");
	});
	const completed = await handle.run({ sessionId, turnId: randomUUID(), text: marker });
	assert.equal(completed.turn.status, "completed");
	assert.equal(completed.snapshot.messages.at(-1)?.text, "后台任务收到答复");
	assert.deepEqual(await handle.snapshot(sessionId), completed.snapshot);

	let markStarted!: () => void;
	const started = new Promise<void>(resolve => { markStarted = resolve; });
	api.respond(async (_context, options) => {
		assert.ok(options?.signal);
		const { signal } = options;
		markStarted();
		if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
		return fauxAssistantMessage("停止后台任务");
	});
	const turnId = randomUUID();
	const task = handle.run({ sessionId, turnId, text: "等待取消" });
	await started;
	assert.equal((await handle.cancel(sessionId, turnId)).lastTurn?.status, "cancelled");
	assert.equal((await task).turn.status, "cancelled");

	await api.call("plugins.disable", { id: "pomodoro" });
	await assert.rejects(handle.snapshot(sessionId), { code: "unavailable" });
	await api.call("plugins.enable", { id: "pomodoro" });
	assert.equal((await mounts[1]!.session).sessionId, sessionId);
	await assert.rejects(handle.memory.snapshot(sessionId), { code: "unavailable" });
});

test("backup and restore preserve a report conversation and its scoped attachment", { timeout: 60_000 }, async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	await api.call("plugins.install", { id: moduleId });
	const report = await createReport(api, "带图追问的备份");
	const session = await open(api, report.id);
	const turn = randomUUID();
	api.respond(fauxAssistantMessage("图片已收到。[1.1]"));
	await send(api, session, "带上图片一起看", turn, [image]);
	const recorded = await finish(api, turn);
	assert.equal(recorded.lastTurn?.status, "completed");
	const attachment = { moduleId, sessionId: session.sessionId, attachmentId: recorded.messages[0]!.attachments![0]!.attachmentId };
	const oldImage = await api.call("modules.conversation.attachment", attachment);
	const backupPath = join(api.dir, "模块对话.dfbackup");
	const job = async (client: ContractClient, method: string, params: Record<string, unknown>) => {
		const started = await client.call<Job>(method, params);
		const event = await client.waitForEvent("backup.job", event => {
			const job = event.job as Job;
			return job.id === started.id && job.status !== "running";
		});
		const finished = event.job as Job;
		assert.equal(finished.status, "done", finished.error ?? undefined);
	};
	await job(api, "backup.export", { path: backupPath });
	const newProfile = await startContractHarness(t, { dshWorkbench: true });
	await job(newProfile, "backup.stage", { path: backupPath });
	await job(newProfile, "backup.apply", {});
	await newProfile.close();
	await newProfile.core.shutdown();
	assert.equal(applyPendingRestore(newProfile.core.paths)?.ok, true);
	const recovered = await startContractHarness(t, { dshWorkbench: true }, newProfile.dir);
	try {
		assert.deepEqual(await open(recovered, report.id), recorded);
		assert.deepEqual(await recovered.call("modules.conversation.attachment", attachment), oldImage);
	} finally {
		await recovered.close();
		await recovered.core.shutdown();
	}
});
