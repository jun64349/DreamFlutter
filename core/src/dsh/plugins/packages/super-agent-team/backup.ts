import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";

const databaseName = "team.db";
const fileDirectories = ["sources", "artifacts", "workspaces"];

function ordinary(path: string, expected?: "directory" | "file"): "directory" | "file" | undefined {
	const st = lstatSync(path, { throwIfNoEntry: false });
	if (!st) return;
	const kind = st.isDirectory() ? "directory" : st.isFile() ? "file" : undefined;
	if (!kind || (expected && expected !== kind) || relative(path, realpathSync.native(path)) !== "") {
		throw new Error("团队备份发现被重定向或格式不正确的文件。");
	}
	return kind;
}

function collectFiles(directory: string, output: string[], signal?: AbortSignal): void {
	for (const name of readdirSync(directory)) {
		signal?.throwIfAborted();
		if (name.startsWith(".part-")) continue;
		const path = join(directory, name);
		const kind = ordinary(path);
		if (!kind) throw new Error("备份时团队资料文件已移动。");
		if (kind === "directory") collectFiles(path, output, signal);
		else output.push(path);
	}
}

/** Team operations publish immutable files and commit SQLite state on this Core's thread. */
export async function snapshotTeamFiles(from: string, to: string, signal?: AbortSignal): Promise<void> {
	if (!ordinary(from, "directory")) return;
	await mkdir(to, { recursive: true });
	signal?.throwIfAborted();
	// Capture the SQLite state and file membership in one turn of the event loop.
	const database = join(from, databaseName);
	if (ordinary(database, "file")) {
		for (const suffix of ["-wal", "-shm", "-journal"]) ordinary(database + suffix, "file");
		const live = new DatabaseSync(database, { readOnly: true });
		try { live.exec(`VACUUM INTO '${join(to, databaseName).replaceAll("'", "''")}'`); }
		finally { live.close(); }
	}
	const files: string[] = [];
	for (const name of fileDirectories) {
		const directory = join(from, name);
		if (ordinary(directory, "directory")) collectFiles(directory, files, signal);
	}
	const folders = new Set<string>();
	for (const file of files) {
		signal?.throwIfAborted();
		const destination = join(to, relative(from, file));
		const folder = dirname(destination);
		if (!folders.has(folder)) {
			await mkdir(folder, { recursive: true });
			folders.add(folder);
		}
		if (!ordinary(file, "file")) throw new Error("备份时团队资料文件已移动。");
		await copyFile(file, destination);
	}
}
