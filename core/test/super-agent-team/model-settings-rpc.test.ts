import assert from "node:assert/strict";
import test from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import type { TeamModelPolicy } from "../../src/dsh/plugins/packages/super-agent-team/model-policy.ts";
import type { TeamEvent, TeamTask } from "../../src/dsh/plugins/packages/super-agent-team/store.ts";
import { expectRpcError, startContractHarness } from "../api-contract/harness.ts";

type Settings = Awaited<ReturnType<TeamModelPolicy["settings"]>>;
const id = "super-agent-team";

test("module settings and spoken instructions control the next Router turn and each dispatched Worker", { timeout: 35_000 }, async t => {
	const client = await startContractHarness(t, { dshWorkbench: true });
	const runtime = (await client.core.openSlot({ slotId: "profile-fixture", cwd: client.workspace, client: client.client })).session.modelRuntime;
	const provider = "team-fixture";
	const faux = createFauxCore({ provider, models: ["quick", "expert"].map(id => ({
		id, reasoning: true, contextWindow: 131_072, maxTokens: 12_000,
	})) });
	runtime.registerProvider(provider, { name: "Local simulated team", api: faux.api as never, apiKey: "fixture",
		baseUrl: "http://faux.invalid", streamSimple: faux.streamSimple as never, models: faux.models });
	await client.call("plugins.install", { id });
	const settings = (extra: Record<string, unknown> = {}) => client.call<Settings>("modules.settings", { id, ...extra });
	const quick = provider + "/quick", expert = provider + "/expert";
	const router = { model: quick, reasoningEffort: "low", contextTokens: 65_536 };
	const worker = { model: expert, reasoningEffort: "medium", contextTokens: 32_768 };
	const research = { reasoningEffort: "high", contextTokens: 24_576 };
	const oneOff = { model: quick, reasoningEffort: "low", contextTokens: 16_384 };
	assert.ok((await settings()).models.find(m => m.id === expert)?.reasoningEfforts.includes("high"));
	await settings({ profile: "router", patch: router });
	await settings({ profile: "worker", patch: worker });
	await expectRpcError(settings({ profile: "worker", patch: { contextTokens: 131_073 } }), "bad_request");

	const configure = "以后调研任务用高思考和 24576 上下文，你自己以后用 expert 模型的中思考。";
	const dispatch = "并行核对资料和编写代码，只有这次编程用 quick、低思考和 16384 上下文。";
	const again = "再做一个编程任务，这次照默认设置。";
	const calls: { task: string; model: string; depth?: string }[] = [];
	const script: FauxResponseFactory = (context, options, _state, model) => {
		const send = (tool: string, args: Parameters<typeof fauxToolCall>[1]) => fauxToolCall(tool, args);
		const user = context.messages.find(m => m.role === "user");
		const input = JSON.stringify(user?.content);
		const results = context.messages.filter(m => m.role === "toolResult");
		const toolUse = (tools: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(tools, { stopReason: "toolUse" });
		if (context.messages.some(m => m.role === "system" && m.toolsAdded?.some(t => t.name === "team_dispatch"))) {
			const task = input.includes(configure) ? "first-router" : "next-router";
			calls.push({ task, model: model.id, depth: options?.reasoning });
			if (task === "first-router") {
				if (!results.length) return toolUse([send("team_models", { query: provider })]);
				if (results.length === 1) {
					assert.match(JSON.stringify(results.at(-1)?.content), /team-fixture\/expert/);
					return toolUse([send("team_configure", { profile: "research", patch: research }),
						send("team_configure", { profile: "router", patch: { model: expert, reasoningEffort: "medium" } })]);
				}
			} else if (!results.length && input.includes(dispatch)) {
				return toolUse([send("team_dispatch", { title: "查资料", instructions: "核对资料", taskKind: "research" }),
					send("team_dispatch", { title: "写代码", instructions: "编程工单", taskKind: "coding", profile: oneOff })]);
			} else if (!results.length && input.includes(again)) {
				return toolUse([send("team_dispatch", { title: "再写代码", instructions: "另一项编程工单", taskKind: "coding" })]);
			}
			assert.ok(results.length > 0 && results.every(result => !result.isError), JSON.stringify(results));
			return fauxAssistantMessage("收到工具回执。");
		}
		const task = input.includes("再写代码") ? "再写代码" : input.includes("写代码") ? "写代码" : "查资料";
		calls.push({ task, model: model.id, depth: options?.reasoning });
		return fauxAssistantMessage("任务完成。");
	};
	faux.appendResponses(Array.from({ length: 15 }, () => script));
	const sendAndWait = async (text: string) => {
		const { turnId } = await client.call<{ turnId: string }>("modules.action", { id, action: "send", text, commandId: text });
		const found = await client.waitForEvent("modules.team.event", event => {
			const record = event.record as TeamEvent;
			const m = record.data.message as { turnId?: string; role?: string; state?: string } | undefined;
			return m?.turnId === turnId && m.role === "router" && m.state !== "streaming";
		});
		const message = (found.record as TeamEvent).data.message as { state: string; text: string };
		assert.equal(message.state, "completed", message.text);
	};
	await sendAndWait(configure);
	assert.deepEqual((await settings()).profiles.research, research);
	await sendAndWait(dispatch);
	await sendAndWait(again);
	for (const title of ["查资料", "写代码", "再写代码"]) {
		await client.waitForEvent("modules.team.event", event => {
			const task = (event.record as TeamEvent).data.task as TeamTask | undefined;
			return task?.title === title && task.status === "completed";
		});
	}
	const { tasks } = await client.call<{ tasks: TeamTask[] }>("modules.state", { id });
	assert.deepEqual(tasks.find(t => t.title === "查资料")?.profile, { ...worker, ...research });
	assert.deepEqual(tasks.find(t => t.title === "写代码")?.profile, oneOff);
	assert.deepEqual(tasks.find(t => t.title === "再写代码")?.profile, worker);
	assert.deepEqual((await settings()).profiles.coding, {});
	const actual = (task: string) => [...new Set(calls.filter(x => x.task === task).map(x => x.model + "/" + x.depth))];
	assert.deepEqual(actual("first-router"), ["quick/low"]);
	assert.deepEqual(actual("next-router"), ["expert/medium"]);
	assert.deepEqual(actual("查资料"), ["expert/high"]);
	assert.deepEqual(actual("写代码"), ["quick/low"]);
	assert.deepEqual(actual("再写代码"), ["expert/medium"]);
});
