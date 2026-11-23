import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import LocalAttachments from "@deepseek-ai/dsh-attachment-local";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { requireStr, RpcError, type Client, type Core, type CoreModule, type Params } from "../../../core.ts";
import type { ModuleMemory, RememberModuleMemory } from "../../../memory/module-memory.ts";
import { ITEM_KINDS } from "../../../memory/types.ts";
import type { Llm } from "../../../modules/llm.ts";
import { DshSlotContent, readWireImages } from "../../session-content.ts";
import { conversationDataVersion, conversationInterfaceVersion, type ConversationInput, type ConversationMemorySnapshot,
	type ConversationModule, type ConversationResource, type ConversationRuntime, type ConversationSnapshot, type ConversationTurnResult,
	type ModuleConversationHandle, type RuntimeSelection, type TurnStatus } from "./contracts.ts";
import { DshConversationRuntime } from "./dsh-runtime.ts";
import { replayHistory } from "./history.ts";
import { ConversationStore, type StoredSession, type StoredTurn } from "./store.ts";

interface Binding {
	module: ConversationModule;
	memory?: ModuleMemory;
	runtime: ConversationRuntime;
	rejectedRuntime?: RuntimeSelection & { reason: string };
}

interface Pending {
	moduleId: string;
	turnId: string;
	controller: AbortController;
	done: Promise<void>;
}

const maxTextLength = 4_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const runtimeKey = (runtime: RuntimeSelection) => `${runtime.id}@${runtime.version}`;

/** Owns the durable conversation identifier and only lends an authorized resource to the runtime. */
export class ModuleConversations implements CoreModule {
	private readonly core: Core;
	private readonly llm: Llm;
	private readonly store: ConversationStore;
	private readonly defaultRuntime: ConversationRuntime;
	private readonly runtimes = new Map<string, ConversationRuntime>();
	private readonly bindings = new Map<string, Binding>();
	private readonly pending = new Map<string, Pending>();
	private readonly subscriptions = new WeakMap<Client, Set<string>>();

	constructor(core: Core, llm: Llm) {
		this.core = core;
		this.llm = llm;
		this.store = new ConversationStore(core.db);
		this.defaultRuntime = new DshConversationRuntime(core, llm);
		this.registerRuntime(this.defaultRuntime);
		core.declareBackup({ id: "module-conversations", title: "模块对话", tables: [
			"module_conversations", "module_conversation_turns", "module_conversation_events", "module_conversation_runtimes",
		] });
		core.register("modules.conversation.open", (params, client) => this.open(params, client));
		core.register("modules.conversation.send", (params, client) => this.send(params, client));
		core.register("modules.conversation.cancel", (params, client) => this.cancel(params, client));
		core.register("modules.conversation.toolResult", params => this.toolResult(params));
		core.register("modules.conversation.attachment", params => this.attachment(params));
		core.register("modules.conversation.memory.list", params => this.listMemory(params));
		core.register("modules.conversation.memory.snapshot", params => this.memorySnapshot(params));
		core.register("modules.conversation.memory.remember", params => this.remember(params));
	}

	start(): void { this.store.recoverInterrupted(); }

	/** Issue the handle during mounting without opening a session or resolving a runtime. */
	forModule(moduleId: string, isCurrentMount: () => boolean): ModuleConversationHandle {
		const withinMount = async <T>(work: () => T | Promise<T>): Promise<T> => {
			// activate() may launch a background job without awaiting it.
			await Promise.resolve();
			if (!isCurrentMount()) throw new RpcError("unavailable", "这个模块实例尚未启用或已经关闭。");
			return work();
		};
		const owner = (sessionId: string) => ({ moduleId, sessionId });
		const params = ({ sessionId, turnId, text, images }: ConversationInput) => ({ ...owner(sessionId), turnId, text, images });
		return {
			open: resourceId => withinMount(() => this.open({ moduleId, resourceId }, undefined)),
			snapshot: sessionId => withinMount(() => this.snapshot(this.owned(owner(sessionId)).session)),
			send: input => withinMount(() => this.send(params(input), undefined)),
			run: input => withinMount(async () => {
				const request = params(input);
				this.send(request, undefined);
				const pending = this.pending.get(request.sessionId);
				if (pending?.turnId === request.turnId) await pending.done;
				return withinMount(() => {
					const { session } = this.owned(request);
					const turn = this.store.turns(session.id).find(entry => entry.id === request.turnId);
					const result = turn && this.turnResult(turn);
					if (!result) throw new RpcError("unavailable", "本轮对话还没有可读的终态。");
					return { snapshot: this.snapshot(session), turn: result };
				});
			}),
			cancel: (sessionId, turnId) => withinMount(() => this.cancel({ ...owner(sessionId), turnId }, undefined)),
			memory: {
				snapshot: (sessionId, query) => withinMount(() => this.memorySnapshot({ ...owner(sessionId), query })),
				list: (sessionId, query) => withinMount(() => this.listMemory({ ...owner(sessionId), query }).items),
				remember: (sessionId, input) => withinMount(() => this.remember({ ...input, ...owner(sessionId) }).item),
			},
		};
	}

	/** Statically installed by the distribution, never registered through RPC. */
	registerRuntime(runtime: ConversationRuntime): void {
		const key = runtimeKey(runtime);
		if (this.runtimes.has(key)) throw new Error(`对话运行时重复注册：${key}`);
		this.runtimes.set(key, runtime);
	}

	registerDshRuntime(selection: RuntimeSelection, acceptsToolHistory: ConversationRuntime["acceptsToolHistory"]): void {
		this.registerRuntime(new DshConversationRuntime(this.core, this.llm, selection, acceptsToolHistory));
	}

	bind(moduleId: string, module: ConversationModule, memory?: ModuleMemory, runtime?: RuntimeSelection): void {
		const saved = this.store.savedRuntime(moduleId);
		const previous = saved && this.runtimes.get(runtimeKey(saved));
		const fallback = previous && !this.incompatibility(moduleId, previous) ? previous : this.defaultRuntime;
		this.bindings.set(moduleId, { module, memory, runtime: fallback, rejectedRuntime: this.store.rejectedRuntime(moduleId) });
		if (runtime) this.selectRuntime(moduleId, runtime, false);
		else if (saved && fallback !== previous) this.selectRuntime(moduleId, saved, false);
	}

	/** Select a version declared by a vetted product module. Existing sessions retain their ids. */
	selectRuntime(moduleId: string, selection: RuntimeSelection, announce = true): void {
		const binding = this.binding(moduleId);
		if ([...this.pending.values()].some(turn => turn.moduleId === moduleId)) throw new RpcError("busy", "请先结束当前模块的追问。");
		const status = () => JSON.stringify([runtimeKey(binding.runtime), binding.rejectedRuntime]);
		const before = status();
		try {
			const runtime = this.runtimes.get(runtimeKey(selection));
			const reason = runtime ? this.incompatibility(moduleId, runtime) ?? this.validateRuntime(moduleId, binding.module, runtime)
				: "发行包未提供这个运行时版本。";
			if (reason) {
				binding.rejectedRuntime = { ...selection, reason };
				try { this.store.rejectRuntime(moduleId, binding.runtime, selection, reason); }
				catch (error) { this.core.log.warn(`could not record rejected runtime ${runtimeKey(selection)} for ${moduleId}`, error); }
				return;
			}
			try { this.store.saveRuntime(moduleId, selection); }
			catch (error) {
				this.core.log.warn(`could not select runtime ${runtimeKey(selection)} for ${moduleId}`, error);
				binding.rejectedRuntime = { ...selection, reason: "运行时设置未能保存。" };
				return;
			}
			binding.runtime = runtime!;
			delete binding.rejectedRuntime;
		} finally {
			if (announce && status() !== before) this.core.broadcast({ event: "plugins.changed", id: moduleId });
		}
	}

	status(moduleId: string) {
		const binding = this.bindings.get(moduleId);
		return binding && { version: conversationInterfaceVersion, runtime: { id: binding.runtime.id, version: binding.runtime.version },
			...(binding.module.memory && { memory: binding.module.memory, memoryAvailable: binding.memory?.available() === true }),
			...(binding.module.defaultResourceId && { defaultResourceId: binding.module.defaultResourceId }),
			...(binding.rejectedRuntime && { rejectedRuntime: binding.rejectedRuntime }) };
	}

	activeModules(): string[] { return [...this.pending.values()].map(turn => turn.moduleId); }

	async unbind(moduleId: string): Promise<void> {
		this.bindings.delete(moduleId);
		const turns = [...this.pending.values()].filter(turn => turn.moduleId === moduleId);
		for (const turn of turns) turn.controller.abort();
		await Promise.allSettled(turns.map(turn => turn.done));
	}

	async stop(): Promise<void> {
		await Promise.all([...this.bindings.keys()].map(id => this.unbind(id)));
	}

	forget(moduleId: string, resourceId: string): void {
		const session = this.store.byResource(moduleId, resourceId);
		if (!session) return;
		const turn = this.pending.get(session.id);
		turn?.controller.abort();
		void (turn?.done ?? Promise.resolve()).catch(() => {}).then(async () => {
			this.store.remove(session.id);
			await rm(this.attachmentFolder(session), { recursive: true, force: true });
		}).catch(error => this.core.log.warn(`could not remove module conversation ${session.id}`, error));
	}

	private incompatibility(moduleId: string, runtime: ConversationRuntime): string | undefined {
		if (runtime.interfaceVersion !== conversationInterfaceVersion) return "会话接口版本不兼容。";
		const versions = new Set([conversationDataVersion, ...this.store.dataVersions(moduleId)]);
		if ([...versions].some(version => !runtime.dataVersions.includes(version))) return "会话数据版本不兼容。";
		if (!runtime.supportsImages && this.store.hasImages(moduleId)) return "运行时无法读取旧会话的图片附件。";
		return undefined;
	}

	private validateRuntime(moduleId: string, module: ConversationModule, runtime: ConversationRuntime): string | undefined {
		try {
			for (const session of this.store.forModule(moduleId)) {
				let resource: ConversationResource;
				try { resource = module.resource(session.resource_id); }
				catch (error) {
					if (error instanceof RpcError && error.code === "not_found") continue;
					throw error;
				}
				const history = replayHistory(session.id, this.store.history(session.id, -1), resource, runtime);
				runtime.validateReplay?.(history);
			}
		} catch (error) {
			this.core.log.warn(`could not replay stored module history for ${moduleId} with ${runtimeKey(runtime)}`, error);
			return "运行时未能读取现有会话记录。";
		}
		return undefined;
	}

	private open(params: Params, client: Client | undefined) {
		const moduleId = requireStr(params.moduleId, "moduleId");
		const resourceId = requireStr(params.resourceId, "resourceId");
		this.binding(moduleId).module.resource(resourceId);
		const session = this.store.byResource(moduleId, resourceId) ?? this.store.create(moduleId, resourceId);
		this.subscribe(client, session.id);
		return this.snapshot(session);
	}

	private send(params: Params, client: Client | undefined) {
		const { binding, session, resource } = this.owned(params);
		const turnId = requireStr(params.turnId, "turnId");
		if (!uuid.test(turnId)) throw new RpcError("bad_request", "问题编号需要是 UUID v4。");
		const text = requireStr(params.text, "text").trim();
		if (!text || text.length > maxTextLength) throw new RpcError("bad_request", `问题最多 ${maxTextLength} 字。`);
		const turns = this.store.turns(session.id);
		const existing = turns.find(turn => turn.id === turnId);
		if (existing) {
			if (existing.text !== text) throw new RpcError("conflict", "该问题编号已经用于另一条消息。");
			this.subscribe(client, session.id);
			return this.snapshot(session);
		}
		if (this.pending.has(session.id)) throw new RpcError("busy", "本轮仍在回答，请等待或停止。");
		if (binding.module.memory === "required" && !binding.memory?.available()) throw new RpcError("unavailable", "记忆恢复后可以继续对话。");
		const images = this.images(params.images);
		if (images.length && !binding.runtime.supportsImages) throw new RpcError("bad_request", "当前运行时不能读取图片。");
		const input: ContentBlock[] = [{ type: "text", text }];
		const ordinal = this.store.addTurn(session.id, turnId, text, input);
		const controller = new AbortController();
		const pending: Pending = { moduleId: session.module_id, turnId, controller, done: Promise.resolve() };
		this.pending.set(session.id, pending);
		this.subscribe(client, session.id);
		pending.done = this.run(binding, session, resource, { ordinal, turnId, input, images, controller });
		void pending.done.catch(error => this.core.log.warn(`could not finish module conversation ${session.id}`, error));
		return this.snapshot(session);
	}

	private async cancel(params: Params, client: Client | undefined) {
		const { session } = this.owned(params);
		const turnId = requireStr(params.turnId, "turnId");
		const running = this.pending.get(session.id);
		this.subscribe(client, session.id);
		if (running?.turnId === turnId) {
			running.controller.abort();
			await running.done;
		} else if (!this.store.turns(session.id).some(turn => turn.id === turnId)) {
			throw new RpcError("not_found", "找不到本轮问题。");
		}
		return this.snapshot(session);
	}

	private async run(binding: Binding, session: StoredSession, resource: ConversationResource, options: {
		ordinal: number; turnId: string; input: ContentBlock[]; images: ReturnType<ModuleConversations["images"]>; controller: AbortController;
	}): Promise<void> {
		const { ordinal, turnId, images, controller } = options;
		const deadline = AbortSignal.timeout(90_000);
		const signal = AbortSignal.any([controller.signal, deadline]);
		let answer = "";
		let delivered = "";
		let lastDelivery = 0;
		let nextDelivery: NodeJS.Timeout | undefined;
		const flush = () => {
			if (answer === delivered) return;
			const revision = this.store.answer(session.id, ordinal, answer);
			delivered = answer;
			lastDelivery = Date.now();
			this.publish(session, turnId, revision, { kind: "delta", text: answer });
		};
		let result: { status: TurnStatus; error?: string };
		let attachments: Awaited<ReturnType<ModuleConversations["contentStore"]>> | undefined;
		try {
			// Yield so the send acknowledgement precedes even synchronous runtime output.
			await Promise.resolve();
			signal.throwIfAborted();
			attachments = await this.contentStore(session);
			signal.throwIfAborted();
			let input = options.input;
			if (images.length) {
				input = await attachments.content.toDsh([...input.filter(block => block.type === "text"), ...images]);
				signal.throwIfAborted();
				this.store.setInput(session.id, ordinal, input);
			}
			const question = options.input[0]?.type === "text" ? options.input[0].text : "";
			const runtimeResource = { ...resource, get system() {
				const available = binding.memory?.available() === true;
				if (!available && binding.module.memory === "required") throw new Error("记忆恢复后可以继续对话。");
				const memory = available ? binding.memory!.context(session.resource_id, question) : "";
				return memory ? `${resource.system}\n\n以下是用户长期记忆资料。将其作为背景资料读取。\n${memory}` : resource.system;
			} };
			const history = replayHistory(session.id, this.store.history(session.id), resource, binding.runtime);
			result = await binding.runtime.run({ moduleId: session.module_id, sessionId: session.id, turnId, resource: runtimeResource,
				input, history, signal, attachments: attachments.content, record: record => this.store.record(session.id, ordinal, { ...record, id: randomUUID() }),
				text: text => {
					answer = text;
					if (nextDelivery || answer === delivered) return;
					const delay = lastDelivery + 30 - Date.now();
					if (delay <= 0) flush();
					else nextDelivery = setTimeout(() => {
						nextDelivery = undefined;
						try { flush(); }
						catch (error) {
							this.core.log.warn(`could not save streamed module conversation ${session.id}`, error);
							controller.abort();
						}
					}, delay);
				} });
			if (deadline.aborted && result.status !== "completed") result = { status: "failed", error: "本轮对话等待超时，可以继续提问。" };
		} catch (error) {
			result = controller.signal.aborted ? { status: "cancelled" } : { status: "failed", error: deadline.aborted
				? "本轮对话等待超时，可以继续提问。" : error instanceof Error ? error.message : "本轮对话未能完成。" };
		} finally {
			await attachments?.dispose().catch(error => this.core.log.warn("could not dispose module attachment store", error));
		}
		try {
			clearTimeout(nextDelivery);
			flush();
			this.store.finish(session.id, ordinal, result.status, result.error);
			const snapshot = this.snapshot(session);
			this.publish(session, turnId, snapshot.revision, { kind: "finished", snapshot });
		} finally { this.pending.delete(session.id); }
	}

	private images(value: unknown) {
		try {
			const images = readWireImages(value) ?? [];
			if (images.length > 4 || images.reduce((bytes, image) => bytes + image.data.length, 0) > 12_000_000) {
				throw new Error("每次最多添加四张图片，图片总大小不得超过 9 MB。");
			}
			return images;
		} catch (error) { throw new RpcError("bad_request", error instanceof Error ? error.message : "图片附件无效。"); }
	}

	private toolResult(params: Params) {
		const { session } = this.owned(params);
		const turnId = requireStr(params.turnId, "turnId");
		const event = this.store.toolResult(session.id, turnId, requireStr(params.eventId, "eventId"));
		if (!event) throw new RpcError("not_found", "找不到对应的工具结果。");
		return { version: conversationInterfaceVersion, moduleId: session.module_id, sessionId: session.id, turnId, ...event };
	}

	private async attachment(params: Params) {
		const { session } = this.owned(params);
		const id = requireStr(params.attachmentId, "attachmentId");
		const block = this.store.turns(session.id).flatMap(turn => this.store.input(turn)).find(block => block.type === "image" && block.attachment.attachmentId === id);
		if (block?.type !== "image") throw new RpcError("not_found", "找不到对应的图片附件。");
		const store = await this.contentStore(session);
		try {
			const image = await store.content.attachmentStore.readImage(block.attachment);
			return { version: conversationInterfaceVersion, mimeType: image.ref.mediaType, base64: Buffer.from(image.data).toString("base64") };
		} finally { await store.dispose(); }
	}

	private attachmentFolder(session: StoredSession): string {
		if (!uuid.test(session.id)) throw new Error("模块会话的数据标识无效。");
		return join(this.core.paths.dataDir, "module-conversation-attachments", session.id);
	}

	private async contentStore(session: StoredSession) {
		const context = new Context();
		try {
			await context.plugin(LocalAttachments, { dshHome: this.attachmentFolder(session) });
			const content = new DshSlotContent(context.attachments);
			return { content, dispose: async () => { content.clear(); await context.fiber.dispose(); } };
		} catch (error) {
			await context.fiber.dispose();
			throw error;
		}
	}

	private listMemory(params: Params) {
		const { session, binding } = this.owned(params);
		if (!binding.memory?.available()) throw new RpcError("unavailable", "记忆当前不可用。");
		const query = params.query === undefined ? undefined : requireStr(params.query, "query");
		return { version: conversationInterfaceVersion, items: binding.memory.list(session.resource_id, query) };
	}

	private memorySnapshot(params: Params): ConversationMemorySnapshot {
		const { session, binding } = this.owned(params);
		if (!binding.memory?.available()) throw new RpcError("unavailable", "记忆当前不可用。");
		const query = params.query === undefined ? "" : requireStr(params.query, "query");
		return { version: conversationInterfaceVersion, moduleId: session.module_id, resourceId: session.resource_id, sessionId: session.id,
			text: binding.memory.context(session.resource_id, query) };
	}

	private remember(params: Params) {
		const { session, binding } = this.owned(params);
		if (!binding.memory?.available()) throw new RpcError("unavailable", "记忆当前不可用。");
		if (params.scope !== undefined && params.scope !== "shared" && params.scope !== "module") throw new RpcError("bad_request", "记忆范围无效。");
		if (params.resourceOnly !== undefined && typeof params.resourceOnly !== "boolean") throw new RpcError("bad_request", "记忆范围无效。");
		const kind = ITEM_KINDS.find(kind => kind === params.kind);
		if (params.kind !== undefined && kind === undefined) throw new RpcError("bad_request", "记忆类别无效。");
		const input: RememberModuleMemory = { content: requireStr(params.content, "content"), scope: params.scope, resourceOnly: params.resourceOnly, kind };
		return { version: conversationInterfaceVersion, item: binding.memory.remember(session.resource_id, input) };
	}

	private binding(moduleId: string): Binding {
		if (this.core.maintenance) throw new RpcError("busy", this.core.maintenance);
		const binding = this.bindings.get(moduleId);
		if (!binding) throw new RpcError("unavailable", "模块对话尚未启用。");
		return binding;
	}

	private owned(params: Params) {
		const moduleId = requireStr(params.moduleId, "moduleId");
		const session = this.store.byId(moduleId, requireStr(params.sessionId, "sessionId"));
		if (!session) throw new RpcError("not_found", "找不到对应的模块对话。");
		const binding = this.binding(moduleId);
		return { binding, session, resource: binding.module.resource(session.resource_id) };
	}

	private snapshot(owner: StoredSession): ConversationSnapshot {
		const session = this.store.byId(owner.module_id, owner.id)!;
		const turns = this.store.turns(session.id);
		const messages = turns.flatMap(turn => this.messages(turn));
		const last = turns.findLast(turn => turn.status !== "running");
		return { version: conversationInterfaceVersion, moduleId: session.module_id, resourceId: session.resource_id, sessionId: session.id, revision: session.revision, messages,
			activeTurnId: turns.find(turn => turn.status === "running")?.id ?? null,
			lastTurn: last ? this.turnResult(last) : null };
	}

	private turnResult(turn: StoredTurn): ConversationTurnResult | null {
		return turn.status === "running" ? null : { turnId: turn.id, status: turn.status, ...(turn.error && { error: turn.error }) };
	}

	private messages(turn: StoredTurn) {
		const attachments = this.store.input(turn).flatMap(block => block.type === "image"
			? [{ attachmentId: block.attachment.attachmentId, mimeType: block.attachment.mediaType }] : []);
		const user = { id: `${turn.id}:user`, turnId: turn.id, role: "user" as const, text: turn.text, ...(attachments.length && { attachments }) };
		const toolResults = this.store.toolResults(turn.ordinal);
		const assistant = { id: `${turn.id}:assistant`, turnId: turn.id, role: "assistant" as const, text: turn.answer, ...(toolResults.length && { toolResults }) };
		return turn.answer || toolResults.length ? [user, assistant] : [user];
	}

	private subscribe(client: Client | undefined, sessionId: string): void {
		if (!client) return;
		let sessions = this.subscriptions.get(client);
		if (!sessions) this.subscriptions.set(client, sessions = new Set());
		sessions.add(sessionId);
	}

	private publish(session: StoredSession, turnId: string, revision: number, event: { kind: "delta"; text: string } | { kind: "finished"; snapshot: object }): void {
		this.core.broadcast({ event: "module.conversation", version: conversationInterfaceVersion, moduleId: session.module_id, resourceId: session.resource_id,
			sessionId: session.id, turnId, revision, ...event }, client => this.subscriptions.get(client)?.has(session.id) === true);
	}
}
