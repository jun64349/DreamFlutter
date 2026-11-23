import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import type { Job } from "../../src/backup/backup.ts";
import { applyPendingRestore } from "../../src/backup/switch.ts";
import { ModuleConversations } from "../../src/dsh/capabilities/conversation/index.ts";
import type { ConversationModule, ConversationRuntime, ConversationSnapshot } from "../../src/dsh/capabilities/conversation/contracts.ts";
import { RpcError } from "../../src/core.ts";
import { MemoryModule } from "../../src/modules/memory.ts";
import { expectRpcError, startContractHarness, type ContractClient, type ContractHarness } from "../api-contract/harness.ts";

const moduleId = "resource-fixture";
const currentId = "current-file";
const otherId = "private-file";
const currentText = "台架甲在负载较高时的排队延迟为 42 ms。";
const toolName = "fixture_read_file";

const fixture: ConversationModule = {
	resource(resourceId) {
		if (resourceId !== currentId && resourceId !== otherId) throw new RpcError("not_found", "样本不存在。");
		const text = resourceId === currentId ? currentText : "SECRET_FIXTURE_PRIVATE";
		return { system: "本轮只读当前资料。", tools: [{ historyVersion: 1, definition: {
			name: toolName, description: "读取已绑定的样本文件。", parameters: { type: "object", properties: {}, additionalProperties: false },
			output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: String(value) }] },
			async execute(_args, { signal }) {
				signal.throwIfAborted();
				return JSON.stringify({ resourceId, text });
			},
		} }] };
	},
};

function bindFixture(api: ContractHarness, memoryRequired = false): ModuleConversations {
	const service = api.core.module(ModuleConversations)!;
	const memory = api.core.module(MemoryModule)?.bindModule(moduleId, () => true);
	service.bind(moduleId, { ...fixture, memory: memoryRequired ? "required" : "optional" }, memory);
	return service;
}

const image = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAE0lEQVQImWP4z8DwnwGM/zMwAAAf7gP9qS/A4gAAAABJRU5ErkJggg==" };

type Snapshot = ConversationSnapshot;

const open = (api: ContractClient, resourceId: string, owner = moduleId) =>
	api.call<Snapshot>("modules.conversation.open", { moduleId: owner, resourceId });
const send = (api: ContractClient, session: Snapshot, text: string, turnId = randomUUID(), images?: unknown[]) =>
	api.call<Snapshot>("modules.conversation.send", { moduleId: session.moduleId, sessionId: session.sessionId, turnId, text, images });
const finish = async (api: ContractClient, turnId: string) =>
	(await api.waitForEvent("module.conversation", event => event.kind === "finished" && event.turnId === turnId)).snapshot as Snapshot;

test("a resource has its own authenticated conversation, scoped tools and durable follow-ups", { timeout: 60_000 }, async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	const stranger = await api.connect();
	const mock = t.mock.method(api.core.cordis.llm, "stream");
	const supervisor = bindFixture(api);
	await open(stranger, otherId);
	const initial = await open(api, currentId);
	assert.deepEqual(initial, { version: 1, moduleId, resourceId: currentId, sessionId: initial.sessionId,
		revision: 0, messages: [], activeTurnId: null, lastTurn: null });
	assert.equal(api.faux.state.callCount, 0);
	await expectRpcError(api.call("modules.conversation.open", { moduleId, resourceId: randomUUID() }), "not_found");

	supervisor.bind("independent-fixture", { resource: () => ({ system: "第二个消费方。", tools: [] }) });
	const independent = await open(stranger, currentId, "independent-fixture");
	assert.notEqual(independent.sessionId, initial.sessionId);
	await expectRpcError(stranger.call("modules.conversation.cancel", { moduleId: "independent-fixture", sessionId: initial.sessionId, turnId: randomUUID() }), "not_found");

	const turn1 = randomUUID();
	api.respond(
		context => {
			assert.deepEqual(getCurrentTools(context.messages).map(tool => tool.name), [toolName]);
			return fauxAssistantMessage([fauxToolCall(toolName, {})], { stopReason: "toolUse" });
		},
		context => {
			assert.doesNotMatch(JSON.stringify(context), /SECRET_FIXTURE/);
			const msg = context.messages.at(-1);
			assert.equal(msg?.role, "toolResult");
			if (msg?.role === "toolResult") {
				const block = msg.content[0]!;
				assert.ok(block.type === "text");
				assert.deepEqual(JSON.parse(block.text), { resourceId: currentId, text: currentText });
			}
			return fauxAssistantMessage("第一轮：排队延迟为 42 ms。");
		},
	);
	const pending = await send(api, initial, "排队延迟是多少？", turn1, [image]);
	assert.equal(pending.activeTurnId, turn1);
	const first = await finish(api, turn1);
	assert.equal(first.lastTurn?.status, "completed", first.lastTurn?.error);
	assert.deepEqual(first.messages.map(message => message.text), ["排队延迟是多少？", "第一轮：排队延迟为 42 ms。"]);
	const pushes = api.events.filter(event => event.event === "module.conversation" && event.turnId === turn1);
	assert.ok(pushes.some(event => event.kind === "delta" && typeof event.text === "string" && event.text.length > 0));
	assert.ok(pushes.every((event, index) => Number(event.revision) > Number(pushes[index - 1]?.revision ?? pending.revision)));
	assert.equal(stranger.events.some(event => event.event === "module.conversation" && event.sessionId === first.sessionId), false);
	assert.equal((await send(api, first, "排队延迟是多少？", turn1)).revision, first.revision);
	await expectRpcError(send(api, first, "换了一条消息", turn1), "conflict");
	const evidence = first.messages[1]!.toolResults!.find(event => event.name === toolName)!;
	const wire = { moduleId, sessionId: first.sessionId, turnId: turn1, eventId: evidence.eventId };
	assert.match(JSON.stringify(await api.call("modules.conversation.toolResult", wire)), new RegExp(toolName));
	assert.equal(api.core.ledger!.entries().filter(entry => entry.session_id === first.sessionId && entry.run_id === turn1 && entry.workspace === `module:${moduleId}`).length, 2);
	assert.equal(mock.mock.callCount(), 0, "independent conversations run in their own temporary Cordis context");

	await api.close();
	await stranger.close();
	await api.core.shutdown();
	const reopened = await startContractHarness(t, { dshWorkbench: true }, api.dir);
	try {
		bindFixture(reopened);
		const resumed = await open(reopened, currentId);
		assert.deepEqual(resumed, first);
		const id = resumed.messages[0]!.attachments![0]!.attachmentId;
		const attachment = await reopened.call<{ mimeType: string; base64: string }>("modules.conversation.attachment",
			{ moduleId, sessionId: resumed.sessionId, attachmentId: id });
		assert.equal(attachment.mimeType, "image/png");
		assert.ok(Buffer.from(attachment.base64, "base64").length > 0);
		await expectRpcError(reopened.call("modules.conversation.attachment",
			{ moduleId, sessionId: (await open(reopened, otherId)).sessionId, attachmentId: id }), "not_found");
		reopened.respond(context => {
			const messages = JSON.stringify(context.messages);
			assert.match(messages, /排队延迟是多少？/);
			assert.match(messages, /第一轮：排队延迟为 42 ms/);
			assert.ok(context.messages.some(message => message.role === "toolResult"));
			assert.ok(context.messages.some(message => message.role === "user" && Array.isArray(message.content) && message.content.some(block => block.type === "image")));
			return fauxAssistantMessage("第二轮：保留了之前的资料。");
		});
		const turn2 = randomUUID();
		await send(reopened, resumed, "上次记录是多少？", turn2);
		const second = await finish(reopened, turn2);
		assert.equal(second.lastTurn?.status, "completed", second.lastTurn?.error);
		assert.equal(second.sessionId, resumed.sessionId);
		assert.equal(second.messages.at(-1)?.text, "第二轮：保留了之前的资料。");
		assert.equal(reopened.faux.state.callCount, 1, "historical tools were never executed again");
	} finally {
		await reopened.close();
		await reopened.core.shutdown();
	}
});

test("one module can cancel independently and runtime candidates cannot erase old tools or attachments", { timeout: 60_000 }, async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	const service = bindFixture(api);
	const initial = await open(api, currentId);
	service.bind("independent-fixture", { resource: () => ({ system: "另一个模块", tools: [] }) });
	const other = await open(api, currentId, "independent-fixture");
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
	api.respond(fauxAssistantMessage([fauxToolCall(toolName, {})], { stopReason: "toolUse" }),
		fauxAssistantMessage("旧版读取了资料。"));
	await send(api, initial, "先读旧资料", seeded, [image]);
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
	await service.unbind(moduleId);
	bindFixture(api);
	assert.equal(service.status(moduleId)?.rejectedRuntime?.id, brokenReplay.id);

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
		return fauxAssistantMessage("新运行时继续回答。");
	});
	const runtimeTurn = randomUUID();
	await send(api, initial, "换运行时继续读", runtimeTurn);
	const replaced = await finish(api, runtimeTurn);
	assert.equal(replaced.lastTurn?.status, "completed", replaced.lastTurn?.error);
	assert.equal(replaced.sessionId, old.sessionId);
	assert.equal(replaced.messages.at(-1)?.text, "新运行时继续回答。");
	assert.deepEqual(replaced.messages.slice(0, old.messages.length), old.messages);
	assert.ok(await api.call("modules.conversation.toolResult", { moduleId, sessionId: initial.sessionId, turnId: seeded, eventId: event.eventId }));
});

test("product modules get a default owned conversation and the optional installed memory", async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	const list = await api.call<{ plugins: { id: string; conversation?: { defaultResourceId?: string; memory?: string } }[] }>("plugins.list");
	for (const owner of ["workbench", "butterfly"]) {
		assert.deepEqual(list.plugins.find(plugin => plugin.id === owner)?.conversation?.defaultResourceId, "module");
		await expectRpcError(open(api, "other", owner), "not_found");
	}
	const workbench = await open(api, "module", "workbench");
	const butterfly = await open(api, "module", "butterfly");
	const memory = (session: Snapshot) => ({ moduleId: session.moduleId, sessionId: session.sessionId });
	await api.call("modules.conversation.memory.remember", { ...memory(workbench), content: "我喜欢简洁中文", kind: "preference" });
	await api.call("modules.conversation.memory.remember", { ...memory(butterfly), content: "蝶君标记 BUTTERFLY_PRIVATE_XYZ", scope: "module" });
	assert.match(JSON.stringify(await api.call("modules.conversation.memory.list", memory(butterfly))), /BUTTERFLY_PRIVATE_XYZ/);
	assert.doesNotMatch(JSON.stringify(await api.call("modules.conversation.memory.list", memory(workbench))), /BUTTERFLY_PRIVATE_XYZ/);
	const memorySnapshot = async (session: Snapshot) =>
		api.call<{ text: string }>("modules.conversation.memory.snapshot", { ...memory(session), query: "蝶君标记 BUTTERFLY_PRIVATE_XYZ" });
	assert.match((await memorySnapshot(butterfly)).text, /BUTTERFLY_PRIVATE_XYZ/);
	assert.doesNotMatch((await memorySnapshot(workbench)).text, /BUTTERFLY_PRIVATE_XYZ/);
	assert.equal(api.faux.state.callCount, 0);
	await api.call("settings.update", { memoryEnabled: false });
	await expectRpcError(memorySnapshot(butterfly), "unavailable");
	await api.call("settings.update", { memoryEnabled: true });

	await api.call("plugins.disable", { id: "workbench" });
	await expectRpcError(open(api, "module", "workbench"), "unavailable");
	api.respond(context => {
		assert.deepEqual(getCurrentTools(context.messages), []);
		assert.match(JSON.stringify(context), /蝶君/);
		return fauxAssistantMessage("蝶君默认对话可用。");
	});
	const turnId = randomUUID();
	await send(api, butterfly, "请简短说说蝶君。", turnId);
	assert.equal((await finish(api, turnId)).lastTurn?.status, "completed");
	await api.call("plugins.enable", { id: "workbench" });
	assert.equal((await open(api, "module", "workbench")).sessionId, workbench.sessionId);
});

test("a bound module's backend can start, read and stop its own default conversation", { timeout: 30_000 }, async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	const service = bindFixture(api);
	let activeMount = 0;
	const mount = () => {
		const id = ++activeMount;
		return service.forModule("butterfly", () => activeMount === id && api.core.builtinActive.butterfly);
	};
	const handle = mount();
	const session = await handle.open("module");
	assert.equal(session.moduleId, "butterfly");
	assert.equal(api.faux.state.callCount, 0);
	const foreign = await open(api, currentId);

	await assert.rejects(handle.snapshot(foreign.sessionId), { code: "not_found" });
	await assert.rejects(handle.memory.snapshot(foreign.sessionId), { code: "not_found" });
	await assert.rejects(handle.open(currentId), { code: "not_found" });
	await assert.rejects(handle.cancel(foreign.sessionId, randomUUID()), { code: "not_found" });
	await assert.rejects(handle.send({ sessionId: foreign.sessionId, turnId: randomUUID(), text: "越界" }), { code: "not_found" });

	const { sessionId } = session;
	const marker = "蝶君后台任务专用规则";
	await handle.memory.remember(sessionId, { content: marker, scope: "module" });
	assert.match((await handle.memory.snapshot(sessionId, marker)).text, /蝶君后台任务专用规则/);
	assert.ok((await handle.memory.list(sessionId)).some(item => item.content === marker));
	api.respond(context => {
		assert.match(JSON.stringify(context), /蝶君后台任务专用规则/);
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

	await api.call("plugins.disable", { id: "butterfly" });
	await assert.rejects(handle.snapshot(sessionId), { code: "unavailable" });
	await api.call("plugins.enable", { id: "butterfly" });
	assert.equal((await mount().open("module")).sessionId, sessionId);
	await assert.rejects(handle.memory.snapshot(sessionId), { code: "unavailable" });
});

test("a resource requiring memory stays readable and can resume sending after memory is restored", async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	bindFixture(api, true);
	const session = await open(api, currentId);
	await api.call("settings.update", { memoryEnabled: false });
	assert.equal((await open(api, currentId)).sessionId, session.sessionId);
	await expectRpcError(send(api, session, "继续阅读"), "unavailable");
	assert.equal(api.faux.state.callCount, 0);
	await api.call("settings.update", { memoryEnabled: true });
	const id = randomUUID();
	api.respond(fauxAssistantMessage("现在可以继续。"));
	await send(api, session, "继续阅读", id);
	assert.equal((await finish(api, id)).lastTurn?.status, "completed");
});

test("backup and restore preserve a built-in module conversation and its scoped attachment", { timeout: 60_000 }, async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	const session = await open(api, "module", "workbench");
	const turn = randomUUID();
	api.respond(fauxAssistantMessage("图片已收到。"));
	await send(api, session, "带上图片一起看", turn, [image]);
	const recorded = await finish(api, turn);
	assert.equal(recorded.lastTurn?.status, "completed");
	const attachment = { moduleId: session.moduleId, sessionId: session.sessionId, attachmentId: recorded.messages[0]!.attachments![0]!.attachmentId };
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
		assert.deepEqual(await open(recovered, "module", "workbench"), recorded);
		assert.deepEqual(await recovered.call("modules.conversation.attachment", attachment), oldImage);
	} finally {
		await recovered.close();
		await recovered.core.shutdown();
	}
});
