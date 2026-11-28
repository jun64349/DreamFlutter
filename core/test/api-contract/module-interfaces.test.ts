import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { ModuleLinks, type describeProducts, type ModuleDataFormat, type ModuleDataLinks } from "../../src/dsh/capabilities/module-contracts.ts";
import type { Client } from "../../src/core.ts";
import type { DesktopModule } from "../../src/dsh/plugins/desktop-module.ts";
import { startContractHarness, expectRpcError } from "./harness.ts";

const docs = new URL("../../../docs/", import.meta.url);
const slug = (name: string) => name.toLowerCase().trim().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s+/g, "-");

test("this build declares the shared capabilities for both built-ins and a discoverable team", async t => {
	const api = await startContractHarness(t, { dshWorkbench: true });
	const discover = () => api.call<ReturnType<typeof describeProducts>>("modules.contracts", {});
	const initial = await discover();
	assert.equal(initial.version, 1);
	const products = initial.modules.map(product => product.id);
	assert.deepEqual(products.sort(), ["butterfly", "super-agent-team", "workbench"]);
	const pluginList = await api.call<{plugins: {id: string; module?: {id: string}}[]}>("plugins.list");
	assert.deepEqual(pluginList.plugins.flatMap(row => row.module ? [row.module.id] : []).sort(), products);
	assert.deepEqual(initial.lifecyclePhases, ["not-installed", "disabled", "active", "unavailable"]);
	assert.deepEqual(initial.turnStates, ["running", "completed", "cancelled", "failed"]);
	const docsByPath = new Map<string, Set<string>>();
	const verifyReference = async (reference: string) => {
		const [path, anchor] = reference.split("#");
		assert.match(path!, /^api\/[\w-]+\.md$/);
		assert.ok(anchor, reference);
		if (!docsByPath.has(path!)) {
			const content = await readFile(new URL(path!, docs), "utf8");
			docsByPath.set(path!, new Set([...content.matchAll(/^#{1,6}\s+(.+)$/gm)].map(match => slug(match[1]!))));
		}
		assert.ok(docsByPath.get(path!)?.has(anchor), `Missing documentation anchor ${reference}`);
	};
	for (const product of initial.modules) {
		assert.deepEqual(Object.keys(product.foundation).sort(), ["agentLoop","memory","runtime"]);
		if (product.id === "super-agent-team") assert.deepEqual(product.foundation.memory.methods, []);
		else assert.ok(product.foundation.memory.methods.includes("modules.conversation.memory.snapshot"));
		assert.deepEqual(Object.keys(product.interfaces).sort(), ["business","commands","data","events","links","navigation","recovery","settings","state","tasks"]);
		const { business, state, commands, settings, tasks, recovery, events } = product.interfaces;
		assert.deepEqual(Object.keys(business).sort(), ["actions", "docs", "records", "states", "status", "version"]);
		assert.equal(business.version, 1);
		assert.equal(business.status, product.lifecycle.active ? "available" : "inactive");
		const methods = [...state.methods, ...commands.methods, ...settings.methods, ...tasks.methods, ...recovery.methods];
		for (const method of methods) assert.ok(api.core["methods"].has(method), `${product.id}: ${method}`);
		for (const entry of [...business.states, ...business.actions, ...business.records]) {
			assert.ok(methods.includes(entry.method) || events.names.includes(entry.method), `${product.id}: ${entry.method}`);
			await verifyReference(entry.docs);
		}
		for (const entry of business.actions) assert.equal(entry.values.length === 0, entry.selector === null, `${product.id}: ${entry.method}`);
		for (const reference of business.docs) await verifyReference(reference);
	}
	assert.equal(api.faux.state.callCount, 0, "discovering any of the products does not request a model");
	for (const product of initial.modules) {
		const status = product.id === "super-agent-team" ? "inactive" : "available";
		assert.equal(product.foundation.agentLoop.status, status);
		assert.equal(product.foundation.memory.status, status);
		assert.equal(product.interfaces.links.status, "reserved");
		assert.deepEqual(product.interfaces.data.exports, []);
		assert.deepEqual(product.interfaces.data.imports, []);
	}
	await expectRpcError(api.call("modules.links.preview", {
		sourceId: "workbench", targetId: "butterfly", resourceId: "module", schema: "fixture.record@1",
	}), "incompatible");
	await expectRpcError(api.call("modules.links.apply", { ticket: "missing" }), "expired");
	await api.call("plugins.disable", { id: "workbench" });
	const disabled = (await discover()).modules.find(product => product.id === "workbench")!;
	assert.equal(disabled.lifecycle.phase, "disabled");
	assert.equal(disabled.foundation.agentLoop.status, "inactive");
	assert.equal(disabled.interfaces.business.status, "inactive");
	assert.equal((await discover()).modules.find(product => product.id === "butterfly")?.lifecycle.phase, "active");
	await api.call("plugins.enable", { id: "workbench" });
	assert.equal((await discover()).modules.find(product => product.id === "workbench")?.lifecycle.phase, "active");
});

test("the link host accepts a new nested data format from the endpoints' declarations", t => {
	const schema = "fixture.timing-samples@2";
	const format = {
		id: schema, fields: { batch: true, readings: [{ elapsedMs: true, flags: [true] }] }, maxBytes: 256,
		validate(value) {
			return !!value && typeof value === "object" && "batch" in value && Number.isSafeInteger(value.batch) &&
				"readings" in value && Array.isArray(value.readings) && value.readings.length === 1 &&
				value.readings.every(reading => Number.isSafeInteger(reading.elapsedMs) && reading.elapsedMs >= 0 &&
					Array.isArray(reading.flags) && reading.flags.every((flag: unknown) => typeof flag === "boolean"));
		},
	} satisfies ModuleDataFormat;
	let elapsedMs = 120;
	let flags: unknown[] = [true, false];
	let imports = 0;
	const receipts = new Map<string, string>();
	const sourceData = () => ({ batch: 7, privateNote: "不应出现", readings: [{ elapsedMs, flags, file: "也不应出现" }] });
	const sourceLinks: ModuleDataLinks = { formats: [format], export: sourceData };
	const targetFormat = { ...format, fields: { readings: [{ flags: [true], elapsedMs: true }], batch: true } } satisfies ModuleDataFormat;
	let accepted: ModuleDataFormat = targetFormat;
	const targetLinks: ModuleDataLinks = {
		get formats() { return [accepted]; },
		import(_schema, data, transferId) {
			assert.deepEqual(data, { batch: 7, readings: [{ elapsedMs, flags }] });
			imports++;
			const resourceId = receipts.get(transferId) ?? `accepted-${receipts.size + 1}`;
			receipts.set(transferId, resourceId);
			return { resourceId };
		},
	};
	const asModule = (links: ModuleDataLinks): DesktopModule => ({ links, activate() {}, deactivate() {}, dataForDisable: () => undefined,
		snapshot: () => ({}), action: () => ({}), settings: () => ({}) });
	const source = asModule(sourceLinks), target = asModule(targetLinks);
	const createHost = () => new ModuleLinks(id => id === "source" ? source : target,
		id => id === "source" ? { exports: [schema] } : id === "target" ? { imports: [schema] } : {});
	const host = createHost();
	const client = (id: string): Client => ({ id, attached: new Set(), send() {} });
	const owner = client("owner"), stranger = client("stranger");
	const request = { sourceId: "source", targetId: "target", resourceId: "sample-batch", schema };
	const preview = host.preview(request, owner);
	assert.deepEqual(preview.data, { batch: 7, readings: [{ elapsedMs: 120, flags: [true, false] }] });
	assert.throws(() => host.apply({ ticket: preview.ticket }, stranger), { code: "expired" });
	assert.throws(() => host.preview({ ...request, schema: "fixture.timing-samples@1" }, owner), { code: "incompatible" });
	const receipt = host.apply({ ticket: preview.ticket }, owner);
	assert.deepEqual(host.apply({ ticket: preview.ticket }, owner), receipt);
	assert.equal(imports, 1);
	const restarted = createHost();
	const fresh = restarted.preview(request, owner);
	assert.deepEqual(restarted.apply({ ticket: fresh.ticket }, owner), receipt);
	assert.equal(receipts.size, 1);
	elapsedMs = 160;
	assert.throws(() => host.apply({ ticket: preview.ticket }, owner), { code: "conflict" });
	flags = ["非布尔值"];
	assert.throws(() => host.preview(request, owner), { code: "incompatible" });
	flags = Array<boolean>(100).fill(false);
	assert.throws(() => host.preview(request, owner), { code: "incompatible" });
	flags = [true];
	accepted = { ...targetFormat, fields: { ...targetFormat.fields, readings: [{ flags: [true], elapsedMs: true, unresolved: true }] } };
	assert.throws(() => host.preview(request, owner), { code: "incompatible" });
	accepted = targetFormat;
	const expiring = host.preview(request, owner);
	t.mock.method(Date, "now", () => expiring.expires);
	assert.throws(() => host.apply({ ticket: expiring.ticket }, owner), { code: "expired" });
});
