import { createHash, randomUUID } from "node:crypto";
import { requireStr, RpcError, type Client, type Params } from "../../core.ts";
import { builtinCatalog, catalog } from "../plugins/catalog.ts";
import type { DesktopModule } from "../plugins/desktop-module.ts";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export interface ModuleDataFields { readonly [field: string]: ModuleDataProjection }
export type ModuleDataProjection = true | ModuleDataFields | readonly [ModuleDataProjection];
export interface ModuleDataFormat {
	readonly id: string;
	readonly fields: ModuleDataFields;
	readonly maxBytes: number;
	validate(data: unknown): boolean;
}
export interface ModuleDataLinks {
	readonly formats: readonly ModuleDataFormat[];
	export?: (schema: string, resourceId: string) => unknown;
	import?: (schema: string, data: unknown, transferId: string) => { resourceId: string };
}

export interface BusinessDefinition {
	version: number;
	states: readonly { method: string; field: string; values: readonly (string | boolean | null)[]; docs: string }[];
	actions: readonly { method: string; selector: string | null; values: readonly string[]; docs: string }[];
	records: readonly { method: string; fields: readonly string[]; docs: string }[];
	docs: readonly string[];
}

export interface ModuleInterfaceDeclaration {
	resource?: string;
	memory?: string;
	agentLoop?: { methods: readonly string[]; event: string };
	memoryMethods?: readonly string[];
	state?: string[];
	commands?: string[];
	settings?: string[];
	tasks?: string[];
	recovery?: string[];
	events?: string[];
	exports?: string[];
	imports?: string[];
	business?: BusinessDefinition;
}
interface Product {
	id: string; version: string; installed: boolean; enabled: boolean; active: boolean; restartRequired: boolean;
	module?: { id: string; view: string; settings?: string };
	conversation?: { version: number; runtime: { id: string; version: string }; memory?: string; memoryAvailable?: boolean };
}

function declaration(id: string): ModuleInterfaceDeclaration {
	const builtin = builtinCatalog.find(entry => entry.id === id);
	if (builtin) return builtin.interfaces;
	const bundle = catalog.find(entry => entry.module?.id === id);
	return bundle?.manifest.dreamflutter?.interfaces ?? {};
}

/** Describes the installed combination without invoking any capability or reading business data. */
export function dataInterfaces(id: string) {
	const definition = declaration(id);
	return { version: 1, visibility: "module", exports: definition.exports ?? [], imports: definition.imports ?? [] };
}

const reservedBusiness: BusinessDefinition = { version: 1, states: [], actions: [], records: [], docs: [] };

export function describeProducts(rows: readonly Product[]) {
	return { version: 1, lifecyclePhases: ["not-installed", "disabled", "active", "unavailable"],
		turnStates: ["running", "completed", "cancelled", "failed"], modules: rows.filter(row => row.module).map(row => {
		const definition = declaration(row.id);
		const business = definition.business ?? reservedBusiness;
		const businessStatus = business.states.length || business.actions.length || business.records.length
			? row.active ? "available" : "inactive" : "reserved";
		const phase = !row.installed ? "not-installed" : row.active ? "active" : row.enabled ? "unavailable" : "disabled";
		const capability = row.conversation;
		const state = !row.active ? "inactive" : capability ? "available" : "unavailable";
		const agentLoop = definition.agentLoop ?? {
			methods: ["modules.conversation.open", "modules.conversation.send", "modules.conversation.cancel"], event: "module.conversation",
		};
		const group = (methods: readonly string[]) => ({
			status: methods.length ? row.active ? "available" : "inactive" : "reserved", methods,
		});
		return {
			id: row.id, version: row.version, contractVersion: 1,
			lifecycle: { phase, installed: row.installed, enabled: row.enabled, active: row.active, restartRequired: row.restartRequired },
			foundation: {
				agentLoop: { version: 1, status: state, resource: definition.resource ?? "module", ...agentLoop },
				runtime: { version: 1, status: state, selection: capability?.runtime ?? null, configuredBy: "distribution" },
				memory: { version: 1, status: !row.active ? "inactive" : capability?.memoryAvailable ? "available" : "unavailable",
					dependency: capability?.memory ?? definition.memory ?? "optional",
					methods: definition.memoryMethods ?? ["modules.conversation.memory.snapshot", "modules.conversation.memory.list", "modules.conversation.memory.remember"], snapshot: "on-turn",
					scopes: ["explicit-personal", "module", "resource"] },
			},
			interfaces: {
				business: { ...business, status: businessStatus },
				state: group(definition.state ?? ["modules.state"]),
				commands: group(definition.commands ?? []), settings: group(definition.settings ?? []),
				tasks: group(definition.tasks ?? []),
				recovery: group(definition.recovery ?? []),
				events: { host: ["plugins.changed"], status: row.active ? "available" : "inactive",
					names: [...new Set([agentLoop.event, ...(definition.events ?? ["modules.changed"])])] },
				navigation: { status: row.active ? "available" : "inactive", view: row.module!.view, sidebar: "module", settings: row.module!.settings ?? null },
				data: dataInterfaces(row.id),
				links: { status: definition.exports?.length || definition.imports?.length ? row.active ? "available" : "inactive" : "reserved",
					methods: ["modules.links.preview", "modules.links.apply"] },
			},
		};
	}) };
}

interface Link {
	sourceId: string; targetId: string; resourceId: string; schema: string;
}
type Capability = { exports?: readonly string[]; imports?: readonly string[] };
type LinkReceipt = { version: 1; moduleId: string; resourceId: string; schema: string };
interface Ticket extends Link {
	fingerprint: string; expires: number; source: WeakRef<DesktopModule>; target: WeakRef<DesktopModule>; receipt?: LinkReceipt;
}

function incompatibleFormat(): never {
	throw new RpcError("incompatible", "资料不符合双方声明的版本和数据格式。");
}

function fieldsOf(shape: ModuleDataProjection): shape is ModuleDataFields {
	return typeof shape === "object" && !Array.isArray(shape);
}

function sameProjection(first: ModuleDataProjection, second: ModuleDataProjection): boolean {
	if (first === second) return true;
	if (fieldsOf(first) && fieldsOf(second)) {
		const keys = Object.keys(first);
		return keys.length === Object.keys(second).length && keys.every(key => Object.hasOwn(second, key) && sameProjection(first[key]!, second[key]!));
	}
	return Array.isArray(first) && Array.isArray(second) && sameProjection(first[0], second[0]);
}

function project(value: unknown, shape: ModuleDataProjection): JsonValue {
	if (shape === true && (value === null || typeof value === "boolean" || typeof value === "string" || typeof value === "number" && Number.isFinite(value))) return value;
	if (Array.isArray(shape) && Array.isArray(value)) return Array.from(value, item => project(item, shape[0]));
	if (fieldsOf(shape) && value && typeof value === "object" && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		return Object.fromEntries(Object.keys(shape).sort().flatMap(key => Object.hasOwn(record, key) ? [[key, project(record[key], shape[key]!)]] : []));
	}
	return incompatibleFormat();
}

function registeredFormat(links: ModuleDataLinks, id: string): ModuleDataFormat {
	const matching = (links.formats ?? []).filter(format => format.id === id);
	const format = matching[0];
	if (!format || matching.length !== 1 || !/^[a-z][a-z0-9_.-]*@[1-9]\d*$/.test(id) ||
		!Number.isSafeInteger(format.maxBytes) || format.maxBytes <= 0) return incompatibleFormat();
	return format;
}

/** The window previews exactly what will cross the module boundary; no peer gets a database or a generic RPC proxy. */
export class ModuleLinks {
	private readonly tickets = new WeakMap<Client, Map<string, Ticket>>();
	constructor(resolve: (id: string) => DesktopModule, declared: (id: string) => Capability = declaration) {
		this.module = resolve;
		this.declared = declared;
	}
	private readonly module: (id: string) => DesktopModule;
	private readonly declared: (id: string) => Capability;

	private read(link: Link) {
		const {sourceId, targetId, resourceId, schema} = link;
		if (sourceId === targetId || !this.declared(sourceId).exports?.includes(schema) || !this.declared(targetId).imports?.includes(schema)) {
			throw new RpcError("incompatible", "这两个模块没有相同版本的资料接口。");
		}
		const source = this.module(sourceId), target = this.module(targetId);
		if (!source.links?.export || !target.links?.import) throw new RpcError("unavailable", "模块的资料接口尚未就绪。");
		const exported = registeredFormat(source.links, schema), imported = registeredFormat(target.links, schema);
		if (!sameProjection(exported.fields, imported.fields)) return incompatibleFormat();
		const data = project(source.links.export(schema, resourceId), exported.fields);
		const serialized = JSON.stringify(data);
		if (Buffer.byteLength(serialized) > Math.min(exported.maxBytes, imported.maxBytes) ||
			!exported.validate(JSON.parse(serialized)) || !imported.validate(JSON.parse(serialized))) return incompatibleFormat();
		return { data, source, target, fingerprint: createHash("sha256").update(serialized).digest("hex") };
	}

	preview(params: Params, client?: Client) {
		if (!client) throw new RpcError("forbidden", "请从梦蝶窗口选择要传递的资料。");
		const link: Link = { sourceId: requireStr(params.sourceId, "sourceId"), targetId: requireStr(params.targetId, "targetId"),
			resourceId: requireStr(params.resourceId, "resourceId"), schema: requireStr(params.schema, "schema") };
		const { data, source, target, fingerprint } = this.read(link);
		const tickets = this.tickets.get(client) ?? new Map<string, Ticket>();
		this.tickets.set(client, tickets);
		const now = Date.now();
		for (const [id, item] of tickets) if (item.expires <= now) tickets.delete(id);
		if (tickets.size >= 32) tickets.delete(tickets.keys().next().value!);
		const ticket = randomUUID(), expires = now + 300000;
		tickets.set(ticket, { ...link, source: new WeakRef(source), target: new WeakRef(target), fingerprint, expires });
		return { version: 1, ...link, ticket, expires, data };
	}

	apply(params: Params, client?: Client) {
		const ticket = requireStr(params.ticket, "ticket");
		const previous = client && this.tickets.get(client)?.get(ticket);
		if (!previous || previous.expires <= Date.now()) throw new RpcError("expired", "请重新预览这份资料。");
		const { data, source, target, fingerprint } = this.read(previous);
		if (source !== previous.source.deref() || target !== previous.target.deref() || fingerprint !== previous.fingerprint) {
			throw new RpcError("conflict", "模块或资料已变更，请重新预览。");
		}
		if (!previous.receipt) {
			// The target uses this stable key for retries through another preview or after restart.
			const transferId = createHash("sha256").update(JSON.stringify([previous.sourceId, previous.targetId, previous.resourceId, previous.schema, fingerprint])).digest("hex");
			const receipt = target.links!.import!(previous.schema, data, transferId);
			previous.receipt = { version: 1, moduleId: previous.targetId, resourceId: receipt.resourceId, schema: previous.schema };
		}
		return previous.receipt;
	}
}
