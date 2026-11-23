import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { curatedFeedDirectory } from "../../src/dsh/plugins/curated-policy.ts";
import { RpcFailure, startContractHarness, type RpcEvent, type RpcParams } from "./harness.ts";

type PluginRow = { id: string } & Record<string, unknown>;
interface Exchange {
	method: string;
	params: RpcParams;
	result?: { plugins?: PluginRow[]; availableVersion?: string | null };
	error?: { code: string; message: string };
	events: RpcEvent[];
}

test("the frontend module-management examples replay against the Windows WebSocket contract", async t => {
	const repo = new URL("../../../", import.meta.url);
	const example = new URL("docs/api/examples/module-management.preview.2.json", repo);
	const fixture: { buildVersion: string; exchanges: Exchange[] } = JSON.parse(await readFile(example, "utf8"));
	const appRoot = await mkdtemp(join(tmpdir(), "df-management-contract-"));
	t.after(() => rm(appRoot, { recursive: true, force: true }));
	await writeFile(join(appRoot, "build-info.json"), JSON.stringify({
		version: fixture.buildVersion, build: "31", platform: "win32", arch: "x64",
	}));
	execFileSync(process.execPath, [fileURLToPath(new URL("scripts/package-curated-modules.mjs", repo)),
		fixture.buildVersion, join(appRoot, curatedFeedDirectory)], { windowsHide: true });
	const api = await startContractHarness(t, { updates: { appRoot, testSource: "http://127.0.0.1:1" } });
	assert.deepEqual(new Set(fixture.exchanges.map(exchange => exchange.method)), new Set([
		"plugins.list", "plugins.sync", "plugins.install", "plugins.enable", "plugins.disable", "plugins.remove",
	]));
	for (const expected of fixture.exchanges) {
		const from = api.events.length;
		const call = api.call<NonNullable<Exchange["result"]>>(expected.method, expected.params);
		if (expected.error) {
			await assert.rejects(call, e => e instanceof RpcFailure && e.code === expected.error!.code && e.message.length > 0);
		} else {
			const actual = await call;
			if (expected.result?.plugins) {
				const rows = new Map(actual.plugins?.map(row => [row.id, row]));
				for (const row of expected.result.plugins) {
					// New optional fields and new catalog entries are compatible with existing clients.
					assert.partialDeepStrictEqual(rows.get(row.id), row, `${expected.method}: ${row.id}`);
				}
			} else {
				assert.partialDeepStrictEqual(actual, expected.result);
			}
		}
		for (const event of expected.events) {
			await api.waitForEvent(event.event, e => e.id === event.id, from);
		}
	}
});
