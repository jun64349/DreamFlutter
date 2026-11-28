import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, parse, resolve } from "node:path";

export function localPath(path: string): string {
	if (!isAbsolute(path) || path.startsWith("\\\\") || process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(path)) throw new Error("unsafe_path");
	const full = resolve(path);
	if (full === parse(full).root) throw new Error("unsafe_path");
	return full;
}

export function safePath(path: string): void {
	const full = localPath(path);
	let part = full;
	while (part !== dirname(part)) {
		const stat = lstatSync(part, { throwIfNoEntry: false });
		if (stat && (stat.isSymbolicLink() || resolve(realpathSync(part)).toLowerCase() !== part.toLowerCase())) throw new Error("linked_path");
		part = dirname(part);
	}
}
