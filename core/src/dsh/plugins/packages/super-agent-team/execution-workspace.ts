import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

export const teamInputDirectory = "inputs";
export const teamArtifactBytes = 512 * 1024;
const maxPageCharacters = 12_000;

const invalidPart = /[<>:"|?*\x00-\x1f]|[ .]$|^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[0-9¹²³])(?:\.|$)/i;

function pathParts(path: string): string[] {
	const parts = path.split(/[\\/]/);
	if (parts.length > 16 || parts.some(part => !part || part === "." || part === ".." || part.length > 160 || invalidPart.test(part))) {
		throw new Error("请输入任务资料目录内的普通相对路径。");
	}
	return parts;
}

export function artifactName(name: string): string {
	if (pathParts(name).length !== 1) throw new Error("成果名称只能是一层文件名。");
	return name;
}

async function checkedTarget(workspace: string, path: string): Promise<string> {
	if (!isAbsolute(workspace)) throw new Error("任务工作区没有准备好。");
	const parts = path === "." ? [] : pathParts(path);
	const root = resolve(workspace);
	if (relative(root, await realpath(root)) !== "") throw new Error("任务工作区指向了其他位置。");
	const expected = join(root, teamInputDirectory, ...parts);
	const actual = await realpath(expected);
	if (relative(expected, actual) !== "") throw new Error("任务资料路径指向了其他位置。");
	return actual;
}

function safeLocalError(error: unknown): never {
	const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
	if (code === "ENOENT" || code === "ENOTDIR") throw new Error("任务资料路径不存在。");
	if (code) throw new Error("无法读取所选任务资料。");
	throw error;
}

export async function listInputs(workspace: string, path: string, signal: AbortSignal) {
	try {
		signal.throwIfAborted();
		const dir = await checkedTarget(workspace, path);
		if (!(await lstat(dir)).isDirectory()) throw new Error("请选择任务资料目录。");
		const entries = [];
		for await (const entry of await opendir(dir)) {
			signal.throwIfAborted();
			if (!invalidPart.test(entry.name) && (entry.isDirectory() || entry.isFile())) {
				if (entries.length === 100) return { entries, truncated: true };
				entries.push({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" });
			}
		}
		return { entries, truncated: false };
	} catch (error) {
		signal.throwIfAborted();
		safeLocalError(error);
	}
}

export async function readInput(workspace: string, path: string, signal: AbortSignal) {
	try {
		signal.throwIfAborted();
		const target = await checkedTarget(workspace, path);
		const before = await lstat(target);
		if (!before.isFile() || before.nlink !== 1 || before.size > teamArtifactBytes) {
			throw new Error("请选择不超过 512 KiB 的任务资料文件。");
		}
		const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		try {
			const current = await handle.stat();
			if (!current.isFile() || current.nlink !== 1 || current.ino !== before.ino || current.dev !== before.dev
				|| current.size > teamArtifactBytes || relative(target, await realpath(target)) !== "") {
				throw new Error("任务资料发生了变化，请重新选择。");
			}
			const buffer = Buffer.alloc(current.size);
			let offset = 0;
			while (offset < buffer.length) {
				signal.throwIfAborted();
				const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
				if (!bytesRead) break;
				offset += bytesRead;
			}
			signal.throwIfAborted();
			const bytes = buffer.subarray(0, offset);
			if (bytes.includes(0)) throw new Error("只支持 UTF-8 文本资料。");
			const relativePath = relative(join(resolve(workspace), teamInputDirectory), target).replaceAll("\\", "/");
			try { return { path: relativePath, bytes: offset, content: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; }
			catch { throw new Error("只支持 UTF-8 文本资料。"); }
		} finally { await handle.close(); }
	} catch (error) {
		signal.throwIfAborted();
		safeLocalError(error);
	}
}

export async function readInputPage(workspace: string, path: string, offset: number, signal: AbortSignal) {
	const { content, bytes, path: readPath } = await readInput(workspace, path, signal);
	const isTrailingSurrogate = (index: number) => content.charCodeAt(index) >= 0xDC00 && content.charCodeAt(index) <= 0xDFFF;
	if (isTrailingSurrogate(offset)) throw new Error("读取位置落在字符中间，请用上次返回的 nextOffset。");
	let end = offset + maxPageCharacters;
	if (isTrailingSurrogate(end)) end--;
	return { path: readPath, bytes, content: content.slice(offset, end), nextOffset: end < content.length ? end : null };
}

export async function checkInput(workspace: string, path: string, format: "text" | "json", contains: string | undefined, signal: AbortSignal) {
	const { content, bytes, path: readPath } = await readInput(workspace, path, signal);
	const matches = contains === undefined ? {} : { contains: content.includes(contains) };
	if (format === "text") return { path: readPath, valid: true, bytes, ...matches };
	try {
		const value: unknown = JSON.parse(content);
		const keys = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).slice(0, 100) : [];
		return { path: readPath, valid: true, bytes, keys, ...matches };
	} catch { return { path: readPath, valid: false, bytes, ...matches }; }
}
