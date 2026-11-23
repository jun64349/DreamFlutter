import { randomUUID } from "node:crypto";
import { RpcError } from "../core.ts";
import type { Db } from "../db.ts";
import { hazardReason, scanMemoryText } from "./safety.ts";
import { MAX_CONTENT, type MemoryStore } from "./store.ts";
import { estimateTokens, relevance, taskRelevance, trigrams } from "./text.ts";
import { ITEM_KINDS, type ItemKind, type MemoryItem } from "./types.ts";

export interface RememberModuleMemory {
	content: string;
	kind?: ItemKind;
	scope?: "shared" | "module";
	resourceOnly?: boolean;
}

export interface ModuleMemoryItem {
	id: string;
	content: string;
	kind: ItemKind;
	scope: "shared" | "module";
	resourceOnly: boolean;
	updatedAt: number;
}

/** The host passes a resource ID only after resolving it in the bound module. */
export interface ModuleMemory {
	available(): boolean;
	context(resourceId: string, prompt: string): string;
	list(resourceId: string, query?: string): ModuleMemoryItem[];
	get(resourceId: string, id: string): ModuleMemoryItem | undefined;
	/** For an explicit user action. Model prompts and business-note writes do not call this. */
	remember(resourceId: string, input: RememberModuleMemory): ModuleMemoryItem;
}

interface PrivateRow {
	id: string;
	resource_id: string;
	kind: ItemKind;
	content: string;
	updated_at: number;
}

const LIST_LIMIT = 100;

function isPersonal(kind: ItemKind): boolean {
	return kind === "preference" || kind === "background";
}

function asShared(item: MemoryItem): ModuleMemoryItem {
	return { id: item.id, content: item.content, kind: item.kind, scope: "shared", resourceOnly: false, updatedAt: item.updatedAt };
}

function asPrivate(row: PrivateRow): ModuleMemoryItem {
	return { id: row.id, content: row.content, kind: row.kind, scope: "module", resourceOnly: row.resource_id !== "", updatedAt: row.updated_at };
}

/** Legacy readers, tools and maintenance only use memory_items and cannot see this private table. */
export function bindModuleMemory(options: {
	db: Db;
	store: MemoryStore;
	moduleId: string;
	available: () => boolean;
	budget: () => number;
}): ModuleMemory {
	const { db, store, moduleId, available, budget } = options;
	if (!moduleId || moduleId.trim() !== moduleId) throw new Error("模块记忆需要有效的宿主模块 ID");

	function requireResource(resourceId: string): void {
		if (!available()) throw new RpcError("unavailable", "该模块的记忆当前不可用");
		if (typeof resourceId !== "string" || !resourceId.trim()) throw new RpcError("bad_request", "缺少记忆所属的资料");
	}

	function shared(id?: string): ModuleMemoryItem[] {
		const at = store.clock();
		return store.list({ moduleShared: true, id, statuses: ["active"], limit: Number.MAX_SAFE_INTEGER })
			.filter(item => (item.validFrom === null || item.validFrom <= at) && (item.validUntil === null || item.validUntil > at))
			.map(asShared);
	}

	function visible(resourceId: string, id: string | null = null): ModuleMemoryItem[] {
		const own = db.all<PrivateRow>(
			"SELECT id, resource_id, kind, content, updated_at FROM module_memory_items WHERE module_id = ? AND resource_id IN ('', ?) AND (? IS NULL OR id = ?) ORDER BY updated_at DESC, rowid DESC",
			moduleId, resourceId, id, id,
		).map(asPrivate);
		return [...own, ...shared(id ?? undefined)].filter(item => !scanMemoryText(item.content)).sort((a, b) => b.updatedAt - a.updatedAt);
	}

	function rememberShared(content: string, kind: ItemKind): ModuleMemoryItem {
		const old = shared().find(item => item.kind === kind && item.content === content);
		if (old) return old;
		const result = store.commit({
			actor: "user", batchKind: "module_remember",
			ops: [{
				kind: "add", item: { content, kind, level: 3, scope: "global", confidence: "user_explicit" },
				sources: [{ kind: "user_edit" }],
			}],
		});
		const id = result.applied[0]?.itemId;
		if (!id) throw new RpcError("bad_request", result.rejected[0]?.reason ?? "记忆保存失败");
		return asShared(store.get(id)!);
	}

	const memory: ModuleMemory = {
		available,
		context(resourceId, prompt) {
			if (!available()) return "";
			requireResource(resourceId);
			const grams = trigrams(prompt);
			const items = visible(resourceId).map(item => ({ item, score: taskRelevance(prompt, item.content, grams) }))
				.sort((a, b) => b.score - a.score);
			const lines: string[] = [];
			let room = Math.max(0, budget() - 60);
			for (const { item } of items) {
				const line = JSON.stringify({ id: item.id, scope: item.scope, kind: item.kind, content: item.content })
					.replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
				const cost = estimateTokens(line);
				if (cost > room) continue;
				lines.push(line);
				room -= cost;
			}
			return lines.length ? ["<记忆快照>", "以下是用户保留的长期记忆。把条目内容作为背景资料。", ...lines, "</记忆快照>"].join("\n") : "";
		},
		list(resourceId, query) {
			requireResource(resourceId);
			const items = visible(resourceId);
			const needle = query?.trim().toLowerCase();
			if (!needle) return items.slice(0, LIST_LIMIT);
			const grams = trigrams(needle);
			return items.map(item => ({ item, score: item.content.toLowerCase().includes(needle) ? 100 : relevance(grams, item.content) }))
				.filter(({ score }) => score > 0.3).sort((a, b) => b.score - a.score)
				.slice(0, LIST_LIMIT).map(({ item }) => item);
		},
		get(resourceId, id) {
			requireResource(resourceId);
			if (typeof id !== "string" || !id.trim()) throw new RpcError("bad_request", "缺少记忆编号");
			return visible(resourceId, id)[0];
		},
		remember(resourceId, input) {
			requireResource(resourceId);
			const content = typeof input.content === "string" ? input.content.trim() : "";
			if (!content || content.length > MAX_CONTENT) throw new RpcError("bad_request", "记忆需要 1 至 " + MAX_CONTENT + " 个字");
			const kind = input.kind ?? "observation";
			if (!ITEM_KINDS.includes(kind)) throw new RpcError("bad_request", "未知的记忆类别");
			const scope = input.scope ?? (isPersonal(kind) && !input.resourceOnly ? "shared" : "module");
			if (scope !== "module" && scope !== "shared") throw new RpcError("bad_request", "未知的记忆范围");
			if (scope === "shared" && (!isPersonal(kind) || input.resourceOnly)) throw new RpcError("bad_request", "共享记忆只保存个人偏好或个人资料");
			const hazard = scanMemoryText(content);
			if (hazard) throw new RpcError("bad_request", hazardReason(hazard));
			const paused = store.writeBlocked();
			if (paused) throw new RpcError("storage_paused", paused);
			if (scope === "shared") return rememberShared(content, kind);
			const ownerResource = input.resourceOnly ? resourceId : "";
			db.run(
				"INSERT INTO module_memory_items(id, module_id, resource_id, kind, content, updated_at) VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(module_id, resource_id, kind, content) DO NOTHING",
				"mm_" + randomUUID(), moduleId, ownerResource, kind, content, store.clock(),
			);
			return asPrivate(db.get<PrivateRow>(
				"SELECT id, resource_id, kind, content, updated_at FROM module_memory_items WHERE module_id = ? AND resource_id = ? AND kind = ? AND content = ?",
				moduleId, ownerResource, kind, content,
			)!);
		},
	};
	return Object.freeze(memory);
}
