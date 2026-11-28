import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import WebSocket from "ws";
import { pidAlive, type CoreInfo } from "../instance.ts";
import { safePath } from "./path-safety.ts";

const exec = promisify(execFile);
const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const ps = join(system32, "WindowsPowerShell/v1.0/powershell.exe");
const samePath = (a: string, b: string) => isAbsolute(a) && resolve(a).toLowerCase() === resolve(b).toLowerCase();
const validPid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 0xFFFFFFFF;

type ProcessIdentity = { pid: number; created: number };
type ShutdownInfo = Pick<CoreInfo, "pid" | "port" | "token"> & { startedAt?: number };
type ExitMethod = "core.shutdown" | "uninstall.prepareExit";
type StopFailure = "core_process_query_failed" | "core_identity_unverified" | "core_exit_not_acknowledged" | "core_still_running";

export class UninstallCoreError extends Error {
	readonly reason: StopFailure;
	constructor(reason: StopFailure) {
		super(reason);
		this.reason = reason;
	}
}

function readRecord(path: string): string | undefined {
	safePath(path);
	try { return readFileSync(path, "utf8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function readInfo(raw: string | undefined): ShutdownInfo | undefined {
	if (raw === undefined) return;
	try {
		const info = JSON.parse(raw) as ShutdownInfo | null;
		if (!info || !validPid(info.pid) || !Number.isInteger(info.port) || info.port < 1 || info.port > 65535 ||
			typeof info.token !== "string" || !/^[a-f0-9]{64}$/i.test(info.token)) return;
		return info;
	} catch { return undefined; }
}

async function installedCores(dataDir: string, recordedPid: number | undefined): Promise<ProcessIdentity[]> {
	const current = join(dirname(dataDir), "current");
	// Use Windows' executable path and creation time rather than treating a reused
	// PID or a still-visible terminated process handle as an active background core.
	// The hook, coordinator and runtime workers also use the bundled node.exe.
	const script = [
		"$ErrorActionPreference = 'Stop'",
		"$entry = [Regex]::Escape($env:DF_UNINSTALL_CORE_ENTRY)",
		"$entryArgument = '(?:^|\\s)(?:\"' + $entry + '\"|' + $entry + ')(?=\\s|$)'",
		"foreach ($candidate in @(Get-CimInstance -ClassName Win32_Process -Filter \"Name = 'node.exe'\")) {",
		"  if (!$candidate.ExecutablePath -and $candidate.ProcessId -eq $env:DF_UNINSTALL_CORE_PID) { throw 'unreadable_image' }",
		"  if ($candidate.ExecutablePath -ne $env:DF_UNINSTALL_CORE_IMAGE) { continue }",
		"  if (!$candidate.CommandLine) { throw 'unreadable_arguments' }",
		"  if ($candidate.CommandLine -notmatch $entryArgument) { continue }",
		"  $created = ([DateTimeOffset] $candidate.CreationDate).ToUnixTimeMilliseconds()",
		"  [Console]::WriteLine($candidate.ProcessId.ToString() + ' ' + $created.ToString())",
		"}",
	].join("\n");
	try {
		const { stdout } = await exec(ps, ["-NoProfile", "-NonInteractive", "-Command", script], {
			timeout: 3500, windowsHide: true,
			env: {
				...process.env,
				DF_UNINSTALL_CORE_IMAGE: join(current, "runtime", "node.exe"),
				DF_UNINSTALL_CORE_ENTRY: join(current, "core", "src", "main.ts"),
				DF_UNINSTALL_CORE_PID: recordedPid?.toString(),
			},
		});
		return stdout.trim().split(/\r?\n/).filter(Boolean).map(line => {
			const [pid, created] = line.trim().split(" ").map(Number);
			if (!validPid(pid) || !Number.isSafeInteger(created) || created! <= 0) throw new Error("unreadable_process");
			return { pid, created: created! };
		});
	} catch {
		throw new UninstallCoreError("core_process_query_failed");
	}
}

async function ownsLoopbackPort(info: ShutdownInfo): Promise<boolean> {
	const { stdout } = await exec(join(system32, "netstat.exe"), ["-ano", "-p", "TCP"], { timeout: 2500, windowsHide: true });
	return stdout.split(/\r?\n/).some(line => {
		const [protocol, local, remote, state, owner] = line.trim().split(/\s+/);
		return protocol === "TCP" && local === "127.0.0.1:" + info.port && remote === "0.0.0.0:0" && !!state && Number(owner) === info.pid;
	});
}

async function requestExit(info: ShutdownInfo, dataDir: string, method: ExitMethod): Promise<void> {
	if (!await ownsLoopbackPort(info).catch(() => false)) throw new UninstallCoreError("core_identity_unverified");
	const socket = new WebSocket("ws://127.0.0.1:" + info.port, {
		headers: { Authorization: "Bearer " + info.token }, handshakeTimeout: 1500, maxPayload: 4 * 1024 * 1024,
	});
	let verified = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			const fail = () => reject(new UninstallCoreError(verified ? "core_exit_not_acknowledged" : "core_identity_unverified"));
			const send = (id: number, name: string) => socket.send(JSON.stringify({ id, method: name, params: {} }), error => {
				if (error) fail();
			});
			timer = setTimeout(fail, 3000);
			socket.on("error", fail);
			socket.once("close", fail);
			socket.once("open", () => send(1, "core.hello"));
			socket.on("message", data => {
				try {
					const reply = JSON.parse(data.toString());
					if (reply.id === 1 && !verified) {
						const hello = reply.result;
						if (hello?.pid !== info.pid || typeof hello.dataDir !== "string" || !samePath(hello.dataDir, dataDir)) return fail();
						verified = true;
						send(2, method);
					} else if (reply.id === 2 && verified) {
						if (reply.result?.ok === true) resolve();
						else fail();
					}
				} catch { fail(); }
			});
		});
	} finally {
		clearTimeout(timer);
		socket.terminate();
	}
}

export async function stopCore(dataDir: string, method: ExitMethod | "verify" = "core.shutdown"): Promise<void> {
	const rawLock = readRecord(join(dataDir, "core.lock"));
	const rawInfo = readRecord(join(dataDir, "core.json"));
	const lockPid = Number(rawLock?.trim());
	const info = readInfo(rawInfo);
	const verify = () => installedCores(dataDir, validPid(lockPid) ? lockPid : info?.pid);
	const running = await verify();
	if (!running.length) return;
	if (method === "verify") throw new UninstallCoreError("core_still_running");
	const core = running[0]!;
	if (running.length !== 1 || !info || info.pid !== core.pid ||
		(info.startedAt !== undefined && (!Number.isSafeInteger(info.startedAt) || core.created > info.startedAt))) {
		throw new UninstallCoreError("core_identity_unverified");
	}
	try { await requestExit(info, dataDir, method); }
	catch (error) {
		// Velopack or normal shutdown can win the race while we verify the endpoint.
		if (!(await verify()).length) return;
		throw error;
	}
	const deadline = performance.now() + 8000;
	while (pidAlive(core.pid) && performance.now() < deadline) await delay(100);
	// A removed lock alone does not prove the process has finished closing data.
	if ((await verify()).length) throw new UninstallCoreError("core_still_running");
}
