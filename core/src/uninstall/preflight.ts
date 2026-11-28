import { runWindowsUninstall } from "./hook.ts";

const [root, phase, extra] = process.argv.slice(2);
process.exitCode = !root || extra !== undefined || (phase !== undefined && phase !== "--stop")
	? 2
	: await runWindowsUninstall(phase === "--stop" ? "stop" : "preflight", root).catch(() => 1);
