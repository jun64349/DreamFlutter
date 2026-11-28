import type { Fiber } from "@deepseek-ai/cordis";
import { join } from "node:path";
import { requireStr, RpcError, type Core, type CoreModule } from "../../core.ts";
import type { Llm } from "../../modules/llm.ts";
import { writeSystemPlugins, type InstalledBundle, type SystemPluginSelection } from "../system-plugins.ts";
import { builtinCatalog, catalog, dshVersion, loadBundle, type BuiltinModuleId, type CatalogBundle, type ModuleBundle } from "./catalog.ts";
import { CuratedDistribution, type CuratedDistributionOptions } from "./curated-distribution.ts";
import { curatedPolicies } from "./curated-policy.ts";
import { compareVersions } from "../../update/release.ts";
import type { DesktopModule, ModuleHost } from "./desktop-module.ts";
import { MemoryModule } from "../../modules/memory.ts";
import type { ModuleConversations } from "../capabilities/conversation/index.ts";
import { conversationInterfaceVersion, type ConversationModule, type RuntimeSelection } from "../capabilities/conversation/contracts.ts";
import { defaultModuleConversation } from "../capabilities/conversation/default-module.ts";
import { dataInterfaces, describeProducts, ModuleLinks } from "../capabilities/module-contracts.ts";

type Action = "install" | "remove" | "enable" | "disable";

export class PluginManager implements CoreModule {
	private readonly core: Core;
	private readonly llm: Llm;
	private readonly conversations: ModuleConversations;
	private readonly active = new Map<CatalogBundle, Fiber>();
	private readonly distributions = new Map<string, CuratedDistribution>();
	private readonly activeResourceVersions = new Map<string, string>();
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

	constructor(core: Core, selection: SystemPluginSelection, llm: Llm, conversations: ModuleConversations, distributionOptions?: CuratedDistributionOptions) {
		this.core = core;
		this.selection = selection;
		this.llm = llm;
		this.conversations = conversations;
		for (const policy of curatedPolicies) {
			if (catalog.some(bundle => bundle.id === policy.moduleId)) {
				this.distributions.set(policy.moduleId, new CuratedDistribution(policy, distributionOptions));
			}
		}
		const links = new ModuleLinks(id => this.requireActiveModule(id));
		core.register("modules.contracts", async () => { await this.pending; return describeProducts(this.list().plugins); });
		core.register("modules.links.preview", (params, client) => this.enqueue(() => links.preview(params, client)));
		core.register("modules.links.apply", (params, client) => this.enqueue(() => links.apply(params, client)));
		core.register("plugins.list", async () => { await this.pending; return this.list(); });
		core.register("plugins.install", p => this.change("install", requireStr(p.id, "id")));
		core.register("plugins.remove", p => this.change("remove", requireStr(p.id, "id")));
		core.register("plugins.enable", p => this.change("enable", requireStr(p.id, "id")));
		core.register("plugins.disable", p => this.change("disable", requireStr(p.id, "id")));
		core.register("plugins.sync", p => this.enqueue(() => this.sync(p.directory)));
		core.register("modules.state", p => this.enqueue(() => this.requireActiveModule(p.id).snapshot()));
		core.register("modules.action", p => this.enqueue(() => this.requireActiveModule(p.id).action(p)));
		core.register("modules.settings", p => this.enqueue(() => this.requireActiveModule(p.id).settings(p)));
	}

	async start(): Promise<void> {
		for (const { id } of builtinCatalog) if (this.core.builtinActive[id]) this.bindBuiltinConversation(id);
		for (const bundle of this.visibleCatalog()) {
			const installed = this.selection.bundles[bundle.id];
			if (!installed?.enabled || installed.version !== bundle.manifest.version) continue;
			try {
				await this.mount(bundle, installed);
				await this.activate(bundle);
			}
			catch (error) { this.core.log.warn(`plugin ${bundle.id} did not load`, error); }
		}
		this.running = true;
	}

	async stop(): Promise<void> {
		this.running = false;
		for (const distribution of this.distributions.values()) distribution.stop();
		await this.pending;
		for (const bundle of [...this.active.keys()].reverse()) {
			try { await this.unmount(bundle, "close"); }
			catch (error) { this.core.log.warn(`plugin ${bundle.id} did not close`, error); }
		}
		await Promise.all(this.builtins.map(id => this.conversations.unbind(id)));
	}

	private async sync(directory: unknown): Promise<{ availableVersion: string | null }> {
		if (!this.running) throw new RpcError("unavailable", "插件管理还未准备好。");
		if (this.core.maintenance) throw new RpcError("busy", this.core.maintenance);
		const sources = [...this.distributions.values()].filter(distribution => distribution.enabled);
		if (!sources.length) throw new RpcError("unavailable", "当前版本没有可同步的模块。");
		const path = directory === undefined ? undefined : requireStr(directory, "directory");
		const result = await Promise.allSettled(sources.map(async distribution => {
			const offer = await distribution.sync(path);
			this.core.broadcast({ event: "plugins.changed", id: distribution.id });
			return offer;
		}));
		const successes = result.filter(item => item.status === "fulfilled");
		if (!successes.length) {
			const first = result[0] as PromiseRejectedResult;
			throw first.reason;
		}
		return { availableVersion: successes.find(item => item.value.availableVersion !== null)?.value.availableVersion ?? null };
	}

	private visibleCatalog(): readonly CatalogBundle[] {
		return catalog.filter(bundle => this.distributions.get(bundle.id)?.enabled !== false);
	}

	private isNewerResource(available: string, installed: string): boolean {
		try { return compareVersions(available, installed) > 0; }
		catch { return true; }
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
			const distribution = this.distributions.get(bundle.id);
			const resourceVersion = installed?.resource?.version;
			const availableVersion = distribution?.available() ?? null;
			const active = this.active.has(bundle);
			const conversation = this.conversationStatus(bundle);
			return {
				id: bundle.id, title: bundle.title, description: bundle.description,
				packageName: bundle.manifest.name, source: "梦蝶适配", dshVersion, kind: "catalog",
				version: bundle.manifest.version, installedVersion: installed?.version,
				installed: !!installed, enabled: installed?.enabled ?? false,
				active, restartRequired: !!distribution && active && resourceVersion !== this.activeResourceVersions.get(bundle.id),
				...(distribution && { curated: {
					availableVersion, installedVersion: resourceVersion ?? null,
					updateAvailable: !!availableVersion && (!resourceVersion || this.isNewerResource(availableVersion, resourceVersion)),
				} }),
				...(bundle.module !== undefined && { module: bundle.module, dataInterfaces: dataInterfaces(bundle.module.id) }),
				...(conversation && { conversation }),
			};
		})] };
	}

	private conversationStatus(bundle: CatalogBundle) {
		if (!bundle.module || !this.active.has(bundle)) return;
		const definition = bundle.manifest.dreamflutter?.conversation;
		if (!definition || !("protocol" in definition)) return this.conversations.status(bundle.module.id);
		return { version: conversationInterfaceVersion, ...definition,
			memoryAvailable: !!this.core.cordis.get("dfMemory") && this.core.settings.get().memoryEnabled };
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
				if (!bundle) throw new RpcError("not_found", "这个发行版没有这个插件。");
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

	private moduleService(bundle: CatalogBundle): DesktopModule | undefined {
		return this.core.cordis.get(bundle.service);
	}

	private requireActiveModule(value: unknown): DesktopModule {
		const id = requireStr(value, "id");
		const bundle = this.visibleCatalog().find((entry): entry is ModuleBundle => entry.module?.id === id);
		if (!bundle) throw new RpcError("not_found", "这个发行版没有这个模块。");
		if (!this.running || !this.active.has(bundle)) throw new RpcError("unavailable", "这个模块还没有启用。");
		if (this.core.maintenance) throw new RpcError("busy", this.core.maintenance);
		const service = this.moduleService(bundle);
		if (!service) throw new RpcError("unavailable", "这个模块还没有启用。");
		return service;
	}

	private async changeBundle(bundle: CatalogBundle, action: Action): Promise<boolean> {
		const before = this.selection.bundles[bundle.id];
		const version = bundle.manifest.version;
		const distribution = this.distributions.get(bundle.id);
		let after: InstalledBundle | undefined;
		switch (action) {
			case "install":
				after = before?.version === version ? before : { version, enabled: before?.enabled ?? true };
				if (distribution) {
					const available = distribution.available();
					let readable = false;
					try { distribution.read(before?.resource); readable = true; }
					catch { /* A damaged or missing copy can be repaired from the approved source. */ }
					if (!readable || (available && this.isNewerResource(available, before!.resource!.version))) {
						const resource = await distribution.download(before?.resource?.version);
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
				if (action === "enable" && before.version !== version) throw new RpcError("conflict", "请先安装发行版中的当前版本。");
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
		const changed = before?.enabled !== after?.enabled || before?.version !== after?.version || before?.resource !== after?.resource;
		if (changed) {
			const bundles = { ...this.selection.bundles };
			if (after) bundles[bundle.id] = after;
			else delete bundles[bundle.id];
			const selection = { ...this.selection, bundles };
			try {
				if (!shouldBeActive && wasActive && bundle.module !== undefined) {
					const frozen = this.moduleService(bundle)?.dataForDisable();
					if (frozen !== undefined) selection.moduleData = { ...selection.moduleData, [bundle.module.id]: frozen };
				}
				this.save(selection);
			}
			catch (error) {
				if (shouldBeActive && !wasActive) await this.unmount(bundle, "close");
				throw error;
			}
		}
		if (!shouldBeActive && wasActive) await this.unmount(bundle);
		if (shouldBeActive && !wasActive) {
			try { await this.activate(bundle); }
			catch (error) {
				this.core.log.warn(`plugin ${bundle.id} did not activate`, error);
				throw new RpcError("unavailable", `「${bundle.title}」未能启用，请重试。`);
			}
		}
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
		const distribution = this.distributions.get(bundle.id);
		const curatedData = distribution?.read(installed.resource);
		const plugin = await loadBundle(bundle);
		const ctx = this.core.cordis;
		for (const dependency of plugin.inject) {
			if (!ctx.get(dependency)) throw new Error(`${bundle.id} requires ${dependency}`);
		}
		let fiber: Fiber | undefined;
		const host = bundle.module !== undefined ? this.moduleHost(bundle.module.id, curatedData,
			bundle.manifest.dreamflutter?.interfaces?.events ?? [],
			() => fiber !== undefined && this.active.get(bundle) === fiber) : undefined;
		fiber = ctx.plugin(plugin, host && (bundle.extendHost?.(this.core, host) ?? host));
		try {
			await fiber;
			if (!ctx.get(bundle.service)) throw new Error(`${bundle.id} did not provide ${bundle.service}`);
			this.active.set(bundle, fiber);
			if (distribution && installed.resource) this.activeResourceVersions.set(bundle.id, installed.resource.version);
		} catch (error) {
			await fiber.dispose();
			throw error;
		}
	}

	private moduleHost(id: string, curatedData: unknown, events: readonly string[], isCurrentMount: () => boolean): ModuleHost {
		const memory = this.core.module(MemoryModule)?.bindModule(id, isCurrentMount);
		return {
			savedData: this.selection.moduleData?.[id],
			curatedData,
			dataDir: join(this.core.paths.dataDir, "modules", id),
			llm: this.llm,
			conversations: this.conversations.forModule(id, isCurrentMount),
			memory: {
				available: () => memory?.available() === true,
				context: (resourceId, prompt) => memory?.context(resourceId, prompt) ?? "",
			},
			save: data => {
				if (!isCurrentMount()) throw new RpcError("unavailable", "这个模块实例尚未启用或已经关闭。");
				if (this.core.maintenance) throw new RpcError("busy", this.core.maintenance);
				this.save({ ...this.selection, moduleData: { ...this.selection.moduleData, [id]: data } });
			},
			changed: () => { if (isCurrentMount()) this.core.broadcast({ event: "modules.changed", id }); },
			publish: (event, record) => {
				if (isCurrentMount() && events.includes(event)) this.core.broadcast({ event, id, record });
			},
			forgetConversation: resourceId => { if (isCurrentMount()) this.conversations.forget(id, resourceId); },
		};
	}

	private async activate(bundle: CatalogBundle): Promise<void> {
		if (!bundle.module) return;
		const module = this.moduleService(bundle);
		if (!module) return;
		try {
			module.activate();
			const definition = bundle.manifest.dreamflutter?.conversation;
			if (definition && "protocol" in definition) return;
			this.bindConversation(bundle.module.id, module.conversation ?? defaultModuleConversation(bundle.title),
				() => this.active.has(bundle), definition?.runtime);
		} catch (error) {
			try { await this.unmount(bundle, "close"); }
			catch (cleanupError) { this.core.log.warn(`plugin ${bundle.id} cleanup failed`, cleanupError); }
			throw error;
		}
	}

	private bindConversation(id: string, module: ConversationModule, active: () => boolean, runtime?: RuntimeSelection): void {
		const memory = this.core.module(MemoryModule)?.bindModule(id, active);
		this.conversations.bind(id, module, memory, runtime);
	}

	private async unmount(bundle: CatalogBundle, reason: "disable" | "close" = "disable"): Promise<void> {
		const fiber = this.active.get(bundle);
		this.active.delete(bundle);
		try {
			if (bundle.module !== undefined) {
				const stopped = this.conversations.unbind(bundle.module.id);
				const service = this.moduleService(bundle);
				try {
					if (reason === "close" && service?.close) await service.close();
					else await service?.deactivate();
				}
				finally { await stopped; }
			}
		} finally {
			await fiber?.dispose();
			this.activeResourceVersions.delete(bundle.id);
		}
	}
}
