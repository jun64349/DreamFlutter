import { createHash } from "node:crypto";
import { lstat, open, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { RpcError } from "../../core.ts";
import { APP_ROOT, BETA_EDITION } from "../../paths.ts";
import { buildInfo } from "../../update/installation.ts";
import { limitedText, localSource, request, UpdateError } from "../../update/release.ts";
import { curatedFeedDirectory, type CuratedModulePolicy, type CuratedResource } from "./curated-policy.ts";

const REPOSITORY = "jun64349/DreamFlutter";
const NETWORK_TIMEOUT = 10_000;

export interface InstalledResource {
	version: string;
	content: string;
}

interface Offer {
	resource: CuratedResource;
	locations: string[];
}

function verifiedContent(body: Buffer, resource: CuratedResource): string {
	if (body.length !== resource.bytes || createHash("sha256").update(body).digest("hex") !== resource.sha256) {
		throw new RpcError("hash_mismatch", "模块文件校验不通过，请更换发行目录或重新下载。");
	}
	return body.toString("utf8");
}

function localDirectory(directory: string): boolean {
	if (!isAbsolute(directory) || directory.includes("\0") || directory.length > 32_000) return false;
	return process.platform !== "win32" ||
		(/^[A-Za-z]:[\\/]/.test(directory) && !directory.slice(2).includes(":"));
}

async function readLocal(path: string, resource: CuratedResource): Promise<string> {
	const entry = await lstat(path);
	if (!entry.isFile() || entry.size !== resource.bytes) {
		throw new RpcError("hash_mismatch", "模块文件校验不通过，请更换发行目录。");
	}
	const handle = await open(path, "r");
	try {
		// Read at most one byte beyond the approved length, including after a file replacement.
		const body = Buffer.alloc(resource.bytes + 1);
		let used = 0;
		while (used < body.length) {
			const { bytesRead } = await handle.read(body, used, body.length - used, used);
			if (!bytesRead) break;
			used += bytesRead;
		}
		return verifiedContent(body.subarray(0, used), resource);
	} finally { await handle.close(); }
}

export interface CuratedDistributionOptions { appRoot?: string; testSource?: string; }

export class CuratedDistribution {
	readonly id: string;
	private readonly policy: CuratedModulePolicy;
	readonly enabled: boolean;
	private readonly appRoot: string;
	private readonly testSource: string | undefined;
	private readonly buildVersion: string;
	private readonly offers = new Map<string, Offer>();
	private readonly controller = new AbortController();

	constructor(policy: CuratedModulePolicy, options: CuratedDistributionOptions = {}) {
		this.policy = policy;
		this.id = policy.moduleId;
		this.appRoot = options.appRoot ?? APP_ROOT;
		this.testSource = localSource(options.testSource);
		const build = buildInfo(this.appRoot);
		this.buildVersion = build.version;
		this.enabled = build.platform === "win32" && build.arch === "x64" && this.policy.releases.has(build.version);
	}

	available(): string | null {
		return this.enabled ? this.latest()?.resource.version ?? null : null;
	}

	read(installed?: InstalledResource): unknown {
		if (!this.enabled) throw new RpcError("unavailable", "这个发行版没有可用的模块资源。");
		const resource = this.policy.resources.find(item => item.version === installed?.version);
		if (!resource || !installed || typeof installed.content !== "string" || installed.content.length > resource.bytes) {
			throw new RpcError("unavailable", "需要重新安装这个模块的资源。");
		}
		return JSON.parse(verifiedContent(Buffer.from(installed.content, "utf8"), resource));
	}

	async sync(directory?: string): Promise<{ availableVersion: string | null }> {
		if (!this.enabled) throw new RpcError("unavailable", "当前版本没有可同步的模块。");
		if (directory !== undefined && (!localDirectory(directory) || !await this.directoryExists(directory))) {
			throw new RpcError("invalid_params", "请选择本机的模块发行目录。");
		}

		const next = new Map<string, Offer>();
		const add = (resource: CuratedResource, location: string) => {
			const offer = next.get(resource.version);
			if (offer) offer.locations.push(location);
			else next.set(resource.version, { resource, locations: [location] });
		};
		const roots = directory ? [directory] : [
			join(dirname(this.appRoot), curatedFeedDirectory),
			join(this.appRoot, curatedFeedDirectory),
		];
		for (const root of roots) {
			for (const resource of this.policy.resources) {
				const path = join(root, resource.file);
				const entry = await lstat(path).catch(() => undefined);
				if (entry?.isFile()) add(resource, path);
			}
		}
		if (directory && !next.size) throw new RpcError("not_found", "这个目录没有当前版本可用的模块文件。");

		const localNewest = [...this.policy.resources].reverse().find(resource => next.has(resource.version));
		let failed: unknown;
		if (!directory && !BETA_EDITION) {
			const releases = [...this.policy.releases.entries()].filter(([release, resource]) =>
				(!release.includes("-preview.") || release === this.buildVersion) &&
				(!localNewest || this.policy.resources.indexOf(resource) > this.policy.resources.indexOf(localNewest)));
			const outcomes = await Promise.allSettled(releases.map(async ([release, resource]) => {
				const url = await this.checkRelease(release, resource, this.networkSignal());
				return { url, resource };
			}));
			for (const outcome of outcomes) {
				if (outcome.status === "fulfilled") {
					if (outcome.value.url) add(outcome.value.resource, outcome.value.url);
				} else {
					failed = outcome.reason;
				}
			}
		}
		this.controller.signal.throwIfAborted();
		if (failed && !next.size) throw new RpcError("unavailable", "无法同步模块目录，请检查网络或选择本地发行目录后重试。");
		this.offers.clear();
		for (const [version, offer] of next) this.offers.set(version, offer);
		return { availableVersion: this.available() };
	}

	async download(installedVersion?: string): Promise<InstalledResource> {
		if (!this.enabled) throw new RpcError("unavailable", "这个发行版没有可用的模块资源。");
		const offer = this.latest();
		if (!offer) throw new RpcError("unavailable", "请先同步模块目录。");
		const installedIndex = this.policy.resources.findIndex(resource => resource.version === installedVersion);
		if (installedIndex > this.policy.resources.indexOf(offer.resource)) {
			throw new RpcError("conflict", "当前目录的资源版本较旧。");
		}
		let failure: unknown;
		for (const location of offer.locations) {
			try {
				let content: string;
				if (isAbsolute(location)) {
					content = await readLocal(location, offer.resource);
				} else {
					const response = await request(location, { testSource: this.testSource, signal: this.networkSignal() });
					const length = response.headers.get("content-length");
					if (length !== null && Number(length) !== offer.resource.bytes) {
						await response.body?.cancel();
						throw new RpcError("hash_mismatch", "模块文件大小不符，请重新下载。");
					}
					// GitHub serves these UTF-8 JSON files as assets. Checking the actual bytes avoids
					// newline and encoding changes, including a partial response after interruption.
					const reader = response.body?.getReader();
					if (!reader) throw new Error("missing module body");
					const chunks: Uint8Array[] = [];
					let bytes = 0;
					try {
						for (;;) {
							const chunk = await reader.read();
							if (chunk.done) break;
							bytes += chunk.value.length;
							if (bytes > offer.resource.bytes) throw new RpcError("hash_mismatch", "模块文件大小不符，请重新下载。");
							chunks.push(chunk.value);
						}
					} finally { await reader.cancel().catch(() => {}); }
					content = verifiedContent(Buffer.concat(chunks), offer.resource);
				}
				this.controller.signal.throwIfAborted();
				return { version: offer.resource.version, content };
			} catch (error) { failure = error; }
		}
		if (failure instanceof RpcError) throw failure;
		throw new RpcError("unavailable", "模块下载中断，请重试。");
	}

	stop(): void { this.controller.abort(); }

	private latest(): Offer | undefined {
		for (const resource of this.policy.resources.toReversed()) {
			const offer = this.offers.get(resource.version);
			if (offer) return offer;
		}
		return undefined;
	}

	private networkSignal(): AbortSignal {
		return AbortSignal.any([this.controller.signal, AbortSignal.timeout(NETWORK_TIMEOUT)]);
	}

	private async directoryExists(directory: string): Promise<boolean> {
		return (await stat(directory).catch(() => undefined))?.isDirectory() === true;
	}

	private async checkRelease(release: string, resource: CuratedResource, signal: AbortSignal): Promise<string | undefined> {
		const api = this.testSource ?? "https://api.github.com";
		const download = this.testSource ?? "https://github.com";
		const tag = `v${release}`;
		const url = `${download}/${REPOSITORY}/releases/download/${tag}/${resource.file}`;
		const options = { testSource: this.testSource, signal };
		let response: Response;
		try { response = await request(`${api}/repos/${REPOSITORY}/releases/tags/${tag}`, options); }
		catch (error) {
			if (error instanceof UpdateError && error.code === "no_release") return;
			throw error;
		}
		const info = JSON.parse(await limitedText(response));
		if (info?.draft === true || info?.tag_name !== tag || !Array.isArray(info.assets)) return;
		const assets = info.assets.filter((asset: { name?: string } | null) => asset?.name === resource.file);
		if (assets.length !== 1) return;
		const [asset] = assets;
		if (asset.size !== resource.bytes || asset.browser_download_url !== url ||
			(asset.digest != null && asset.digest !== `sha256:${resource.sha256}`)) return;
		return url;
	}
}
