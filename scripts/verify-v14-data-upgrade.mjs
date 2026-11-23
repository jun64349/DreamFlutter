// Run both packaged Windows Cores in turn against one isolated profile.
// Usage: node scripts/verify-v14-data-upgrade.mjs <target bundle> <result JSON> [--from-v14]
// The original 1.1 → 1.4 check also accepts a target source Core.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const [targetArg, resultArg, ...flags] = process.argv.slice(2);
const from14 = flags.length === 1 && flags[0] === "--from-v14";
assert.ok(targetArg && resultArg && (!flags.length || from14), "provide the target bundle and result JSON path, optionally --from-v14");
const oldPath = join(repo, "dist", from14 ? "v1.4.0" : "v1.1.0-delivery", "DreamFlutter");
const newPath = resolve(targetArg), resultPath = resolve(resultArg);
assert.equal(process.platform, "win32");
const json = async path => JSON.parse(await readFile(path, "utf8"));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

async function describeTarget(path, version, build, allowSource = false) {
  let buildInfo;
  try {
    buildInfo = await json(join(path, "build-info.json"));
  } catch (error) {
    if (error.code !== "ENOENT" || !allowSource) throw error;
  }
  if (buildInfo) {
    assert.equal(buildInfo.version, version);
    assert.equal(String(buildInfo.build), build);
    assert.equal(buildInfo.arch, "x64");
    assert.equal(buildInfo.platform, "win32");
    assert.notEqual(buildInfo.failStartup, true);
  }
  const core = buildInfo ? join(path, "core") : path;
  const packagePath = join(core, "package.json");
  const main = join(core, "src", "main.ts");
  const node = buildInfo ? join(path, "runtime", "node.exe") : process.execPath;
  const pkg = await json(packagePath);
  assert.equal(pkg.name, "dreamflutter-core");
  assert.equal(pkg.version, version);
  const mainHash = hash(await readFile(main));
  const lockHash = hash(await readFile(join(core, "package-lock.json")));
  const desktopExeHash = buildInfo && hash(await readFile(join(path, "app", "dreamflutter.exe")));
  const desktopCodeHash = buildInfo && hash(await readFile(join(path, "app", "data", "app.so")));
  const { WebSocket } = createRequire(packagePath)("ws");
  return { version, buildInfo, core, main, node, WebSocket, mainHash, lockHash, desktopExeHash, desktopCodeHash };
}

const source = await describeTarget(oldPath, from14 ? "1.4.0" : "1.1.0", from14 ? "26" : "21");
const target = await describeTarget(newPath, from14 ? "2.0.0-preview.1" : "1.4.0", from14 ? "30" : "26", !from14);
const evidence = {
  startedAt: new Date().toISOString(),
  platform: process.platform,
  model: "OpenAI-compatible synthetic replies bound to 127.0.0.1",
  scope: "Core data upgrade and desktop WebSocket RPC",
  source: { core: source.core, node: source.node, build: source.buildInfo, mainSha256: source.mainHash,
    lockSha256: source.lockHash, desktopExeSha256: source.desktopExeHash, desktopCodeSha256: source.desktopCodeHash },
  target: { core: target.core, node: target.node, build: target.buildInfo ?? "source Core", mainSha256: target.mainHash,
    lockSha256: target.lockHash, desktopExeSha256: target.desktopExeHash, desktopCodeSha256: target.desktopCodeHash },
  checks: {},
};
const testRoot = await realpath(tmpdir());
const root = await mkdtemp(join(testRoot, "df-v14-data-upgrade-"));
const data = join(root, "data"), agent = join(root, "agent"), sessions = join(root, "sessions"), workspace = join(root, "workspace");
const env = Object.fromEntries(
  ["SystemRoot", "WINDIR", "SystemDrive", "COMSPEC", "PATH", "PATHEXT", "LANG"]
    .flatMap(key => process.env[key] ? [[key, process.env[key]]] : []),
);
Object.assign(env, {
  APPDATA: root, LOCALAPPDATA: root, HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
  DREAMFLUTTER_DATA: data, DREAMFLUTTER_TEST_MASTER_KEY: "1438561274695023".repeat(4),
});

const previousPrompt = `${source.version} workbench marker 6723: record the evening reading list.`;
const followingPrompt = `${target.version} workbench marker 2796: continue that reading-list conversation.`;
const firstReply = `Synthetic ${source.version} reply 1865.`;
const nextReply = `Synthetic ${target.version} reply 3981.`;
const memory = "Test memory 1567: the evening reading list uses printed notes.";
const material = "learning-module-upgrade-6729: An hour has 60 minutes; half an hour has 30 minutes.";
const exercise = { explanation: "Half of 60 is 30.", questions: ["Minutes in one hour?", "Minutes in half an hour?", "What fraction is half?"] };
const answers = ["60 minutes", "30 minutes", "One half: learning-answer-2846"];
const feedback = "All three answers match the study material.";
const requests = [];
const modelFailures = [];
const endpoint = createServer(async (request, response) => {
  try {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/chat/completions");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const input = JSON.stringify(messages);
    let content;
    let purpose;
    if (input.includes(material)) {
      const reviewing = input.includes("learning-answer-2846");
      purpose = reviewing ? "learning feedback" : "learning";
      content = JSON.stringify(reviewing ? { feedback } : exercise);
    } else if (input.includes(followingPrompt)) {
      purpose = "continued workbench";
      content = nextReply;
    } else {
      assert.ok(input.includes(previousPrompt), "unexpected loopback model input");
      purpose = "initial workbench";
      content = firstReply;
    }
    requests.push({ purpose, input });
    response.writeHead(200, { "content-type": "text/event-stream" });
    const base = { id: "upgrade-" + requests.length, object: "chat.completion.chunk", created: 1, model: "fixture" };
    for (const choices of [
      [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
      [{ index: 0, delta: {}, finish_reason: "stop" }],
    ]) response.write("data: " + JSON.stringify({ ...base, choices }) + "\n\n");
    response.end("data: [DONE]\n\n");
  } catch (error) {
    modelFailures.push(error.message);
    response.writeHead(400).end();
  }
});

async function withCore(installation, stage, run) {
  let log = "";
  const child = spawn(installation.node, [
    installation.main, "--data-dir", data, "--agent-dir", agent, "--session-dir", sessions,
  ], { cwd: workspace, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", bytes => { log = (log + bytes).slice(-4000); });
  child.stderr.on("data", bytes => { log = (log + bytes).slice(-4000); });
  let spawnError;
  child.on("error", error => { spawnError = error; });
  const closed = new Promise(resolve => child.once("close", (...args) => resolve(args)));
  let socket;
  let socketError;
  try {
    let info;
    for (let i = 0; i < 900; i++) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null) throw Error(stage + " exited during startup with code " + child.exitCode);
      try {
        const candidate = await json(join(data, "core.json"));
        if (candidate.pid === child.pid) {
          info = candidate;
          break;
        }
      } catch (error) {
        if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
      }
      await delay(100);
    }
    assert.ok(info, stage + " did not publish readiness");
    socket = new installation.WebSocket("ws://127.0.0.1:" + info.port, {
      headers: { Authorization: "Bearer " + info.token }, handshakeTimeout: 5000,
    });
    socket.on("error", error => { socketError = error; });
    const events = [], replies = new Map();
    socket.on("message", bytes => {
      const item = JSON.parse(bytes.toString());
      if (item.event) events.push(item);
      else replies.set(item.id, item);
    });
    await once(socket, "open");
    let seq = 0;
    async function waitFor(probe, label) {
      for (let i = 0; i < 600; i++) {
        const hit = probe();
        if (hit) return hit;
        if (socketError) throw socketError;
        if (socket.readyState !== installation.WebSocket.OPEN) break;
        await delay(100);
      }
      throw Error(stage + " did not finish " + label);
    }
    async function rpc(method, params = {}) {
      const id = ++seq;
      socket.send(JSON.stringify({ id, method, params }));
      const result = await waitFor(() => replies.get(id), method);
      replies.delete(id);
      if (result.error) throw Error(method + ": " + result.error.code + " - " + result.error.message);
      return result.result;
    }
    async function send(slotId, message) {
      const after = events.length;
      await rpc("slot.send", { slotId, record: { type: "prompt", message } });
      const result = await waitFor(() => events.slice(after).find(event =>
        event.event === "slot.record" && event.slotId === slotId && event.record?.type === "agent_settled"), "agent_settled");
      assert.equal(result.record.aborted, false);
    }
    const hello = await rpc("core.hello");
    assert.equal(hello.version, installation.version);
    assert.equal(hello.pid, child.pid);
    await run(rpc, send, hello);
    await rpc("core.shutdown");
    const result = await Promise.race([closed, delay(15_000, null, { ref: false })]);
    assert.equal(result?.[0], 0, stage + " did not shut down cleanly");
    evidence[stage].corePid = child.pid;
    evidence[stage].exitCode = result[0];
  } catch (error) {
    evidence[stage].logTail = log;
    throw error;
  } finally {
    socket?.terminate();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

function pluginStatus(plugins, id) {
  const entry = plugins.find(plugin => plugin.id === id);
  assert.ok(entry, "missing plugin " + id);
  return { installed: entry.installed, enabled: entry.enabled, active: entry.active };
}

const timer = { id: "pomodoro" };
const learning = { id: "learning-assistant" };
const switches = { installed: true, enabled: true, active: true };
const disabled = { installed: true, enabled: false, active: false };
const unavailable = { installed: false, enabled: false, active: false };

async function prepareModules(rpc, plugins, review = false) {
  for (const { id } of [timer, learning]) {
    assert.deepEqual(pluginStatus(plugins, id), unavailable);
    const installed = await rpc("plugins.install", { id });
    assert.deepEqual(pluginStatus(installed.plugins, id), switches);
  }
  await rpc("modules.settings", { ...timer, focusMinutes: 2, breakMinutes: 3 });
  const started = await rpc("modules.action", { ...timer, action: "start", phase: "focus" });
  assert.equal(started.status, "running");
  assert.equal(started.durationMs, 120_000);
  const paused = await rpc("modules.action", { ...timer, action: "pause" });
  assert.equal(paused.status, "paused");
  if (review) await rpc("modules.settings", { ...learning, difficulty: "advanced" });
  const title = review ? "1.4.0 保存的练习" : "升级后的练习";
  const { record: added } = await rpc("modules.action", { ...learning, action: "add", title, content: material });
  const { record: learned } = await rpc("modules.learn", { ...learning, action: "explain", recordId: added.id });
  assert.deepEqual(learned.questions, exercise.questions);
  assert.equal(learned.explanation, exercise.explanation);
  const data = { timer: paused, learning: learned };
  if (review) {
    const { record } = await rpc("modules.learn", { ...learning, action: "feedback", recordId: added.id, answers });
    assert.equal(record.status, "reviewed");
    assert.deepEqual(record.answers, answers);
    assert.equal(record.feedback, feedback);
    const result = await rpc("plugins.disable", learning);
    assert.deepEqual(pluginStatus(result.plugins, learning.id), disabled);
    data.learning = record;
  }
  return data;
}

async function verifyResearch(rpc, plugins) {
  const research = { id: "research-dossier" };
  assert.deepEqual(pluginStatus(plugins, research.id), unavailable);
  const installed = await rpc("plugins.install", research);
  assert.deepEqual(pluginStatus(installed.plugins, research.id), switches);
  const files = [
    { name: "现场延迟.txt", text: "现场采样\r\n高负载时的队列延迟为 42 ms。" },
    { name: "台架延迟.md", text: "# 台架试验\n低负载时的队列延迟为 26 ms。" },
  ];
  const { sources } = await rpc("modules.action", { ...research, action: "import", files });
  const { reports: [report], running } = await rpc("modules.research", {
    ...research, question: "两份资料中的队列延迟有何差异？", sourceIds: sources.map(source => source.id), useModel: false,
  });
  assert.equal(running, false);
  assert.equal(report.mode, "local");
  assert.ok(report.findings.some(finding => finding.citations.length === 2 && finding.text.includes("42、26 ms")));
  const citations = report.findings.flatMap(finding => finding.citations);
  assert.equal(new Set(citations.map(citation => citation.sourceId)).size, files.length);
  for (const citation of citations) {
    const source = await rpc("modules.action", { ...research, action: "source", reportId: report.id, sourceId: citation.sourceId });
    assert.equal(source.text, files.find(file => file.name === source.name).text);
    assert.equal(citation.quote, source.text.slice(citation.startOffset, citation.endOffset));
    assert.equal(citation.sha256, hash(source.text));
    assert.equal(citation.startLine, 2);
  }
  assert.deepEqual((await rpc("modules.state", research)).reports[0], report);
  return { reportId: report.id, mode: report.mode, citations, sourceCount: sources.length };
}

let failure;
try {
  await mkdir(workspace);
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  let sessionFile, sessionId, noteId, preference, original, previousModules;
  const settings = { userName: "升级验收", defaultWorkspace: workspace, autoTitle: false, memoryAutoExtract: false };
  await withCore(source, "source", async (rpc, send, hello) => {
    const channel = await rpc("gateway.saveChannel", {
      name: "loopback-only", api: "openai-completions",
      baseUrl: "http://127.0.0.1:" + endpoint.address().port + "/v1",
      keys: [{ secret: "isolated-synthetic-key" }], models: [{ id: "fixture" }],
    });
    preference = { ...settings, defaultModel: "df-" + channel.id + "/fixture" };
    await rpc("settings.update", preference);
    const { item } = await rpc("memory.save", { content: memory, scope: "global", pinned: true });
    noteId = item.id;
    await rpc("plugins.install", { id: "window-shortcuts" });
    await rpc("plugins.install", { id: "usage-dashboard" });
    await rpc("plugins.disable", { id: "usage-dashboard" });
    const { plugins } = await rpc("plugins.list");
    assert.deepEqual(pluginStatus(plugins, "window-shortcuts"), switches);
    assert.deepEqual(pluginStatus(plugins, "usage-dashboard"), disabled);
    if (!from14) assert.ok([timer, learning].every(({ id }) => !plugins.some(plugin => plugin.id === id)));
    const slot = await rpc("slot.open", { cwd: workspace });
    assert.equal(slot.agentMode, "standard");
    ({ sessionFile, sessionId } = slot);
    assert.ok(sessionFile && sessionId);
    const withinSessions = relative(sessions, sessionFile);
    assert.ok(withinSessions && !withinSessions.startsWith("..") && !isAbsolute(withinSessions));
    await send(slot.slotId, previousPrompt);
    await rpc("slot.close", { slotId: slot.slotId });
    if (from14) {
      previousModules = await prepareModules(rpc, plugins, true);
      evidence.checks.previousModules = previousModules;
    }
    evidence.source.helloVersion = hello.version;
    evidence.checks.legacyPreferences = { name: settings.userName, enabledShortcut: switches, disabledDashboard: disabled };
    evidence.checks.legacyMemory = { id: noteId, scope: "global", pinned: true };
  });
  original = await readFile(sessionFile);
  assert.match(original.toString("utf8"), /"customType":"df\.dshSession"/);
  assert.ok(original.includes(previousPrompt) && original.includes(firstReply));
  evidence.checks.legacySession = { sessionId, bytes: original.length, sha256: hash(original) };

  await withCore(target, "target", async (rpc, send, hello) => {
    for (const [name, value] of Object.entries(preference)) assert.equal(hello.settings[name], value, name);
    evidence.target.helloVersion = hello.version;
    assert.deepEqual(await readFile(sessionFile), original);
    evidence.checks.originalSessionUnchangedOnStart = true;
    const { plugins } = await rpc("plugins.list");
    assert.deepEqual(pluginStatus(plugins, "window-shortcuts"), switches);
    assert.deepEqual(pluginStatus(plugins, "usage-dashboard"), disabled);
    const { bindings } = await rpc("plugins.shortcuts");
    assert.ok(bindings.some(binding => binding.command === "spending.open"));
    evidence.checks.restoredPreferences = { keys: Object.keys(preference), enabledShortcut: switches, disabledDashboard: disabled, shortcuts: bindings };
    const { item } = await rpc("memory.item", { id: noteId });
    assert.equal(item.content, memory);
    assert.equal(item.scope, "global");
    assert.equal(item.pinned, true);
    evidence.checks.restoredMemory = { id: item.id, scope: item.scope, pinned: item.pinned, content: item.content };

    const slot = await rpc("slot.open", { cwd: workspace, sessionFile });
    assert.equal(slot.sessionId, sessionId);
    assert.equal(slot.sessionFile, sessionFile);
    await send(slot.slotId, followingPrompt);
    await rpc("slot.close", { slotId: slot.slotId });

    if (from14) {
      assert.deepEqual(pluginStatus(plugins, timer.id), switches);
      assert.deepEqual(pluginStatus(plugins, learning.id), disabled);
      const restoredTimer = await rpc("modules.state", timer);
      assert.deepEqual(restoredTimer, previousModules.timer);
      const resumed = await rpc("modules.action", { ...timer, action: "resume" });
      assert.equal(resumed.status, "running");
      assert.ok(resumed.endsAt > Date.now());
      await rpc("modules.action", { ...timer, action: "pause" });
      await assert.rejects(rpc("modules.state", learning), /unavailable/);
      const enabled = await rpc("plugins.enable", learning);
      assert.deepEqual(pluginStatus(enabled.plugins, learning.id), switches);
      const restoredState = await rpc("modules.state", learning);
      assert.equal(restoredState.difficulty, "advanced");
      const { record } = await rpc("modules.action", { ...learning, action: "get", recordId: previousModules.learning.id });
      assert.deepEqual(record, previousModules.learning);
      evidence.checks.restoredModules = {
        timer: restoredTimer, timerResumed: true,
        learning: { ...record, difficulty: restoredState.difficulty, initialPluginStatus: disabled, reenabled: true },
      };
      evidence.checks.research = await verifyResearch(rpc, plugins);
    } else {
      const prepared = await prepareModules(rpc, plugins);
      evidence.checks.modules = {
        pomodoro: { started: "running", paused: prepared.timer.status, durationMs: prepared.timer.durationMs },
        learningAssistant: { recordId: prepared.learning.id, status: prepared.learning.status, questions: prepared.learning.questions },
      };
    }
  });
  const continued = await readFile(sessionFile);
  assert.ok(continued.includes(previousPrompt) && continued.includes(firstReply));
  assert.ok(continued.includes(followingPrompt) && continued.includes(nextReply));
  assert.deepEqual(modelFailures, []);
  const purposes = requests.map(request => request.purpose);
  assert.deepEqual(purposes, from14 ? ["initial workbench", "learning", "learning feedback", "continued workbench"]
    : ["initial workbench", "continued workbench", "learning"]);
  const resumed = requests.find(request => request.purpose === "continued workbench").input;
  for (const marker of [previousPrompt, firstReply, followingPrompt, memory]) assert.ok(resumed.includes(marker), marker);
  evidence.checks.continuedSession = {
    sessionId, bytes: continued.length, sha256: hash(continued),
    originalPromptAndReplyReachedModel: true, originalMemoryReachedModel: true,
    loopbackRequests: requests.map(request => request.purpose),
  };
} catch (error) {
  failure = error;
  evidence.error = error.stack;
} finally {
  if (endpoint.listening) await new Promise(resolve => endpoint.close(resolve));
  try {
    const resolved = await realpath(root);
    assert.equal(dirname(resolved), testRoot);
    assert.ok(basename(resolved).startsWith("df-v14-data-upgrade-"));
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    evidence.isolatedDataRemoved = true;
  } catch (error) {
    evidence.cleanupError = error.message;
    failure ??= error;
  }
  evidence.passed = failure == null;
  evidence.finishedAt = new Date().toISOString();
  await mkdir(dirname(resultPath), { recursive: true });
  await writeFile(resultPath, JSON.stringify(evidence, null, 2) + "\n");
}
if (failure) throw failure;
console.log("Verified data upgrade from " + source.version + " to " + target.core + ". Result: " + resultPath);
