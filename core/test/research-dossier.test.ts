import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createSystemMessage } from "@deepseek-ai/dsh-llm";
import { createFauxCore, fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
import type { Report, Source } from "../src/dsh/plugins/packages/research-dossier/evidence.ts";
import type { Transport } from "../src/gateway/gateway.ts";
import { textOf } from "../src/runs.ts";
import { expectRpcError, startContractHarness, type ContractClient } from "./api-contract/harness.ts";

const options = { id: "research-dossier" };
const survey = { name: "现场观察.txt", text: "现场观察\r\n\r\n🧪 高负载时，排队延迟为 42 ms。\r\n" };
const lab = { name: "台架记录.md", text: "# 台架记录\r低负载时，排队延迟为 26 ms。\r本次台架保持温度不变。" };
const unrelated = { name: "污染对照.txt", text: "紫杉束线，只在另一个项目使用。" };
const question = "排队延迟有何差异？";

type Summary = Omit<Source, "text">;
interface Snapshot {
	sources: Summary[];
	reports: (Report & { sources: Summary[] })[];
	running: boolean;
}

function add(api: ContractClient, files: { name: string; text: string }[]) {
	return api.call<Snapshot>("modules.action", { ...options, action: "import", files });
}

function state(api: ContractClient) {
	return api.call<Snapshot>("modules.state", options);
}

function getSource(api: ContractClient, sourceId: string, reportId?: string) {
	return api.call<Source>("modules.action", { ...options, action: "source", sourceId, reportId });
}

async function verifyCitations(api: ContractClient, report: Report) {
	const citations = report.findings.flatMap(finding => finding.citations);
	assert.ok(new Set(citations.map(citation => citation.sourceId)).size >= 2);
	for (const citation of citations) {
		const source = await getSource(api, citation.sourceId, report.id);
		assert.equal(source.name, citation.sourceName);
		assert.equal(source.sha256, citation.sha256);
		assert.equal(source.sha256, createHash("sha256").update(source.text, "utf8").digest("hex"));
		assert.equal(source.text.slice(citation.startOffset, citation.endOffset), citation.quote);
		const lineNumber = (offset: number) => source.text.slice(0, offset).split(/\r\n|\r|\n/).length;
		assert.equal(citation.startLine, lineNumber(citation.startOffset));
		assert.equal(citation.endLine, lineNumber(citation.endOffset - 1));
	}
}

test("offline reports compare source measurements and keep exact originals after removal and restart", { timeout: 45_000 }, async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	const extract = (id = options.id) => api.call("modules.extractResearchFile", { id, name: "sample.pdf", base64: "??" });
	await expectRpcError(state(api), "unavailable");
	await expectRpcError(extract(), "unavailable");
	const installed = await api.call<{ plugins: { id: string; active: boolean; module: object }[] }>("plugins.install", options);
	const plugin = installed.plugins.find(plugin => plugin.id === options.id);
	assert.equal(plugin?.active, true);
	assert.deepEqual(plugin.module, { id: options.id, view: options.id });
	await expectRpcError(extract(), "invalid_params");
	await api.call("plugins.install", { id: "pomodoro" });
	await expectRpcError(extract("pomodoro"), "not_found");
	const children = () => [...api.core.cordis.registry.values()]
		.filter(runtime => ["dreamflutter-research-evidence", "dreamflutter-research-synthesis", "dreamflutter-research-workspace"].includes(runtime.name ?? ""))
		.flatMap(runtime => [...runtime.fibers]);
	const mounted = children();
	assert.equal(mounted.length, 3);
	assert.equal(api.core.cordis.get("dfResearchEvidence"), undefined);
	assert.equal(api.core.cordis.get("dfResearchSynthesis"), undefined);
	const measure = () => api.core.cordis.get("tokenMeter")?.estimateMessage(createSystemMessage("继续估算工作台请求"));
	const expectedTokens = measure();
	assert.ok(expectedTokens);
	await expectRpcError(add(api, [survey, { name: "坏文件.txt", text: " " }]), "bad_request");
	assert.deepEqual(await state(api), { sources: [], reports: [], running: false });
	const imported = await add(api, [survey, lab, unrelated]);
	assert.deepEqual(await add(api, [survey, lab]), imported);
	assert.equal(imported.sources[0]!.lineCount, 4);
	assert.equal(imported.sources[1]!.lineCount, 3);
	assert.equal(imported.sources.some(source => "text" in source), false);
	const [first, second, outside] = imported.sources.map(source => source.id) as [string, string, string];
	await expectRpcError(api.call("modules.research", { ...options, question, sourceIds: [first, first] }), "bad_request");
	await expectRpcError(api.call("modules.research", { ...options, question, sourceIds: [first, "missing"] }), "not_found");
	const reportState = await api.call<Snapshot>("modules.research", { ...options, question, sourceIds: [first, second] });
	assert.equal(reportState.running, false);
	const report = reportState.reports[0]!;
	assert.equal(report.mode, "local");
	assert.deepEqual(report.sourceIds, [first, second]);
	assert.deepEqual(report.sources.map(source => source.name), [survey.name, lab.name]);
	assert.ok(report.findings.some(finding => finding.citations.length === 2 && /42、26 ms/.test(finding.text)));
	assert.equal(api.faux.state.callCount, 0);
	assert.equal(api.core.ledger!.entries().length, 0);
	await verifyCitations(api, report);
	await expectRpcError(getSource(api, outside, report.id), "not_found");

	await api.call("modules.action", { ...options, action: "removeSource", sourceId: first });
	const revised = await add(api, [{ ...survey, text: "更新：新的导入显示 64 ms。" }]);
	assert.ok(revised.sources.some(source => source.name === survey.name && source.id !== first));
	assert.equal((await getSource(api, first, report.id)).text, survey.text);
	await api.call("plugins.disable", options);
	assert.equal(children().length, 0);
	assert.ok(mounted.every(fiber => fiber.uid === null));
	assert.equal(measure(), expectedTokens);
	await expectRpcError(state(api), "unavailable");
	await expectRpcError(extract(), "unavailable");
	await api.call("plugins.enable", options);
	await expectRpcError(extract(), "invalid_params");
	assert.equal(children().length, 3);
	assert.deepEqual(await state(api), revised);
	await api.call("plugins.remove", options);
	await expectRpcError(extract(), "unavailable");
	await api.call("plugins.install", options);
	await expectRpcError(extract(), "invalid_params");
	assert.deepEqual(await state(api), revised);

	await api.close();
	await api.core.shutdown();
	const reopened = await startContractHarness(t, { dshWorkbench: true }, api.dir);
	try {
		assert.deepEqual(await state(reopened), revised);
		await verifyCitations(reopened, report);
		await reopened.call("modules.action", { ...options, action: "deleteReport", reportId: report.id });
		assert.equal((await state(reopened)).reports.length, 0);
		await expectRpcError(getSource(reopened, first), "not_found");
		assert.equal((await getSource(reopened, second)).text, lab.text);
	} finally { await reopened.core.shutdown(); }
});

test("offline findings prefer observations to titles and boilerplate without losing the no-match fallback", { timeout: 45_000 }, async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	await api.call("plugins.install", options);
	const first = "高温循环五十次后，阀门未发现泄漏。";
	const second = "高温循环五十次后，阀门出现少量泄漏。";
	// The repeated template even uses the question's own terminology.
	const template = "高温循环试验按统一阀门泄漏模板记录。";
	const files = [
		{ name: "甲组.pdf", text: `【PDF 第 1 页】\r\n高温循环阀门泄漏 · 甲组\r\n${template}\r\n\r\n【PDF 第 2 页】\r\n${first}\r\n仪器观测方法详见附件。` },
		{ name: "乙组.docx", text: `高温循环阀门泄漏 · 乙组\n\n${template}\n\n${second}\n\n仪器观测方法详见附件。` },
		{ name: "索引.md", text: "# 高温循环阀门泄漏。\n\n入场签到表。" },
		{ name: "单条观察.txt", text: first },
	];
	const imported = await add(api, files);
	const [firstId, secondId, indexId, singleId] = imported.sources.map(source => source.id) as [string, string, string, string];
	const summarize = async (question: string, sourceIds: string[]) => (await api.call<Snapshot>("modules.research", {
		...options, question, sourceIds,
	})).reports[0]!;
	const ask = "高温循环中两次试验对阀门泄漏的结果是否一致？";
	const focused = await summarize(ask, [firstId, secondId, indexId]);
	assert.deepEqual(focused.findings.flatMap(finding => finding.citations.map(citation => citation.quote)), [first, second]);
	assert.equal(focused.sources.length, 3);
	assert.ok(focused.limitations.some(limit => /在 2 份资料中/.test(limit)));
	await verifyCitations(api, focused);

	const single = await summarize(ask, [singleId, indexId]);
	assert.deepEqual(single.findings.flatMap(finding => finding.citations.map(citation => citation.quote)), [first]);
	assert.ok(single.limitations.some(limit => /在 1 份资料中/.test(limit)));
	await api.call("plugins.disable", options);
	await api.call("plugins.enable", options);
	assert.deepEqual((await state(api)).reports[0], single);

	const fallback = await summarize("珊瑚什么时候产卵？", [firstId, secondId]);
	assert.ok(fallback.limitations.some(limit => /未检出与问题用词直接匹配/.test(limit)));
	await verifyCitations(api, fallback);

	const fragmentA = "黏度 20 mPa·s";
	const fragmentB = "黏度 30 mPa·s";
	const terse = await add(api, [
		{ name: "读数 A.txt", text: `${fragmentA}\n试件按采集顺序编号。` },
		{ name: "读数 B.txt", text: `${fragmentB}\n试件按采集顺序编号。` },
	]);
	const fragments = await summarize("黏度有何差异？", terse.sources.slice(-2).map(source => source.id));
	assert.deepEqual(fragments.findings.flatMap(finding => finding.citations.map(citation => citation.quote)), [fragmentA, fragmentB]);
});

test("model synthesis uses only selected evidence through DSH, rejects invented references, and cancels on disable", { timeout: 45_000 }, async t => {
	const modelId = "fixture-research";
	const provider = createFauxCore({ provider: modelId });
	const gatewayTransport: Transport = (model, context, request) => provider.streamSimple(model as never, context as never, request);
	const api = await startContractHarness(t, { dshWorkbench: true, gatewayTransport });
	const { id: channel } = await api.call<{ id: string }>("gateway.saveChannel", {
		name: "研究合成渠道", api: "openai-completions", baseUrl: "http://fixture.invalid",
		models: [{ id: modelId, contextWindow: 16_000, maxTokens: 4000, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
		keys: [{ secret: "fixture-key" }],
	});
	api.core.settings.update({ defaultModel: `df-${channel}/${modelId}` });
	const stream = t.mock.method(api.core.cordis.llm, "stream");
	const estimate = t.mock.method(api.core.cordis.tokenMeter, "estimateMessage");
	await api.call("plugins.install", options);
	const imported = await add(api, [survey, lab, unrelated]);
	const sourceIds = imported.sources.slice(0, 2).map(source => source.id);
	const request = { ...options, question, sourceIds, useModel: true };
	const answer = { findings: [{ title: "不同负载下的延迟", text: "两份资料在不同负载下测得 42 ms 和 26 ms，不能单独归因于负载。", evidenceIds: ["E1", "E2"] }] };
	provider.appendResponses([context => {
		assert.equal(getCurrentTools(context.messages).length, 0);
		const userMessage = context.messages.find(message => message.role === "user")!;
		assert.ok(userMessage);
		const prompt = textOf(userMessage.content);
		assert.doesNotMatch(prompt, /紫杉束线/);
		const parsed = JSON.parse(prompt);
		assert.equal(parsed.question, question);
		assert.deepEqual(parsed.excerpts.slice(0, 2).map((excerpt: { sourceId: string }) => excerpt.sourceId), sourceIds);
		return fauxAssistantMessage(JSON.stringify(answer));
	}]);
	const modeled = await api.call<Snapshot>("modules.research", request);
	assert.equal(modeled.reports[0]!.mode, "model");
	assert.equal(modeled.reports[0]!.findings[0]!.title, answer.findings[0]!.title);
	assert.equal(stream.mock.callCount(), 1);
	assert.ok(estimate.mock.callCount() >= 3);
	await verifyCitations(api, modeled.reports[0]!);
	assert.ok(api.core.ledger!.entries().some(entry => entry.channel === channel && entry.purpose === "auxiliary" && entry.success === 1));

	provider.appendResponses([fauxAssistantMessage(JSON.stringify({ findings: [{ ...answer.findings[0], evidenceIds: ["E1", "E999"] }] }))]);
	const fallback = await api.call<Snapshot>("modules.research", request);
	assert.equal(fallback.reports[0]!.mode, "local");
	assert.match(fallback.reports[0]!.limitations[0]!, /已使用本地整理/);
	await verifyCitations(api, fallback.reports[0]!);

	const peer = await api.connect();
	for (const action of ["cancel", "disable"] as const) {
		let finish!: () => void;
		let signal: AbortSignal | undefined;
		const reply = new Promise<ReturnType<typeof fauxAssistantMessage>>(resolve => {
			finish = () => resolve(fauxAssistantMessage(JSON.stringify(answer)));
		});
		provider.appendResponses([(_context, options) => { signal = options?.signal; return reply; }]);
		const eventFrom = peer.events.length;
		const pending = expectRpcError(api.call("modules.research", request), action === "cancel" ? "cancelled" : "unavailable");
		try {
			await peer.waitForEvent("modules.changed", event => event.id === options.id, eventFrom);
			const running = await api.waitFor(() => signal);
			assert.equal((await state(peer)).running, true);
			await expectRpcError(peer.call("modules.research", { ...request, question: "另一条问题" }), "busy");
			await expectRpcError(peer.call("modules.action", { ...options, action: "removeSource", sourceId: sourceIds[0] }), "busy");
			const stoppedAt = performance.now();
			if (action === "cancel") {
				assert.equal((await peer.call<Snapshot>("modules.action", { ...options, action })).running, false);
			} else {
				await peer.call("plugins.disable", options);
				await expectRpcError(peer.call("modules.research", request), "unavailable");
			}
			await pending;
			assert.equal(running.aborted, true);
			t.diagnostic(`${action}: pending research request settled and provider signal aborted in ${(performance.now() - stoppedAt).toFixed(1)} ms`);
			if (action === "disable") await peer.call("plugins.enable", options);
		} finally { finish(); }
		assert.deepEqual(await state(api), fallback);
	}
});
