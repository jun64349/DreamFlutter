// Runs once in each isolated Core. The driver owns the shared test data and removes it afterwards.
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Session, SessionId } from "@deepseek-ai/dsh-session";
import sessionManifest from "@deepseek-ai/dsh-session/package.json" with { type: "json" };
import type { SlotInfo } from "../src/slots/slot.ts";
import { startTestCore } from "./harness.ts";

const [, , phase, version, root, proofPath] = process.argv;
assert.ok(phase && version && root && proofPath);
assert.equal(sessionManifest.version, version);
const api = await startTestCore(root, {
	dshWorkbench: true,
	gatewayTransport: () => { throw new Error("Release rehearsal prohibits real model transport"); },
});

const slotId = "rehearsal";
const profilePath = join(api.core.paths.dataDir, "system-plugins.json");
const dshRoot = join(api.sessionDir, ".dsh");

interface PluginRow {
	id: string;
	dshVersion: string;
	installedVersion?: string;
	installed: boolean;
	enabled: boolean;
	active: boolean;
}

interface Proof {
	sessionFile: string;
	nativeId: string;
	profile: string;
	log: string;
	logFile: string;
}

const messages = ["雪松旧版问题", "紫杉新版续聊", "蓝槭回退续聊"];
const replies = ["雪松旧版回复", "紫杉新版回复", "蓝槭回退回复"];
const expectedTurns: Record<string, number> = { seed: 1, "reject-old-bundle": 1, upgrade: 2, rollback: 3, reopen: 3 };
const shortcutBinding = { bindings: [{ command: "spending.open", key: "KeyU", control: true, shift: true }] };
const call = <T = unknown>(method: string, params: Record<string, unknown> = {}) =>
	api.core.call(method, params, api.client) as Promise<T>;

async function send(index: number): Promise<void> {
	let request: string | undefined;
	api.respond(context => { request = JSON.stringify(context.messages); return fauxAssistantMessage(replies[index]!); });
	await api.send(slotId, { type: "prompt", id: `upstream-${index}`, message: messages[index] });
	await api.waitFor(() => api.records(slotId).find(row => row.type === "agent_settled"), 20_000, "DSH turn to settle");
	assert.ok(request, "synthetic model received the request through the official loop");
	for (const text of [...messages.slice(0, index + 1), ...replies.slice(0, index)]) assert.ok(request.includes(text), text);
}

async function assertPlugins(session: Session, hasLiveSession: boolean, turns: number): Promise<void> {
	const { plugins } = await call<{ plugins: PluginRow[] }>("plugins.list");
	const row = (id: string) => {
		const value = plugins.find(plugin => plugin.id === id);
		assert.ok(value, id);
		assert.equal(value.dshVersion, version);
		assert.equal(value.installed, true);
		return value;
	};
	const usage = row("usage-dashboard"), shortcut = row("window-shortcuts"), memory = row("memory");
	assert.equal(usage.installedVersion, "1.0.0");
	assert.equal(usage.enabled, true);
	assert.equal(usage.active, phase !== "reject-old-bundle");
	assert.equal(shortcut.installedVersion, "1.0.0");
	assert.equal(shortcut.enabled, false);
	assert.equal(shortcut.active, false);
	assert.equal(memory.enabled, false);
	if (phase !== "seed") assert.equal(memory.active, false);
	assert.deepEqual(await call("plugins.shortcuts"), { bindings: [] });
	if (phase === "reject-old-bundle") {
		await assert.rejects(call("plugins.usage", { slotId }), { code: "unavailable" });
		return;
	}
	const dashboard = await call<{ session?: { turns: number } }>("plugins.usage", { slotId });
	assert.equal(dashboard.session?.turns, hasLiveSession ? turns : undefined);
	assert.equal(api.core.cordis.sessionProjections.snapshot(session, ["sessionStats"]).values.sessionStats?.turns, turns);
}

async function readNativeSession(id: string): Promise<Session> {
	const store = await api.core.cordis.sessionPersistence.open(SessionId(id), "read");
	try {
		const { events, eventState } = await store.read();
		return Session.fromRestore(SessionId(id), events, store.header, store.inheritedEventCount, eventState);
	} finally { await store.close(); }
}

try {
	const proof: Proof | undefined = phase === "seed" ? undefined : JSON.parse(await readFile(proofPath, "utf8"));
	const opened = await call<SlotInfo>("slot.open", {
		slotId, cwd: api.workspace, agentMode: "minimal", ...(proof && { sessionFile: proof.sessionFile }),
	});
	assert.ok(opened.sessionFile);
	if (proof) {
		assert.equal(opened.sessionFile, proof.sessionFile);
		assert.equal(opened.sessionId, proof.nativeId);
		assert.equal(await readFile(profilePath, "utf8"), proof.profile);
	}
	const index = ["seed", "upgrade", "rollback"].indexOf(phase);
	if (index >= 0) await send(index);
	const live = api.core.slot(slotId).nativeSession;
	const session = live ?? (proof && await readNativeSession(proof.nativeId));
	assert.ok(session);
	if (index >= 0) assert.ok(live);
	if (proof) assert.equal(session.id, proof.nativeId);
	const turns = expectedTurns[phase];
	assert.ok(turns);
	const textHistory = session.deriveMessages().filter(message => message.role === "user" || message.role === "assistant")
		.flatMap(message => message.content.filter(block => block.type === "text").map(block => block.text));
	assert.deepEqual(textHistory, messages.slice(0, turns).flatMap((message, idx) => [message, replies[idx]]));
	if (phase === "seed") {
		const id = "research-dossier";
		await call("plugins.install", { id });
		const { sources } = await call<{ sources: { id: string }[] }>("modules.action", { id, action: "import", files: [
			{ name: "初测.txt", text: "基线恢复耗时为 42 分钟。" }, { name: "复测.md", text: "复测恢复耗时为 26 分钟。" },
		] });
		await call("modules.research", { id, question: "恢复耗时有何差异？", sourceIds: sources.map(s => s.id), useModel: false });
		await call("plugins.install", { id: "usage-dashboard" });
		await call("plugins.install", { id: "window-shortcuts" });
		assert.deepEqual(await call("plugins.shortcuts"), shortcutBinding);
		await call("plugins.disable", { id: "window-shortcuts" });
		await call("plugins.disable", { id: "memory" });
	}
	await assertPlugins(session, !!live, turns);
	const research = { id: "research-dossier" };
	const { reports } = await call<{ reports: { id: string; findings: { citations: {
		sourceId: string; startOffset: number; endOffset: number; quote: string;
	}[] }[] }[] }>("modules.state", research);
	assert.equal(reports.length, 1);
	const seen = new Set<string>();
	for (const citation of reports[0]!.findings.flatMap(f => f.citations)) {
		const source = await call<{ text: string; name: string }>("modules.action",
			{ ...research, action: "source", sourceId: citation.sourceId, reportId: reports[0]!.id });
		assert.equal(source.text.slice(citation.startOffset, citation.endOffset), citation.quote);
		seen.add(source.name);
	}
	assert.deepEqual([...seen].sort(), ["初测.txt", "复测.md"].sort());
	await call("slot.close", { slotId });
	if (proof) assert.equal(await readFile(profilePath, "utf8"), proof.profile);
	if (phase === "seed") {
		const logs = (await readdir(dshRoot, { recursive: true })).filter(file => file.endsWith(".jsonl"));
		assert.equal(logs.length, 1);
		const logFile = join(dshRoot, logs[0]!);
		await writeFile(proofPath, JSON.stringify({ sessionFile: opened.sessionFile, nativeId: session.id,
			profile: await readFile(profilePath, "utf8"), log: await readFile(logFile, "utf8"), logFile } satisfies Proof));
	} else {
		const log = await readFile(proof!.logFile, "utf8");
		if (phase === "reject-old-bundle") assert.equal(log, proof!.log);
		else assert.ok(log.startsWith(proof!.log), "The original DSH JSONL entries were rewritten");
	}
	console.log(`${phase}: DSH ${version}, ${turns} persisted turns, usage plugin ${phase === "reject-old-bundle" ? "rejected" : "active"}, disabled selections retained`);
} finally {
	await api.core.shutdown();
}
