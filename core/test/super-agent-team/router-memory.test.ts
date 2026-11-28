import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryModule } from "../../src/modules/memory.ts";
import { teamResourceId } from "../../src/dsh/plugins/packages/super-agent-team/manifest.ts";
import { TeamStore, type TeamMessage } from "../../src/dsh/plugins/packages/super-agent-team/store.ts";
import { expectRpcError, startContractHarness } from "../api-contract/harness.ts";

test("installed team sends scoped host memory to the router alone and honors disable and re-enable", async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	const id = "super-agent-team";
	await api.call("plugins.install", { id });
	const memory = api.core.module(MemoryModule)!;
	const own = memory.bindModule(id, () => true);
	const other = memory.bindModule("unrelated-module", () => true);
	const preference = "我明确希望先举例子。marker_global_3249";
	const teamNote = "本团队测试笔记。marker_team_7654";
	const foreign = "其他模块的测试笔记。marker_other_3482";
	other.remember("book", { content: preference, kind: "preference", scope: "shared" });
	own.remember(teamResourceId, { content: teamNote, scope: "module", resourceOnly: true });
	other.remember("book", { content: foreign, scope: "module" });
	const send = (commandId: string) => api.call<{ turnId: string }>("modules.action",
		{ id, action: "send", text: "请核对当前进度。", commandId });
	const contexts: Record<"router" | "worker" | "watchdog", string[]> = { router: [], worker: [], watchdog: [] };
	let finish!: () => void;
	const gate = new Promise<void>(resolve => { finish = resolve; });
	const synthetic = async (context: TranscriptContext) => {
		const tools = context.messages.flatMap(m => m.role === "system" ? (m.toolsAdded ?? []).map(x => x.name) : []);
		const role = tools.includes("team_dispatch") ? "router" : tools.includes("write_artifact") ? "worker" : "watchdog";
		contexts[role].push(JSON.stringify(context));
		if (role === "router" && contexts.router.length === 1) {
			return fauxAssistantMessage([fauxToolCall("team_dispatch", { title: "核对资料", instructions: "核对附件是否完整。" })], { stopReason: "toolUse" });
		}
		if (role === "worker") await gate;
		return fauxAssistantMessage("已核对。");
	};
	api.respond(...Array.from({ length: 12 }, () => synthetic));
	const messageEvent = (check: (m: TeamMessage) => boolean) =>
		api.waitForEvent("modules.team.event", e => {
			const record = e.record as { type: string; data: { message?: TeamMessage } };
			return e.id === id && record.type === "message.updated" && !!record.data.message && check(record.data.message);
		});
	try {
		const first = await send("with-memory");
		await messageEvent(m => m.turnId === first.turnId && m.role === "router" && m.state === "completed");
		await api.waitFor(() => contexts.worker.length > 0);
		// Move only the test's inspection clock forward to exercise the mounted watchdog.
		const probe = TeamStore.open(join(api.core.paths.dataDir, "modules", id));
		try { assert.ok(probe.inspectWatchdog({ now: Date.now() + 20 * 60_000 }).length); }
		finally { probe.close(); }
		await messageEvent(m => m.role === "watchdog" && m.state === "completed");
		finish();
		await messageEvent(m => m.role === "worker" && m.state === "completed");
		await api.call("settings.update", { memoryEnabled: false });
		const before = api.faux.state.callCount;
		await expectRpcError(send("disabled"), "unavailable");
		assert.equal(api.faux.state.callCount, before);
		await api.call("settings.update", { memoryEnabled: true });
		const restored = await send("restored");
		await messageEvent(m => m.turnId === restored.turnId && m.role === "router" && m.state === "completed");
		assert.ok(contexts.router.length >= 3 && contexts.worker.length && contexts.watchdog.length);
		for (const [role, calls] of Object.entries(contexts)) {
			for (const call of calls) {
				assert.equal(call.includes(preference), role === "router", role + " shared preference");
				assert.equal(call.includes(teamNote), role === "router", role + " module note");
				assert.equal(call.includes(foreign), false, role + " foreign module");
			}
		}
	} finally { finish(); }
});
