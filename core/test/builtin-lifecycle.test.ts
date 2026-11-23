import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import test from "node:test";
import type { Run } from "../src/runs.ts";
import type { SlotInfo } from "../src/slots/slot.ts";
import { settledCount, startTestCore, type TestCore } from "./harness.ts";

interface Plugin { id: string; installed: boolean; enabled: boolean; active: boolean; restartRequired: boolean; conversation?: { runtime: { id: string }; memoryAvailable: boolean } }
interface Plugins { builtinLifecycleVersion: number; plugins: Plugin[] }
interface Recovery { items: { id: string; runId: string; tool: string; action: string }[] }

function sandbox(t: TestCore) {
	t.core.sandboxProvider = () => ({ distro: "df-fake", ready: async () => {}, online: () => false });
}

test("preinstalled products can be deactivated immediately and remember their preferences without removal", async context => {
	let t = await startTestCore();
	context.after(() => t.cleanup());
	const call = (method: string, p: Record<string, unknown> = {}) => t.core.call(method, p, t.client) as Promise<Plugins>;
	const openProductConversation = (moduleId: string) => t.core.call("modules.conversation.open", { moduleId, resourceId: "module" }, t.client) as Promise<{ sessionId: string }>;
	const productSessions = new Map<string, string>();
	const list = await call("plugins.list");
	assert.equal(list.builtinLifecycleVersion, 1);
	for (const id of ["workbench", "butterfly"]) {
		const row = list.plugins.find(entry => entry.id === id);
		assert.ok(row?.active && row.enabled && row.installed);
		assert.ok(row.conversation?.runtime.id);
		assert.equal(row.conversation.memoryAvailable, true);
		productSessions.set(id, (await openProductConversation(id)).sessionId);
		await assert.rejects(call("plugins.remove", { id }), { code: "forbidden" });
		await assert.rejects(call("plugins.install", { id }), { code: "forbidden" });
		const disabled = (await call("plugins.disable", { id })).plugins.find(entry => entry.id === id);
		assert.deepEqual([disabled?.active, disabled?.enabled, disabled?.installed, disabled?.restartRequired], [false, false, true, false]);
		assert.equal(disabled?.conversation, undefined);
		await assert.rejects(openProductConversation(id), { code: "unavailable" });
	}
	await assert.rejects(call("slot.open", { cwd: t.workspace }), { code: "unavailable" });
	await assert.rejects(t.core.openSlot({ cwd: t.core.paths.butterflyDir, sandbox: true }), { code: "unavailable" });
	t = await t.reopen();
	const reopened = (await call("plugins.list")).plugins;
	assert.equal(reopened.find(entry => entry.id === "workbench")?.enabled, false);
	assert.equal(reopened.find(entry => entry.id === "butterfly")?.active, false);
	assert.equal((await call("plugins.enable", { id: "workbench" })).plugins.find(entry => entry.id === "workbench")?.active, true);
	assert.equal((await openProductConversation("workbench")).sessionId, productSessions.get("workbench"));
	await call("plugins.enable", { id: "butterfly" });
	assert.equal((await openProductConversation("butterfly")).sessionId, productSessions.get("butterfly"));
	await call("slot.open", { cwd: t.workspace });
});

test("the developer's release can omit both products and Learning Assistant retains the default Agent and restart-scoped memory", { timeout: 25_000 }, async context => {
	let t = await startTestCore(undefined, { builtinModules: [], dshWorkbench: true });
	context.after(() => t.cleanup());
	const list = await t.core.call("plugins.list", {}) as Plugins;
	assert.equal(list.builtinLifecycleVersion, 1);
	assert.ok(!list.plugins.some(row => ["butterfly", "workbench"].includes(row.id)));
	assert.ok(t.core.dshBackend);
	await assert.rejects(t.core.call("modules.conversation.open", { moduleId: "workbench", resourceId: "module" }), { code: "unavailable" });
	await assert.rejects(t.core.call("modules.conversation.open", { moduleId: "butterfly", resourceId: "module" }), { code: "unavailable" });
	await assert.rejects(t.core.call("plugins.enable", { id: "butterfly" }), { code: "not_found" });
	await assert.rejects(t.core.call("slot.open", { cwd: t.workspace }), { code: "unavailable" });
	const active = await t.core.call("plugins.install", { id: "pomodoro" }) as Plugins;
	assert.equal(active.plugins.find(row => row.id === "pomodoro")?.active, true);
	assert.ok(await t.core.call("modules.state", { id: "pomodoro" }));
	const moduleId = "learning-assistant";
	await t.core.call("plugins.install", { id: moduleId });
	const { record } = await t.core.call("modules.action", { id: moduleId, action: "add", title: "试读", content: "绿色档案。" }) as { record: { id: string } };
	const open = () => t.core.call("modules.conversation.open", { moduleId, resourceId: record.id }, t.client) as Promise<{ sessionId: string }>;
	const { sessionId } = await open();
	const turn = async (text: string) => {
		const turnId = randomUUID();
		await t.core.call("modules.conversation.send", { moduleId, sessionId, turnId, text }, t.client);
		const ended = await t.waitFor(() => t.messages.find(event => event.event === "module.conversation" && event.kind === "finished" && event.turnId === turnId), 6000);
		assert.match(JSON.stringify(ended), /绿色/);
	};
	t.respond(fauxAssistantMessage("绿色来自原始资料。"));
	await turn("资料提到了什么？");
	const memory = (await t.core.call("plugins.disable", { id: "memory" }) as Plugins).plugins.find(row => row.id === "memory");
	assert.deepEqual([memory?.enabled, memory?.active, memory?.restartRequired], [false, true, true]);
	t.respond(fauxAssistantMessage("重启前仍可查看绿色资料。"));
	await turn("目前还能读到什么？");
	t = await t.reopen();
	assert.equal((await open()).sessionId, sessionId);
	const before = t.faux.state.callCount;
	await assert.rejects(t.core.call("modules.conversation.send", { moduleId, sessionId, turnId: randomUUID(), text: "解释绿色" }, t.client), { code: "unavailable" });
	assert.equal(t.faux.state.callCount, before);
	assert.match(JSON.stringify(await t.core.call("modules.action", { id: moduleId, action: "get", recordId: record.id })), /绿色档案/);
	await t.core.call("plugins.enable", { id: "memory" });
	t = await t.reopen();
	assert.equal((await open()).sessionId, sessionId);
	t.respond(fauxAssistantMessage("恢复记忆后继续读取绿色资料。"));
	await turn("继续我们刚才的问题。");
});

test("stopping active Workbench leaves Butterfly running, and pausing Butterfly before a tool starts resumes without a prompt to verify", { timeout: 22_000 }, async context => {
	const t = await startTestCore();
	context.after(() => t.cleanup());
	sandbox(t);
	const desk = await t.core.openSlot({ cwd: t.workspace, client: t.client });
	const butterfly = await t.core.openSlot({ cwd: t.core.paths.butterflyDir, sandbox: true, client: t.client });
	const trigger = { type: "interval", everyMs: 60_000 };
	const deskSchedule = await t.core.call("schedules.save", { cwd: t.workspace, trigger, name: "工作台定时", prompt: "核对样本" }) as { id: string };
	const butterflySchedule = await t.core.call("schedules.save", { cwd: t.core.paths.butterflyDir, trigger, name: "蝶君定时", prompt: "核对样本" }) as { id: string };
	const running = new Set<string>();
	const pending = (name: string) => async (_: unknown, options: { signal?: AbortSignal } | undefined) => {
		running.add(name);
		try { await delay(30_000, undefined, { signal: options?.signal }); }
		finally { running.delete(name); }
		return fauxAssistantMessage(name);
	};
	t.respond(pending("desk"), pending("butterfly"));
	await t.send(desk.slotId, { type: "prompt", id: "start-desk", message: "你好" });
	await t.waitFor(() => running.has("desk"), 4000);
	await t.send(butterfly.slotId, { type: "prompt", id: "start-butterfly", message: "你好" });
	await t.waitFor(() => running.has("butterfly"), 4000);
	for (let i = 0; i < 2; i++) await t.core.call("plugins.disable", { id: "workbench" });
	assert.equal(running.has("desk"), false);
	assert.equal(running.has("butterfly"), true);
	await assert.rejects(t.core.call("schedules.runNow", { id: deskSchedule.id }), { code: "unavailable" });
	await assert.rejects(t.core.call("slot.open", { cwd: t.workspace, sandbox: true, sessionFile: desk.info().sessionFile }), { code: "unavailable" });
	await assert.rejects(t.send(desk.slotId, { type: "new_session", id: "disabled-new" }), { code: "unavailable" });
	for (let i = 0; i < 2; i++) await t.core.call("plugins.disable", { id: "butterfly" });
	assert.equal(running.size, 0);
	await assert.rejects(t.core.call("schedules.runNow", { id: butterflySchedule.id }), { code: "unavailable" });
	const dueAt = Date.now() + 65_000;
	await t.core.call("schedules.tick", { at: dueAt });
	assert.equal(t.core.db.get("SELECT 1 FROM schedule_runs WHERE schedule_id IN (?,?)", deskSchedule.id, butterflySchedule.id), undefined);
	assert.deepEqual(await t.core.call("butterfly.recovery", {}), { items: [] });
	t.respond(fauxAssistantMessage("蝶君已继续"));
	for (let i = 0; i < 2; i++) await t.core.call("plugins.enable", { id: "butterfly" });
	assert.deepEqual(await t.core.call("butterfly.recovery", {}), { items: [] });
	await t.waitFor(() => settledCount(t.records(butterfly.slotId)) === 2, 5000);
	assert.equal(t.faux.state.callCount, 3);
	for (let i = 0; i < 2; i++) await t.core.call("plugins.enable", { id: "workbench" });
	t.respond(fauxAssistantMessage("工作台已恢复"));
	await t.send(desk.slotId, { type: "prompt", id: "resume-desk", message: "继续" });
	await t.waitFor(() => settledCount(t.records(desk.slotId)) === 2, 5000);
});

test("pause before tool completion preserves confirmed steps, prompts only for the missing receipt, and resumes the same conversation", { timeout: 25_000 }, async context => {
	let t = await startTestCore();
	context.after(() => t.cleanup());
	sandbox(t);
	let completed = 0, uncertain = 0;
	const registerTools = () => t.core.use({ extensions: () => [pi => {
		for (const name of ["mcp__fixture_acknowledged", "mcp__fixture_receipt_saved", "mcp__fixture_uncertain"]) {
			pi.registerTool({ name, label: name, description: "Synthetic side effect for the recovery test",
				parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
				async execute(_id, _args, signal) {
					if (name === "mcp__fixture_receipt_saved") throw new Error("返回回执前连接断开");
					if (name === "mcp__fixture_acknowledged") completed++;
					else { uncertain++; await delay(30_000, undefined, { signal }); }
					return { content: [{ type: "text", text: "合成回执" }], details: {} };
				},
			});
		}
	}] });
	registerTools();
	const workbench = await t.core.call("slot.open", { cwd: t.workspace }, t.client) as SlotInfo;
	const slot = await t.core.openSlot({ cwd: t.core.paths.butterflyDir, sandbox: true, client: t.client });
	const activateTools = (info: typeof slot) => info.session.setActiveToolsByName([...info.session.getActiveToolNames(),
		"mcp__fixture_acknowledged", "mcp__fixture_receipt_saved", "mcp__fixture_uncertain"]);
	activateTools(slot);
	const file = slot.info().sessionFile;
	assert.ok(file);
	t.respond(
		fauxAssistantMessage(fauxToolCall("mcp__fixture_acknowledged", { path: "acknowledged.txt" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("mcp__fixture_receipt_saved", { path: "verified.txt" }, { id: "fixture-durable-receipt" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("mcp__fixture_uncertain", { path: "uncertain.txt" }), { stopReason: "toolUse" }),
	);
	await t.send(slot.slotId, { id: "start", type: "prompt", message: "你好。" });
	await t.waitFor(() => uncertain === 1, 4000).catch(error => {
		throw new Error(JSON.stringify({ completed, uncertain, tools: slot.session.getAllTools().map(tool => tool.name), records: t.records(slot.slotId).filter(item => item.type === "tool_execution_end") }), { cause: error });
	});
	const originalRun = slot.currentRun!.id;
	await t.core.call("plugins.disable", { id: "butterfly" });
	assert.equal(slot.running, false);
	assert.equal((await t.core.call("runs.get", { id: originalRun }) as Run).status, "aborted");
	// Simulate a recovered receipt from the provider's durable session history without an in-memory callback.
	slot.session.sessionManager.appendMessage({ role: "toolResult", toolName: "mcp__fixture_receipt_saved",
		toolCallId: "fixture-durable-receipt", content: [{ type: "text", text: "外部完工回执" }], isError: false, timestamp: Date.now() });
	await assert.rejects(t.send(slot.slotId, { id: "disabled", type: "prompt", message: "请继续" }), { code: "unavailable" });
	t.respond(fauxAssistantMessage("工作台继续运行"));
	await t.send(workbench.slotId, { id: "unrelated", type: "prompt", message: "继续工作台对话" });
	await t.waitFor(() => settledCount(t.records(workbench.slotId)) === 1, 5000);
	t = await t.reopen();
	sandbox(t);
	registerTools();
	await t.core.call("plugins.enable", { id: "butterfly" });
	const { items } = await t.core.call("butterfly.recovery", {}) as Recovery;
	assert.equal(items.length, 1);
	assert.deepEqual([items[0]?.runId, items[0]?.tool, items[0]?.action], [originalRun, "mcp__fixture_uncertain", "uncertain.txt"]);
	const reopened = await t.core.openSlot({ cwd: t.core.paths.butterflyDir, sandbox: true, sessionFile: file, client: t.client });
	activateTools(reopened);
	await assert.rejects(t.send(reopened.slotId, { id: "replay", type: "prompt", message: "重新发送" }), { code: "conflict" });
	t.respond(
		fauxAssistantMessage(fauxToolCall("mcp__fixture_acknowledged", { path: "acknowledged.txt" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("mcp__fixture_uncertain", { path: "uncertain.txt" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("继续完成剩余的任务"),
	);
	await t.core.call("butterfly.resolveRecovery", { id: items[0]!.id, outcome: "completed" });
	await t.waitFor(() => settledCount(t.records(reopened.slotId)) === 1, 5000);
	assert.equal(reopened.info().sessionFile, file);
	assert.deepEqual([completed, uncertain], [1, 1]);
});
