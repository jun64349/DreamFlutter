import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createFauxCore, fauxAssistantMessage, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import type { Transport } from "../src/gateway/gateway.ts";
import { textOf } from "../src/runs.ts";
import { expectKeys, expectRpcError, startContractHarness, type ContractClient } from "./api-contract/harness.ts";

const options = { id: "learning-assistant" };
const title = "排队理论";
const content = "服务能力固定时，利用率接近一，排队等待通常变长。";
const lesson = { explanation: "利用率越接近一，队列越难消化波动。", questions: ["利用率表示什么？", "利用率接近一时会怎样？", "如何改善等待？"] };
const answers = ["需求占用的容量", "等待变长", "增加服务能力"];
const feedback = "第 1 题抓住了容量比例。第 3 题还可以考虑平抑到达波动。";
const modelId = "fixture-learning";

interface RecordSummary {
	id: string;
	title: string;
	createdAt: number;
	updatedAt: number;
	status: "material" | "questions" | "answered" | "reviewed";
}
interface RecordDetails extends RecordSummary {
	content: string;
	explanation: string | null;
	questions: string[];
	answers: string[];
	feedback: string | null;
}
interface Snapshot {
	difficulty: string;
	records: RecordSummary[];
	activeRequest: { action: "explain" | "feedback"; recordId: string } | null;
}

async function setup(t: TestContext) {
	const provider = createFauxCore({ provider: modelId });
	const gatewayTransport: Transport = (model, context, request) => provider.streamSimple(model as never, context as never, request);
	const transport = { dshWorkbench: true, gatewayTransport };
	const api = await startContractHarness(t, transport);
	assert.ok(api.core.dshBackend);
	const { id: channel } = await api.call<{ id: string }>("gateway.saveChannel", {
		name: "学习合成渠道", api: "openai-completions", baseUrl: "http://fixture.invalid",
		models: [{ id: modelId, contextWindow: 32_000, maxTokens: 4000, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
		keys: [{ secret: "fixture-key" }],
	});
	api.core.settings.update({ defaultModel: `df-${channel}/${modelId}` });
	return { api, channel, provider, transport };
}

function deferredReply() {
	let finish!: (value: object) => void;
	const reply = new Promise<ReturnType<typeof fauxAssistantMessage>>(resolve => {
		finish = value => resolve(fauxAssistantMessage(JSON.stringify(value)));
	});
	return { reply, finish };
}

function modelInput(context: TranscriptContext): unknown {
	const input = context.messages.filter(message => message.role === "user");
	assert.equal(input.length, 1);
	assert.equal(getCurrentTools(context.messages).length, 0);
	return JSON.parse(textOf(input[0]!.content));
}

function getRecord(api: ContractClient, recordId: string) {
	return api.call<{ record: RecordDetails }>("modules.action", { ...options, action: "get", recordId });
}

function addRecord(api: ContractClient, fields = { title, content }) {
	return api.call<{ record: RecordDetails }>("modules.action", { ...options, action: "add", ...fields });
}

test("learning material, explanation, answers and feedback use the active bundle, DSH channel and durable record", { timeout: 45_000 }, async t => {
	const { api, channel, provider, transport } = await setup(t);
	const peer = await api.connect();
	const stream = t.mock.method(api.core.cordis.llm, "stream");
	await expectRpcError(api.call("modules.state", options), "unavailable");
	const { plugins } = await api.call<{ plugins: Record<string, unknown>[] }>("plugins.install", options);
	const plugin = plugins.find(row => row.id === options.id);
	assert.equal(plugin?.active, true);
	assert.deepEqual(plugin?.module, { id: options.id, view: options.id, settings: options.id });
	assert.deepEqual(await api.call("modules.state", options), { difficulty: "standard", records: [], activeRequest: null });
	await expectRpcError(api.call("modules.settings", { ...options, difficulty: "expert" }), "bad_request");
	await api.call("modules.settings", { ...options, difficulty: "advanced" });
	await expectRpcError(addRecord(api, { title, content: " ".repeat(3) }), "bad_request");
	await expectRpcError(addRecord(api, { title, content: "长".repeat(30_001) }), "bad_request");
	await api.call("memory.save", { content: "私人记忆标记：紫杉束线", scope: "global", pinned: true });
	const memoryRows = () => api.core.db.get<{ total: number }>("SELECT COUNT(*) AS total FROM memory_items")!.total;
	const sessionLogs = async () => (await readdir(join(api.sessionDir, ".dsh"), { recursive: true }).catch(() => [])).filter(file => file.endsWith(".jsonl"));
	const beforeMemory = memoryRows();
	const beforeLogs = await sessionLogs();

	const { record } = await addRecord(api);
	expectKeys(record, ["id", "title", "content", "createdAt", "updatedAt", "status", "explanation", "questions", "answers", "feedback"]);
	assert.equal(record.status, "material");
	assert.deepEqual(await addRecord(peer), { record });
	assert.equal(provider.state.callCount, 0);
	const explain = { ...options, action: "explain", recordId: record.id };
	const review = { ...options, action: "feedback", recordId: record.id, answers };
	await expectRpcError(api.call("modules.learn", review), "conflict");

	let input: TranscriptContext | undefined;
	const output = deferredReply();
	provider.appendResponses([context => { input = context; return output.reply; }]);
	const from = peer.events.length;
	const first = api.call<{ record: RecordDetails }>("modules.learn", explain);
	const second = peer.call("modules.learn", explain);
	const other = await addRecord(api, { title: "附加资料", content: "另一条材料不能随讲解串写。" });
	try {
		await peer.waitForEvent("modules.changed", event => event.id === options.id, from);
		const state = await peer.call<Snapshot>("modules.state", options);
		assert.deepEqual(state.activeRequest, { action: explain.action, recordId: record.id });
		assert.equal(state.records.length, 2);
		assert.equal(state.records.some(row => "content" in row), false);
		assert.deepEqual(modelInput(await api.waitFor(() => input)), { title, content, difficulty: "进阶，侧重推理、迁移和应用" });
		await expectRpcError(api.call("modules.learn", { ...explain, recordId: other.record.id }), "busy");
		assert.equal(provider.state.callCount, 1);
	} finally { output.finish(lesson); }
	const explained = await first;
	assert.deepEqual(await second, explained);
	assert.equal(explained.record.status, "questions");
	assert.deepEqual([explained.record.explanation, explained.record.questions], [lesson.explanation, lesson.questions]);
	assert.deepEqual(await getRecord(peer, other.record.id), other);

	await expectRpcError(api.call("modules.learn", { ...review, answers: ["只有一个答案"] }), "bad_request");
	const reviewOutput = deferredReply();
	let reviewInput: TranscriptContext | undefined;
	provider.appendResponses([context => { reviewInput = context; return reviewOutput.reply; }]);
	const pending = api.call<{ record: RecordDetails }>("modules.learn", review);
	const duplicate = peer.call("modules.learn", review);
	try {
		assert.deepEqual(modelInput(await api.waitFor(() => reviewInput)), { title, content, questions: lesson.questions, answers });
		const { record: submitted } = await getRecord(peer, record.id);
		assert.equal(submitted.status, "answered");
		assert.deepEqual(submitted.answers, answers);
		await expectRpcError(peer.call("modules.learn", { ...review, answers: ["新的内容", ...answers.slice(1)] }), "busy");
	} finally { reviewOutput.finish({ feedback }); }
	const reviewed = await pending;
	assert.deepEqual(await duplicate, reviewed);
	assert.equal(reviewed.record.status, "reviewed");
	assert.equal(reviewed.record.feedback, feedback);
	assert.deepEqual(await peer.call("modules.learn", review), reviewed);
	assert.equal(stream.mock.callCount(), 2);
	assert.equal(provider.state.callCount, 2);
	const entries = api.core.ledger!.entries();
	assert.equal(entries.length, 2);
	for (const entry of entries) {
		assert.deepEqual([entry.channel, entry.model, entry.purpose, entry.success, entry.session_id, entry.workspace],
			[channel, modelId, "auxiliary", 1, null, null]);
		assert.ok(entry.input && entry.output);
	}
	assert.equal(memoryRows(), beforeMemory);
	assert.deepEqual(await sessionLogs(), beforeLogs);

	await Promise.all([api.close(), peer.close()]);
	await api.core.shutdown();
	const reopened = await startContractHarness(t, transport, api.dir);
	try {
		assert.deepEqual(await getRecord(reopened, record.id), reviewed);
		assert.deepEqual(await getRecord(reopened, other.record.id), other);
		const state = await reopened.call<Snapshot>("modules.state", options);
		assert.equal(state.difficulty, "advanced");
		assert.equal(state.activeRequest, null);
		assert.deepEqual(state.records.map(row => row.status), ["reviewed", "material"]);
	} finally { await reopened.core.shutdown(); }
});

test("learning cancellation prevents late writes and keeps answers through failure, disablement and removal", { timeout: 45_000 }, async t => {
	const { api, provider } = await setup(t);
	await api.call("plugins.install", options);
	const { record } = await addRecord(api);
	const explain = { ...options, action: "explain", recordId: record.id };
	const review = { ...options, action: "feedback", recordId: record.id, answers };
	provider.appendResponses([fauxAssistantMessage(JSON.stringify({ explanation: "题目重复", questions: ["同一题", "同一题", "另一题"] }))]);
	await expectRpcError(api.call("modules.learn", explain), "learning_failed");
	assert.deepEqual(await getRecord(api, record.id), { record });

	for (const action of ["cancel", "disable", "remove"] as const) {
		const output = deferredReply();
		let signal: AbortSignal | undefined;
		provider.appendResponses([(_context, request) => { signal = request?.signal; return output.reply; }]);
		const pending = expectRpcError(api.call("modules.learn", explain), action === "cancel" ? "cancelled" : "unavailable");
		try {
			const live = await api.waitFor(() => signal, 5000, "learning signal");
			assert.equal(live.aborted, false);
			if (action === "cancel") {
				assert.deepEqual(await api.call("modules.action", { ...explain, action, recordId: "another-record" }), { cancelled: false });
				assert.equal(live.aborted, false);
				assert.deepEqual(await api.call("modules.action", { ...explain, action }), { cancelled: true });
			} else {
				const { plugins } = await api.call<{ plugins: { id: string; active: boolean; installed: boolean }[] }>(`plugins.${action}`, options);
				const plugin = plugins.find(row => row.id === options.id);
				assert.equal(plugin?.active, false);
				assert.equal(plugin?.installed, action === "disable");
				await expectRpcError(api.call("modules.state", options), "unavailable");
				await expectRpcError(api.call("modules.learn", explain), "unavailable");
				await api.call(action === "disable" ? "plugins.enable" : "plugins.install", options);
			}
			await pending;
			assert.equal(live.aborted, true);
			assert.equal((await api.call<Snapshot>("modules.state", options)).activeRequest, null);
		} finally { output.finish(lesson); }
		assert.deepEqual(await getRecord(api, record.id), { record });
	}

	provider.appendResponses([fauxAssistantMessage(JSON.stringify(lesson)), () => { throw new Error("fixture model unavailable"); }]);
	await api.call("modules.learn", explain);
	await expectRpcError(api.call("modules.learn", review), "learning_failed");
	await api.call("plugins.remove", options);
	await api.call("plugins.install", options);
	const { record: saved } = await getRecord(api, record.id);
	assert.equal(saved.status, "answered");
	assert.deepEqual(saved.answers, answers);
	assert.equal(saved.feedback, null);
	provider.appendResponses([fauxAssistantMessage(JSON.stringify({ feedback }))]);
	assert.equal((await api.call<{ record: RecordDetails }>("modules.learn", review)).record.feedback, feedback);
	assert.equal(provider.state.callCount, 7);
	const entries = api.core.ledger!.entries();
	assert.equal(entries.length, 7);
	assert.equal(entries.filter(entry => entry.success === 0).length, 4);
	assert.ok(entries.every(entry => entry.completed_at !== null));
});
