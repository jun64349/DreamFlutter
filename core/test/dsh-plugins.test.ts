import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import * as timeContext from "@deepseek-ai/dsh-time-context";
import { fauxAssistantMessage, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { BackupModule } from "../src/backup/backup.ts";
import { MemoryModule } from "../src/modules/memory.ts";
import { memoryHotwords } from "../src/modules/voice/hotwords.ts";
import type { SlotInfo } from "../src/slots/slot.ts";
import { expectRpcError, startContractHarness, type ContractHarness } from "./api-contract/harness.ts";

async function turn(api: ContractHarness, slotId: string, message: string): Promise<TranscriptContext> {
	let received: TranscriptContext | undefined;
	api.respond(context => { received = context; return fauxAssistantMessage("本轮已完成"); });
	const from = api.events.length;
	await api.call("slot.send", { slotId, record: { type: "prompt", id: "p-" + from, message } });
	await api.waitForEvent("slot.record", event => event.slotId === slotId &&
		(event.record as { type: string }).type === "agent_settled", from);
	assert.ok(received, "model received the workbench request");
	return received;
}

test("an unmodified official plugin mounts in the desktop Core and disposes its contributions", { timeout: 45_000 }, async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	const fiber = api.core.cordis.plugin(timeContext, { timeZone: "UTC", refreshIntervalMs: 0 });
	await fiber;
	try {
		await api.call("slot.open", { slotId: "clock", cwd: api.workspace, agentMode: "minimal" });
		assert.match(JSON.stringify((await turn(api, "clock", "请回复")).messages), /Time sampled while preparing turn/);
		await api.call("slot.close", { slotId: "clock" });
		const root = join(api.sessionDir, ".dsh");
		const logs = (await readdir(root, { recursive: true })).filter(file => file.endsWith(".jsonl"));
		assert.equal(logs.length, 1);
		assert.match(await readFile(join(root, logs[0]!), "utf8"), /"kind":"time-context"/);
	} finally { await fiber.dispose(); }
	await api.call("slot.open", { slotId: "plain", cwd: api.workspace, agentMode: "minimal" });
	assert.doesNotMatch(JSON.stringify((await turn(api, "plain", "请再回复")).messages), /Time sampled while preparing turn/);
});

interface PluginRow {
	id: string;
	version: string;
	installed: boolean;
	enabled: boolean;
	active: boolean;
	restartRequired: boolean;
}

async function plugin(api: ContractHarness, id: string, action?: "install" | "remove" | "enable" | "disable"): Promise<PluginRow> {
	const { plugins } = action
		? await api.call<{ plugins: PluginRow[] }>("plugins." + action, { id })
		: await api.call<{ plugins: PluginRow[] }>("plugins.list");
	const result = plugins.find(row => row.id === id);
	assert.ok(result, id);
	return result;
}

test("memory enablement changes on restart while the same conversation and saved memory survive", { timeout: 75_000 }, async t => {
	const instances: ContractHarness[] = [];
	const options = { dshWorkbench: true, dshStandardWorkbench: true };
	const first = await startContractHarness(t, options);
	instances.push(first);
	const sentinel = "紫杉星图";
	const config = join(first.core.paths.dataDir, "system-plugins.json");
	async function close(api: ContractHarness) {
		await api.call("slot.close", { slotId: "desk" });
		await api.close();
		await api.core.shutdown();
	}
	try {
		const { item } = await first.call<{ item: { id: string } }>("memory.save", { content: "项目名：「" + sentinel + "」", scope: "global", pinned: true });
		const opened = await first.call<SlotInfo>("slot.open", { slotId: "desk", cwd: first.workspace, agentMode: "standard" });
		const initial = await turn(first, "desk", "第一轮测试");
		assert.match(JSON.stringify(initial.messages), new RegExp(sentinel));
		const countSnapshots = "SELECT COUNT(*) AS total FROM memory_snapshots";
		const before = first.core.db.get<{ total: number }>(countSnapshots)!.total;
		assert.ok(before > 0);
		await expectRpcError(first.call("plugins.remove", { id: "memory" }), "forbidden");
		const pendingOff = await plugin(first, "memory", "disable");
		assert.equal(pendingOff.enabled, false);
		assert.equal(pendingOff.active, true);
		assert.equal(pendingOff.restartRequired, true);
		assert.equal(JSON.parse(await readFile(config, "utf8")).dfMemory, false);
		await close(first);

		const detached = await startContractHarness(t, options, first.dir);
		instances.push(detached);
		const off = await plugin(detached, "memory");
		assert.equal(off.enabled, false);
		assert.equal(off.active, false);
		assert.equal(off.restartRequired, false);
		assert.equal(detached.core.module(MemoryModule), undefined);
		assert.ok(!detached.core.cordis.get("dfMemory"));
		await expectRpcError(detached.call("memory.runJobs"), "unknown_method");
		assert.deepEqual(detached.core.module(BackupModule)!.unclaimedTables(), []);
		assert.ok(!memoryHotwords(detached.core).includes(sentinel));
		await detached.call("storage.memory");
		await detached.call("slot.open", { slotId: "desk", cwd: first.workspace, sessionFile: opened.sessionFile });
		const bare = await turn(detached, "desk", "第二轮测试");
		assert.doesNotMatch(JSON.stringify(bare.messages), new RegExp(sentinel));
		assert.match(JSON.stringify(bare.messages), /第一轮测试/);
		assert.ok(!getCurrentTools(bare.messages).some(tool => tool.name.startsWith("memory_") || tool.name === "session_search"));
		assert.equal(detached.core.db.get<{ total: number }>(countSnapshots)!.total, before);
		const pendingOn = await plugin(detached, "memory", "enable");
		assert.equal(pendingOn.enabled, true);
		assert.equal(pendingOn.active, false);
		assert.equal(pendingOn.restartRequired, true);
		await close(detached);

		const restored = await startContractHarness(t, options, first.dir);
		instances.push(restored);
		const on = await plugin(restored, "memory");
		assert.equal(on.enabled, true);
		assert.equal(on.active, true);
		assert.equal(on.restartRequired, false);
		const saved = await restored.call<{ item: { id: string; content: string } }>("memory.item", { id: item.id });
		assert.equal(saved.item.id, item.id);
		assert.match(saved.item.content, new RegExp(sentinel));
		await restored.call("slot.open", { slotId: "desk", cwd: first.workspace, sessionFile: opened.sessionFile });
		const again = await turn(restored, "desk", "第三轮测试");
		assert.match(JSON.stringify(again.messages), new RegExp(sentinel));
		assert.match(JSON.stringify(again.messages), /第二轮测试/);
		assert.ok(getCurrentTools(initial.messages).some(tool => tool.name === "memory_search"));
		assert.ok(getCurrentTools(again.messages).some(tool => tool.name === "memory_search"));
	} finally {
		for (const api of instances) await api.core.shutdown();
	}
});

test("the core request ledger records a workbench turn without a bundled projection", async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	const { sessionId } = await api.call<SlotInfo>("slot.open", { slotId: "ledger", cwd: api.workspace, agentMode: "minimal" });
	await turn(api, "ledger", "计入账本");
	const entries = api.core.ledger!.entries().filter(entry => entry.session_id === sessionId);
	assert.equal(entries.length, 1);
	assert.ok((entries[0]!.input ?? 0) > 0);
	assert.ok((entries[0]!.output ?? 0) > 0);
});

test("failed settings writes preserve active and enabled state for a built-in product", async t => {
	const api = await startContractHarness(t);
	const id = "workbench";
	const failedWrite = join(api.core.paths.dataDir, `system-plugins.json.${process.pid}.tmp`);
	const before = api.events.length;
	await mkdir(failedWrite);
	try {
		await expectRpcError(api.call("plugins.disable", { id }), "unavailable");
		const row = await plugin(api, id);
		assert.equal(row.enabled, true);
		assert.equal(row.active, true);
		assert.equal(api.events.slice(before).some(event => event.event === "plugins.changed"), false);
	} finally { await rmdir(failedWrite); }
	const disabled = await plugin(api, id, "disable");
	assert.equal(disabled.enabled, false);
	assert.equal(disabled.active, false);
});
