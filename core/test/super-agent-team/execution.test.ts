import assert from "node:assert/strict";
import { link, mkdir, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { dshVersion, testedDependencyVersion } from "../../src/dsh/plugins/catalog.ts";
import { TeamExecution, teamInputDirectory, type RouterAction, type TeamModelUsage, type TeamToolActivity } from "../../src/dsh/plugins/packages/super-agent-team/execution.ts";
import { TeamModelPolicy } from "../../src/dsh/plugins/packages/super-agent-team/model-policy.ts";
import { TeamStore, type TeamRouterProgress } from "../../src/dsh/plugins/packages/super-agent-team/store.ts";
import { channelProvider, type Gateway, type Transport } from "../../src/gateway/gateway.ts";
import { Llm } from "../../src/modules/llm.ts";
import type { WebTools } from "../../src/web/types.ts";
import { startTestCore, type TestCore } from "../harness.ts";

const toolReply = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

const toolNames = (context: TranscriptContext) => context.messages.flatMap(message =>
	message.role === "system" ? (message.toolsAdded ?? []).map(tool => tool.name) : []).sort();
const lastResult = (context: TranscriptContext) => context.messages.findLast(message => message.role === "toolResult");
const lastResultText = (context: TranscriptContext) => JSON.stringify(lastResult(context)?.content);
const parameters = { type: "object", properties: { title: { type: "string" }, instructions: { type: "string" } } };

async function executionFixture(t: TestContext) {
	const fixture = await startTestCore(undefined, { dshWorkbench: true });
	t.after(() => fixture.cleanup());
	const slot = await fixture.core.openSlot({ slotId: "execution-models", cwd: fixture.workspace, client: fixture.client });
	const llm = new Llm(fixture.core, () => slot.session.modelRuntime);
	const execution = new TeamExecution(fixture.core, llm, { models: { router: "faux/faux-1", worker: "faux/faux-text", watchdog: "faux/faux-1" } });
	const request = { sessionId: "team-test", runId: "role-test", signal: new AbortController().signal };
	return { ...fixture, execution, llm, request, runtime: slot.session.modelRuntime };
}

test("DSH router calls only the team callbacks and rejects copying private memory into a work order", async t => {
	const { execution, respond, request, core } = await executionFixture(t);
	const secret = "private_router_marker_246871";
	const dispatched: unknown[] = [];
	let unexpected = 0;
	const actions: RouterAction[] = [
		{ name: "team_dispatch", description: "Dispatch a task", parameters, execute: args => {
			dispatched.push(args);
			return { taskId: "task-one" };
		} },
		{ name: "forbidden_tool" as RouterAction["name"], description: "Must be rejected", parameters, execute: () => unexpected++ },
	];
	respond((context, _options, _state, model) => {
		assert.equal(model.id, "faux-1");
		assert.deepEqual(toolNames(context), ["team_dispatch"]);
		assert.match(JSON.stringify(context), new RegExp(secret));
		assert.match(JSON.stringify(context), /已有对话/);
		return toolReply("forbidden_tool", {});
	}, context => {
		assert.equal(lastResult(context)?.isError, true);
		return toolReply("team_dispatch", { title: "读资料", instructions: `派给 Worker：${secret}` });
	}, context => {
		assert.equal(lastResult(context)?.isError, true);
		assert.match(lastResultText(context), /仅总协调可见/);
		return toolReply("team_dispatch", { title: "读资料", instructions: "核对任务资料中的平台字段。" });
	}, context => {
		assert.match(lastResultText(context), /task-one/);
		return fauxAssistantMessage("已派工，等待执行者开工。");
	});
	const result = await execution.runRouter({ ...request,
		input: "读一下 Windows 兼容性材料", history: "已有对话。", memory: [`私人记忆条目 ${secret}`], actions,
	});
	assert.deepEqual(result, { status: "completed", text: "已派工，等待执行者开工。", model: "faux/faux-1" });
	assert.equal(unexpected, 0);
	assert.deepEqual(dispatched, [{ title: "读资料", instructions: "核对任务资料中的平台字段。" }]);
	assert.ok(core.ledger?.entries().some(entry => entry.workspace === "module:super-agent-team" && entry.run_id === request.runId
		&& entry.session_id === request.sessionId && entry.purpose === "conversation"));
});

test("Router keeps receiving thinking beyond the original deadline and publishes only its stage", { timeout: 15_000 }, async t => {
	const { core, llm, request, runtime } = await executionFixture(t);
	const options = runtime.getRegisteredProviderConfig("faux")!;
	const faux = createFauxCore({ provider: "faux", models: [{ id: "faux-1" }],
		tokenSize: { min: 1, max: 1 }, tokensPerSecond: 12 });
	runtime.registerProvider("faux", { ...options, api: faux.api as never, streamSimple: faux.streamSimple as never });
	const idleMs = 900;
	const execution = new TeamExecution(core, llm, { models: { router: "faux/faux-1" }, routerIdleMs: idleMs });
	const secret = "Private internal reasoning must only set the stage.";
	faux.appendResponses([fauxAssistantMessage([fauxThinking(secret), fauxText("已核对。")])]);
	const progress: TeamRouterProgress[] = [];
	const updates: string[] = [];
	const started = Date.now();
	const result = await execution.runRouter({ ...request, input: "仔细核对。", actions: [],
		onProgress: value => progress.push(value), onText: value => updates.push(value) });
	assert.ok(Date.now() - started > idleMs);
	assert.deepEqual(progress, [{ phase: "model" }, { phase: "reasoning" }, { phase: "replying" }]);
	assert.deepEqual(result, { status: "completed", text: "已核对。", model: "faux/faux-1" });
	assert.ok(updates.every(text => !text.includes("Private")));
});

test("Router idle timeout cancels the pending provider or tool without a visible reply", { timeout: 15_000 }, async t => {
	const { core, llm, request, respond } = await executionFixture(t);
	const execution = new TeamExecution(core, llm, { models: { router: "faux/faux-1" }, routerIdleMs: 650 });
	for (const target of ["model", "tool"]) {
		const progress: TeamRouterProgress[] = [];
		let sawAbort = false;
		const waitForAbort = async (signal: AbortSignal) => {
			if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
			sawAbort = true;
		};
		if (target === "model") respond(async (_context, options) => {
			await waitForAbort(options!.signal!);
			return fauxAssistantMessage("", { stopReason: "aborted" });
		});
		else respond(toolReply("team_status", {}));
		const result = await execution.runRouter({ ...request, input: "检查模型和工具取消。",
			onProgress: value => progress.push(value),
			actions: [{ name: "team_status", description: "Read team status", parameters, execute: async (_input, signal) => {
				await waitForAbort(signal);
				signal.throwIfAborted();
			} }],
		});
		assert.deepEqual(progress, target === "model" ? [{ phase: "model" }]
			: [{ phase: "model" }, { phase: "tool", tool: "team_status" }]);
		assert.equal(result.status, "failed");
		assert.match(result.error ?? "", /没有收到模型或工具的新进展/);
		assert.equal(result.text, "");
		assert.ok(sawAbort);
	}
});

test("Router idle timeout closes an actual stalled HTTP response", { timeout: 15_000 }, async t => {
	const { core, llm, request, runtime, waitFor } = await executionFixture(t);
	let requested = false;
	let closed = false;
	const server = createServer((req, res) => {
		requested = req.method === "POST" && req.url === "/v1/chat/completions";
		req.resume();
		res.on("close", () => { closed = true; });
		res.writeHead(200, { "Content-Type": "text/event-stream" }).flushHeaders();
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		return new Promise<void>(resolve => server.close(() => resolve()));
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");
	runtime.registerProvider("team-loopback", {
		api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "loopback-test-key",
		models: [{ id: "stall", name: "Stall fixture", contextWindow: 32_000, maxTokens: 4_096, reasoning: false,
			input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
	});
	const execution = new TeamExecution(core, llm, { models: { router: "team-loopback/stall" }, routerIdleMs: 1_000 });
	const result = await execution.runRouter({ ...request, input: "等待本机测试响应。", actions: [] });
	assert.ok(requested);
	await waitFor(() => closed, 2_000, "stalled HTTP response to close after cancellation");
	assert.equal(result.status, "failed");
	assert.match(result.error ?? "", /没有收到模型或工具的新进展/);
});

test("DSH sends the explicitly selected model, reasoning effort and bounded transcript to every model step", async t => {
	const { execution, respond, request, runtime } = await executionFixture(t);
	const faux = runtime.getRegisteredProviderConfig("faux")!;
	runtime.registerProvider("faux", { ...faux, models: [...faux.models!, {
		id: "faux-reasoning", name: "Faux Reasoning", reasoning: true, input: ["text"],
		contextWindow: 200_000, maxTokens: 8_192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}] });
	const actions: RouterAction[] = [
		{ name: "team_models", description: "List available team models", parameters, execute: () => "OLD_MARKER" + "甲".repeat(525) },
		{ name: "team_status", description: "Read task status", parameters, execute: () => "OLD_SECOND_MARKER" + "乙".repeat(525) },
		{ name: "team_configure", description: "Configure a requested default", parameters, execute: () => "NEW_MARKER" + "丙".repeat(1_050) },
	];
	const expectedTools = ["team_configure", "team_models", "team_status"];
	const window = 9_000;
	const output = 2_250;
	const verify = (context: TranscriptContext, reasoning: string | undefined, maxTokens: number | undefined, model: string) => {
		const transcript = JSON.stringify(context);
		assert.match(transcript, /CURRENT_GOAL/);
		assert.match(transcript, /IMPORTANT_USER_DECISION/);
		assert.match(transcript, /根据工单的主要交付内容归类/);
		assert.deepEqual(toolNames(context), expectedTools);
		assert.equal(model, "faux-reasoning");
		assert.equal(reasoning, "high");
		assert.equal(maxTokens, output);
		assert.ok(Buffer.byteLength(transcript, "utf8") + output <= window);
	};
	respond((context, options, _state, model) => {
		verify(context, options?.reasoning, options?.maxTokens, model.id);
		assert.equal(model.maxTokens, output);
		return fauxAssistantMessage([
			fauxToolCall("team_models", {}, { id: "old-call-one" }), fauxToolCall("team_status", {}, { id: "old-call-two" }),
		], { stopReason: "toolUse" });
	}, (context, options, _state, model) => {
		verify(context, options?.reasoning, options?.maxTokens, model.id);
		assert.deepEqual(context.messages.flatMap(message => message.role === "toolResult" ? [message.toolCallId] : []), ["old-call-one", "old-call-two"]);
		return fauxAssistantMessage([fauxToolCall("team_configure", {}, { id: "new-call" })], { stopReason: "toolUse" });
	}, (context, options, _state, model) => {
		verify(context, options?.reasoning, options?.maxTokens, model.id);
		assert.doesNotMatch(JSON.stringify(context), /old-call-|OLD_MARKER|OLD_SECOND_MARKER/);
		assert.match(lastResultText(context), /NEW_MARKER/);
		assert.equal(lastResult(context)?.toolCallId, "new-call");
		assert.deepEqual(context.messages.flatMap(message => message.role === "assistant"
			? message.content.flatMap(block => block.type === "toolCall" ? [block.id] : []) : []), ["new-call"]);
		return fauxAssistantMessage("已核实设置。");
	});
	const result = await execution.runRouter({ ...request, input: "CURRENT_GOAL", history: "IMPORTANT_USER_DECISION", actions,
		profile: { model: "faux/faux-reasoning", reasoningEffort: "high", contextTokens: window } });
	assert.deepEqual(result, { status: "completed", text: "已核实设置。", model: "faux/faux-reasoning" });
});

test("DSH explains invalid profiles and unsendable goal or tool context before calling the provider", async t => {
	const { execution, respond, request, faux, runtime } = await executionFixture(t);
	const run = (profile: NonNullable<Parameters<typeof execution.runWatchdog>[0]["profile"]>) =>
		execution.runWatchdog({ ...request, input: "检查任务状态。", profile });
	for (const [profile, error] of [
		[{ model: "faux/removed-model" }, /removed-model.*不可用/],
		[{ model: "faux/faux-text", reasoningEffort: "high" }, /faux-text.*不支持思考档.*high/],
		[{ contextTokens: 0 }, /上下文窗口需要是正整数/],
		[{ contextTokens: 200_001 }, /上下文窗口上限.*200000/],
		[{ contextTokens: 32 }, /上下文窗口 32 不足.*任务要求.*输出 token/],
	] as const) {
		const result = await run(profile);
		assert.equal(result.status, "failed");
		assert.match(result.error ?? "", error);
	}
	const config = runtime.getRegisteredProviderConfig("faux")!;
	runtime.registerProvider("faux", { ...config, models: [...config.models!, {
		id: "faux-small-window", name: "Faux Small Window", reasoning: false, input: ["text"],
		contextWindow: 4_000, maxTokens: 2_048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}] });
	const textModel = runtime.getPhysicalModel("faux", "faux-small-window")!;
	runtime.registerVirtualModel({ provider: "team-test-route", id: "team-model", name: "Team model",
		contextWindow: 200_000, maxTokens: 8_192, input: ["text"], thinkingLevels: ["off", "high"],
		route: request => ({ model: textModel, thinkingLevel: request.thinkingLevel }) });
	const routed = await run({ model: "team-test-route/team-model", reasoningEffort: "high" });
	assert.equal(routed.status, "failed");
	assert.match(routed.error ?? "", /faux-small-window.*不支持思考档.*high/);
	const routedWindow = await run({ model: "team-test-route/team-model", contextTokens: 5_000 });
	assert.equal(routedWindow.status, "failed");
	assert.match(routedWindow.error ?? "", /faux-small-window.*上限为 4000/);
	assert.equal(faux.state.callCount, 0);
	respond((_context, options) => {
		assert.equal(options?.reasoning, undefined);
		assert.equal(options?.maxTokens, 2_000);
		return toolReply("team_status", {});
	});
	const result = await execution.runRouter({ ...request, input: "查询工单", profile: { contextTokens: 8_000, reasoningEffort: "off" },
		actions: [{ name: "team_status", description: "Read task status", parameters, execute: () => "结果".repeat(5_000) }] });
	assert.equal(result.status, "failed");
	assert.match(result.error ?? "", /上下文窗口 8000 不足.*最近的工具调用和结果/);
	assert.equal(faux.state.callCount, 1);
});

test("the team uses the effective native model window shown in settings for the actual provider call", async t => {
	const { core, dir, execution, llm, respond, request, runtime } = await executionFixture(t);
	const model = "faux/faux-1";
	core.settings.update({ modelContextWindows: { [model]: 240_000 } });
	assert.equal(runtime.getModel("faux", "faux-1")?.contextWindow, 200_000);
	const store = TeamStore.open(join(dir, "team-model-policy"));
	try {
		const policy = new TeamModelPolicy(store, llm, candidate => core.resolveModel(candidate));
		const settings = await policy.settings({ profile: "router", patch: { model, contextTokens: 230_000 } });
		assert.equal(settings.models.find(candidate => candidate.id === model)?.contextWindow, 240_000);
		respond((_context, _options, _state, actual) => {
			assert.equal(actual.contextWindow, 240_000);
			return fauxAssistantMessage("已按设置发送。");
		});
		assert.deepEqual(await execution.runRouter({ ...request, input: "检查直连模型。", actions: [], profile: settings.profiles.router }),
			{ status: "completed", text: "已按设置发送。", model });
	} finally {
		store.close();
	}
});

test("Gateway group calls honor both the group and the actual member window before entering the provider", async t => {
	let fixture: TestCore;
	const calls: { model: string; contextWindow: number }[] = [];
	const transport: Transport = (model, context, options) => {
		calls.push({ model: `${model.provider}/${model.id}`, contextWindow: model.contextWindow });
		return fixture.faux.streamSimple(model as never, context as TranscriptContext, options);
	};
	fixture = await startTestCore(undefined, { dshWorkbench: true, gatewayTransport: transport });
	t.after(() => fixture.cleanup());
	const { core, client, workspace, faux, respond } = fixture;
	const gateway = core.cordis.get("dfGateway") as Gateway;
	const channel = await gateway.saveChannel({
		name: "Team window fixture", api: "openai-completions", baseUrl: "https://fixture.invalid/v1",
		models: [{ id: "small-window", contextWindow: 8_000, maxTokens: 2_048, reasoning: false }],
		keys: [{ secret: "fixture-key" }],
	});
	gateway.saveGroup({ id: "team-window", name: "Team window", entries: [
		{ channel, model: "small-window", priority: 0, weight: 0 },
	] });
	const model = "dreamflutter/team-window";
	core.settings.update({ modelContextWindows: { [model]: 20_000 } });
	const slot = await core.openSlot({ slotId: "team-group-window", cwd: workspace, client });
	const runtime = slot.session.modelRuntime;
	const execution = new TeamExecution(core, new Llm(core, () => runtime));
	const run = (contextTokens: number) => execution.runWatchdog({
		sessionId: "team-group-window", runId: "team-group-window", signal: new AbortController().signal,
		input: "检查模型组。", profile: { model, contextTokens },
	});
	const memberLimit = await run(9_000);
	assert.equal(memberLimit.status, "failed");
	assert.match(memberLimit.error ?? "", /small-window.*上限为 8000/);
	assert.equal(runtime.getPhysicalModel(channelProvider(channel), "small-window")?.contextWindow, 20_000);
	assert.equal(faux.state.callCount, 0);

	core.settings.update({ modelContextWindows: { [model]: 6_000 } });
	const groupLimit = await run(7_000);
	assert.equal(groupLimit.status, "failed");
	assert.match(groupLimit.error ?? "", /dreamflutter\/team-window.*上限为 6000/);
	assert.equal(faux.state.callCount, 0);
	respond(fauxAssistantMessage("已在双重上限内发送。"));
	const allowed = await run(6_000);
	assert.equal(allowed.status, "completed", JSON.stringify(allowed));
	assert.equal(allowed.text, "已在双重上限内发送。");
	assert.deepEqual(calls, [{ model: `${channelProvider(channel)}/small-window`, contextWindow: 6_000 }]);
	assert.equal(faux.state.callCount, 1);
});

test("DSH worker reads assigned UTF-8 input, validates it, reports visible text, and registers an artifact through the host", async t => {
	const { execution, respond, request, workspace } = await executionFixture(t);
	const inputs = join(workspace, teamInputDirectory);
	await mkdir(inputs);
	const filename = "兼容资料.json";
	const source = '{"platform":"Windows","result":"由任务资料得到的结果"}';
	await writeFile(join(inputs, filename), source);
	const elsewhere = join(workspace, "elsewhere");
	await mkdir(elsewhere);
	await writeFile(join(elsewhere, "private.md"), "OUTSIDE_WORKSPACE_MARKER");
	await symlink(elsewhere, join(inputs, "linked"), "junction");
	await link(join(elsewhere, "private.md"), join(inputs, "hardlink.md"));
	const text: string[] = [];
	const activity: TeamToolActivity[] = [];
	const models: string[] = [];
	const reads: string[] = [];
	const writes: unknown[] = [];
	const usage: TeamModelUsage[] = [];
	const publicProgress = "已经读到并核对平台字段。" + "我先独立查看资料格式，再与已登记的要求比对。".repeat(10);
	respond((context, _options, _state, model) => {
		assert.equal(model.id, "faux-text");
		assert.deepEqual(toolNames(context), ["check_plugin_compatibility", "check_workspace_file", "list_workspace", "read_workspace_text", "write_artifact"]);
		assert.doesNotMatch(JSON.stringify(context), /private_router_marker|已有对话/);
		return toolReply("read_workspace_text", { path: "../elsewhere/private.md" });
	}, context => {
		assert.equal(lastResult(context)?.isError, true);
		return toolReply("read_workspace_text", { path: "linked/private.md" });
	}, context => {
		assert.equal(lastResult(context)?.isError, true);
		return toolReply("read_workspace_text", { path: "hardlink.md" });
	}, context => {
		assert.equal(lastResult(context)?.isError, true);
		assert.doesNotMatch(JSON.stringify(context), /OUTSIDE_WORKSPACE_MARKER/);
		return toolReply("check_workspace_file", { path: filename, format: "json", contains: "Windows" });
	}, context => {
		assert.match(lastResultText(context), /platform/);
		assert.match(lastResultText(context), /true/);
		return toolReply("check_workspace_file", { contains: "Windows", format: "json", path: filename });
	}, context => {
		assert.match(lastResultText(context), /platform/);
		return toolReply("read_workspace_text", { path: filename });
	}, context => {
		assert.match(lastResultText(context), /由任务资料得到的结果/);
		assert.match(lastResultText(context), /Windows/);
		return toolReply("write_artifact", { name: "../other.md", content: "invalid" });
	}, context => {
		assert.equal(lastResult(context)?.isError, true);
		return fauxAssistantMessage([
			fauxThinking("PRIVATE_REASONING_MARKER_62"),
			fauxText(publicProgress),
			fauxToolCall("write_artifact", { name: "对比.md", content: "兼容性资料声明 Windows。" }),
		], { stopReason: "toolUse" });
	}, context => {
		assert.match(lastResultText(context), /artifact-one/);
		return fauxAssistantMessage("已交付对比。");
	});
	const result = await execution.runWorker({ ...request, workspace, allowResearch: false, input: "核对已交接的资料",
		onText: value => text.push(value), onTool: value => activity.push(value), onModel: model => models.push(model),
		onRead: path => reads.push(path), onUsage: value => usage.push(value),
		writeArtifact: (input, signal, operationId) => {
			assert.equal(signal.aborted, false);
			assert.ok(text.at(-1)?.includes("核对平台字段"), "public text arrives before the artifact tool completes");
			assert.match(operationId, /^team-[a-f0-9]{32}$/);
			writes.push(input);
			return { id: "artifact-one" };
		},
	});
	assert.deepEqual(result, { status: "completed", text: publicProgress + "\n已交付对比。", model: "faux/faux-text" });
	assert.deepEqual(writes, [{ name: "对比.md", content: "兼容性资料声明 Windows。" }]);
	assert.deepEqual(reads, [filename, filename, filename]);
	assert.deepEqual(models, ["faux/faux-text"]);
	assert.doesNotMatch(text.join(), /PRIVATE_REASONING_MARKER/);
	assert.ok(text.some(value => value.length > 0 && publicProgress.startsWith(value) && value.length < publicProgress.length));
	const started = activity.filter(event => event.phase === "started");
	assert.equal(new Set(started.map(event => event.operationId)).size, 8);
	const checks = started.filter(event => event.name === "check_workspace_file");
	assert.equal(checks[0]!.fingerprint, checks[1]!.fingerprint);
	assert.notEqual(started[0]!.fingerprint, started[1]!.fingerprint);
	assert.deepEqual(usage.map(receipt => receipt.step), Array.from({ length: 9 }, (_, index) => index + 1));
	assert.ok(usage.every(receipt => receipt.model === "faux/faux-text" && receipt.inputTokens > 0 && receipt.outputTokens > 0 && receipt.ledgerId));
	assert.equal(new Set(usage.map(receipt => receipt.ledgerId)).size, 9);
	for (let index = 0; index < activity.length; index += 2) {
		const [start, end] = activity.slice(index, index + 2);
		assert.deepEqual({ ...end, phase: "started" }, start);
		assert.notEqual(end?.phase, "started");
	}
});

test("DSH runner cancels owned tool work and leaves watchdog with only turn input and no tools", async t => {
	const { execution, respond, request, workspace, faux } = await executionFixture(t);
	const abort = new AbortController();
	const activity: TeamToolActivity[] = [];
	let sawAbort = false;
	respond(toolReply("spawn_child", { title: "子工单", instructions: "核对一段材料" }));
	const result = await execution.runWorker({ ...request, workspace, allowResearch: false, signal: abort.signal, input: "检查子任务",
		onTool: event => activity.push(event),
		spawnChild: (_input, signal) => {
			const settle = new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => { sawAbort = true; reject(signal.reason); }, { once: true });
			});
			abort.abort();
			return settle;
		},
	});
	assert.equal(result.status, "cancelled");
	assert.equal(sawAbort, true);
	assert.deepEqual(activity.map(event => event.phase), ["started", "failed"]);
	assert.equal(faux.state.callCount, 1);
	respond(context => {
		assert.deepEqual(toolNames(context), []);
		assert.doesNotMatch(JSON.stringify(context), /检查子任务|核对一段材料/);
		return fauxAssistantMessage("仍有进展记录，暂时没有停滞证据。");
	});
	const report = await execution.runWatchdog({ ...request, runId: "watchdog-1", input: "最近一分钟写入了一份回执。" });
	assert.match(report.text, /没有停滞证据/);
	assert.equal(report.status, "completed");
	const blocked = await execution.runWatchdog({ ...request, input: "巡检", checkBudget: () => "团队额度已用完。" });
	assert.deepEqual(blocked, { status: "failed", text: "", error: "团队额度已用完。" });
	assert.equal(faux.state.callCount, 2);
});

test("DSH worker verifies assigned plugin manifests against the loader's actual pinned versions", async t => {
	const { execution, respond, request, workspace } = await executionFixture(t);
	const inputDir = join(workspace, teamInputDirectory);
	await mkdir(inputDir);
	const cordis = testedDependencyVersion("@deepseek-ai/cordis");
	const llm = testedDependencyVersion("@deepseek-ai/dsh-llm");
	assert.ok(cordis && llm);
	await Promise.all([
		writeFile(join(inputDir, "matching.json"), JSON.stringify({ engines: { dsh: dshVersion }, peerDependencies: { "@deepseek-ai/cordis": cordis } })),
		writeFile(join(inputDir, "wrong.json"), JSON.stringify({ engines: { dsh: "9.9.9" }, peerDependencies: { "@deepseek-ai/dsh-llm": "8.8.8" } })),
		writeFile(join(inputDir, "range.json"), JSON.stringify({ engines: { dsh: `^${dshVersion}` }, peerDependencies: { "other-package": "1.0.0" } })),
	]);
	const readPaths: string[] = [];
	const tool = (path: string) => toolReply("check_plugin_compatibility", { path });
	const evidence = (context: TranscriptContext) => {
		const content = lastResult(context)?.content.find(item => item.type === "text");
		assert.equal(content?.type, "text");
		return JSON.parse(content.text) as { verdict: string; dshVersion: string; engine: unknown; peers: unknown[] };
	};
	respond(tool("matching.json"), context => {
		const match = evidence(context);
		assert.equal(match.dshVersion, dshVersion);
		assert.equal(match.verdict, "match");
		assert.deepEqual(match.engine, { declared: dshVersion, installed: dshVersion, status: "match" });
		assert.deepEqual(match.peers, [{ name: "@deepseek-ai/cordis", declared: cordis, installed: cordis, status: "match" }]);
		return tool("wrong.json");
	}, context => {
		const mismatch = evidence(context);
		assert.equal(mismatch.verdict, "mismatch");
		assert.deepEqual(mismatch.engine, { declared: "9.9.9", installed: dshVersion, status: "mismatch" });
		assert.deepEqual(mismatch.peers, [{ name: "@deepseek-ai/dsh-llm", declared: "8.8.8", installed: llm, status: "mismatch" }]);
		return tool("range.json");
	}, context => {
		const range = evidence(context);
		assert.equal(range.verdict, "cannot_confirm");
		assert.deepEqual(range.engine, { declared: `^${dshVersion}`, installed: dshVersion, status: "range_unsupported" });
		assert.deepEqual(range.peers, [{ name: "other-package", declared: "1.0.0", installed: null, status: "unknown_dependency" }]);
		return fauxAssistantMessage("三份版本声明均已核对。");
	});
	const result = await execution.runWorker({ ...request, workspace, allowResearch: false, input: "核对三份插件清单",
		onRead: path => readPaths.push(path) });
	assert.equal(result.status, "completed", result.error);
	assert.deepEqual(readPaths, ["matching.json", "wrong.json", "range.json"]);
});

test("worker uses the configured research adapter and respects network settings", async t => {
	const { execution, respond, request, core, workspace } = await executionFixture(t);
	const web = core.webTools;
	assert.ok(web);
	const fetch = t.mock.method(web, "fetchTool", async (...[url, signal, context, sandbox]: Parameters<WebTools["fetchTool"]>) => {
		assert.equal(url, "https://8.8.8.8/reference");
		assert.equal(signal?.aborted, false);
		assert.equal(context.runId, request.runId);
		assert.equal(sandbox?.online(), true);
		return { content: [{ type: "text", text: "本地模拟网页回报" }], details: {} };
	});
	respond(context => {
		assert.ok(toolNames(context).includes("read_public_page"));
		assert.ok(!toolNames(context).includes("search_public"));
		return toolReply("read_public_page", { url: "http://127.0.0.1/reference" });
	}, context => {
		assert.equal(lastResult(context)?.isError, true);
		assert.equal(fetch.mock.callCount(), 0);
		return toolReply("read_public_page", { url: "https://8.8.8.8/reference" });
	}, context => {
		assert.match(lastResultText(context), /本地模拟网页回报/);
		return fauxAssistantMessage("已读取参考页。");
	});
	assert.equal((await execution.runWorker({ ...request, workspace, input: "核对公开资料" })).status, "completed");
	assert.equal(fetch.mock.callCount(), 1);
	core.settings.update({ sandboxOnline: false });
	respond(context => {
		assert.ok(!toolNames(context).includes("read_public_page"));
		return fauxAssistantMessage("目前无法联网。");
	});
	assert.equal((await execution.runWorker({ ...request, workspace, input: "核对公开资料" })).text, "目前无法联网。");
	assert.equal(fetch.mock.callCount(), 1);
});

test("DSH router and worker admit images for vision models, fall back cleanly for text models, and honor maxSteps", async t => {
	const { execution, respond, request, workspace, runtime } = await executionFixture(t);
	const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
	const faux = runtime.getRegisteredProviderConfig("faux")!;
	runtime.registerProvider("faux", { ...faux, models: [...faux.models!, {
		id: "faux-vision", name: "Faux Vision", reasoning: false, input: ["text", "image"],
		contextWindow: 100_000, maxTokens: 8_192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}] });

	let seenImage = false;
	const usages: TeamModelUsage[] = [];
	respond((context, options) => {
		assert.equal(options?.maxTokens, 4_096);
		const user = context.messages.find(m => m.role === "user");
		assert.ok(Array.isArray(user?.content));
		seenImage = user.content.some(block => block.type === "image");
		return fauxAssistantMessage("已识别附件图片。");
	});
	const visionResult = await execution.runRouter({
		...request,
		input: "看看这张截图",
		images: [{ name: "shot.png", mimeType: "image/png", data: png1x1 }],
		profile: { model: "faux/faux-vision", contextTokens: 20_000 },
		actions: [],
		onUsage: usage => usages.push(usage),
	});
	assert.equal(visionResult.status, "completed");
	assert.equal(seenImage, true);
	assert.equal(usages[0]?.contextWindow, 20_000);

	respond(context => {
		const user = context.messages.find(m => m.role === "user");
		const text = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content);
		assert.match(text, /当前模型不支持直接看图/);
		assert.match(text, /shot\.png/);
		return fauxAssistantMessage("请切换视觉模型。");
	});
	const textOnlyResult = await execution.runRouter({
		...request,
		input: "看看这张截图",
		images: [{ name: "shot.png", mimeType: "image/png", data: png1x1 }],
		profile: { model: "faux/faux-text" },
		actions: [],
	});
	assert.equal(textOnlyResult.status, "completed");

	respond(
		() => toolReply("list_workspace", {}),
		() => toolReply("list_workspace", {}),
		() => toolReply("list_workspace", {}),
	);
	const capped = await execution.runWorker({ ...request, workspace, allowResearch: false, maxSteps: 2, input: "列出目录" });
	assert.equal(capped.status, "failed");
	assert.match(capped.error ?? "", /模型轮次上限/);
});
