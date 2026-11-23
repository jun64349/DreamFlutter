// Uses two staged application roots and the normal Core process, with fresh data.
// Run with the Windows release Node runtime, supplying an evidence directory.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { curatedModuleId as id, curatedReleases } from "../core/src/dsh/plugins/curated-policy.ts";

assert.equal(process.platform, "win32");
assert.ok(process.argv[2], "Usage: node scripts/verify-curated-upgrade.mjs <evidence-directory>");
const repo = fileURLToPath(new URL("../", import.meta.url));
const evidenceDir = resolve(process.argv[2]);
const json = async path => JSON.parse(await readFile(path, "utf8"));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const coreRoot = join(repo, "core");
const { WebSocket } = createRequire(join(coreRoot, "package.json"))("ws");
const temporary = await realpath(tmpdir());
const root = await mkdtemp(join(temporary, "df-curated-upgrade-"));
const data = join(root, "data");
const workspace = join(root, "workspace");
await mkdir(workspace);
await mkdir(evidenceDir, { recursive: true });

const env = Object.fromEntries(
	["SystemRoot", "WINDIR", "SystemDrive", "COMSPEC", "PATH", "PATHEXT", "LANG"]
		.flatMap(key => process.env[key] ? [[key, process.env[key]]] : []),
);
Object.assign(env, {
	APPDATA: root, LOCALAPPDATA: root, HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
	DREAMFLUTTER_TEST_MASTER_KEY: "1438561274695023".repeat(4),
});
const evidence = {
	startedAt: new Date().toISOString(),
	scope: "Staged Windows x64 Core application roots, real child processes and authenticated WebSocket. The official asset layout and canonical bytes are served by a loopback HTTP server. No Flutter, Velopack or remote services in this verification.",
	node: process.version,
	stages: {}, releases: {}, requests: [],
};

async function stage(version, build) {
	const app = join(root, `DreamFlutter-${version}`);
	const core = join(app, "core");
	await mkdir(core, { recursive: true });
	await cp(join(coreRoot, "src"), join(core, "src"), { recursive: true });
	await cp(join(coreRoot, "assets"), join(core, "assets"), { recursive: true });
	await symlink(join(coreRoot, "node_modules"), join(core, "node_modules"), "junction");
	const pkg = await json(join(coreRoot, "package.json"));
	const info = { version, build, platform: "win32", arch: "x64", signed: false };
	await writeFile(join(core, "package.json"), JSON.stringify({ ...pkg, version }));
	await writeFile(join(app, "build-info.json"), JSON.stringify(info));
	const main = join(core, "src", "main.ts");
	const directory = join(evidenceDir, "curated-module-feeds", version);
	execFileSync(process.execPath, [join(repo, "scripts", "package-curated-modules.mjs"), version, directory], { cwd: repo });
	const resource = curatedReleases.get(version);
	assert.ok(resource);
	const body = await readFile(join(directory, resource.file));
	assert.equal(body.length, resource.bytes);
	assert.equal(sha256(body), resource.sha256);
	evidence.releases[version] = { ...info, file: resource.file, bytes: body.length, sha256: resource.sha256 };
	return { info, resource, body, main };
}

let published = [];
let origin;
const server = createServer((request, response) => {
	evidence.requests.push({ method: request.method, path: request.url });
	const repoPath = "/jun64349/DreamFlutter";
	for (const { info, resource, body } of published) {
		const tag = `v${info.version}`;
		const path = `${repoPath}/releases/download/${tag}/${resource.file}`;
		if (request.url === `/repos${repoPath}/releases/tags/${tag}`) {
			const metadata = { tag_name: tag, assets: [{
				name: resource.file, size: resource.bytes, digest: `sha256:${resource.sha256}`, browser_download_url: origin + path,
			}] };
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(metadata));
			return;
		}
		if (request.url === path) {
			response.writeHead(200, { "content-type": "application/json", "content-length": body.length }).end(body);
			return;
		}
	}
	response.writeHead(404).end();
});

async function withCore(stageName, staged, action) {
	const proof = {
		version: staged.info.version,
		build: staged.info.build,
		mainSha256: sha256(await readFile(staged.main)),
		policySha256: sha256(await readFile(join(dirname(staged.main), "dsh", "plugins", "curated-policy.ts"))),
	};
	evidence.stages[stageName] = proof;
	const child = spawn(process.execPath, [
		"--disable-warning=ExperimentalWarning", staged.main, "--data-dir", data, "--update-test-source", origin, "--echo-log",
	], { env, cwd: workspace, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
	let log = "";
	for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { log = (log + chunk).slice(-20_000); });
	let error;
	child.on("error", caught => { error = caught; });
	const exited = new Promise(done => child.once("close", (code, signal) => done({ code, signal })));
	let socket;
	try {
		const deadline = Date.now() + 40_000;
		let info;
		while (Date.now() < deadline) {
			if (error) throw error;
			assert.equal(child.exitCode, null, `${stageName} quit during startup`);
			const next = await json(join(data, "core.json")).catch(caught => {
				if (caught.code !== "ENOENT") throw caught;
			});
			if (next?.pid === child.pid && next.port) { info = next; break; }
			await delay(100);
		}
		assert.ok(info, `${stageName} did not start`);
		socket = new WebSocket(`ws://127.0.0.1:${info.port}`, {
			headers: { Authorization: `Bearer ${info.token}` }, handshakeTimeout: 5_000,
		});
		socket.on("error", caught => { error = caught; });
		const responses = new Map();
		socket.on("message", bytes => {
			const response = JSON.parse(bytes.toString());
			if ("id" in response) responses.set(response.id, response);
		});
		await once(socket, "open");
		let sequence = 0;
		const rpc = async (method, params = {}) => {
			const request = ++sequence;
			socket.send(JSON.stringify({ id: request, method, params }));
			const end = Date.now() + 15_000;
			while (!responses.has(request) && !error && Date.now() < end) await delay(30);
			if (error) throw error;
			const response = responses.get(request);
			responses.delete(request);
			assert.ok(response, `${method} had no response`);
			if (response.error) throw new Error(`${method}: ${response.error.code}, ${response.error.message}`);
			return response.result;
		};
		const hello = await rpc("core.hello");
		assert.equal(hello.version, staged.info.version);
		assert.equal(hello.pid, child.pid);
		proof.pid = child.pid;
		proof.result = await action(rpc);
		await rpc("core.shutdown");
		const exit = await Promise.race([exited, delay(15_000, null, { ref: false })]);
		assert.equal(exit?.code, 0, `${stageName} did not shut down cleanly`);
		proof.exitCode = exit.code;
	} finally {
		socket?.terminate();
		if (child.exitCode === null && child.signalCode === null) child.kill();
		await exited;
		await writeFile(join(evidenceDir, `curated-${stageName}.log`), log);
	}
}

function moduleRow(result) {
	const plugin = result.plugins.find(item => item.id === id);
	assert.ok(plugin);
	return plugin;
}

try {
	const base = await stage("1.6.0", "28");
	const patch = await stage("1.6.1", "29");
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	origin = `http://127.0.0.1:${server.address().port}`;
	published = [base];
	let initialRecord;
	await withCore("base", base, async rpc => {
		assert.equal(moduleRow(await rpc("plugins.list")).installed, false);
		assert.deepEqual(await rpc("plugins.sync"), { availableVersion: "1.0.0" });
		assert.equal(moduleRow(await rpc("plugins.install", { id })).curated.installedVersion, "1.0.0");
		const snapshot = await rpc("modules.action", {
			id, action: "compare", metric: "latency", title: "基础版响应耗时对照", baseline: [100, 120], candidate: [90, 100],
		});
		assert.equal(snapshot.presets.length, 3);
		initialRecord = snapshot.records[0];
		assert.equal(initialRecord.outcome, "improved");
		return snapshot;
	});

	published = [base, patch];
	await withCore("patch", patch, async rpc => {
		const inherited = await rpc("modules.state", { id });
		assert.equal(inherited.presets.length, 3);
		assert.deepEqual(inherited.records, [initialRecord]);
		assert.deepEqual(await rpc("plugins.sync"), { availableVersion: "1.0.1" });
		const applied = moduleRow(await rpc("plugins.install", { id }));
		assert.equal(applied.curated.installedVersion, "1.0.1");
		assert.equal(applied.restartRequired, true);
		assert.deepEqual(await rpc("modules.state", { id }), inherited);
		return { inherited, applied };
	});

	server.closeAllConnections();
	await new Promise(done => server.close(done));
	await withCore("offline-restart", patch, async rpc => {
		const row = moduleRow(await rpc("plugins.list"));
		assert.equal(row.active, true);
		assert.equal(row.restartRequired, false);
		assert.equal(row.curated.installedVersion, "1.0.1");
		assert.equal(row.curated.availableVersion, null);
		const snapshot = await rpc("modules.state", { id });
		assert.deepEqual(snapshot.records, [initialRecord]);
		assert.deepEqual(snapshot.presets.map(item => item.id), ["latency", "throughput", "memory", "recovery"]);
		const completed = await rpc("modules.action", {
			id, action: "compare", metric: "recovery", title: "补丁后离线恢复耗时对照", baseline: [8, 12], candidate: [5, 7],
		});
		assert.equal(completed.records[0].outcome, "improved");
		assert.equal(completed.records[0].before, 10);
		assert.equal(completed.records[0].after, 6);
		assert.deepEqual(completed.records[1], initialRecord);
		return { row, completed };
	});
	assert.deepEqual(evidence.requests.filter(request => request.path.includes("/releases/download/")).map(request => request.path),
		[base, patch].map(staged => `/jun64349/DreamFlutter/releases/download/v${staged.info.version}/${staged.resource.file}`));
	evidence.passed = true;
} catch (error) {
	evidence.error = String(error.stack ?? error);
	throw error;
} finally {
	server.closeAllConnections();
	server.close();
	evidence.completedAt = new Date().toISOString();
	await writeFile(join(evidenceDir, "curated-upgrade.json"), JSON.stringify(evidence, null, 2) + "\n");
	// Remove the two generated junctions before cleaning the temporary staging root.
	assert.equal(dirname(await realpath(root)), temporary);
	for (const version of ["1.6.0", "1.6.1"]) await rm(join(root, `DreamFlutter-${version}`, "core", "node_modules"), { force: true });
	await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
console.log("Verified 1.6.0+28 → 1.6.1+29, official asset layout and offline restart:", join(evidenceDir, "curated-upgrade.json"));
