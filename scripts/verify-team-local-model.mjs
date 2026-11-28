// Use an existing loopback llama.cpp server with real weights.
// Usage: <node24> scripts/verify-team-local-model.mjs <payload> <receipt.json> <http://127.0.0.1:port/v1> <model> [--source]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

const [payload, receipt, endpoint, model, mode] = process.argv.slice(2);
assert.ok(payload && receipt?.endsWith(".json") && endpoint && model && (mode === undefined || mode === "--source"));
const base = new URL(endpoint);
assert.equal(base.protocol, "http:");
assert.equal(base.hostname, "127.0.0.1");
assert.equal(base.pathname, "/v1");
assert.ok(base.port && !base.username && !base.password && !base.hash && !base.search);
const key = process.env.TEAM_LOCAL_API_KEY ?? "team-local-verification";
const root = resolve(payload), coreDir = join(root, "core"), output = resolve(receipt);
const { WebSocket } = createRequire(join(coreDir, "package.json"))("ws");
const moduleId = "super-agent-team";
const profile = await mkdtemp(join(tmpdir(), "df-team-live-"));
const data = join(profile, "data"), agent = join(profile, "agent"), history = join(profile, "sessions");
await mkdir(dirname(output), { recursive: true });
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
	!/^(DREAMFLUTTER_|PI_CODING_AGENT|ANTHROPIC|OPENAI|AZURE_OPENAI|DEEPSEEK|GEMINI|GOOGLE_API|GOOGLE_CLOUD|VERTEX|OPENROUTER|MISTRAL|GROQ|XAI|CEREBRAS|OPENCODE|MOONSHOT|KIMI|ZAI|MINIMAX|DASHSCOPE|AWS_BEARER_TOKEN_BEDROCK|COPILOT|GITHUB_TOKEN|HF_TOKEN)/i.test(name)
	&& !/_(API_KEY|AUTH_TOKEN)$/i.test(name)));
Object.assign(env, { APPDATA: profile, LOCALAPPDATA: profile, USERPROFILE: profile, HOME: profile, NO_PROXY: "127.0.0.1,localhost" });

const evidence = {
	mode: "real-local-model", core: mode === "--source" ? "source tree" : "installed payload",
	endpoint: base.href, model, startedAt: new Date().toISOString(), checks: {}, providerRequests: [],
};
const log = [], events = [];
let projection;
let child, socket, relay, requestId = 0;
const pending = new Map();

async function until(probe, label, timeout = 180_000) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		const found = await probe();
		if (found) return found;
		if (child && child.exitCode !== null) throw new Error(`Core exited while waiting for ${label}: ${log.join("").slice(-1_600)}`);
		await delay(250);
	}
	throw new Error(`Timed out waiting for ${label}. Latest events: ${JSON.stringify(events.slice(-3)).slice(-1_600)}`);
}

function call(method, params = {}) {
	return new Promise((resolve, reject) => {
		if (socket?.readyState !== WebSocket.OPEN) return reject(new Error("WebSocket is closed"));
		const id = ++requestId;
		const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout ${method}`)); }, 12_000);
		pending.set(id, (error, result) => {
			clearTimeout(timer);
			if (error) reject(new Error(`${method}: ${error.message ?? String(error)}`)); else resolve(result);
		});
		socket.send(JSON.stringify({ id, method, params }));
	});
}

const action = (name, params = {}) => call("modules.action", { id: moduleId, action: name, ...params });

async function start() {
	child = spawn(mode === "--source" ? process.execPath : join(root, "runtime", "node.exe"), [
		"--disable-warning=ExperimentalWarning", join(coreDir, "src", "main.ts"), "--data-dir", data,
		"--agent-dir", agent, "--session-dir", history,
	], { cwd: coreDir, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
	child.stdout.on("data", chunk => log.push(String(chunk)));
	child.stderr.on("data", chunk => log.push(String(chunk)));
	const info = await until(async () => {
		try {
			const value = JSON.parse(await readFile(join(data, "core.json"), "utf8"));
			return value.pid === child.pid && value;
		} catch { return undefined; }
	}, "Core discovery", 35_000);
	socket = new WebSocket(`ws://127.0.0.1:${info.port}`, { headers: { Authorization: `Bearer ${info.token}` } });
	socket.on("message", raw => {
		const message = JSON.parse(raw.toString());
		if (message.event === "modules.team.event") events.push(message.record);
		const finish = pending.get(message.id);
		if (finish) { pending.delete(message.id); finish(message.error, message.result); }
	});
	socket.on("close", () => {
		for (const finish of pending.values()) finish(new Error("Connection closed"));
		pending.clear();
	});
	await once(socket, "open");
}

async function stop() {
	if (!child || child.exitCode !== null) return;
	const exiting = once(child, "exit");
	const timer = setTimeout(() => child.kill(), 5_000);
	try {
		await call("core.shutdown").catch(() => {});
		await exiting;
	} finally { clearTimeout(timer); socket?.terminate(); }
}

// Capture the tool exchange without synthesizing or editing the local model's response.
async function forward(request, response) {
	if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
		response.writeHead(404).end();
		return;
	}
	const chunks = [];
	let bytes = 0;
	for await (const chunk of request) {
		if ((bytes += chunk.length) > 2 * 1024 * 1024) { response.writeHead(413).end(); return; }
		chunks.push(chunk);
	}
	const wire = Buffer.concat(chunks);
	const body = JSON.parse(wire);
	const entry = {
		at: Date.now(), model: body.model,
		tools: body.tools?.map(tool => tool.function.name) ?? [],
		calls: body.messages.flatMap(message => message.tool_calls ?? []).slice(-10),
		results: body.messages.filter(message => message.role === "tool").map(message => String(message.content).slice(0, 1_000)).slice(-10),
	};
	evidence.providerRequests.push(entry);
	const controller = new AbortController();
	const abort = () => controller.abort();
	response.once("close", abort);
	try {
		const upstream = await fetch(`${base.href}/chat/completions`, {
			method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			body: wire, signal: controller.signal,
		});
		response.writeHead(upstream.status, { "Content-Type": upstream.headers.get("Content-Type") ?? "application/json" });
		if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), response);
		else response.end();
	} finally { response.off("close", abort); entry.endedAt = Date.now(); }
}

try {
	const models = await fetch(`${base.href}/models`, {
		headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000),
	});
	assert.equal(models.ok, true, "loopback model listing");
	const listing = await models.json();
	const modelInfo = listing.data?.find(candidate => candidate.id === model);
	assert.ok(modelInfo, "requested real model is loaded by the local server");
	evidence.modelInfo = modelInfo;
	relay = createServer((request, response) => forward(request, response).catch(error => {
		log.push(String(error));
		if (!response.headersSent) response.writeHead(502);
		response.end();
	}));
	relay.listen(0, "127.0.0.1");
	await once(relay, "listening");
	await start();
	evidence.coreVersion = (await call("core.hello")).version;
	const inventory = await call("plugins.list");
	assert.equal(inventory.plugins.find(plugin => plugin.id === moduleId)?.installed, false);
	await call("plugins.install", { id: moduleId });
	assert.equal((await call("plugins.list")).plugins.find(plugin => plugin.id === moduleId)?.active, true);
	evidence.checks.moduleInstalled = true;
	const channel = await call("gateway.saveChannel", {
		name: "Team verification (loopback)", api: "openai-completions", baseUrl: `http://127.0.0.1:${relay.address().port}/v1`, keys: [{ secret: key }],
		models: [{ id: model, contextWindow: 8_192, maxTokens: 1_200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
	});
	await call("settings.update", { defaultModel: `df-${channel.id}/${model}`, memoryEnabled: true, sandboxOnline: false });
	const marker = randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase();
	const sourceName = "measurement.txt", readPath = "01-measurement.txt", reportName = "report.md";
	const source = await action("source.add", { commandId: "measurement-input", name: sourceName, content: `Measured compatibility code: ${marker}\nPlatform: Windows\n` });
	evidence.source = source;
	const sentAt = Date.now();
	const user = await action("send", {
		commandId: "measure-and-report", sourceIds: [source.source.id],
		text: "Call team_dispatch now, once, with only two arguments. Set title to Local measurement. Set instructions to this text: Read 01-measurement.txt with read_workspace_text, then use write_artifact to save its exact compatibility code in report.md. Omit sourceIds because the host attaches this turn's file by default. After the tool returns, confirm that you delegated.",
	});
	evidence.send = { acceptedAt: Date.now(), result: user };
	const dispatched = await until(async () => {
		const state = await action("open");
		const task = state.tasks[0];
		if (task) return task;
		const failed = state.messages.find(message => message.turnId === user.turnId && message.role === "router" && ["completed", "failed"].includes(message.state));
		if (failed) throw new Error(`Router ended without a task: ${failed.text}`);
	}, "actual model dispatch", 125_000);
	const dispatchMs = Date.now() - sentAt;
	evidence.checks.routerDispatched = true;
	evidence.dispatched = dispatched;
	console.log(`Router dispatched after ${dispatchMs} ms`);
	const state = await until(async () => {
		const state = await action("open");
		const task = state.tasks.find(task => task.id === dispatched.id);
		if (["failed", "cancelled", "needs_recovery"].includes(task?.status)) {
			throw new Error(`Worker ended in ${task.status}: ${JSON.stringify(state.messages.filter(message => message.taskId === task.id).slice(-3))}`);
		}
		const router = state.messages.find(message => message.turnId === user.turnId && message.role === "router");
		if (router?.state === "failed") throw new Error(`Router ended after dispatch: ${router.text}`);
		return router?.state === "completed" && task?.status === "completed" && state.artifacts.some(artifact => artifact.taskId === task.id) && state;
	}, "worker artifact", 180_000);
	assert.equal(state.tasks.length, 1, "one worker was dispatched");
	const artifact = state.artifacts.find(artifact => artifact.taskId === dispatched.id);
	assert.equal(artifact.name, reportName);
	const result = await action("artifact", { artifactId: artifact.id });
	assert.ok(result.content.includes(marker), "the artifact contains the unpredictable value from the scoped input");
	assert.ok(result.artifact.consumes.includes(source.source.id), "the artifact cites the actual consumed source");
	const artifactMs = Date.now() - sentAt;
	evidence.checks.artifactContainsInputValue = true;
	evidence.artifact = result;
	evidence.task = state.tasks.find(task => task.id === dispatched.id);
	evidence.attempts = state.attempts.filter(attempt => attempt.taskId === dispatched.id);
	evidence.messages = state.messages.filter(message => message.turnId === user.turnId || message.taskId === dispatched.id);
	const ledger = await call("ledger.entries", { since: sentAt, limit: 30 });
	evidence.usage = ledger.filter(row => row.model === model && row.workspace === "module:super-agent-team");
	assert.ok(evidence.usage.some(row => row.purpose === "conversation" && row.output > 0));
	assert.ok(evidence.usage.some(row => row.purpose === "subagent" && row.output > 0));
	evidence.checks.actualProviderUsage = true;
	evidence.status = "passed";
	const publicWorkerUpdates = events.filter(event => event.data?.message?.role === "worker" && event.data.message.state === "streaming").length;
	projection = {
		version: 1, mode: evidence.mode, core: evidence.core, coreVersion: evidence.coreVersion, model, status: "passed",
		timingMs: { dispatch: dispatchMs, artifact: artifactMs },
		replay: {
			source: { name: sourceName, marker },
			router: { tool: "team_dispatch", status: "completed" },
			worker: { read: readPath, publicUpdates: publicWorkerUpdates, status: "completed" },
			artifact: { name: reportName, source: sourceName, marker },
		},
		providerUsage: ["conversation", "subagent"].map(purpose => {
			const records = evidence.usage.filter(row => row.purpose === purpose);
			return {
				role: purpose === "conversation" ? "router" : "worker",
				requests: records.length, outputTokens: records.reduce((total, row) => total + (row.output ?? 0), 0),
			};
		}),
	};
	console.log(`Worker produced an artifact from the scoped source after ${artifactMs} ms`);
} catch (error) {
	evidence.status = "failed";
	evidence.error = String(error);
	console.error(error);
	process.exitCode = 1;
} finally {
	evidence.endedAt = new Date().toISOString();
	evidence.events = events;
	await stop();
	relay?.closeAllConnections();
	relay?.close();
	await writeFile(output, JSON.stringify(evidence, null, 2) + "\n");
	if (projection) {
		await writeFile(join(dirname(output), basename(output, ".json") + "-frontend.json"), JSON.stringify(projection, null, 2) + "\n");
		const physicalProfile = await realpath(profile);
		const temporaryRoot = await realpath(tmpdir());
		if (relative(temporaryRoot, dirname(physicalProfile)) === "" && basename(physicalProfile) === basename(profile)
			&& basename(physicalProfile).startsWith("df-team-live-")) {
			await rm(physicalProfile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
		}
	}
}
