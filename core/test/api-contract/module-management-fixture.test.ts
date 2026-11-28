import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { expectRpcError, startContractHarness } from "./harness.ts";

const example = new URL("../../../docs/api/examples/clean-platform.json", import.meta.url);
const productIds = ["workbench", "butterfly"];
const teamId = "super-agent-team";
const removed = ["usage-dashboard", "window-shortcuts", "pomodoro", "learning-assistant", "research-dossier", "experiment-compare"];

interface PluginRow {
	id: string;
	kind: string;
	enabled: boolean;
	active: boolean;
	restartRequired: boolean;
}
interface Discovery { plugins: PluginRow[] }
interface Products { modules: { id: string }[] }

test("the clean-platform examples match the built-in rows of the authenticated contract", async t => {
	const api = await startContractHarness(t);
	const discovery = await api.call<Discovery>("plugins.list");
	const contracts = await api.call<Products>("modules.contracts");
	assert.deepEqual(discovery.plugins.filter(row => row.kind === "system").map(row => row.id), ["memory", ...productIds]);
	assert.deepEqual(discovery.plugins.filter(row => row.kind === "catalog").map(row => row.id), [teamId]);
	assert.deepEqual(contracts.modules.map(({ id }) => id), [...productIds, teamId]);
	// This fixture is shipped with the earlier internal clean build, before the optional team.
	const exchanged = [
		{ method: "plugins.list", params: {}, result: { ...discovery, plugins: discovery.plugins.filter(row => row.id !== teamId) } },
		{ method: "modules.contracts", params: {}, result: { ...contracts, modules: contracts.modules.filter(row => row.id !== teamId) } },
	];
	const output = process.env.DREAMFLUTTER_CLEAN_MANAGEMENT_SAMPLE;
	if (output) await writeFile(output, JSON.stringify({ version: 1, exchanges: exchanged }, null, 2) + "\n");
	else assert.deepEqual(JSON.parse(await readFile(example, "utf8")), { version: 1, exchanges: exchanged });
});

test("the clean backend keeps old module records and ignores old installs and distribution data", async t => {
	const dir = await mkdtemp(join(tmpdir(), "df-clean-management-"));
	const dataDir = join(dir, "data");
	const appRoot = join(dir, "app");
	const feed = join(appRoot, "DreamFlutter-module-feed");
	await mkdir(dataDir);
	await mkdir(feed, { recursive: true });
	await writeFile(join(appRoot, "build-info.json"), JSON.stringify({ version: "2.0.0-preview.3", build: "32", platform: "win32", arch: "x64" }));
	await writeFile(join(feed, "DreamFlutter-module-experiment-compare-1.0.1.json"), "old distribution fixture\n");
	const payload = JSON.stringify({ customBaseline: [12, 18] });
	const profile = {
		dfMemory: true,
		builtins: { workbench: false, butterfly: true },
		bundles: Object.fromEntries(removed.map(id => [id, { enabled: true, version: "1.0.0",
			...(id === "experiment-compare" && { resource: { version: "1.0.1", content: payload } }),
		}])),
		moduleData: Object.fromEntries(removed.map(id => [id, { records: [{ id: `saved-${id}`, text: "旧档案样本" }] }])),
	};
	const path = join(dataDir, "system-plugins.json");
	const original = JSON.stringify(profile, null, 2);
	await writeFile(path, original);
	const api = await startContractHarness(t, { updates: { appRoot, testSource: "http://127.0.0.1:1" } }, dir);
	const list = () => api.call<Discovery>("plugins.list");
	const rows = (await list()).plugins;
	assert.deepEqual(rows.map(row => row.id), ["memory", ...productIds, teamId]);
	assert.equal(rows[1]!.active, false);
	assert.equal(rows[2]!.active, true);
	assert.equal(await readFile(path, "utf8"), original);
	for (const id of [...removed, "@deepseek-ai/dsh-time-context", "../window-shortcuts"]) {
		for (const method of ["plugins.install", "plugins.enable", "plugins.disable", "plugins.remove", "modules.state", "modules.action", "modules.settings"]) {
			await expectRpcError(api.call(method, { id }), "not_found");
		}
		await expectRpcError(api.call("modules.conversation.open", { moduleId: id, resourceId: "module" }), "unavailable");
	}
	await expectRpcError(api.call("plugins.sync"), "unavailable");
	await expectRpcError(api.call("plugins.sync", { directory: feed }), "unavailable");
	assert.equal(api.events.some(event => event.event === "plugins.changed"), false);
	for (const method of ["plugins.usage", "plugins.shortcuts", "modules.review", "modules.learn", "modules.research", "modules.extractResearchFile"]) {
		await expectRpcError(api.call(method, { directory: feed }), "unknown_method");
	}
	for (const id of ["memory", ...productIds]) {
		for (const method of ["plugins.install", "plugins.remove"]) await expectRpcError(api.call(method, { id }), "forbidden");
	}
	const peer = await api.connect();
	const from = peer.events.length;
	await Promise.all([api.call("plugins.enable", { id: "workbench" }), peer.call("plugins.enable", { id: "workbench" })]);
	await peer.waitForEvent("plugins.changed", event => event.id === "workbench", from);
	assert.equal(peer.events.slice(from).filter(event => event.event === "plugins.changed" && event.id === "workbench").length, 1);
	assert.equal((await list()).plugins[1]!.active, true);
	await api.call("plugins.disable", { id: "memory" });
	assert.equal((await list()).plugins[0]!.restartRequired, true);
	const saved = JSON.parse(await readFile(path, "utf8"));
	assert.deepEqual(saved, { ...profile, dfMemory: false, builtins: { workbench: true, butterfly: true } });
	assert.equal(api.faux.state.callCount, 0);
});
