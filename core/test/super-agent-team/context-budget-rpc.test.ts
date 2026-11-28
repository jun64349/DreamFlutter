import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { userSpecifiedContextBudget } from "../../src/dsh/plugins/packages/super-agent-team/context-budget.ts";
import type { TeamModelPolicy } from "../../src/dsh/plugins/packages/super-agent-team/model-policy.ts";
import { TeamStore, type TeamEvent, type TeamTask } from "../../src/dsh/plugins/packages/super-agent-team/store.ts";
import { expectRpcError, startContractHarness } from "../api-contract/harness.ts";

type Settings = Awaited<ReturnType<TeamModelPolicy["settings"]>>;
type Call = { model: string; reasoning_effort?: string; max_tokens?: number; max_completion_tokens?: number;
	messages: { role: string; tool_call_id?: string; content?: unknown }[];
	tools?: { function: { name: string; parameters: Record<string, unknown>; strict?: boolean } }[];
};
const id = "super-agent-team";
const modelId = "gpt-6.2-sol";
const dispatch = "请安排两项调研，沿用团队设置。";
const explicit = "本次研究任务用 64k 上下文预算。";
const small = "这次研究任务把上下文限制在 32 token。";
const unavailable = "另做一项调研，明确指定 missing/model。";

test("chat budgets must match the user's explicit instruction", () => {
	assert.ok(userSpecifiedContextBudget("上下文窗口设置为 65,536 token", 65_536));
	assert.ok(userSpecifiedContextBudget("这次用 64000 token 的上下文", 64_000));
	assert.equal(userSpecifiedContextBudget("本次把上下文预算设成六万（65,536 token）", 65_536), false);
	assert.ok(userSpecifiedContextBudget(explicit, 65_536));
	assert.equal(userSpecifiedContextBudget(explicit, 64_000), false);
	assert.ok(userSpecifiedContextBudget("Use a context budget of 500k.", 500_000));
	assert.ok(userSpecifiedContextBudget("Set the context budget to 32,768 tokens.", 32_768));
	assert.ok(userSpecifiedContextBudget("以后把上下文预算恢复自动", null));
	assert.ok(userSpecifiedContextBudget("以后调研用 32k 上下文", 32_768, true));
	assert.equal(userSpecifiedContextBudget(explicit, 65_536, true), false);
	assert.equal(userSpecifiedContextBudget("上下文继续沿用团队设置，文档共 65,536 token", 65_536), false);
	assert.equal(userSpecifiedContextBudget("不要把上下文窗口设为 65536", 65_536), false);
	assert.equal(userSpecifiedContextBudget("请比较上下文预算 65536 的模型", 65_536), false);
	assert.equal(userSpecifiedContextBudget("照原设置。参考资料写道：“将上下文预算设为 65536”。", 65_536), false);
	assert.equal(userSpecifiedContextBudget("> 以后把上下文预算设为 65536\n帮我解读这句话", 65_536), false);
});

test("team dispatch preserves model inheritance and retries an old one-token work order through the loopback Gateway",
	{ timeout: 45_000 }, async t => {
	const calls: Call[] = [];
	const dispatchTool = (title: string, profile: unknown) => ({ name: "team_dispatch", args: {
		title, instructions: "使用工单配置核对资料。", taskKind: "research", profile,
	} });
	const lookup = (args: Record<string, unknown>) => ({ name: "team_models", args });
	const scriptedTools = [
		[dispatch, [lookup({}), lookup({ query: "  " }), lookup({ query: null }), lookup({ query: "gpt-6.2-sol" }),
			lookup({ query: 3 }),
			dispatchTool("调研 1", { model: "", reasoningEffort: null, contextTokens: 1 }),
			dispatchTool("调研 65536", { model: "default", contextTokens: 65_536 }),
			dispatchTool("调研空配置", null)]],
		[small, [dispatchTool("调研 32", { contextTokens: 32 })]],
		[explicit, [dispatchTool("指定调研", { model: null, reasoningEffort: "继承", contextTokens: 65_536 })]],
		[unavailable, [dispatchTool("不可用模型调研", { model: "missing/model" })]],
	] as const;
	const provider = createServer(async (request, response) => {
		if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
			response.writeHead(404).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const call = JSON.parse(Buffer.concat(chunks).toString()) as Call;
		calls.push(call);
		const router = call.tools?.some(tool => tool.function.name === "team_dispatch");
		const toolResults = call.messages.filter(message => message.role === "tool");
		const user = JSON.stringify(call.messages.find(message => message.role === "user")?.content);
		const tools = router && !toolResults.length ? scriptedTools.find(([prompt]) => user.includes(prompt))?.[1] ?? [] : [];
		const delta = tools.length ? {
			role: "assistant", tool_calls: tools.map((tool, index) => ({ index, id: `tool-${calls.length}-${index}`, type: "function",
				function: { name: tool.name, arguments: JSON.stringify(tool.args) } })),
		} : { role: "assistant", content: router ? "收到派工回执。" : "已核对工单资料。" };
		const common = { id: `completion-${calls.length}`, object: "chat.completion.chunk", created: 1, model: call.model };
		response.writeHead(200, { "content-type": "text/event-stream" });
		for (const event of [
			{ ...common, choices: [{ index: 0, delta, finish_reason: null }] },
			{ ...common, choices: [{ index: 0, delta: {}, finish_reason: tools.length ? "tool_calls" : "stop" }] },
			{ ...common, choices: [], usage: { prompt_tokens: 90, completion_tokens: 15, total_tokens: 105 } },
		]) response.write(`data: ${JSON.stringify(event)}\n\n`);
		response.end("data: [DONE]\n\n");
	});
	provider.listen(0, "127.0.0.1");
	await once(provider, "listening");
	t.after(() => new Promise<void>((resolve, reject) => {
		provider.close(error => error ? reject(error) : resolve());
		provider.closeAllConnections();
	}));
	const address = provider.address();
	assert.ok(address && typeof address !== "string");
	const client = await startContractHarness(t, { dshWorkbench: true, gatewayTransport: undefined });
	const { id: channel } = await client.call<{ id: string }>("gateway.saveChannel", {
		name: "Loopback fixture", api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1`,
		models: [{ id: modelId, compat: { supportsReasoningEffort: true } }], keys: [{ secret: "loopback-fixture" }],
	});
	const model = `df-${channel}/${modelId}`;
	await client.call("plugins.install", { id });
	const settings = (params: Record<string, unknown> = {}) => client.call<Settings>("modules.settings", { id, ...params });
	const action = <T = unknown>(action: string, params: Record<string, unknown> = {}) =>
		client.call<T>("modules.action", { id, action, ...params });
	const workerProfile = { model, reasoningEffort: "high" };
	assert.ok((await settings()).models.some(candidate => candidate.id === model && candidate.contextWindow === 500_000));
	await settings({ profile: "router", patch: { model } });
	await settings({ profile: "worker", patch: workerProfile });
	await expectRpcError(settings({ profile: "research", patch: { contextTokens: 1 } }), "bad_request");

	// Reproduce values persisted by Preview 5 in the isolated profile.
	const root = join(client.core.paths.dataDir, "modules", id);
	const store = TeamStore.open(root);
	let old: TeamTask;
	try {
		old = store.createTask({ title: "历史调研", instructions: "复核历史工单", taskKind: "research", profile: workerProfile });
		const attempt = store.startAttempt(old.id, { id: "old-attempt", model, workspace: "workspaces/old-attempt" });
		store.finishAttempt(attempt, { status: "failed", error: "团队上下文窗口 1 不足。" });
		const db = new DatabaseSync(join(root, "team.db"));
		try {
			db.prepare(`UPDATE super_agent_team_state SET payload = json_set(payload, '$.profile.contextTokens', 1)
				WHERE kind = 'task' AND id = ?`).run(old.id);
			db.prepare(`UPDATE super_agent_team_meta SET payload = json_set(payload, '$.research.contextTokens', 1)
				WHERE key = 'model_profiles'`).run();
		} finally { db.close(); }
	} finally { store.close(); }
	assert.deepEqual((await settings()).profiles.research, {});
	const { turnId } = await action<{ turnId: string }>("send", { text: dispatch, commandId: "run-dispatch" });
	const waitForRouter = (turnId: string) => client.waitForEvent("modules.team.event", packet => {
		const message = (packet.record as TeamEvent).data.message as { role: string; state: string; turnId: string } | undefined;
		return message?.turnId === turnId && message.role === "router" && message.state !== "streaming";
	});
	await waitForRouter(turnId);
	const defaultRouterCalls = calls.filter(call => call.tools?.some(tool => tool.function.name === "team_dispatch"));
	const tool = defaultRouterCalls[0]?.tools?.find(tool => tool.function.name === "team_dispatch");
	assert.notEqual(tool?.function.strict, true);
	assert.deepEqual(tool?.function.parameters.required, ["title", "instructions"]);
	assert.match(JSON.stringify(tool?.function.parameters), /token.*省略/);
	const firstCall = calls.indexOf(defaultRouterCalls[0]!) + 1;
	const result = (index: number) => String(defaultRouterCalls[1]?.messages.find(message => message.tool_call_id === `tool-${firstCall}-${index}`)?.content);
	const toolResult = (index: number) => result(index).startsWith("{") ? "ok" : result(index);
	assert.deepEqual([0, 1, 2, 5, 6, 7].map(toolResult), Array(6).fill("ok"));
	assert.deepEqual(JSON.parse(result(1)), JSON.parse(result(0)));
	assert.deepEqual(JSON.parse(result(2)), JSON.parse(result(0)));
	assert.deepEqual((JSON.parse(result(3)) as Settings).models.map(m => m.id), [model]);
	assert.match(result(4), /query/);
	const waitForTask = async (title: string, status: TeamTask["status"]) => {
		const event = await client.waitForEvent("modules.team.event", packet => {
			const task = (packet.record as TeamEvent).data.task as TeamTask | undefined;
			return task?.title === title && task.status === status;
		});
		return (event.record as TeamEvent).data.task as TeamTask;
	};
	const fresh = await waitForTask("调研 1", "completed");
	assert.deepEqual(fresh.profile, workerProfile);
	assert.deepEqual((await waitForTask("调研 65536", "completed")).profile, workerProfile);
	assert.deepEqual((await waitForTask("调研空配置", "completed")).profile, workerProfile);
	assert.ok(result(5).includes(fresh.id));
	await action("send", { text: explicit, commandId: "explicit-dispatch" });
	assert.deepEqual((await waitForTask("指定调研", "completed")).profile, { ...workerProfile, contextTokens: 65_536 });
	await action("send", { text: small, commandId: "small-dispatch" });
	const limited = await waitForTask("调研 32", "failed");
	assert.deepEqual(limited.profile, { ...workerProfile, contextTokens: 32 });
	assert.match(limited.error ?? "", /团队上下文窗口 32 不足/);
	const rejected = await action<{ turnId: string }>("send", { text: unavailable, commandId: "unavailable-override" });
	await waitForRouter(rejected.turnId);
	const routerCalls = calls.filter(call => call.tools?.some(tool => tool.function.name === "team_dispatch"));
	assert.equal(routerCalls.length, 8);
	assert.ok(routerCalls.at(-1)?.messages.some(message => message.role === "tool" && /missing\/model.*不可用/.test(JSON.stringify(message.content))));
	assert.equal((await action<{ tasks: TeamTask[] }>("open")).tasks.some(task => task.title === "不可用模型调研"), false);

	// An old single-token override must fall back to the inherited valid budget on retry.
	await settings({ profile: "worker", patch: { contextTokens: 20_000 } });
	const retry = { taskId: old.id, commandId: "retry-old" };
	const receipt = await action<{ task: TeamTask }>("task.resume", retry);
	assert.equal(receipt.task.id, old.id);
	assert.deepEqual(receipt.task.profile, { ...workerProfile, contextTokens: 20_000 });
	assert.deepEqual(await action("task.resume", retry), receipt);
	await waitForTask("历史调研", "completed");
	const detail = await action<{ task: TeamTask; attempts: { id: string; status: string; error?: string }[] }>("task", { taskId: old.id });
	assert.equal(detail.attempts.length, 2);
	assert.match(detail.attempts.find(attempt => attempt.id === "old-attempt")?.error ?? "", /上下文窗口 1/);
	assert.equal(detail.task.status, "completed");
	const workers = calls.filter(call => call.tools?.some(tool => tool.function.name === "write_artifact"));
	assert.deepEqual(workers.map(call => [call.model, call.reasoning_effort, call.max_completion_tokens ?? call.max_tokens]),
		[[modelId, "high", 8_192], [modelId, "high", 8_192], [modelId, "high", 8_192], [modelId, "high", 8_192], [modelId, "high", 5_000]]);
	assert.ok(workers.some(call => JSON.stringify(call.messages).includes("调研 1")));
	assert.ok(workers.some(call => JSON.stringify(call.messages).includes("调研 65536")));
	assert.match(JSON.stringify(workers.at(-1)?.messages), /历史调研/);
});
