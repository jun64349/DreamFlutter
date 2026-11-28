// Drive a separate instance of the installed Windows backend through its authenticated desktop API.
// Usage: <bundled-node> scripts/verify-team-install.mjs <installed-payload> <receipt.json>
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [rootArg, receiptArg] = process.argv.slice(2);
const sourceCheck = process.argv[4] === "--source";
assert.ok(rootArg && receiptArg, "Pass an installed payload and receipt path.");
const root = resolve(rootArg),
	output = resolve(receiptArg),
	moduleId = "super-agent-team";
const coreDir = join(root, "core");
const { WebSocket } = createRequire(join(coreDir, "package.json"))("ws");
const profile = await mkdtemp(join(tmpdir(), "df-team-proof-"));
const data = join(profile, "data"),
	agent = join(profile, "agent"),
	history = join(profile, "sessions");
await mkdir(dirname(output), { recursive: true });
const endpointEnv = { ...process.env };
for (const key of Object.keys(endpointEnv)) {
	if (/^(DREAMFLUTTER_|OPENAI_|DEEPSEEK_|ANTHROPIC_|PI_CODING_AGENT)|_(API_KEY|AUTH_TOKEN)$/.test(key))
		delete endpointEnv[key];
}
Object.assign(endpointEnv, { APPDATA: profile, LOCALAPPDATA: profile, USERPROFILE: profile, HOME: profile });
const evidence = {
	mode: "scripted-loopback",
	moduleId,
	source: "installed Core via authenticated WebSocket",
	calls: [],
	events: [],
	checks: {},
	modelRequests: 0,
};
if (sourceCheck) evidence.source = "source-tree preflight via authenticated WebSocket";
const marker = randomUUID(),
	firstText = "正在读取分给我的本地资料。",
	doneText = "已登记测试所得文件。";
const memoryMarker = "team_memory_probe_" + randomUUID();
const memoryChecks = { router: [], worker: [] };
const wireModels = { router: new Set(), worker: new Set() };
let modelListVerified = false;
let child,
	socket,
	next = 0,
	pending = new Map(),
	notifications = [],
	server,
	release;
const gate = new Promise((done) => {
	release = done;
});
let hold = true;
const log = [];
async function until(probe, label, ms = 35_000) {
	const end = Date.now() + ms;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (child?.exitCode != null) throw Error("Core exited (" + child.exitCode + "): " + log.join("").slice(-1600));
		if (Date.now() > end) throw Error("Timeout: " + label + " " + JSON.stringify(notifications.slice(-2)).slice(-1200));
		await delay(40);
	}
}
const call = (method, params = {}) =>
	new Promise((resolve, reject) => {
		const id = ++next;
		const timer = setTimeout(() => {
			pending.delete(id);
			reject(Error("RPC timeout " + method));
		}, 20000);
		pending.set(id, {
			resolve: (data) => {
				clearTimeout(timer);
				resolve(data);
			},
			reject: (err) => {
				clearTimeout(timer);
				reject(err);
			},
		});
		socket.send(JSON.stringify({ id, method, params }));
	});
const action = (name, args = {}) => call("modules.action", { id: moduleId, action: name, ...args });
async function openSocket() {
	const info = await until(async () => {
		try {
			const v = JSON.parse(await readFile(join(data, "core.json"), "utf8"));
			return v.pid === child.pid && v;
		} catch {
			return undefined;
		}
	}, "authenticated core discovery");
	socket = new WebSocket("ws://127.0.0.1:" + info.port, { headers: { Authorization: "Bearer " + info.token } });
	socket.on("message", (raw) => {
		const value = JSON.parse(raw.toString());
		if (value.event) {
			if (value.event === "modules.team.event") notifications.push(value.record);
			return;
		}
		const req = pending.get(value.id);
		if (!req) return;
		pending.delete(value.id);
		if (value.error) req.reject(Object.assign(Error(value.error.message), { code: value.error.code }));
		else req.resolve(value.result);
	});
	socket.on("error", (e) => {
		for (const p of pending.values()) p.reject(e);
		pending.clear();
	});
	await once(socket, "open");
}
async function start() {
	child = spawn(
		sourceCheck ? process.execPath : join(root, "runtime", "node.exe"),
		[
			"--disable-warning=ExperimentalWarning",
			join(coreDir, "src", "main.ts"),
			"--data-dir",
			data,
			"--agent-dir",
			agent,
			"--session-dir",
			history,
		],
		{ cwd: coreDir, env: endpointEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
	);
	child.stdout.on("data", (b) => log.push(String(b)));
	child.stderr.on("data", (b) => log.push(String(b)));
	await openSocket();
}
async function stop() {
	if (!child || child.exitCode != null) return;
	const exiting = once(child, "exit");
	try {
		await call("core.shutdown");
	} catch {
		/* shutdown closes the connection */
	}
	const timer = setTimeout(() => child.kill(), 6000);
	try {
		await exiting;
	} finally {
		clearTimeout(timer);
		socket?.terminate();
	}
}
function chunk(res, delta, finish_reason = null) {
	res.write(
		"data: " +
			JSON.stringify({
				id: "local-test",
				object: "chat.completion.chunk",
				created: 1,
				model: "team-fixture",
				choices: [{ index: 0, delta, finish_reason }],
			}) +
			"\n\n",
	);
}
function tools(res, name, args) {
	chunk(res, {
		tool_calls: [
			{
				index: 0,
				type: "function",
				id: "call_" + randomUUID().replaceAll("-", ""),
				function: { name, arguments: JSON.stringify(args) },
			},
		],
	});
	chunk(res, {}, "tool_calls");
}
function say(res, txt) {
	chunk(res, { content: txt });
	chunk(res, {}, "stop");
}
function recentTool(messages, name) {
	const calls = new Set(
		messages.flatMap((m) => (m.tool_calls ?? []).filter((t) => t.function.name === name).map((t) => t.id)),
	);
	return messages.filter((m) => m.role === "tool" && calls.has(m.tool_call_id));
}
async function respond(req, res) {
	const bufs = [];
	for await (const b of req) bufs.push(b);
	const body = JSON.parse(Buffer.concat(bufs)),
		ms = body.messages,
		available = body.tools?.map((t) => t.function.name) ?? [];
	evidence.modelRequests++;
	const role = available.includes("team_dispatch") ? "router" : available.includes("write_artifact") ? "worker" : undefined;
	if (role) {
		memoryChecks[role].push(JSON.stringify(ms).includes(memoryMarker));
		wireModels[role].add(body.model);
	}
	res.writeHead(200, { "content-type": "text/event-stream" });
	chunk(res, { role: "assistant" });
	const user = ms.findLast((m) => m.role === "user")?.content;
	const txt = typeof user === "string" ? user : JSON.stringify(user);
	if (available.includes("team_dispatch")) {
		const status = txt.match(/STATUS ([0-9a-f-]{36})/);
		if (status) {
			const results = recentTool(ms, "team_status");
			if (results.length)
				say(res, results.at(-1).content.includes(firstText) ? "执行者原话：" + firstText : "尚无公开回复。");
			else tools(res, "team_status", { taskId: status[1] });
		} else {
			const catalog = recentTool(ms, "team_models").at(-1);
			const n = recentTool(ms, "team_dispatch").length;
			if (!catalog) tools(res, "team_models", { query: "" });
			else if (!String(catalog.content).includes("/team-proof-worker")) say(res, "未能读取测试模型目录。");
			else if (n < 2) {
				modelListVerified = true;
				tools(res, "team_dispatch", {
					title: "资料核对 " + (n + 1),
					instructions: "读取附件，摘录真实内容并写入 report.md。",
					outputName: "report.md",
					taskKind: "research",
					profile: { model: n === 0 ? "" : "default" },
				});
			} else say(res, "两个工单均已登记。");
		}
	} else if (available.includes("write_artifact")) {
		const reads = recentTool(ms, "read_workspace_text"),
			writes = recentTool(ms, "write_artifact");
		if (!reads.length) {
			chunk(res, { content: firstText });
			await delay(150);
			tools(res, "read_workspace_text", { path: "01-input.txt" });
		} else if (!writes.length) {
			if (hold) await gate;
			const matched = JSON.stringify(reads.at(-1).content).includes(marker);
			tools(res, "write_artifact", { name: "report.md", content: matched ? "资料原文编号 " + marker : "资料读取失败" });
		} else say(res, doneText);
	} else say(res, "已检查目前的运行记录。");
	res.end("data: [DONE]\n\n");
}
try {
	server = createServer((req, res) => {
		respond(req, res).catch((e) => {
			log.push(String(e));
			res.destroy();
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	await start();
	const hello = await call("core.hello"),
		before = await call("plugins.list");
	assert.equal(before.plugins.find((p) => p.id === moduleId)?.installed, false);
	await call("plugins.install", { id: moduleId });
	const active = (await call("plugins.list")).plugins.find((p) => p.id === moduleId);
	assert.equal(active.active, true);
	const channel = await call("gateway.saveChannel", {
		name: "team-proof-loopback",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
		keys: [{ secret: "local-only" }],
		models: [{ id: "team-fixture" }, { id: "team-proof-worker" }],
	});
	await call("settings.update", { defaultModel: "df-" + channel.id + "/team-fixture", memoryEnabled: true });
	await call("modules.settings", { id: moduleId, profile: "worker", patch: { model: "df-" + channel.id + "/team-proof-worker" } });
	await call("memory.save", { kind: "preference", scope: "global", content: "我希望回答先给例子。" + memoryMarker });
	const add = await action("source.add", {
		commandId: "upload-1",
		name: "input.txt",
		content: "本机兼容性记录 " + marker,
	});
	const send = {
		commandId: "dispatch-1",
		text: "派两个 Worker 分别核对资料并各交一份报告。",
		sourceIds: [add.source.id],
	};
	const accepted = await action("send", send);
	assert.deepEqual(await action("send", send), accepted);
	const tasks = await until(async () => {
		const state = await action("open");
		return state.tasks.length === 2 && state.tasks.every((t) => t.status === "running") && state.tasks;
	}, "two live jobs");
	await until(
		() =>
			notifications.find(
				(e) =>
					e.type === "message.updated" &&
					e.data?.message?.role === "worker" &&
					e.data.message.state === "streaming" &&
					e.data.message.text.includes(firstText),
			) ||
			notifications.find(
				(e) =>
					e.data?.message?.role === "worker" &&
					e.data.message.state === "streaming" &&
					e.data.message.text.includes(firstText),
			),
		"early worker output",
	);
	const progress = await action("send", {
		commandId: "progress-1",
		text: "STATUS " + tasks[0].id + " 执行者最近的原话是什么？",
	});
	const quoted = await until(async () => {
		const s = await action("open");
		return s.messages.find((m) => m.role === "router" && m.turnId === progress.turnId && m.state === "completed");
	}, "router live status");
	assert.ok(quoted.text.includes(firstText));
	const initial = await action("open");
	const lastSeq = initial.cursor;
	const closed = once(socket, "close");
	socket.close();
	await closed;
	hold = false;
	release();
	await openSocket();
	let full = await until(async () => {
		const s = await action("open");
		if (s.tasks.some((t) => t.status === "failed")) throw Error("Worker failed " + JSON.stringify(s.tasks));
		return s.tasks.length === 2 && s.tasks.every((t) => t.status === "completed") && s;
	}, "both reports");
	const catchup = await action("events", { after: lastSeq, limit: 500 });
	assert.ok(catchup.events.length > 0);
	assert.ok(catchup.events.every((e, i) => e.seq === lastSeq + i + 1));
	assert.equal(full.artifacts.length, 2);
	assert.equal(full.attempts.length, 2);
	const [a, b] = full.attempts;
	assert.ok(Math.max(a.startedAt, b.startedAt) < Math.min(a.endedAt, b.endedAt));
	const artifact = await action("artifact", { artifactId: full.artifacts[0].id });
	assert.ok(artifact.content.includes(marker), "the report must contain an actual assigned input value");
	evidence.calls.push(
		{ method: "plugins.install", params: { id: moduleId }, active },
		{ action: "send", params: send, result: accepted },
		{ action: "message", result: { version: 1, message: quoted } },
		{ action: "artifact", result: artifact },
	);
	evidence.events = catchup.events;
	evidence.initialState = initial;
	evidence.finalCursor = full.cursor;
	await stop();
	await start();
	const restored = await action("open");
	assert.equal(restored.sessionId, full.sessionId);
	assert.equal(restored.tasks.length, 2);
	assert.equal((await action("artifact", { artifactId: artifact.artifact.id })).content, artifact.content);
	const duplicate = await action("send", send);
	assert.deepEqual(duplicate, accepted);
	assert.equal((await action("open")).attempts.length, 2);
	await call("plugins.disable", { id: moduleId });
	await assert.rejects(action("open"));
	await call("plugins.enable", { id: moduleId });
	assert.equal((await action("open")).artifacts.length, 2);
	assert.ok(memoryChecks.router.length > 0 && memoryChecks.router.every(Boolean), "router received the shared preference");
	assert.ok(memoryChecks.worker.length >= 2 && memoryChecks.worker.every(found => !found), "workers received no router memory");
	assert.ok(modelListVerified, "an empty model filter returned the worker from the installed channel");
	assert.deepEqual([...wireModels.router], ["team-fixture"]);
	assert.deepEqual([...wireModels.worker], ["team-proof-worker"]);
	evidence.checks = {
		emptyModelQuery: modelListVerified,
		inheritedWorkerModel: [...wireModels.worker][0],
		routerOnlySharedMemory: true,
		install: true,
		concurrentWorkers: 2,
		liveQuote: quoted.text,
		earlyWorkerText: true,
		fromSource: true,
		catchup: true,
		restart: true,
		duplicate: true,
		disableEnable: true,
	};
	evidence.coreVersion = hello.version;
	evidence.status = "passed";
	console.log(JSON.stringify(evidence.checks));
} catch (e) {
	evidence.status = "failed";
	evidence.error = String(e);
	process.exitCode = 1;
	console.error(e);
} finally {
	hold = false;
	release();
	await stop();
	server?.closeAllConnections();
	server?.close();
	if (
		evidence.status === "passed" &&
		dirname(resolve(profile)) === resolve(tmpdir()) &&
		/^df-team-proof-[\w-]+$/.test(basename(profile))
	) {
		await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
	} else {
		evidence.diagnosticsProfile = profile;
	}
	await writeFile(output, JSON.stringify(evidence, null, 2) + "\n");
}
