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
const expectedTurns: Record<string, number> = { seed: 1, upgrade: 2, rollback: 3, reopen: 3 };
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

async function assertPlugins(): Promise<void> {
	const { plugins } = await call<{ plugins: PluginRow[] }>("plugins.list");
	assert.deepEqual(plugins.map(plugin => plugin.id), ["memory", "workbench", "butterfly", "super-agent-team"]);
	const [memory, workbench, butterfly, team] = plugins;
	for (const plugin of plugins) assert.equal(plugin.dshVersion, version);
	assert.equal(memory!.installed, true);
	assert.equal(team!.installed, false);
	for (const product of [workbench!, butterfly!]) {
		assert.ok(product.installed && product.enabled && product.active);
	}
	assert.equal(memory!.enabled, false);
	assert.equal(memory!.active, phase === "seed");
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
		await call("plugins.disable", { id: "memory" });
		const profile = JSON.parse(await readFile(profilePath, "utf8"));
		profile.bundles = { "research-dossier": { version: "1.0.0", enabled: true } };
		profile.moduleData = { "research-dossier": { records: [{ id: "preserved", text: "升级前保存的示例记录" }] } };
		await writeFile(profilePath, JSON.stringify(profile));
	}
	await assertPlugins();
	assert.equal(api.core.ledger!.entries().filter(entry => entry.session_id === session.id).length, turns);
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
		assert.ok(log.startsWith(proof!.log), "The original DSH JSONL entries were rewritten");
	}
	console.log(`${phase}: DSH ${version}, ${turns} persisted turns, ledger entries and module selections retained`);
} finally {
	await api.core.shutdown();
}
