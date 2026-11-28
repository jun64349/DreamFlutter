import { existsSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { RpcError, type Client, type Core } from "../core.ts";
import { APP_ROOT, legacyAgentDir, legacyDataDir } from "../paths.ts";
import { installation } from "../update/installation.ts";
import { keepMarker, planUninstall, systemProtectedPaths } from "./plan.ts";
import { freshInstallation, preservedData, stagePreservedData } from "./recovery.ts";

export type UninstallLauncher = (root: string, windowPid: number, corePid: number, prepare: () => void) => void | Promise<void>;

// Acquire the same install lock as Windows Settings before changing the keep-data choice.
// The external helper holds handles to these exact processes and survives removal of the package.
export const launchUninstall: UninstallLauncher = async (root, windowPid, corePid, prepare) => {
	const options = { cwd: tmpdir(), windowsHide: true };
	const locate = join(root, "current", "app", "dreamflutter_uninstall.exe");
	const { stdout } = await promisify(execFile)(locate, ["--locate"], { ...options, timeout: 10_000, maxBuffer: 8192 });
	const helper = stdout.trim();
	if (!isAbsolute(helper)) throw new Error("Uninstall helper is unavailable");
	const child = spawn(helper, ["--app", root, String(windowPid), String(corePid)], {
		...options, detached: true, stdio: ["pipe", "pipe", "ignore"],
	});
	await new Promise<void>((done, reject) => {
		let ready = "";
		let settled = false;
		const timer = setTimeout(() => fail(new Error("Uninstall helper did not become ready")), 12_000);
		function fail(error: Error) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			child.stdin.destroy();
			child.stdout.destroy();
			reject(error);
		}
		child.once("error", fail);
		child.stdin.on("error", fail);
		child.stdout.on("error", fail);
		child.once("exit", code => fail(code === 170
			? new RpcError("busy", "这个安装正在卸载中")
			: new Error("Uninstall helper closed early")));
		child.stdout.setEncoding("utf8").on("data", (part: string) => {
			ready += part;
			if (!ready.includes("\n") && ready.length < 32) return;
			child.stdout.removeAllListeners("data");
			if (ready.trim() !== "ready") return fail(new Error("Unexpected uninstall helper response"));
			try { prepare(); } catch (error) { return fail(error as Error); }
			child.stdin.end("1", () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				child.stdout.destroy();
				child.unref();
				done();
			});
		});
	});
};

export function registerUninstall(core: Core, appRoot = APP_ROOT, options: { launcher?: UninstallLauncher; platform?: string } = {}): void {
	const root = () => {
		const installed = installation(appRoot);
		return installed && resolve(core.paths.dataDir).toLowerCase() === join(installed.root, "data").toLowerCase()
			? installed.root : undefined;
	};
	const requireWindow = (client?: Client) => {
		if (!client || !core.clients.has(client)) throw new RpcError("forbidden", "请通过已连接的窗口操作卸载数据。");
	};
	let restoring = false;
	let uninstalling = false;
	const busy = () => uninstalling || restoring || core.maintenance || core.busySlots().length ||
		core.db.get("SELECT 1 FROM jobs WHERE status='running' LIMIT 1") ||
		core.db.get("SELECT 1 FROM selfwork_runs WHERE state IN ('planning','testing','running') LIMIT 1") ||
		core.db.get("SELECT 1 FROM goals WHERE status='running' LIMIT 1") ||
		core.db.get("SELECT 1 FROM schedule_runs WHERE status='running' LIMIT 1");
	const stop = () => {
		core.maintenance = "正在准备卸载";
		setTimeout(() => core.broadcast({ event: "updates.closeWindow" }), 100);
		setTimeout(() => void core.shutdown(), 300);
	};
	core.register("uninstall.prepareExit", (_params, client) => {
		requireWindow(client);
		if (!root() || (options.platform ?? process.platform) !== "win32") throw new RpcError("unavailable", "当前后台不属于 Windows 安装版");
		if (busy()) throw new RpcError("busy", "后台还有工作正在运行，请稍后卸载");
		stop();
		return { ok: true };
	});
	core.register("uninstall.start", async (params, client) => {
		requireWindow(client);
		const installed = root();
		if ((options.platform ?? process.platform) !== "win32" || !installed) throw new RpcError("unavailable", "当前不是支持卸载的 Windows 安装版");
		if (typeof params.keepData !== "boolean" || typeof params.windowPid !== "number" ||
			!Number.isSafeInteger(params.windowPid) || params.windowPid <= 0) throw new RpcError("bad_request", "请提供保留数据选项和窗口进程号");
		if (busy())
			throw new RpcError("busy", "后台还有工作正在运行，请稍后卸载");
		const marker = join(installed, "data", keepMarker);
		let previous: Buffer | undefined;
		let changed = false;
		uninstalling = true;
		try {
			await (options.launcher ?? launchUninstall)(installed, params.windowPid, process.pid, () => {
				const entry = lstatSync(marker, { throwIfNoEntry: false });
				if (entry && !entry.isFile()) throw new RpcError("bad_config", "保留数据标记不是普通文件");
				previous = entry ? readFileSync(marker) : undefined;
				if (params.keepData) writeFileSync(marker, "1\n", "utf8");
				else if (previous !== undefined) unlinkSync(marker);
				changed = true;
			});
		} catch (error) {
			uninstalling = false;
			if (changed && previous !== undefined) writeFileSync(marker, previous);
			else if (changed && existsSync(marker)) unlinkSync(marker);
			if (error instanceof RpcError) throw error;
			throw new RpcError("unavailable", "无法准备卸载启动器");
		}
		stop();
		return { started: true };
	});
	core.register("uninstall.preview", (_params, client) => {
		requireWindow(client);
		const installed = root();
		if (process.platform !== "win32" || !installed) {
			throw new RpcError("unavailable", "当前后台不属于支持卸载预演的 Windows 安装。");
		}
		try { return planUninstall(installed, { dataDir: legacyDataDir(), agentDir: legacyAgentDir() }, systemProtectedPaths()); }
		catch { throw new RpcError("bad_config", "无法确认卸载的数据位置，请检查本安装的数据配置。"); }
	});
	core.register("uninstall.preservedData", (_params, client) => {
		requireWindow(client);
		const installed = root();
		if (!installed || restoring || !freshInstallation(core)) return { candidates: [] };
		try { return { candidates: preservedData(installed) }; }
		catch { throw new RpcError("unavailable", "暂时无法读取保留数据。"); }
	});
	core.register("uninstall.restorePreservedData", async (params, client) => {
		requireWindow(client);
		const installed = root();
		if (!installed) throw new RpcError("unavailable", "当前后台不属于支持恢复的安装。");
		if (typeof params.path !== "string" || !params.path) throw new RpcError("bad_request", "请选择要恢复的保留数据。");
		if (restoring || core.maintenance || core.busySlots().length) throw new RpcError("busy", "后台还有工作正在运行，请稍后恢复。");
		restoring = true;
		core.maintenance = "正在准备恢复保留数据";
		const previousGuard = core.beforeRpc;
		const guard = (method: string) => {
			previousGuard?.(method);
			if (method !== "uninstall.preservedData" && method !== "uninstall.restorePreservedData") {
				throw new RpcError("busy", "正在准备恢复保留数据，请等后台重启。");
			}
		};
		core.beforeRpc = guard;
		try {
			await stagePreservedData(core, installed, params.path);
			setTimeout(() => void core.shutdown(), 300);
			return { restarting: true };
		} catch (error) {
			restoring = false;
			if (core.beforeRpc === guard) core.beforeRpc = previousGuard;
			core.maintenance = undefined;
			throw error;
		}
	});
}

