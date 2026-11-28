import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { Archive } from "../../src/backup/archive.ts";
import type { Job } from "../../src/backup/backup.ts";
import { applyPendingRestore } from "../../src/backup/switch.ts";
import { writeZip } from "../../src/cards/zip.ts";
import type { describeProducts } from "../../src/dsh/capabilities/module-contracts.ts";
import { expectRpcError, startContractHarness, type ContractClient } from "./harness.ts";

const id = "super-agent-team";
const eventName = "modules.team.event";
const fixedSession = "team-router";
interface Row {
	id: string; kind: string; installed: boolean; enabled: boolean; active: boolean; restartRequired: boolean;
	conversation?: { protocol: string; defaultResourceId: string; memory: string; memoryAvailable: boolean };
}
type Plugins = { plugins: Row[] };
type TeamState = { version: number; sessionId: string };

function team(result: Plugins): Row {
	const row = result.plugins.find(entry => entry.id === id);
	assert.ok(row, "team must be discoverable");
	return row;
}

function assertLifecycle(row: Row, installed: boolean, enabled: boolean, active: boolean): void {
	assert.equal(row.kind, "catalog");
	assert.deepEqual([row.installed, row.enabled, row.active, row.restartRequired], [installed, enabled, active, false]);
}

test("the team mounts through authenticated plugin RPCs and keeps its data across mounts", async t => {
	let api = await startContractHarness(t);
	const list = () => api.call<Plugins>("plugins.list");
	const act = <T = unknown>(action: string, params: Record<string, unknown> = {}, client: ContractClient = api) =>
		client.call<T>("modules.action", { ...params, id, action });
	const discover = async () => {
		const result = await api.call<ReturnType<typeof describeProducts>>("modules.contracts");
		const product = result.modules.find(entry => entry.id === id);
		assert.ok(product);
		return product;
	};
	const unauthenticated = new WebSocket(api.origin.replace("http:", "ws:"));
	await assert.rejects(once(unauthenticated, "open"), /401/);
	assertLifecycle(team(await list()), false, false, false);
	assert.equal((await discover()).lifecycle.phase, "not-installed");
	await expectRpcError(api.call("plugins.enable", { id }), "not_found");
	await expectRpcError(act("open"), "unavailable");

	const failedWrite = join(api.core.paths.dataDir, `system-plugins.json.${process.pid}.tmp`);
	await mkdir(failedWrite);
	try {
		await expectRpcError(api.call("plugins.install", { id }), "unavailable");
		assertLifecycle(team(await list()), false, false, false);
		assert.equal(api.core.cordis.get("dfSuperAgentTeam"), undefined);
	} finally { await rmdir(failedWrite); }

	const secondWindow = await api.connect();
	const beforeInstall = secondWindow.events.length;
	const installed = await Promise.all([api, secondWindow].map(client => client.call<Plugins>("plugins.install", { id })));
	for (const result of installed) assertLifecycle(team(result), true, true, true);
	await secondWindow.waitForEvent("plugins.changed", event => event.id === id, beforeInstall);
	assert.equal(secondWindow.events.slice(beforeInstall).filter(event => event.event === "plugins.changed" && event.id === id).length, 1);
	const active = await discover();
	assert.equal(active.lifecycle.phase, "active");
	assert.deepEqual(active.foundation.agentLoop.methods, ["modules.action"]);
	assert.equal(active.foundation.agentLoop.event, eventName);
	assert.equal(active.foundation.agentLoop.status, "available");
	assert.equal(active.foundation.memory.dependency, "required");
	assert.equal(active.foundation.memory.status, "available");
	assert.deepEqual(active.interfaces.events.names, [eventName]);
	assert.equal(team(await list()).conversation?.protocol, "custom");
	assert.equal((await act<TeamState>("open")).sessionId, fixedSession);
	assert.equal((await api.call<TeamState>("modules.state", { id })).sessionId, fixedSession);

	await expectRpcError(api.call("modules.conversation.open", { moduleId: id, resourceId: "module" }), "unavailable");
	for (const method of ["modules.conversation.send", "modules.conversation.memory.snapshot"]) {
		await expectRpcError(api.call(method, { moduleId: id, sessionId: fixedSession, turnId: randomUUID(), text: "保护岗位边界" }), "not_found");
	}
	assert.equal(api.faux.state.callCount, 0);

	const beforeSource = secondWindow.events.length;
	const input = { commandId: randomUUID(), name: "离线来源.txt", content: "只给团队的文本样本。" };
	const added = await act<{ source: { id: string } }>("source.add", input);
	const sourceId = added.source.id;
	const pushed = await secondWindow.waitForEvent(eventName, event => event.id === id, beforeSource);
	const { seq } = pushed.record as { seq: number };
	assert.equal(typeof seq, "number");
	assert.deepEqual(await act("source.add", input, secondWindow), added);
	await secondWindow.close();
	const reconnected = await api.connect();
	const replay = await act<{ events: { seq: number }[] }>("events", { after: seq - 1 }, reconnected);
	assert.deepEqual(replay.events.filter(event => event.seq === seq), [pushed.record]);

	assertLifecycle(team(await api.call<Plugins>("plugins.disable", { id })), true, false, false);
	assert.equal(api.core.cordis.get("dfSuperAgentTeam"), undefined);
	await expectRpcError(act("open"), "unavailable");
	assert.equal((await discover()).foundation.agentLoop.status, "inactive");
	assertLifecycle(team(await api.call<Plugins>("plugins.enable", { id })), true, true, true);
	assert.equal((await act<{ content: string }>("source", { sourceId })).content, input.content);

	await api.close();
	await api.core.shutdown();
	api = await startContractHarness(t, {}, api.dir);
	try {
		assertLifecycle(team(await list()), true, true, true);
		assert.equal((await act<TeamState>("open")).sessionId, fixedSession);
		assert.equal((await act<{ content: string }>("source", { sourceId })).content, input.content);
		await api.call("settings.update", { memoryEnabled: false });
		assert.equal((await discover()).foundation.memory.status, "unavailable");
		await expectRpcError(act("send", { commandId: randomUUID(), text: "等待记忆" }), "unavailable");
		assert.equal((await act<{ content: string }>("source", { sourceId })).content, input.content);
		assert.equal(api.faux.state.callCount, 0);

		assertLifecycle(team(await api.call<Plugins>("plugins.remove", { id })), false, false, false);
		await expectRpcError(act("open"), "unavailable");
		assertLifecycle(team(await api.call<Plugins>("plugins.install", { id })), true, true, true);
		assert.equal((await act<{ content: string }>("source", { sourceId })).content, input.content);
	} finally {
		await api.close();
		await api.core.shutdown();
	}
});

test("converts Office text up to the team source limit and marks larger text as truncated", async t => {
	const api = await startContractHarness(t);
	await api.call("plugins.install", { id });
	const limit = 512 * 1024;
	const ending = "文末资料";
	const fullText = "a".repeat(limit - Buffer.byteLength(ending)) + ending;
	const makeDocx = async (name: string, content: string) => {
		const path = join(api.workspace, name);
		const xml = `<w:document><w:body><w:p><w:r><w:t>${content}</w:t></w:r></w:p></w:body></w:document>`;
		await writeFile(path, writeZip([{ name: "word/document.xml", data: Buffer.from(xml) }]));
		return path;
	};
	const fullPath = await makeDocx("full.docx", fullText);
	const converted = await api.call<{ text: string; truncated: boolean }>("files.convert", { path: fullPath, full: true });
	assert.equal(converted.truncated, false);
	assert.equal(converted.text, fullText);
	const added = await api.call<{ source: { id: string; bytes: number } }>("modules.action", {
		id, action: "source.add", commandId: randomUUID(), name: "full.docx", content: converted.text,
	});
	assert.equal(added.source.bytes, limit);
	const saved = await api.call<{ content: string }>("modules.action", {
		id, action: "source", sourceId: added.source.id,
	});
	assert.equal(saved.content, fullText);

	const oversizedPrefix = "中".repeat(Math.floor(limit / 3));
	const oversized = await makeDocx("oversized.docx", oversizedPrefix + ending);
	const clipped = await api.call<{ text: string; truncated: boolean }>("files.convert", { path: oversized, full: true });
	assert.equal(clipped.truncated, true);
	assert.equal(clipped.text, oversizedPrefix);
});

test("backup restores the live team database and private file together into a new profile", async t => {
	const source = await startContractHarness(t);
	const act = <T = unknown>(client: ContractClient, action: string, params: Record<string, unknown> = {}) =>
		client.call<T>("modules.action", { ...params, id, action });
	const backup = async (client: ContractClient, method: string, params: Record<string, unknown> = {}) => {
		const started = await client.call<Job>(method, params);
		const event = await client.waitForEvent("backup.job", value => {
			const job = value.job as Job;
			return job.id === started.id && job.status !== "running";
		});
		const finished = event.job as Job;
		assert.equal(finished.status, "done", finished.error ?? undefined);
	};
	await source.call("plugins.install", { id });
	const content = "跨档案恢复这份团队原始资料。";
	const added = await act<{ source: { id: string } }>(source, "source.add", { commandId: randomUUID(), name: "team-notes.md", content });
	const { id: sourceId } = added.source;
	const snapshot = await act<{ events: Record<string, unknown>[] }>(source, "events");
	assert.ok(snapshot.events.some(event => event.type === "source.changed"));

	const path = join(source.dir, "team.dfbackup");
	await backup(source, "backup.export", { path });
	const archive = await Archive.open(path);
	try {
		const teamArchive = `data/appdata/modules/${id}/`;
		assert.ok(archive.entries.has(teamArchive + "team.db"));
		assert.ok(archive.entries.has(teamArchive + "sources/" + sourceId + ".json"));
		assert.equal([...archive.entries.keys()].some(name => name.startsWith(teamArchive + "team.db-")), false);
	} finally { archive.close(); }

	const fresh = await startContractHarness(t);
	await backup(fresh, "backup.stage", { path });
	await backup(fresh, "backup.apply");
	await fresh.close();
	await fresh.core.shutdown();
	assert.equal(applyPendingRestore(fresh.core.paths)?.ok, true);
	const restored = await startContractHarness(t, {}, fresh.dir);
	try {
		assertLifecycle(team(await restored.call<Plugins>("plugins.list")), true, true, true);
		assert.equal((await act<{ content: string }>(restored, "source", { sourceId })).content, content);
		assert.deepEqual((await act<typeof snapshot>(restored, "events")).events.slice(0, snapshot.events.length), snapshot.events);
		assert.equal(restored.faux.state.callCount, 0);
	} finally {
		await restored.close();
		await restored.core.shutdown();
	}
});
