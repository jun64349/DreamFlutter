import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { redact } from "../security/redaction.ts";
import { unregisterSandbox, type WslRunner } from "../sandbox/sandbox.ts";
import { isInside } from "../backup/path-map.ts";
import { keepMarker, planUninstall, preservedReceipt, relocatePreservedLocations, safePath, type DeleteTarget, type LegacyPaths, type UninstallPlan } from "./plan.ts";
import { gitWorkspaceRoot, ownsGitWorkspace, type GitWorkspacePlacement } from "../sandbox/appcontainer-placements.ts";
import { locationFile } from "../storage/locations.ts";
import { UninstallCoreError } from "./stop-core.ts";

type LogEntry = { step: string; status: "start" | "ok" | "skip" | "retry" | "remaining" | "scheduled"; path?: string; reason?: string };
export type UninstallDeps = {
	legacy: LegacyPaths;
	protectedPaths?: string[];
	logRoot?: string;
	stopCore(dataDir: string): Promise<void>;
	wsl: WslRunner;
	// A name match alone is insufficient: stale distro.txt may name a different registration.
	registeredDisk(distro: string): Promise<string | undefined>;
	retireNativeProfiles?(sandboxDir: string): Promise<void>;
	retireGitWorkspace?(dataDir: string, entry: GitWorkspacePlacement): Promise<void>;
	remove?(path: string, tree: boolean): Promise<"scheduled" | void>;
	retryDelayMs?: number;
	requireCompletePreservation?: boolean;
};

function recordLog(path: string, entry: LogEntry): void {
	// Never serialize arbitrary exceptions, WSL output, discovery JSON or configuration values.
	appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), ...entry,
		path: entry.path === undefined ? undefined : redact(entry.path, true) }) + "\n", { mode: 0o600 });
}

/**
 * WSL keeps the sandbox folder (and briefly its disk) open for a few seconds after
 * `--unregister`. 2026-11-19: with 3 tries over 0.5 s every real uninstall with a
 * sandbox left data behind and failed the hook. 16 tries, waiting up to 1 s between
 * them, give it about 13 s, well inside the native hook's limit.
 */
export const SANDBOX_REMOVE_ATTEMPTS = 16;

export async function cleanInstallation(root: string, deps: UninstallDeps, existingLog?: string): Promise<{
	ok: boolean; plan?: UninstallPlan; logPath: string; remaining: string[];
}> {
	const logRoot = resolve(deps.logRoot ?? tmpdir());
	safePath(logRoot);
	const candidates = [resolve(root), deps.legacy.dataDir, deps.legacy.agentDir];
	if (candidates.some(path => isInside(path, logRoot))) throw new Error("unsafe_log_root");
	const logPath = existingLog ?? join(mkdtempSync(join(logRoot, "dreamflutter-uninstall-")), "uninstall.jsonl");
	if (!isInside(logRoot, logPath)) throw new Error("unsafe_log_path");
	safePath(logPath);
	const log = (entry: LogEntry) => recordLog(logPath, entry);
	const remaining: string[] = [];
	const left = (step: string, path: string, reason: string) => {
		remaining.push(path);
		log({ step, status: "remaining", path, reason });
	};
	let plan: UninstallPlan | undefined;
	try {
		log({ step: "plan", status: "start" });
		plan = planUninstall(root, deps.legacy, [...(deps.protectedPaths ?? []), dirname(logPath)]);
		log({ step: "plan", status: "ok" });
	} catch {
		left("plan", resolve(root, "data"), "cannot_confirm_data_paths");
		return { ok: false, logPath, remaining };
	}
	let stopped = false;
	log({ step: "core.stop", status: "start" });
	try {
		await deps.stopCore(plan.dataDir);
		stopped = true;
		log({ step: "core.stop", status: "ok" });
	} catch (error) {
		left("core.stop", plan.dataDir, error instanceof UninstallCoreError ? error.reason : "core_still_running_or_unverified");
	}
	if (stopped) {
		try { plan = planUninstall(root, deps.legacy, [...(deps.protectedPaths ?? []), dirname(logPath)]); }
		catch {
			left("plan", resolve(root, "data"), "cannot_confirm_data_paths_after_stop");
			return { ok: false, logPath, remaining };
		}
	}
	for (const review of plan.review) left("plan", review.path, review.reason);

	let sandboxReady = stopped && !plan.review.some(item => item.reason === "distro_ownership_unconfirmed");
	if (sandboxReady && deps.retireNativeProfiles) {
		try { await deps.retireNativeProfiles(plan.sandboxDir); }
		catch {
			left("sandbox.profile", plan.sandboxDir, "native_profile_cleanup_failed");
			sandboxReady = false;
		}
	}
	if (sandboxReady && plan.distro) {
		try {
			log({ step: "sandbox.owner", status: "start", path: plan.sandboxDir });
			const disk = await deps.registeredDisk(plan.distro);
			if (disk) {
				const expected = join(plan.sandboxDir, "disk", "ext4.vhdx");
				safePath(expected);
				safePath(disk);
				if (resolve(disk).toLowerCase() !== expected.toLowerCase()) throw new Error("different_disk");
				log({ step: "sandbox.owner", status: "ok", path: plan.sandboxDir });
				log({ step: "sandbox.stop", status: "start", path: plan.sandboxDir });
				if ((await deps.wsl(["--terminate", plan.distro], { timeoutMs: 3500 })).code !== 0) {
					// WSL can report an error for an already stopped distro. Confirm it before proceeding.
					const running = await deps.wsl(["--list", "--running", "--quiet"], { timeoutMs: 3000 });
					if (running.code !== 0 || running.stdout.split(/\r?\n/).some(name => name.trim().toLowerCase() === plan!.distro!.toLowerCase())) throw new Error("terminate_failed");
				}
				log({ step: "sandbox.stop", status: "ok", path: plan.sandboxDir });
				log({ step: "sandbox.unregister", status: "start", path: plan.sandboxDir });
				const result = await unregisterSandbox(deps.wsl, plan.distro, 4500);
				if (result.code !== 0) throw new Error("unregister_failed");
				log({ step: "sandbox.unregister", status: "ok", path: plan.sandboxDir });
			} else {
				log({ step: "sandbox.unregister", status: "skip", path: plan.sandboxDir, reason: "not_registered" });
			}
		} catch (error) {
			const reason = error instanceof Error && ["different_disk", "terminate_failed", "unregister_failed"].includes(error.message)
				? error.message : "registry_or_wsl_unavailable";
			left("sandbox", plan.sandboxDir, reason);
			sandboxReady = false;
		}
	} else if (sandboxReady) log({ step: "sandbox.unregister", status: "skip", path: plan.sandboxDir, reason: "no_distro_record" });

	const remove = deps.remove ?? (async (path: string, tree: boolean) => { await rm(path, { recursive: tree, force: true }); });
	const erase = async (target: DeleteTarget, attempts = 1, backoff = false): Promise<boolean> => {
		const { path, tree, kind } = target;
		log({ step: "remove." + kind, status: "start", path });
		for (let attempt = 1; attempt <= attempts; attempt++) {
			try {
				safePath(path);
				if (await remove(path, tree) === "scheduled") log({ step: "remove." + kind, status: "scheduled", path });
				else log({ step: "remove." + kind, status: "ok", path });
				return true;
			} catch {
				if (attempt < attempts) {
					log({ step: "remove." + kind, status: "retry", path, reason: "could_not_remove" });
					await delay((deps.retryDelayMs ?? 250) * (backoff ? Math.min(attempt, 4) : 1));
				}
			}
		}
		left("remove." + kind, path, "could_not_remove_after_retries");
		return false;
	};

	let gitWorkspacesReady = stopped && !plan.review.some(item => item.reason === "native_workspace_ownership_unconfirmed");
	if (gitWorkspacesReady) for (const entry of plan.gitWorkspaces ?? []) {
		const path = gitWorkspaceRoot(entry);
		try {
			if (!deps.retireGitWorkspace) throw new Error("native_profile_cleanup_unavailable");
			await deps.retireGitWorkspace(plan.dataDir, entry);
			if (!plan.preserveTo && (!ownsGitWorkspace(plan.dataDir, entry) || !await erase({ path, kind: "sandbox", tree: true }))) {
				throw new Error("native_workspace_cleanup_failed");
			}
		} catch {
			left("sandbox.profile", path, "native_git_workspace_cleanup_failed");
			gitWorkspacesReady = false;
		}
	}
	const sandboxFiles = plan.remove.filter(target => target.kind === "sandbox" && !target.tree);
	const sandboxTree = plan.remove.find(target => target.kind === "sandbox" && target.tree);
	if (sandboxReady && sandboxTree) {
		for (const disk of sandboxFiles) {
			if (!await erase(disk, SANDBOX_REMOVE_ATTEMPTS, true)) sandboxReady = false;
		}
		if (sandboxReady) sandboxReady = await erase(sandboxTree, SANDBOX_REMOVE_ATTEMPTS, true);
	}
	if (stopped && plan.preserveTo && deps.requireCompletePreservation && remaining.length) {
		left("preserve", plan.dataDir, "cleanup_incomplete_data_kept");
	} else if (stopped && plan.preserveTo) {
		log({ step: "preserve", status: "start", path: plan.preserveTo });
		let moved = false;
		let originalLocations: Buffer | undefined;
		try {
			safePath(plan.dataDir);
			safePath(plan.preserveTo);
			if (lstatSync(plan.preserveTo, { throwIfNoEntry: false })) throw new Error("destination_exists");
			if (deps.requireCompletePreservation) {
				const file = locationFile(plan.dataDir);
				safePath(file);
				if (lstatSync(file, { throwIfNoEntry: false })) originalLocations = readFileSync(file);
				if (lstatSync(join(plan.dataDir, preservedReceipt), { throwIfNoEntry: false })) throw new Error("receipt_exists");
			}
			if (!sandboxReady && isInside(plan.dataDir, plan.sandboxDir)) {
				preserveExceptSandbox(plan.dataDir, plan.preserveTo, plan.sandboxDir);
			} else {
				renameSync(plan.dataDir, plan.preserveTo);
				moved = true;
			}
			relocatePreservedLocations(plan.dataDir, plan.preserveTo);
			const nativeWorkspaces = plan.gitWorkspaces?.map(entry => join(gitWorkspaceRoot(entry), "workspace"));
			const receiptPath = join(plan.preserveTo, preservedReceipt);
			const receipt = JSON.stringify({ version: 1, ...(nativeWorkspaces?.length ? { nativeWorkspaces } : {}) }) + "\n";
			writeFileSync(receiptPath, receipt, { flag: "wx" });
			if (deps.requireCompletePreservation && readFileSync(receiptPath, "utf8") !== receipt) throw new Error("receipt_unconfirmed");
			rmSync(join(plan.preserveTo, keepMarker), { force: true });
			log({ step: "preserve", status: "ok", path: plan.preserveTo });
		} catch {
			if (deps.requireCompletePreservation && moved) {
				try {
					if (lstatSync(plan.dataDir, { throwIfNoEntry: false })) throw new Error("source_recreated");
					if (originalLocations) writeFileSync(locationFile(plan.preserveTo), originalLocations);
					writeFileSync(join(plan.preserveTo, keepMarker), "1\n");
					rmSync(join(plan.preserveTo, preservedReceipt), { force: true });
					renameSync(plan.preserveTo, plan.dataDir);
				} catch { left("preserve", plan.preserveTo, "preserved_data_requires_review"); }
			}
			left("preserve", plan.dataDir, "could_not_move_preserved_data");
		}
	} else if (stopped) {
		for (const target of plan.remove) {
			if (target.kind === "sandbox") continue;
			if (!gitWorkspacesReady && target.kind === "data") {
				left("remove.data", target.path, "contains_native_workspace_ownership_record");
				continue;
			}
			if (!sandboxReady && isInside(target.path, plan.sandboxDir)) {
				left("remove." + target.kind, target.path, "contains_remaining_sandbox");
				continue;
			}
			await erase(target);
		}
	}
	log({ step: "complete", status: remaining.length ? "remaining" : "ok" });
	return { ok: remaining.length === 0, plan, logPath, remaining };
}

function preserveExceptSandbox(source: string, destination: string, sandbox: string): void {
	mkdirSync(destination);
	for (const name of readdirSync(source)) {
		const from = join(source, name), to = join(destination, name);
		if (from.toLowerCase() === sandbox.toLowerCase()) continue;
		if (isInside(from, sandbox)) preserveExceptSandbox(from, to, sandbox);
		else renameSync(from, to);
	}
}

/**
 * Where a tree waits for bulk deletion: next to the install folder, so it outlives the
 * package removal. 2026-11-19: the installer lets people install to D:DreamFlutter, whose
 * parent is a drive root, which safePath refuses — every removal failed and the uninstall
 * left the data behind. Then the tree waits inside the install folder, which Velopack
 * deletes anyway; a tree of its own whose parent is a drive root is not moved at all.
 */
export function quarantineParent(path: string, installRoot: string): string | undefined {
	const inside = isInside(installRoot, path);
	const parent = inside ? dirname(installRoot) : dirname(path);
	if (parent !== parse(parent).root) return parent;
	return inside ? installRoot : undefined;
}

// Velopack runs the main executable synchronously. Moving a large tree to an adjacent
// directory is cheap, so actual bulk deletion can run after Velopack removes the app.
export function quarantine(path: string, tree: boolean, installRoot: string): { path: string; directory: string } | undefined {
	safePath(path);
	if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
	const parent = quarantineParent(path, installRoot);
	if (!parent) { rmSync(path, { recursive: tree, force: true }); return undefined; }
	safePath(parent);
	const directory = mkdtempSync(join(parent, ".dreamflutter-remove-"));
	try {
		const destination = join(directory, tree ? "tree" : "file");
		renameSync(path, destination);
		return { path: destination, directory };
	} catch (error) {
		rmdirSync(directory);
		throw error;
	}
}

