// Exercise the published official Web UI, with its own blank DSH home and browser profile.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [installation, chromium, screenshot] = process.argv.slice(2);
assert.ok(installation && chromium, "Pass an isolated npm installation directory and the Edge/Chrome executable");
const packages = resolve(installation, "node_modules", "@deepseek-ai");
const cli = join(packages, "dsh", "lib", "bin.js");
const version = "0.2.2-rc.5";
const uiPackage = "@deepseek-ai/dsh-client-ui-shortcuts";
const lock = JSON.parse(await readFile(resolve(installation, "package-lock.json"), "utf8"));
const ui = lock.packages[`node_modules/${uiPackage}`];
assert.equal(ui?.version, version);
assert.equal(ui.integrity, "sha512-yfK/67frWuFEavM6IXmwq5LFEk+8Xhf1lJgmo2KXOjyF/C5P5FcivA/QKOF4WzIDNP6fQ+vHhL5RQDDk7YRvPg==");
for (const name of ["dsh", "dsh-client-ui-shortcuts"]) {
  assert.equal(JSON.parse(await readFile(join(packages, name, "package.json"), "utf8")).version, version);
}

const root = await mkdtemp(join(tmpdir(), "df-dsh-wui-"));
const browserProfile = join(root, "browser");
const dshHome = join(root, "dsh");
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA)$/i.test(name)));
Object.assign(env, { DSH_HOME: dshHome, DSH_TELEMETRY_MODE: "DISABLED", USERPROFILE: root, LOCALAPPDATA: root,
  APPDATA: root, TEMP: root, TMP: root, TMPDIR: root });

const processes = [];
let socket;
const pending = new Map();
let id = 0;

function start(command, args, childEnv) {
  const child = spawn(command, args, { cwd: root, env: childEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const entry = { child, output: "", exited: new Promise(resolveExit => {
    child.on("exit", resolveExit);
    child.on("error", error => { entry.output += String(error); resolveExit(); });
  }) };
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", text => { entry.output += text; });
  processes.push(entry);
  return entry;
}

async function until(probe, description, maxMs = 30_000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function connect(url) {
  socket = new WebSocket(url);
  socket.addEventListener("message", ({ data }) => {
    const response = JSON.parse(data);
    const callback = pending.get(response.id);
    if (!callback) return;
    pending.delete(response.id);
    if (response.error) callback.reject(new Error(response.error.message));
    else callback.resolve(response.result);
  });
  await until(() => socket.readyState === WebSocket.OPEN, "Chromium DevTools connection");
}

function cdp(method, params = {}) {
  const requestId = ++id;
  return new Promise((resolveRequest, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`Chromium DevTools did not answer ${method}`));
    }, 5_000);
    pending.set(requestId, {
      resolve: value => { clearTimeout(timer); resolveRequest(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    socket.send(JSON.stringify({ id: requestId, method, params }));
  });
}

async function evaluate(fn, ...args) {
  const { result, exceptionDetails } = await cdp("Runtime.evaluate", {
    expression: `(${fn.toString()})(...${JSON.stringify(args)})`, returnByValue: true,
  });
  assert.equal(exceptionDetails, undefined, exceptionDetails?.exception?.description);
  return result.value;
}

try {
  await mkdir(dshHome);
  const upstream = start(process.execPath, [cli, "--profile", "web", "--host", "127.0.0.1", "--port", "0", "--no-open"], env);
  const browser = start(resolve(chromium), ["--headless=new", "--window-size=1280,900", "--disable-background-networking", "--disable-extensions",
    "--no-first-run", "--no-default-browser-check", "--lang=en-US", "--remote-debugging-port=0",
    `--user-data-dir=${browserProfile}`, "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost", "about:blank"]);
  const url = await until(() => {
    if (upstream.child.exitCode !== null) throw new Error("Official DSH web profile exited during startup");
    return upstream.output.match(/http:\/\/127\.0\.0\.1:[1-9]\d*\/\?token=[\w-]+(?=\s)/)?.[0];
  }, "the official loopback URL", 45_000);
  const port = await until(async () => {
    if (browser.child.exitCode !== null) throw new Error("Chromium exited during startup");
    try { return (await readFile(join(browserProfile, "DevToolsActivePort"), "utf8")).split("\n")[0]; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }, "the isolated Chromium port");
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  await connect(tabs.find(tab => tab.type === "page" && tab.url === "about:blank").webSocketDebuggerUrl);
  await cdp("Page.navigate", { url });
  const dialogName = /^(?:Keyboard shortcuts|快捷键)$/;
  const slash = { code: "Slash", key: "/", modifiers: 2, windowsVirtualKeyCode: 191 };
  await until(async () => {
    const closedNotice = await evaluate(() => {
      if (!/(?:Preview Notice|预览版说明)/.test(document.body?.innerText ?? "")) return false;
      const next = [...document.querySelectorAll("button")].find(button => /^(?:Continue|继续)$/.test(button.innerText.trim()));
      if (!next) return false;
      next.click();
      return true;
    });
    if (closedNotice) return false;
    if (await evaluate(findDialogExists, dialogName.source)) return true;
    await cdp("Input.dispatchKeyEvent", { ...slash, type: "keyDown" });
    await cdp("Input.dispatchKeyEvent", { ...slash, type: "keyUp" });
  }, "the official shortcut reference after Ctrl+/");

  const reference = await evaluate(pattern => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')]
      .find(element => new RegExp(pattern).test(element.querySelector("h2")?.textContent?.trim()));
    return { rows: dialog.querySelectorAll("li").length, searchFocused: document.activeElement === dialog.querySelector('input[type="search"]') };
  }, dialogName.source);
  assert.ok(reference.rows > 0);
  assert.equal(reference.searchFocused, true);
  if (screenshot) {
    await delay(350); // Allow the modal entrance transition to finish before capturing evidence.
    const { data } = await cdp("Page.captureScreenshot", { format: "png" });
    await writeFile(resolve(screenshot), Buffer.from(data, "base64"), { flag: "wx" });
  }
  await cdp("Input.insertText", { text: "df-no-shortcut-matches-78c09" });
  await until(() => evaluate(() => document.querySelector('[role="dialog"] [role="status"]')?.textContent), "the React empty search result");
  assert.equal(await evaluate(() => document.querySelectorAll('[role="dialog"] li').length), 0);
  await evaluate(() => document.querySelector('button[aria-label="Clear search"], button[aria-label="清空搜索"]').click());
  await until(() => evaluate(() => document.querySelectorAll('[role="dialog"] li').length), "the restored shortcut rows");
  const resources = await evaluate(() => performance.getEntriesByType("resource").map(entry => entry.name));
  assert.ok(resources.some(resource => decodeURIComponent(resource).includes("dsh-client-ui-shortcuts")), "The official UI package was not requested");
  await evaluate(() => document.querySelector('button[aria-label="Close keyboard shortcuts"], button[aria-label="关闭快捷键"]').click());
  await until(async () => !(await evaluate(findDialogExists, dialogName.source)), "the closed shortcut reference");
  console.log(`${uiPackage}@${version}: ${reference.rows} rendered shortcut rows, Ctrl+/ opened it, search cleared and dialog closed`);
} catch (error) {
  for (const entry of processes) if (entry.output) console.error(entry.output.replace(/([?&]token=)[\w-]+/g, "$1[redacted]").trim().slice(-8_000));
  throw error;
} finally {
  socket?.close();
  for (const entry of processes) entry.child.kill();
  await Promise.all(processes.map(entry => entry.exited));
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

function findDialogExists(pattern) {
  return [...document.querySelectorAll('[role="dialog"]')]
    .some(dialog => new RegExp(pattern).test(dialog.querySelector("h2")?.textContent?.trim()));
}
