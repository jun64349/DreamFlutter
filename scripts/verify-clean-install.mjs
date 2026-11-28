// Exercise the Core that the installed Flutter window started in its disposable data directory.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [testRoot, receipt, phase = "first"] = process.argv.slice(2);
assert.ok(testRoot && receipt && ["first", "restart"].includes(phase));
assert.match(basename(resolve(testRoot)), /^df-clean-install-[0-9a-f]{8}$/);
const installed = join(testRoot, "installation", "DreamFlutterClean", "current");
const data = join(installed, "..", "data");
const json = async path => JSON.parse(await readFile(path, "utf8"));
const build = await json(join(installed, "build-info.json"));
const { WebSocket } = createRequire(resolve(installed, "core", "package.json"))("ws");
const info = await json(join(data, "core.json"));
const ws = new WebSocket("ws://127.0.0.1:" + info.port, {
  headers: { Authorization: "Bearer " + info.token }, handshakeTimeout: 5000,
});
const marker = "Installed workbench marker 6407";
let server, socketError;
const messages = [];
const responses = new Map();
const events = [];
let seq = 0;
ws.on("error", error => { socketError = error; });
ws.on("message", bytes => {
  const value = JSON.parse(bytes);
  if (value.event) events.push(value);
  else responses.set(value.id, value);
});

async function until(probe, label) {
  for (let retry = 0; retry < 350; retry++) {
    if (socketError) throw socketError;
    if (ws.readyState !== WebSocket.OPEN) throw Error("Installed Core socket closed while waiting for " + label);
    const hit = probe();
    if (hit !== undefined) return hit;
    await delay(100);
  }
  throw Error("Timed out waiting for " + label);
}

async function call(method, params = {}) {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  const response = await until(() => responses.get(id), method);
  responses.delete(id);
  if (response.error) throw Object.assign(new Error(response.error.message), { code: response.error.code });
  return response.result;
}

try {
  await once(ws, "open");
  const hello = await call("core.hello");
  assert.equal(hello.version, build.version);
  assert.equal(hello.pid, info.pid);
  const setup = await call("setup.status");
  assert.equal(resolve(setup.dataRoot), resolve(data));
  assert.equal(setup.completed, true, "Complete the actual first-run wizard before the installed Core check.");
  const status = await call("updates.status");
  assert.equal(status.application.build, build.build);
  assert.equal(status.publicUpdatesEnabled, false);
  await assert.rejects(call("updates.check"), { code: "unavailable" });
  const { plugins } = await call("plugins.list");
  assert.deepEqual(plugins.filter(plugin => plugin.kind === "system").map(plugin => plugin.id).sort(), ["butterfly", "memory", "workbench"]);
  const teamManifest = join(installed, "core", "src", "dsh", "plugins", "packages", "super-agent-team", "manifest.ts");
  const hasTeam = await readFile(teamManifest).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  assert.deepEqual(plugins.filter(plugin => plugin.kind === "catalog").map(plugin => [plugin.id, plugin.installed]),
    hasTeam ? [["super-agent-team", false]] : []);
  if (phase === "first") {
    const workspace = resolve(testRoot, "workspace");
    await mkdir(workspace);
    server = createServer(async (request, response) => {
      const body = [];
      for await (const bytes of request) body.push(bytes);
      messages.push(JSON.parse(Buffer.concat(body)).messages);
      const base = { id: "install-fixture", object: "chat.completion.chunk", created: 1, model: "fixture" };
      const events = [
        { index: 0, delta: { role: "assistant", content: "Replied from installed Core" }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: "stop" },
      ];
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events) response.write("data: " + JSON.stringify({ ...base, choices: [event] }) + "\n\n");
      response.end("data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const channel = await call("gateway.saveChannel", {
      name: "installed-loopback-fixture", api: "openai-completions",
      baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
      keys: [{ secret: "local-install-smoke-only" }], models: [{ id: "fixture" }],
    });
    await call("settings.update", { defaultModel: "df-" + channel.id + "/fixture", autoTitle: false, memoryAutoExtract: false });
    const slot = await call("slot.open", { cwd: workspace });
    await call("slot.send", { slotId: slot.slotId, record: { type: "prompt", message: marker } });
    const reply = await until(() => events.find(value => value.event === "slot.record" &&
      value.slotId === slot.slotId && value.record?.type === "agent_settled"), "the workbench reply");
    assert.equal(reply.record.aborted, false);
    assert.equal(messages.length, 1);
    assert.ok(JSON.stringify(messages[0]).includes(marker));
    await call("slot.close", { slotId: slot.slotId });
    assert.match(await readFile(slot.sessionFile, "utf8"), /Replied from installed Core/);
    const { item: note } = await call("memory.save", { content: marker, scope: "global", pinned: true });
    await writeFile(receipt, JSON.stringify({ version: build.version, build: build.build, corePid: hello.pid,
      configuredThroughWizard: setup.completed, dataRoot: data, publicUpdatesDisabled: true, loopbackRequests: messages.length,
      sessionId: slot.sessionId, sessionFile: slot.sessionFile, noteId: note.id }, null, 2) + "\n");
  } else {
    const existing = await json(receipt);
    assert.notEqual(hello.pid, existing.corePid);
    const slot = await call("slot.open", { cwd: resolve(testRoot, "workspace"), sessionFile: existing.sessionFile });
    assert.equal(slot.sessionId, existing.sessionId);
    assert.match(await readFile(slot.sessionFile, "utf8"), /Replied from installed Core/);
    await call("slot.close", { slotId: slot.slotId });
    assert.equal((await call("memory.item", { id: existing.noteId })).item.content, marker);
    await writeFile(receipt, JSON.stringify({ ...existing, restartedCorePid: hello.pid,
      sessionAndMemoryRestored: true, passed: true }, null, 2) + "\n");
  }
} finally {
  ws.terminate();
  if (server?.listening) await new Promise(done => server.close(done));
}
