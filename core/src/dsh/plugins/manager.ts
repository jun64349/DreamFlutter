import type { Fiber } from "@deepseek-ai/cordis";
import { requireStr, RpcError, type Core, type CoreModule } from "../../core.ts";
import type { Llm } from "../../modules/llm.ts";
import { writeSystemPlugins, type InstalledBundle, type SystemPluginSelection } from "../system-plugins.ts";
import { catalog, dshVersion, loadBundle, type CatalogBundle, type ModuleBundle } from "./catalog.ts";
import type { DesktopModule, ModuleHost } from "./desktop-module.ts";
import type { CuratedDistribution } from "./curated-distribution.ts";
import { curatedModuleId } from "./curated-policy.ts";
import { compareVersions } from "../../update/release.ts";
import { MemoryModule } from "../../modules/memory.ts";
import type { ModuleConversations } from "../capabilities/conversation/index.ts";
import type { ConversationModule, RuntimeSelection } from "../capabilities/conversation/contracts.ts";
import { defaultModuleConversation } from "../capabilities/conversation/default-module.ts";
import { dataInterfaces, describeProducts, ModuleLinks } from "../capabilities/module-contracts.ts";
import { builtinCatalog, type BuiltinModuleId } from "./catalog.ts";

type Action = "install" | "remove" | "enable" | "disable";

export class PluginManager implements CoreModule {
	private readonly core: Core;
	private readonly llm: Llm;
	private readonly curated: CuratedDistribution;
	private readonly conversations: ModuleConversations;
	private readonly active = new Map<CatalogBundle, Fiber>();
	private activeCuratedVersion: string | undefined;
	private selection: SystemPluginSelection;
	private pending = Promise.resolve();
	private running = false;
	private builtins: readonly BuiltinModuleId[] = [];
	private readonly stoppingBuiltins = new Set<BuiltinModuleId>();
	private changeBuiltinState?: (id: BuiltinModuleId, enabled: boolean) => void | Promise<void>;

	registerBuiltins(ids: readonly BuiltinModuleId[], change: (id: BuiltinModuleId, enabled: boolean) => void | Promise<void>): void {
		this.builtins = ids;
		this.changeBuiltinState = change;
		for (const { id } of builtinCatalog) this.core.builtinActive[id] = ids.includes(id) && this.selection.builtins?.[id] !== false;
	}

	constructor(core: Core, selection: SystemPluginSelection, llm: Llm, curated: CuratedDistribution, conversations: ModuleConversations) {
		this.core = core;
		this.selection = selection;
		this.llm = llm;
		this.curated = curated;
		this.conversations = conversations;
		const links = new ModuleLinks(id => this.requireActiveModule(id));
		core.register("modules.contracts", async () => { await this.pending; return describeProducts(this.list().plugins); });
		core.register("modules.links.preview", (params, client) => this.enqueue(() => links.preview(params, client)));
		core.register("modules.links.apply", (params, client) => this.enqueue(() => links.apply(params, client)));
		core.register("plugins.list", async () => { await this.pending; return this.list(); });
		core.register("plugins.install", p => this.change("install", requireStr(p.id, "id")));
		core.register("plugins.remove", p => this.change("remove", requireStr(p.id, "id")));
		core.register("plugins.enable", p => this.change("enable", requireStr(p.id, "id")));
		core.register("plugins.disable", p => this.change("disable", requireStr(p.id, "id")));
		core.register("plugins.sync", p => this.enqueue(async () => {
			if (!this.running) throw new RpcError("unavailable", "插件管理还未准备好。");
			if (this.core.maintenance) throw new RpcError("busy", this.core.maintenance);
			const status = await this.curated.sync(p.directory === undefined ? undefined : requireStr(p.directory, "directory"));
			this.core.broadcast({ event: "plugins.changed", id: curatedModuleId });
			return status;
		}));
		core.register("plugins.usage", async p => {
			await this.pending;
			const dashboard = core.cordis.get("dfUsageDashboard");
			if (!dashboard) throw new RpcError("unavailable", "用量仪表盘未启用。");
			const slot = p.slotId === undefined ? undefined : core.slot(requireStr(p.slotId, "slotId"));
			return dashboard.read(slot?.nativeSession);
		});
		core.register("plugins.shortcuts", async () => {
			await this.pending;
			return { bindings: core.cordis.get("dfWindowShortcuts") ?? [] };
		});
		core.register("modules.state", p => this.enqueue(() => this.requireActiveModule(p.id).snapshot()));
		core.register("modules.action", p => this.enqueue(() => this.requireActiveModule(p.id).action(p)));
		core.register("modules.settings", p => this.enqueue(() => this.requireActiveModule(p.id).settings(p)));
		core.register("modules.review", async p => {
			await this.pending;
			const module = this.requireActiveModule(p.id);
			if (!module.review) throw new RpcError("not_found", "这个模块没有专注回顾。");
			return module.review();
		});
		// Model requests stay outside the queue so disable, remove and cancel can interrupt them.
		core.register("modules.learn", async p => {
			await this.pending;
			const module = this.requireActiveModule(p.id);
			if (!module.learn) throw new RpcError("not_found", "这个模块没有资料学习功能。");
			return module.learn(p);
		});
		core.register("modules.research", async p => {
			await this.pending;
			const module = this.requireActiveModule(p.id);
			if (!module.research) throw new RpcError("not_found", "这个模块没有研究资料整理功能。");
			return module.research(p);
		});
		core.register("modules.extractResearchFile", async p => {
			await this.pending;
			const module = this.requireActiveModule(p.id);
			if (!module.extractFile) throw new RpcError("not_found", "这个模块没有研究资料导入功能。");
			return module.extractFile(p);
		});
	}

	async start(): Promise<void> {
		for (const { id } of builtinCatalog) if (this.core.builtinActive[id]) this.bindBuiltinConversation(id);
		for (const bundle of this.visibleCatalog()) {
			const installed = this.selection.bundles[bundle.id];
			if (!installed?.enabled || installed.version !== bundle.manifest.version) continue;
			try {
				await this.mount(bundle, installed);
				this.activate(bundle);
			}
			catch (error) { this.core.log.warn(`plugin ${bundle.id} did not load`, error); }
		}
		this.running = true;
	}

	async stop(): Promise<void> {
		this.running = false;
		this.curated.stop();
		await this.pending;
		for (const bundle of [...this.active.keys()].reverse()) await this.unmount(bundle);
		await Promise.all(this.builtins.map(id => this.conversations.unbind(id)));
	}

	private list() {
		const memoryActive = !!this.core.cordis.get("dfMemory");
		return { builtinLifecycleVersion: 1, plugins: [{
			id: "memory", title: "记忆", description: "使用和整理梦蝶记忆。停用会保留已有记忆。",
			packageName: "dfMemory", source: "梦蝶内置", dshVersion, kind: "system", version: "1.0.0",
			installed: true, enabled: this.selection.dfMemory, active: memoryActive,
			restartRequired: this.selection.dfMemory !== memoryActive,
		}, ...this.listBuiltins(), ...this.visibleCatalog().map(bundle => {
			const installed = this.selection.bundles[bundle.id];
			const version = installed?.resource?.version;
			const curated = this.curated.isCurated(bundle.id);
			const available = this.curated.available(bundle.id);
			const active = this.active.has(bundle);
			const conversation = "module" in bundle ? this.conversations.status(bundle.module.id) : undefined;
			return {
				id: bundle.id, title: bundle.title, description: bundle.description,
				packageName: bundle.manifest.name, source: "梦蝶适配", dshVersion, kind: "catalog",
				version: bundle.manifest.version, installedVersion: installed?.version,
				installed: !!installed, enabled: installed?.enabled ?? false,
				active, restartRequired: curated && active && version !== this.activeCuratedVersion,
				...(curated && { curated: {
					availableVersion: available,
					installedVersion: version ?? null,
					updateAvailable: !!available && (!version || this.isNewerResource(available, version)),
				} }),
				...("module" in bundle && { module: bundle.module, dataInterfaces: dataInterfaces(bundle.id) }),
				...(conversation && { conversation }),
			};
		})] };
	}

	private listBuiltins() {
		return builtinCatalog.filter(bundle => this.builtins.includes(bundle.id)).map(({ id, title, description, service }) => {
			const conversation = this.conversations.status(id);
			return {
				id, title, description, packageName: service, source: "梦蝶内置", dshVersion, kind: "system", version: "1.0.0",
				installed: true, enabled: this.selection.builtins?.[id] !== false, active: this.core.builtinActive[id],
				restartRequired: false, module: { id, view: id }, dataInterfaces: dataInterfaces(id),
				...(conversation && { conversation }),
			};
		});
	}

	private async changeBuiltin(id: BuiltinModuleId, action: Action): Promise<void> {
		if (action !== "enable" && action !== "disable") throw new RpcError("forbidden", "预装模块只支持启用或停用。");
		const enabled = action === "enable";
		const stopping = this.stoppingBuiltins.has(id);
		if (!stopping && this.core.builtinActive[id] === enabled && (this.selection.builtins?.[id] !== false) === enabled) return;
		if (stopping && enabled) {
			await this.stopBuiltin(id);
			this.stoppingBuiltins.delete(id);
		}
		const before = this.selection;
		if ((before.builtins?.[id] !== false) !== enabled) this.save({ ...before, builtins: { ...before.builtins, [id]: enabled } });
		if (enabled) {
			await this.changeBuiltinState?.(id, true);
			this.bindBuiltinConversation(id);
		} else {
			this.stoppingBuiltins.add(id);
			await this.stopBuiltin(id);
		}
		this.stoppingBuiltins.delete(id);
		this.core.broadcast({ event: "plugins.changed", id });
	}

	private async stopBuiltin(id: BuiltinModuleId): Promise<void> {
		const results = await Promise.allSettled([
			Promise.resolve().then(() => this.changeBuiltinState?.(id, false)),
			this.conversations.unbind(id),
		]);
		const failed = results.find(result => result.status === "rejected");
		if (failed) throw failed.reason;
	}

	private bindBuiltinConversation(id: BuiltinModuleId): void {
		const title = builtinCatalog.find(bundle => bundle.id === id)!.title;
		this.bindConversation(id, defaultModuleConversation(title), () => this.core.builtinActive[id]);
	}

	private change(action: Action, id: string) {
		return this.enqueue(async () => {
			if (!this.running) throw new RpcError("unavailable", "插件管理还未准备好。");
			if (this.core.maintenance) throw new RpcError("busy", this.core.maintenance);
			const builtin = this.builtins.find(entry => entry === id);
			if (builtin) await this.changeBuiltin(builtin, action);
			else if (id === "memory") {
				if (action !== "enable" && action !== "disable") throw new RpcError("forbidden", "内置记忆只支持启用或停用。");
				const dfMemory = action === "enable";
				if (this.selection.dfMemory !== dfMemory) {
					this.save({ ...this.selection, dfMemory });
					this.core.broadcast({ event: "plugins.changed", id });
				}
			} else {
				const bundle = this.visibleCatalog().find(entry => entry.id === id);
				if (!bundle) throw new RpcError("not_found", "实测目录中没有这个插件。");
				if (await this.changeBundle(bundle, action)) this.core.broadcast({ event: "plugins.changed", id });
			}
			return this.list();
		});
	}

	private enqueue<T>(work: () => T | Promise<T>): Promise<T> {
		const result = this.pending.then(work);
		this.pending = result.then(() => {}, () => {});
		return result;
	}

	private visibleCatalog(): readonly CatalogBundle[] {
		return catalog.filter(bundle => bundle.id !== curatedModuleId || this.curated.enabled);
	}

	private isNewerResource(available: string, installed: string): boolean {
		try { return compareVersions(available, installed) > 0; }
		catch { return true; }
	}

	private moduleService(bundle: ModuleBundle): DesktopModule | undefined {
		return this.core.cordis.get(bundle.service);
	}

	private requireActiveModule(value: unknown): DesktopModule {
		const id = requireStr(value, "id");
		const bundle = this.visibleCatalog().find((entry): entry is ModuleBundle => "module" in entry && entry.module.id === id);
		if (!bundle) throw new RpcError("not_found", "实测目录中没有这个模块。");
		if (!this.running || !this.active.has(bundle)) throw new RpcError("unavailable", "这个模块还没有启用。");
		if (this.core.maintenance) throw new RpcError("busy", this.core.maintenance);
		const service = this.moduleService(bundle);
		if (!service) throw new RpcError("unavailable", "这个模块还没有启用。");
		return service;
	}

	private async changeBundle(bundle: CatalogBundle, action: Action): Promise<boolean> {
		const before = this.selection.bundles[bundle.id];
		const version = bundle.manifest.version;
		let after: InstalledBundle | undefined;
		switch (action) {
			case "install":
				after = before?.version === version ? before : { version, enabled: before?.enabled ?? true };
				if (this.curated.isCurated(bundle.id)) {
					const available = this.curated.available(bundle.id);
					let readable = false;
					try { this.curated.read(bundle.id, before?.resource); readable = true; }
					catch { /* Repair an unavailable installed resource using the approved feed. */ }
					if (!readable || (available && this.isNewerResource(available, before!.resource!.version))) {
						const resource = await this.curated.download(bundle.id, before?.resource?.version);
						if (!this.running) throw new RpcError("unavailable", "插件管理正在关闭。");
						if (this.core.maintenance) throw new RpcError("busy", this.core.maintenance);
						after = { ...after, resource };
					} else if (before?.resource) after = { ...after, resource: before.resource };
				}
				break;
			case "remove":
				break;
			case "enable":
			case "disable":
				if (!before) throw new RpcError("not_found", "请先安装这个插件。");
				if (action === "enable" && before.version !== version) throw new RpcError("conflict", "请先安装实测目录中的当前版本。");
				after = { ...before, enabled: action === "enable" };
				break;
		}
		const wasActive = this.active.has(bundle);
		const shouldBeActive = after?.enabled === true && after.version === version;
		if (shouldBeActive && !wasActive) {
			try { await this.mount(bundle, after!); }
			catch (error) {
				this.core.log.warn(`plugin ${bundle.id} did not load`, error);
				throw new RpcError("unavailable", `「${bundle.title}」未能加载，请重试。`);
			}
		}
		const changed = before?.enabled !== after?.enabled || before?.version !== after?.version ||
			before?.resource !== after?.resource;
		if (changed) {
			const bundles = { ...this.selection.bundles };
			if (after) bundles[bundle.id] = after;
			else delete bundles[bundle.id];
			const selection = { ...this.selection, bundles };
			try {
				if (!shouldBeActive && wasActive && "module" in bundle) {
					const frozen = this.moduleService(bundle)?.dataForDisable();
					if (frozen !== undefined) selection.moduleData = { ...selection.moduleData, [bundle.module.id]: frozen };
				}
				this.save(selection);
			}
			catch (error) {
				if (shouldBeActive && !wasActive) await this.unmount(bundle);
				throw error;
			}
		}
		if (!shouldBeActive && wasActive) await this.unmount(bundle);
		if (shouldBeActive && !wasActive) this.activate(bundle);
		return changed || wasActive !== shouldBeActive;
	}

	private save(selection: SystemPluginSelection): void {
		try { writeSystemPlugins(this.core.paths.dataDir, selection); }
		catch (error) {
			this.core.log.warn("could not save the plugin profile", error);
			throw new RpcError("unavailable", "插件状态未能保存，请重试。");
		}
		this.selection = selection;
	}

	private async mount(bundle: CatalogBundle, installed: InstalledBundle): Promise<void> {
		const curatedData = this.curated.read(bundle.id, installed.resource);
		const plugin = await loadBundle(bundle);
		const ctx = this.core.cordis;
		for (const dependency of plugin.inject) {
			if (!ctx.get(dependency)) throw new Error(`${bundle.id} requires ${dependency}`);
		}
		let fiber: Fiber | undefined;
		const host = "module" in bundle ? this.moduleHost(bundle, curatedData,
			() => fiber !== undefined && this.active.get(bundle) === fiber) : undefined;
		fiber = ctx.plugin(plugin, host);
		try {
			await fiber;
			if (!ctx.get(bundle.service)) throw new Error(`${bundle.id} did not provide ${bundle.service}`);
			this.active.set(bundle, fiber);
			if (this.curated.isCurated(bundle.id)) this.activeCuratedVersion = installed.resource?.version;
		} catch (error) {
			await fiber.dispose();
			throw error;
		}
	}

	private moduleHost(bundle: ModuleBundle, curatedData: unknown, isCurrentMount: () => boolean): ModuleHost {
		const { id } = bundle.module;
		return {
			savedData: this.selection.moduleData?.[id],
			curatedData,
			llm: this.llm,
			conversations: this.conversations.forModule(id, isCurrentMount),
			save: data => {
				if (this.core.maintenance) throw new RpcError("busy", this.core.maintenance);
				this.save({ ...this.selection, moduleData: { ...this.selection.moduleData, [id]: data } });
			},
			changed: () => this.core.broadcast({ event: "modules.changed", id }),
			forgetConversation: resourceId => this.conversations.forget(id, resourceId),
		};
	}

	private activate(bundle: CatalogBundle): void {
		if (!("module" in bundle)) return;
		const module = this.moduleService(bundle);
		if (!module) return;
		module.activate();
		const manifest: { name: string; dreamflutter?: { interfaces?: object; conversation?: { runtime?: RuntimeSelection } } } = bundle.manifest;
		this.bindConversation(bundle.module.id, module.conversation ?? defaultModuleConversation(bundle.title),
			() => this.active.has(bundle), manifest.dreamflutter?.conversation?.runtime);
	}

	private bindConversation(id: string, module: ConversationModule, active: () => boolean, runtime?: RuntimeSelection): void {
		const memory = this.core.module(MemoryModule)?.bindModule(id, active);
		this.conversations.bind(id, module, memory, runtime);
	}

	private async unmount(bundle: CatalogBundle): Promise<void> {
		const fiber = this.active.get(bundle);
		this.active.delete(bundle);
		try {
			if ("module" in bundle) {
				const stopped = this.conversations.unbind(bundle.module.id);
				try { this.moduleService(bundle)?.deactivate(); }
				finally { await stopped; }
			}
		} finally {
			await fiber?.dispose();
			if (this.curated.isCurated(bundle.id)) this.activeCuratedVersion = undefined;
		}
	}
}
