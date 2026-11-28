import { dshVersion, testedDependencyVersion } from "../../catalog.ts";
import { readInput } from "./execution-workspace.ts";

const exactVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const note = "仅核对清单中声明的精确版本和本机固定依赖。范围声明需要单独确认。";

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function versionCheck(requirement: unknown, installed: string | undefined) {
	const declared = typeof requirement === "string" ? requirement.slice(0, 128) : null;
	const base = { declared, installed: installed ?? null };
	if (!declared) return { ...base, status: "undeclared" };
	if (!exactVersion.test(declared) || declared !== requirement) return { ...base, status: "range_unsupported" };
	if (!installed) return { ...base, status: "unknown_dependency" };
	return { ...base, status: declared === installed ? "match" : "mismatch" };
}

/** Read the assigned manifest as data and use the same pinned versions as the module loader. */
export async function checkPluginCompatibility(workspace: string, path: string, signal: AbortSignal) {
	const file = await readInput(workspace, path, signal);
	let manifest: Record<string, unknown> | undefined;
	try { manifest = object(JSON.parse(file.content)); } catch { /* Report malformed JSON below. */ }
	const peerDeclarations = manifest?.peerDependencies === undefined ? {} : object(manifest.peerDependencies);
	const base = { path: file.path, dshVersion, note };
	if (!manifest || !peerDeclarations) return { ...base, verdict: "invalid_manifest" };
	const engine = versionCheck(object(manifest.engines)?.dsh, dshVersion);
	const entries = Object.entries(peerDeclarations);
	const peers = entries.slice(0, 50).map(([name, requirement]) => ({
		name: name.slice(0, 128), ...versionCheck(requirement, testedDependencyVersion(name)),
	}));
	const checks = [engine, ...peers];
	const verdict = checks.some(check => check.status === "mismatch") ? "mismatch"
		: entries.length > peers.length || checks.some(check => check.status !== "match") ? "cannot_confirm"
		: "match";
	return { ...base, verdict, engine, peers, ...(entries.length > peers.length && { peersTruncated: true }) };
}
