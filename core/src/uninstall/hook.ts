import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

type Phase = "hook" | "stop" | "preflight";

// Load the cleanup only after writing the first log entry, including in the native hook.
export async function runWindowsUninstall(phase: Phase, requestedRoot?: string): Promise<number> {
	const current = resolve(import.meta.dirname, "../../..");
	const root = dirname(current);
	if (process.platform !== "win32" || (phase !== "hook" && (!requestedRoot || resolve(requestedRoot).toLowerCase() !== root.toLowerCase())) ||
		current.toLowerCase() !== join(root, "current").toLowerCase() ||
		!existsSync(join(root, "Update.exe")) || !existsSync(join(current, "sq.version")) ||
		existsSync(join(root, ".portable"))) return 2;
	const manifest = readFileSync(join(current, "sq.version"), "utf8");
	const regular = /<id>DreamFlutter<\/id>/i.test(manifest);
	const clean = /<id>DreamFlutterClean<\/id>/i.test(manifest) &&
		/<version>\d+\.\d+\.\d+-internal\.clean\.\d+<\/version>/i.test(manifest);
	if (!regular && !clean) return 2;
	const temp = tmpdir();
	if (temp.toLowerCase().startsWith(root.toLowerCase() + "\\")) return 2;
	const logPath = join(mkdtempSync(join(temp, "dreamflutter-uninstall-")), "uninstall.jsonl");
	const log = (step: string, status: string, reason?: string) =>
		appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), step, status, reason }) + "\n", { mode: 0o600 });
	try {
		log(phase, "start");
		const { safePath } = await import("./path-safety.ts");
		const { isInside } = await import("../backup/path-map.ts");
		safePath(current); safePath(join(current, "sq.version")); safePath(temp);
		if (isInside(root, temp)) { log(phase, "remaining", "temp_inside_install"); return 2; }
		const { stopCore, UninstallCoreError } = await import("./stop-core.ts");
		if (phase === "stop") {
			try { await stopCore(join(root, "data"), "uninstall.prepareExit"); }
			catch (error) {
				log("core.stop", "remaining", error instanceof UninstallCoreError ? error.reason : "core_still_running_or_unverified");
				return 1;
			}
			log("core.stop", "ok");
			return 0;
		}
		const { legacyAgentDir, legacyDataDir } = await import("../paths.ts");
		const { cleanInstallation } = await import("./cleanup.ts");
		const { windowsDependencies } = await import("./windows.ts");
		log(phase, "loaded");
		const preflight = phase === "preflight";
		const { deps, finish } = windowsDependencies(root, { dataDir: legacyDataDir(), agentDir: legacyAgentDir() }, logPath, preflight);
		if (preflight) {
			deps.stopCore = dir => stopCore(dir, "verify");
			deps.requireCompletePreservation = true;
		}
		const result = await cleanInstallation(root, deps, logPath);
		await finish();
		log(phase, result.ok ? "ok" : "remaining");
		return result.ok ? 0 : 1;
	} catch {
		log(phase, "remaining", "cleanup_interrupted");
		return 1;
	}
}

if (import.meta.main) process.exitCode = await runWindowsUninstall("hook").catch(() => 1);
