import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createFauxCore, fauxAssistantMessage, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import type { Gateway } from "../src/gateway/gateway.ts";
import { Llm } from "../src/modules/llm.ts";
import { expectRpcError, RpcFailure, startContractHarness } from "./api-contract/harness.ts";

const options = { id: "pomodoro" };
const modelId = "fixture-review";

async function setup(t: TestContext) {
	const provider = createFauxCore({ provider: "fixture-review" });
	const api = await startContractHarness(t, {
		dshWorkbench: true,
		gatewayTransport: (model, context, request) => provider.streamSimple(model as never, context as never, request),
	});
	assert.ok(api.core.dshBackend);
	const { id: channel } = await api.call<{ id: string }>("gateway.saveChannel", {
		name: "专注回顾合成渠道", api: "openai-completions", baseUrl: "http://fixture.invalid",
		models: [{ id: modelId, contextWindow: 32000, maxTokens: 1024, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
		keys: [{ secret: "fixture-key" }],
	});
	api.core.settings.update({ defaultModel: `df-${channel}/${modelId}` });
	return { api, channel, provider };
}

function failure(code: string, message: RegExp) {
	return (error: unknown) => error instanceof RpcFailure && error.code === code && message.test(error.message);
}

function deferredReply() {
	let finish!: (text: string) => void;
	const reply = new Promise<ReturnType<typeof fauxAssistantMessage>>(resolve => {
		finish = text => resolve(fauxAssistantMessage(text));
	});
	return { reply, finish };
}

test("explicit focus reviews share one local DSH request, bill the selected channel, and leave memory and sessions alone", { timeout: 30_000 }, async t => {
	const { api, channel, provider } = await setup(t);
	const stream = t.mock.method(api.core.cordis.llm, "stream");
	await expectRpcError(api.call("modules.review", options), "unavailable");
	await api.call("plugins.install", options);
	await api.call("modules.settings", { ...options, focusMinutes: 31, breakMinutes: 9 });
	await api.call("modules.action", { ...options, action: "start", phase: "focus" });
	await api.call("memory.save", { content: "内部记忆标记：松柏手稿", scope: "global", pinned: true });
	assert.equal(provider.state.callCount, 0, "installation and running the timer do not request a model");
	const memoryRows = () => api.core.db.get<{ total: number }>("SELECT COUNT(*) AS total FROM memory_items")!.total;
	const sessionLogs = async () => (await readdir(join(api.sessionDir, ".dsh"), { recursive: true }).catch(() => [])).filter(file => file.endsWith(".jsonl"));
	const beforeMemory = memoryRows();
	const beforeLogs = await sessionLogs();

	let received: TranscriptContext | undefined;
	const response = deferredReply();
	provider.appendResponses([context => { received = context; return response.reply; }]);
	const first = api.call("modules.review", options);
	const second = api.call("modules.review", options);
	try {
		await api.call("modules.state", options);
		const input = await api.waitFor(() => received, 5000, "review model request");
		assert.equal(input.messages.filter(message => message.role === "user").length, 1);
		assert.ok(input.messages.every(message => message.role === "user" || message.role === "system"));
		assert.match(JSON.stringify(input.messages), /已完成的专注次数：0.*当前专注设置：31 分钟.*当前休息设置：9 分钟/);
		assert.doesNotMatch(JSON.stringify(input), /松柏手稿/);
		assert.equal(getCurrentTools(input.messages).length, 0);
		assert.equal(stream.mock.callCount(), 1);
		assert.equal(provider.state.callCount, 1);
	} finally { response.finish("  试着在下一轮只安排一件事。  "); }
	assert.deepEqual(await Promise.all([first, second]), [
		{ text: "试着在下一轮只安排一件事。" }, { text: "试着在下一轮只安排一件事。" },
	]);
	const entries = api.core.ledger!.entries();
	assert.equal(entries.length, 1);
	const [usage] = entries;
	assert.deepEqual([usage!.channel, usage!.model, usage!.purpose, usage!.success, usage!.session_id, usage!.workspace],
		[channel, modelId, "auxiliary", 1, null, null]);
	assert.ok(usage!.input && usage!.output);
	assert.equal(memoryRows(), beforeMemory);
	assert.deepEqual(await sessionLogs(), beforeLogs);

	provider.appendResponses([() => { throw new Error("fixture model unavailable"); }, fauxAssistantMessage("下一轮先留出休息时间。")]);
	await assert.rejects(api.call("modules.review", options), failure("review_failed", /重试/));
	assert.deepEqual(await api.call("modules.review", options), { text: "下一轮先留出休息时间。" });
	assert.deepEqual(api.core.ledger!.entries().map(row => row.success).sort(), [0, 1, 1]);
});

test("disabling and removing cancel the model signal without waiting for a late reply", { timeout: 30_000 }, async t => {
	const { api, provider } = await setup(t);
	await api.call("plugins.install", options);
	for (const [index, action] of ["disable", "remove"].entries()) {
		let signal: AbortSignal | undefined;
		const response = deferredReply();
		provider.appendResponses([(_context, request) => { signal = request?.signal; return response.reply; }]);
		const cancelled = assert.rejects(api.call("modules.review", options), failure("unavailable", /取消/));
		try {
			const live = await api.waitFor(() => signal, 5000, `${action} review signal`);
			assert.equal(live.aborted, false);
			await api.call(`plugins.${action}`, options);
			await cancelled;
			assert.equal(live.aborted, true);
			await expectRpcError(api.call("modules.review", options), "unavailable");
			assert.equal(provider.state.callCount, index + 1);
			const entries = api.core.ledger!.entries();
			assert.equal(entries.length, index + 1);
			assert.ok(entries.every(entry => entry.success === 0 && entry.completed_at !== null));
		} finally { response.finish("停用后才返回的合成回复"); }
		if (action === "disable") await api.call("plugins.enable", options);
	}
});

test("cancelling during channel credential lookup closes the DSH request before provider dispatch", { timeout: 30_000 }, async t => {
	const { api, channel, provider } = await setup(t);
	const gateway = api.core.cordis.get("dfGateway") as Gateway;
	const llm = new Llm(api.core);
	llm.extendRuntime = runtime => gateway.installRuntime(runtime);
	// Hold the lookup after stream setup, without flags or actual credential I/O in the test.
	const lookup = gateway as unknown as { pickKey(): Promise<{ id: string; secret: string }> };
	let inLookup = false;
	let finishLookup!: () => void;
	const ready = new Promise<void>(resolve => { finishLookup = resolve; });
	t.mock.method(lookup, "pickKey", async () => {
		inLookup = true;
		await ready;
		return { id: "fixture", secret: "fixture-key" };
	});
	const controller = new AbortController();
	const result = assert.rejects(llm.complete("合成取消请求", { signal: controller.signal }), { name: "AbortError" });
	try {
		await api.waitFor(() => inLookup, 5000, "credential lookup");
		controller.abort();
	} finally { finishLookup(); }
	await result;
	assert.equal(provider.state.callCount, 0);
	assert.deepEqual(api.core.db.all("SELECT id FROM gateway_requests WHERE channel=?", channel), []);
	const [entry, ...others] = api.core.ledger!.entries();
	assert.equal(others.length, 0);
	assert.equal(entry!.success, 0);
	assert.ok(entry!.completed_at !== null);
});
