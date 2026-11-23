import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ModuleLinks, type describeProducts, type ModuleDataFormat, type ModuleDataLinks } from "../../src/dsh/capabilities/module-contracts.ts";
import type { Client } from "../../src/core.ts";
import type { DesktopModule } from "../../src/dsh/plugins/desktop-module.ts";
import { startContractHarness, expectRpcError } from "./harness.ts";

const docs = new URL("../../../docs/", import.meta.url);
const slug = (name: string) => name.toLowerCase().trim().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s+/g, "-");

test("each product declares the default capabilities and only transfers an explicitly previewed report", async t => {
	const release = await mkdtemp(join(tmpdir(), "df-interfaces-"));
	t.after(() => rm(release, { recursive: true, force: true }));
	const version = "2.0.0-preview.3";
	await writeFile(join(release, "build-info.json"), JSON.stringify({ version, build: "32", platform: "win32", arch: "x64" }));
	const packFeed = fileURLToPath(new URL("../../../scripts/package-curated-modules.mjs", import.meta.url));
	execFileSync(process.execPath, [packFeed, version, release], { windowsHide: true });
	const api = await startContractHarness(t, { dshWorkbench: true, updates: { appRoot: release } });
	const discover = () => api.call<ReturnType<typeof describeProducts>>("modules.contracts", {});
	const initial = await discover();
	assert.equal(initial.version, 1);
	const products = initial.modules.map(product => product.id);
	assert.deepEqual(products.sort(), ["butterfly", "experiment-compare", "learning-assistant", "pomodoro", "research-dossier", "workbench"]);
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
		assert.ok(product.foundation.memory.methods.includes("modules.conversation.memory.snapshot"));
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
	const study = "dreamflutter.study-material@1";
	const sourceId = "research-dossier", targetId = "learning-assistant";
	const optional = initial.modules.find(row => row.id === "pomodoro")!;
	assert.equal(optional.interfaces.links.status, "reserved");
	assert.equal(optional.foundation.agentLoop.status, "inactive");
	for (const id of [sourceId, targetId, "pomodoro"]) await api.call("plugins.install", {id});
	await api.call("plugins.sync", { directory: release });
	await api.call("plugins.install", { id: "experiment-compare" });
	const live = await discover();
	const dossier = live.modules.find(product => product.id === sourceId)!;
	assert.equal(dossier.foundation.agentLoop.status, "available");
	assert.deepEqual(dossier.interfaces.data.exports, [study]);
	assert.deepEqual(live.modules.find(row => row.id === targetId)!.interfaces.data.imports, [study]);
	const timer = live.modules.find(product => product.id === "pomodoro")!;
	assert.equal(timer.foundation.memory.status, "available");
	assert.equal(timer.interfaces.business.status, "available");
	const timerActions = timer.interfaces.business.actions.find(item => item.method === "modules.action")?.values;
	assert.deepEqual(timerActions, ["start", "pause", "resume", "reset"]);
	for (const [action, status] of [["start", "running"], ["pause", "paused"], ["resume", "running"], ["reset", "idle"]]) {
		const timerState = await api.call<{ status: string; phase: string }>("modules.action", {id:"pomodoro", action});
		assert.equal(timerState.status, status);
		assert.ok(timer.interfaces.business.states.find(item => item.field === "status")?.values.includes(timerState.status));
		assert.ok(timer.interfaces.business.states.find(item => item.field === "phase")?.values.includes(timerState.phase));
	}
	const experiments = live.modules.find(product => product.id === "experiment-compare")!.interfaces.business;
	const comparison = await api.call<{presets: {id: string; lowerIsBetter: boolean}[]}>("modules.state", {id:"experiment-compare"});
	const metric = comparison.presets[0]!;
	for (const [baseline, candidate, outcome] of [[2, 2, "same"], [2, metric.lowerIsBetter ? 1 : 3, "improved"], [2, metric.lowerIsBetter ? 3 : 1, "regressed"]]) {
		const { records } = await api.call<{records: {outcome: string}[]}>("modules.action", {id:"experiment-compare", action:"compare", title:"合成对照", metric:metric.id, baseline:[baseline], candidate:[candidate]});
		assert.equal(records[0]!.outcome, outcome);
		assert.ok(experiments.states[0]!.values.includes(records[0]!.outcome));
	}
	const source = await api.call<{sources: {id:string}[]}>("modules.action", {id:sourceId, action:"import", files:[
		{name:"甲组.txt",text:"高温时压力测得 16 MPa。"}, {name:"乙组.txt",text:"高温时压力测得 22 MPa。"},
	]});
	const report = await api.call<{reports:{id:string}[]}>("modules.research", {id:sourceId,sourceIds:source.sources.map(row => row.id),question:"两组的高温压力相差多少？"});
	const resourceId = report.reports[0]!.id;
	const owner = await api.call<{sessionId:string}>("modules.conversation.open", {moduleId:sourceId,resourceId});
	await api.call("modules.conversation.memory.remember",{moduleId:sourceId,sessionId:owner.sessionId,content:"只在科研里的内部标记",scope:"module"});
	const params = {sourceId,targetId,resourceId,schema:study};
	type Preview = {ticket:string;data:{title:string;text:string}};
	const preview = await api.call<Preview>("modules.links.preview",params);
	assert.deepEqual(Object.keys(preview.data).sort(), ["text","title"]);
	assert.match(preview.data.text,/甲组|乙组/);
	assert.ok(!preview.data.text.includes("内部标记"));
	const another = await api.connect();
	await expectRpcError(another.call("modules.links.apply",{ticket:preview.ticket}),"expired");
	await expectRpcError(api.call("modules.links.preview",{...params,schema:"dreamflutter.study-material@2"}),"incompatible");
	await expectRpcError(api.call("modules.links.preview",{...params,targetId:"pomodoro"}),"incompatible");
	const receipt = await api.call<{resourceId:string}>("modules.links.apply",{ticket:preview.ticket});
	assert.deepEqual(await api.call("modules.links.apply",{ticket:preview.ticket}),receipt);
	const previewAgain = await api.call<Preview>("modules.links.preview",params);
	assert.deepEqual(await api.call("modules.links.apply",{ticket:previewAgain.ticket}),receipt);
	const saved = await api.call<{record:{content:string}}>("modules.action",{id:targetId,action:"get",recordId:receipt.resourceId});
	assert.equal(saved.record.content,preview.data.text);
	await api.call("plugins.disable",{id:sourceId});
	assert.equal((await discover()).modules.find(product => product.id === sourceId)!.interfaces.business.status, "inactive");
	await expectRpcError(api.call("modules.links.apply",{ticket:preview.ticket}),"unavailable");
	await api.call("plugins.enable",{id:sourceId});
	await expectRpcError(api.call("modules.links.apply",{ticket:preview.ticket}),"conflict");
	const failed = await api.call<Preview>("modules.links.preview",params);
	await api.call("modules.action",{id:sourceId,action:"deleteReport",reportId:resourceId});
	await expectRpcError(api.call("modules.links.apply",{ticket:failed.ticket}),"not_found");
	const path = process.env.DREAMFLUTTER_INTERFACE_SAMPLE;
	if (path) await writeFile(path, JSON.stringify({version:1, discovery:live, preview:{params, result:preview}, receipt},null,2)+"\n");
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
