import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { RpcError } from "../../../../core.ts";
import type { TeamArtifact } from "./store-types.ts";

const MAX_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const KEY = /^[0-9a-f]{64}$/;
export const fingerprint = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
export type TeamSource = {
	id: string;
	name: string;
	digest: string;
	bytes: number;
	createdAt: number;
	kind?: "text" | "image";
	mimeType?: string;
};
type SourceRecord = TeamSource & { content?: string };

function checkId(value: string): string {
	if (!KEY.test(value)) throw new RpcError("bad_request", "资料编号无效。");
	return value;
}

export function fileName(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length > 100 ||
		!value.trim() ||
		value !== basename(value) ||
		/[<>:"/\\|?*\x00-\x1f]/.test(value) ||
		/[. ]$/.test(value) ||
		/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(value) ||
		value === "." ||
		value === ".."
	) {
		throw new RpcError("bad_request", "请使用单个有效的文件名。");
	}
	return value;
}

export function fileText(value: unknown): string {
	if (typeof value !== "string" || Buffer.byteLength(value) > MAX_BYTES || value.includes("\0")) {
		throw new RpcError("bad_request", "需要 512 KiB 以内的 UTF-8 文本。");
	}
	return value;
}

function ensureDirectory(path: string): void {
	mkdirSync(path, { recursive: true });
	if (lstatSync(path).isSymbolicLink() || realpathSync.native(path).toLowerCase() !== resolve(path).toLowerCase()) {
		throw new RpcError("unavailable", "团队资料目录已重定向。");
	}
}

function readPrivateBuffer(path: string, limit: number): Buffer {
	if (!existsSync(path)) throw new RpcError("not_found", "找不到这份资料。");
	const st = lstatSync(path);
	if (
		!st.isFile() ||
		st.isSymbolicLink() ||
		st.size > limit ||
		realpathSync.native(path).toLowerCase() !== resolve(path).toLowerCase()
	) {
		throw new RpcError("unavailable", "资料文件不可读取。");
	}
	return readFileSync(path);
}

function readPrivate(path: string, limit: number): string {
	return readPrivateBuffer(path, limit).toString("utf8");
}

// Publish an immutable version only after its complete contents have been flushed.
function publish(path: string, content: string | Buffer): void {
	ensureDirectory(dirname(path));
	const tmp = join(dirname(path), ".part-" + randomUUID());
	try {
		writeFileSync(tmp, content, { flag: "wx", flush: true });
		linkSync(tmp, path);
	} finally {
		rmSync(tmp, { force: true });
	}
}

function decodeImageBase64(data: unknown, mimeType: unknown): { bytes: Buffer; mimeType: string } {
	if (typeof mimeType !== "string" || !IMAGE_MIME_TYPES.has(mimeType)) {
		throw new RpcError("bad_request", "仅支持 PNG、JPEG、GIF 或 WebP 图片。");
	}
	if (typeof data !== "string" || !data.length || data.includes("\0")) {
		throw new RpcError("bad_request", "需要 8 MiB 以内的有效图片数据。");
	}
	const clean = data.replace(/\s+/g, "");
	if (!clean || clean.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
		throw new RpcError("bad_request", "图片编码格式不正确。");
	}
	const bytes = Buffer.from(clean, "base64");
	if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) {
		throw new RpcError("bad_request", "需要 8 MiB 以内的图片附件。");
	}
	return { bytes, mimeType };
}

export class TeamFiles {
	readonly root: string;
	private readonly sources = new Map<string, TeamSource>();
	constructor(root: string) {
		this.root = root;
		const dir = join(root, "sources");
		ensureDirectory(dir);
		for (const name of readdirSync(dir)) {
			if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
			const { content: _content, ...meta } = this.source(name.slice(0, -5));
			this.sources.set(meta.id, meta);
		}
	}

	list(): TeamSource[] {
		return [...this.sources.values()];
	}
	has(id: string): boolean {
		return this.sources.has(id);
	}
	add(commandId: string, name: string, content: string): TeamSource {
		const id = fingerprint("source:" + commandId);
		const digest = fingerprint(content);
		const existing = this.sources.get(id);
		if (existing) {
			if (existing.digest !== digest || existing.name !== name || existing.kind === "image")
				throw new RpcError("conflict", "同一个请求编号已经用于另一份资料。");
			return existing;
		}
		const source: TeamSource = { id, name, digest, bytes: Buffer.byteLength(content), createdAt: Date.now() };
		publish(join(this.root, "sources", id + ".json"), JSON.stringify({ ...source, content }));
		this.sources.set(id, source);
		return source;
	}
	addImage(commandId: string, name: string, base64Data: string, mimeType: string): TeamSource {
		const { bytes, mimeType: safeMime } = decodeImageBase64(base64Data, mimeType);
		const id = fingerprint("source:" + commandId);
		const digest = createHash("sha256").update(bytes).digest("hex");
		const existing = this.sources.get(id);
		if (existing) {
			if (existing.digest !== digest || existing.name !== name || existing.kind !== "image" || existing.mimeType !== safeMime)
				throw new RpcError("conflict", "同一个请求编号已经用于另一份资料。");
			return existing;
		}
		const source: TeamSource = {
			id,
			name,
			digest,
			bytes: bytes.length,
			createdAt: Date.now(),
			kind: "image",
			mimeType: safeMime,
		};
		publish(join(this.root, "sources", id + ".bin"), bytes);
		publish(join(this.root, "sources", id + ".json"), JSON.stringify(source));
		this.sources.set(id, source);
		return source;
	}
	source(id: string): SourceRecord & { content: string } {
		const safeId = checkId(id);
		const record = JSON.parse(
			readPrivate(join(this.root, "sources", safeId + ".json"), MAX_BYTES * 6 + 1_024),
		) as SourceRecord;
		if (record.id !== safeId) throw new RpcError("unavailable", "原始资料校验失败。");
		if (record.kind === "image") {
			if (!record.mimeType || !IMAGE_MIME_TYPES.has(record.mimeType)) {
				throw new RpcError("unavailable", "图片资料格式无效。");
			}
			const bytes = readPrivateBuffer(join(this.root, "sources", safeId + ".bin"), MAX_IMAGE_BYTES);
			if (createHash("sha256").update(bytes).digest("hex") !== record.digest) {
				throw new RpcError("unavailable", "原始资料校验失败。");
			}
			return { ...record, content: bytes.toString("base64") };
		}
		if (typeof record.content !== "string" || fingerprint(record.content) !== record.digest)
			throw new RpcError("unavailable", "原始资料校验失败。");
		return record as SourceRecord & { content: string };
	}
	readArtifact(artifact: Pick<TeamArtifact, "id" | "digest">): string {
		const content = readPrivate(join(this.root, "artifacts", checkId(artifact.id)), MAX_BYTES);
		if (fingerprint(content) !== artifact.digest) throw new RpcError("conflict", "成果内容与登记版本不一致。");
		return content;
	}
	hasArtifact(id: string): boolean {
		return existsSync(join(this.root, "artifacts", checkId(id)));
	}
	writeArtifact(id: string, content: string): void {
		publish(join(this.root, "artifacts", checkId(id)), fileText(content));
	}

	prepare(
		attemptId: string,
		inputs: { id: string; name: string; content: string }[],
	): { workspace: string; files: { id: string; path: string }[] } {
		const workspace = join(this.root, "workspaces", checkId(attemptId));
		const dir = join(workspace, "inputs");
		ensureDirectory(dir);
		const files = inputs.map(({ id, name, content }, index) => {
			const path = String(index + 1).padStart(2, "0") + "-" + fileName(name);
			publish(join(dir, path), content);
			return { id, path };
		});
		return { workspace, files };
	}
}
