// Rehearse a real npm release change using disposable source, locks and user data.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const core = join(repo, "core");
const npm = process.argv[2] ?? process.env.npm_execpath;
assert.ok(npm, "Pass the absolute path to npm-cli.js as the first argument");
const previous = "0.2.2-rc.4";
const current = "0.2.2-rc.5";
const root = await mkdtemp(join(tmpdir(), "df-dsh-releases-"));

function run(args, cwd, env = process.env) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: "inherit", windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun();
      else reject(new Error(`${args[1] ?? args[0]} failed (${code ?? signal}) in ${cwd}`));
    });
  });
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function writeJson(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2) + "\n");
}

function selectOfficial(dependencies, version) {
  for (const [name, installed] of Object.entries(dependencies)) {
    if (!name.startsWith("@deepseek-ai/dsh-")) continue;
    assert.equal(installed, current, `${name} production pin changed; review this rehearsal`);
    dependencies[name] = version;
  }
}

const packagePath = (stage, id) => join(stage, "src", "dsh", "plugins", "packages", id, "package.json");
const isDshPackage = path => /(?:^|\/)node_modules\/@deepseek-ai\/dsh-/.test(path);

async function stageCore(stage, source, version) {
  await cp(source, stage, { recursive: true });
  const manifestPath = join(stage, "package.json");
  const manifest = await readJson(manifestPath);
  assert.equal(manifest.dependencies["@deepseek-ai/cordis"], "4.1.0");
  selectOfficial(manifest.dependencies, version);
  selectOfficial(manifest.devDependencies, version);
  if (version !== current) {
    await writeJson(manifestPath, manifest);
    const before = join(stage, "package-lock.json");
    const lock = await readJson(before);
    for (const path of Object.keys(lock.packages).filter(isDshPackage)) delete lock.packages[path];
    lock.packages[""].dependencies = manifest.dependencies;
    lock.packages[""].devDependencies = manifest.devDependencies;
    await writeJson(before, lock);
    for (const id of ["usage-dashboard", "window-shortcuts", "research-dossier"]) {
      const path = packagePath(stage, id);
      const plugin = await readJson(path);
      assert.equal(plugin.engines.dsh, current);
      plugin.engines.dsh = version;
      selectOfficial(plugin.peerDependencies, version);
      await writeJson(path, plugin);
    }
    await run([resolve(npm), "install", "--package-lock-only", "--strict-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"], stage);
  }
  await run([resolve(npm), "ci", "--strict-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"], stage);
  const lock = await readJson(join(stage, "package-lock.json"));
  const official = Object.entries(lock.packages).filter(([path]) => isDshPackage(path));
  assert.ok(official.length > 15);
  for (const [path, entry] of official) {
    assert.equal(entry.version, version, path);
    assert.equal(new URL(entry.resolved).hostname, "registry.npmjs.org", path);
    assert.match(entry.integrity, /^sha512-/, path);
    assert.equal((await readJson(join(stage, path, "package.json"))).version, version, path);
  }
  console.log(`DSH ${version}: ${official.length} npm packages verified against the isolated lock`);
}

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(ANTHROPIC|OPENAI|AZURE_OPENAI|DEEPSEEK|GEMINI|GOOGLE_API|GOOGLE_CLOUD|VERTEX|OPENROUTER|MISTRAL|GROQ|XAI|CEREBRAS|OPENCODE|MOONSHOT|KIMI|ZAI|MINIMAX|DASHSCOPE|AWS_BEARER_TOKEN_BEDROCK|COPILOT|GITHUB_TOKEN|HF_TOKEN)|_(API_KEY|AUTH_TOKEN)$/i.test(name)));
Object.assign(env, { TEMP: root, TMP: root, TMPDIR: root });

try {
  const source = join(root, "source");
  await mkdir(join(source, "test"), { recursive: true });
  await cp(join(core, "src"), join(source, "src"), { recursive: true });
  await cp(join(core, "assets"), join(source, "assets"), { recursive: true });
  for (const file of ["package.json", "package-lock.json", "test/harness.ts", "test/dsh-upstream-rehearsal.ts"]) {
    await cp(join(core, file), join(source, file));
  }
  const old = join(root, "older");
  const next = join(root, "current");
  await stageCore(old, source, previous);
  await stageCore(next, source, current);

  const data = join(root, "profile");
  const proof = join(root, "proof.json");
  const exercise = (stage, phase, version) => run([
    "--disable-warning=ExperimentalWarning", "test/dsh-upstream-rehearsal.ts", phase, version, data, proof,
  ], stage, env);
  await exercise(old, "seed", previous);
  const catalogUsage = packagePath(next, "usage-dashboard");
  const correctManifest = await readFile(catalogUsage);
  try {
    await cp(packagePath(old, "usage-dashboard"), catalogUsage);
    await exercise(next, "reject-old-bundle", current);
  } finally {
    await writeFile(catalogUsage, correctManifest);
  }
  await exercise(next, "upgrade", current);
  await exercise(old, "rollback", previous);
  await exercise(next, "reopen", current);
  console.log("DSH upgrade rehearsal passed on Node " + process.versions.node);
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
