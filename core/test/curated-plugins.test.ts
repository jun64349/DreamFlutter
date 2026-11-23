import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { curatedFeedDirectory, curatedModuleId, curatedResources, type CuratedResource } from "../src/dsh/plugins/curated-policy.ts";
import { expectRpcError, startContractHarness, type ContractHarness } from "./api-contract/harness.ts";

const [base, patch] = curatedResources;
const id = curatedModuleId;
const repository = "jun64349/DreamFlutter";

async function asset(resource: CuratedResource) {
	const source = new URL(`../../scripts/curated-modules/${id}.${resource.version}.json`, import.meta.url);
	const body = Buffer.from(JSON.stringify(JSON.parse(await readFile(source, "utf8"))) + "\n");
	assert.equal(body.length, resource.bytes);
	assert.equal(createHash("sha256").update(body).digest("hex"), resource.sha256);
	return body;
}

async function roots(t: TestContext, version = "1.6.0") {
	const dir = await mkdtemp(join(tmpdir(), "df-curated-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const appRoot = join(dir, "DreamFlutter");
	await mkdir(appRoot);
	await writeFile(join(appRoot, "build-info.json"), JSON.stringify({ version, build: "28", platform: "win32", arch: "x64" }));
	return { appRoot, dir };
}

interface Row {
	id: string;
	installed: boolean;
	active: boolean;
	restartRequired: boolean;
	curated: { availableVersion: string | null; installedVersion: string | null; updateAvailable: boolean };
}
interface Snapshot {
	presets: { id: string; label: string }[];
	records: { title: string; outcome: string; before: number; after: number }[];
}

async function row(api: ContractHarness, action = "list"): Promise<Row> {
	const { plugins } = await api.call<{ plugins: Row[] }>(`plugins.${action}`, action === "list" ? {} : { id });
	const item = plugins.find(candidate => candidate.id === id);
	assert.ok(item);
	return item;
}

test("curated release assets download over HTTP, reject a corrupt patch and keep a working offline module after retry", { timeout: 55_000 }, async t => {
	const { appRoot } = await roots(t);
	const bodyByVersion = new Map(await Promise.all(curatedResources.map(async resource => [resource.version, await asset(resource)] as const)));
	const published = new Map([["v1.6.0", base]]);
	const downloads: string[] = [];
	let behavior: "healthy" | "interrupt" | "corrupt" = "healthy";
	let wrongUrl = true;
	let origin = "";
	const server = createServer((request, response) => {
		for (const [tag, resource] of published) {
			const assetPath = `/${repository}/releases/download/${tag}/${resource.file}`;
			if (request.url === `/repos/${repository}/releases/tags/${tag}`) {
				const url = wrongUrl ? `${origin}/arbitrary/${resource.file}` : origin + assetPath;
				response.setHeader("Content-Type", "application/json");
				response.end(JSON.stringify({ tag_name: tag, assets: [{
					name: resource.file, size: resource.bytes, browser_download_url: url, digest: `sha256:${resource.sha256}`,
				}] }));
				return;
			}
			if (request.url === assetPath) {
				downloads.push(tag);
				const body = Buffer.from(bodyByVersion.get(resource.version)!);
				response.setHeader("Content-Length", body.length);
				if (behavior === "interrupt") {
					response.write(body.subarray(0, 50));
					setImmediate(() => response.destroy());
				} else {
					if (behavior === "corrupt") body[body.length - 1] = 0x20;
					response.end(body);
				}
				return;
			}
		}
		response.writeHead(404).end();
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { server.closeAllConnections(); server.close(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	origin = `http://127.0.0.1:${address.port}`;
	const options = { updates: { appRoot, testSource: origin } };
	const api = await startContractHarness(t, options);
	const profile = join(api.core.paths.dataDir, "system-plugins.json");
	const originalBuild = await row(api);
	assert.equal(originalBuild.curated.availableVersion, null);
	await expectRpcError(api.call("plugins.sync", { directory: origin }), "invalid_params");
	await expectRpcError(api.call("plugins.install", { id }), "unavailable");
	assert.deepEqual(await api.call("plugins.sync"), { availableVersion: null });
	assert.deepEqual(downloads, []);
	wrongUrl = false;

	assert.deepEqual(await api.call("plugins.sync"), { availableVersion: base.version });
	assert.deepEqual(downloads, []);
	const installed = await row(api, "install");
	assert.equal(installed.curated.installedVersion, base.version);
	assert.equal(installed.active, true);
	assert.deepEqual(downloads, ["v1.6.0"]);
	const state = () => api.call<Snapshot>("modules.state", { id });
	assert.deepEqual((await state()).presets.map(item => item.id), ["latency", "throughput", "memory"]);
	const result = await api.call<Snapshot>("modules.action", {
		id, action: "compare", metric: "latency", title: "原有实验", baseline: [100, 120], candidate: [90, 100],
	});
	assert.equal(result.records[0]?.outcome, "improved");
	const beforePatch = await readFile(profile);

	published.set("v1.6.1", patch);
	assert.deepEqual(await api.call("plugins.sync"), { availableVersion: patch.version });
	assert.equal((await row(api)).curated.updateAvailable, true);
	for (const [mode, code] of [["interrupt", "unavailable"], ["corrupt", "hash_mismatch"]] as const) {
		behavior = mode;
		await expectRpcError(api.call("plugins.install", { id }), code);
		assert.deepEqual(await readFile(profile), beforePatch);
		assert.equal((await state()).records[0]?.title, "原有实验");
		assert.equal((await row(api)).curated.installedVersion, base.version);
	}
	behavior = "healthy";
	const updated = await row(api, "install");
	assert.equal(updated.curated.installedVersion, patch.version);
	assert.equal(updated.restartRequired, true);
	assert.equal((await state()).presets.length, 3);
	assert.deepEqual(downloads, ["v1.6.0", "v1.6.1", "v1.6.1", "v1.6.1"]);

	await api.close();
	await api.core.shutdown();
	server.closeAllConnections();
	server.close();
	const reopened = await startContractHarness(t, options, api.dir);
	try {
		const offline = await row(reopened);
		assert.equal(offline.active, true);
		assert.equal(offline.restartRequired, false);
		assert.equal(offline.curated.installedVersion, patch.version);
		const snapshot = await reopened.call<Snapshot>("modules.state", { id });
		assert.equal(snapshot.presets.find(item => item.id === "recovery")?.label, "恢复耗时");
		assert.equal(snapshot.records[0]?.title, "原有实验");
		const recovery = await reopened.call<Snapshot>("modules.action", {
			id, action: "compare", metric: "recovery", title: "离线实验", baseline: [8, 12], candidate: [5, 7],
		});
		assert.equal(recovery.records[0]?.before, 10);
		assert.equal(recovery.records[0]?.after, 6);
	} finally {
		await reopened.cleanup();
	}
});

async function verifyBundledInstall(t: TestContext, version: string) {
	const { appRoot, dir } = await roots(t, version);
	const feed = join(appRoot, curatedFeedDirectory);
	await mkdir(feed);
	await writeFile(join(feed, patch.file), await asset(patch));
	const api = await startContractHarness(t, { updates: { appRoot, testSource: "http://127.0.0.1:1" } });
	assert.deepEqual(await api.call("plugins.sync"), { availableVersion: patch.version });
	assert.equal((await row(api, "install")).curated.installedVersion, patch.version);
	const baseFeed = join(dir, "base-release");
	await mkdir(baseFeed);
	await writeFile(join(baseFeed, base.file), await asset(base));
	assert.deepEqual(await api.call("plugins.sync", { directory: baseFeed }), { availableVersion: base.version });
	assert.equal((await row(api, "install")).curated.installedVersion, patch.version);
	const offline = await api.call<Snapshot>("modules.state", { id });
	assert.equal(offline.presets.length, 4);
}

for (const version of ["2.0.0-preview.1", "2.0.0-preview.2"]) {
	test(`${version} installs its validated local resource without contacting a remote service`, { timeout: 30_000 }, t => verifyBundledInstall(t, version));
}
