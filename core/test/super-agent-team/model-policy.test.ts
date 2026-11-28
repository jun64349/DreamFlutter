import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { snapshotTeamFiles } from "../../src/dsh/plugins/packages/super-agent-team/backup.ts";
import { selectTeamModel, TeamModelPolicy } from "../../src/dsh/plugins/packages/super-agent-team/model-policy.ts";
import { TeamStore } from "../../src/dsh/plugins/packages/super-agent-team/store.ts";
import type { Llm } from "../../src/modules/llm.ts";
import type { ModelPurpose } from "../../src/settings.ts";

function model(provider: string, id: string, contextWindow: number, reasoning = false, supportsImages = false): Model<never> {
	return {
		provider, id, name: id, api: "fixture" as never, baseUrl: "http://fixture.invalid", reasoning,
		contextWindow, maxTokens: 2048, input: supportsImages ? ["text", "image"] : ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

const small = model("fixture", "small", 8192);
const large = model("fixture", "large", 65536, true, true);
const group = { ...model("dreamflutter", "shared", 32768, true), api: "pi-virtual" as never };

async function source(root: string) {
	const state = { available: [small, large, group], router: small, worker: large };
	const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
	runtime.getAvailable = async () => state.available;
	const llm: Pick<Llm, "runtime" | "modelFor"> = {
		runtime: async () => runtime,
		modelFor: async (purpose: ModelPurpose, suppliedRuntime?: ModelRuntime) => {
			assert.equal(suppliedRuntime, runtime);
			const chosen = purpose === "title" ? state.router : state.worker;
			return state.available.includes(chosen) ? chosen : state.available[0];
		},
	};
	return { llm, runtime, state };
}

function openStore(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "df-team-model-policy-"));
	const store = TeamStore.open(root);
	t.after(() => {
		store.close();
		rmSync(root, { recursive: true, force: true });
	});
	return { store, root };
}

test("team model settings discover available models and merge field overrides by task kind", async t => {
	const { store, root } = openStore(t);
	const { llm } = await source(root);
	const policy = new TeamModelPolicy(store, llm, candidate =>
		candidate.id === "shared" ? { ...candidate, contextWindow: 24000 } : candidate,
	);
	const initial = await policy.settings({ id: "super-agent-team" });
	assert.equal(initial.version, 1);
	assert.deepEqual(initial.items.map(item => item.key), ["router", "worker", "research", "coding"]);
	assert.deepEqual(initial.defaults, { router: "fixture/small", worker: "fixture/large" });
	assert.deepEqual(initial.profiles, { router: {}, worker: {}, research: {}, coding: {} });
	assert.deepEqual(initial.models.find(candidate => candidate.id === "fixture/small")?.reasoningEfforts, ["off"]);
	assert.equal(initial.models.find(candidate => candidate.id === "dreamflutter/shared")?.contextWindow, 24000);
	assert.deepEqual(await policy.resolve("router"), {});
	assert.deepEqual(await policy.snapshot("worker"), { model: "fixture/large" });
	await policy.settings({ profile: "worker", patch: { reasoningEffort: "high", contextTokens: 12000 } });
	await policy.settings({ profile: "research", patch: { model: "dreamflutter/shared", reasoningEffort: "medium" } });
	assert.deepEqual(await policy.resolve("research"), { model: "dreamflutter/shared", reasoningEffort: "medium", contextTokens: 12000 });
	assert.deepEqual(await policy.resolve("coding", { model: "fixture/small", reasoningEffort: "off", contextTokens: 4096 }),
		{ model: "fixture/small", reasoningEffort: "off", contextTokens: 4096 });
	await policy.settings({ profile: "research", patch: { reasoningEffort: null } });
	assert.deepEqual(await policy.resolve("research"), { model: "dreamflutter/shared", reasoningEffort: "high", contextTokens: 12000 });
	assert.deepEqual((await policy.settings({})).profiles.research, { model: "dreamflutter/shared" });
	await assert.rejects(policy.snapshot("research", { contextTokens: 24001 }), { code: "bad_request" });
	await assert.rejects(policy.snapshot("research", { reasoningEffort: null }), { code: "bad_request" });
	await assert.rejects(policy.resolve("research", { model: "" }), { code: "bad_request" });
	await assert.rejects(policy.resolve("research", { unknown: 7 }), { code: "bad_request" });
	assert.equal(store.cursor(), 3);
	assert.deepEqual(store.events().map(event => [event.type, event.data.profile]), [
		["settings.changed", "worker"], ["settings.changed", "research"], ["settings.changed", "research"],
	]);
});

test("settings patches commit atomically and revalidate descendants and authenticated models", async t => {
	const { store, root } = openStore(t);
	const other = TeamStore.open(root);
	const { llm, state } = await source(root);
	const policy = new TeamModelPolicy(store, llm);
	const second = new TeamModelPolicy(other, llm);
	try {
		await Promise.all([
			policy.settings({ profile: "worker", patch: { model: "fixture/large" } }),
			second.settings({ profile: "worker", patch: { contextTokens: 9000 } }),
		]);
	} finally {
		other.close();
	}
	assert.deepEqual(store.modelProfiles().worker, { model: "fixture/large", contextTokens: 9000 });
	await policy.settings({ profile: "research", patch: { model: "fixture/small", contextTokens: 6000 } });
	const cursor = store.cursor();
	await assert.rejects(policy.settings({ profile: "worker", patch: { reasoningEffort: "high" } }), { code: "bad_request" });
	await assert.rejects(policy.settings({ profile: "research", patch: { contextTokens: null } }), { code: "bad_request" });
	await assert.rejects(policy.settings({ profile: "router", patch: { model: "fixture/unconfigured" } }), { code: "bad_request" });
	await assert.rejects(policy.settings({ profile: "router", patch: { contextTokens: 0 } }), { code: "bad_request" });
	await assert.rejects(policy.settings({ profile: "router" }), { code: "bad_request" });
	assert.equal(store.cursor(), cursor);
	assert.deepEqual(store.modelProfiles().worker, { model: "fixture/large", contextTokens: 9000 });
	state.available = [];
	assert.deepEqual((await policy.settings({})).models, []);
	await assert.rejects(policy.resolve("worker"), { code: "unavailable" });
	await policy.settings({ profile: "worker", patch: { model: null } });
	assert.deepEqual(store.modelProfiles().worker, { contextTokens: 9000 });
	await policy.settings({ profile: "worker", patch: { contextTokens: null } });
	assert.deepEqual(store.modelProfiles().worker, {});
	assert.deepEqual(await policy.snapshot("worker"), {});
});

test("an aborted settings request cannot write after discovering the catalog", async t => {
	const { store, root } = openStore(t);
	const { llm } = await source(root);
	const controller = new AbortController();
	const find = llm.modelFor;
	let markScanning!: () => void;
	let finishScanning!: () => void;
	const scanning = new Promise<void>(resolve => { markScanning = resolve; });
	const ready = new Promise<void>(resolve => { finishScanning = resolve; });
	llm.modelFor = async (purpose, runtime) => {
		markScanning();
		await ready;
		return find(purpose, runtime);
	};
	const policy = new TeamModelPolicy(store, llm);
	const pending = policy.settings({ profile: "router", patch: { model: "fixture/large" } }, controller.signal);
	await scanning;
	controller.abort();
	finishScanning();
	await assert.rejects(pending, { name: "AbortError" });
	assert.deepEqual(store.modelProfiles().router, {});
	assert.equal(store.cursor(), 0);
});

test("a frozen work order survives reopen, recovery and backup independently of later model settings", async t => {
	const { store, root } = openStore(t);
	const { llm, runtime, state } = await source(root);
	const policy = new TeamModelPolicy(store, llm);
	const legacyInput = { commandId: "old-request", title: "Old work order", instructions: "Read the manual" };
	const legacy = store.createTask(legacyInput);
	await policy.settings({ profile: "worker", patch: { contextTokens: 5000 } });
	const snapshot = await policy.snapshot("worker");
	const input = { commandId: "new-request", title: "New work order", instructions: "Review the manual",
		taskKind: "research" as const, profile: snapshot };
	const task = store.createTask(input);
	const request = { commandId: "router-dispatch", title: input.title, instructions: input.instructions, taskKind: input.taskKind };
	const dispatched = store.createTask({ ...request, profile: snapshot }, request);
	assert.deepEqual(snapshot, { model: "fixture/large", contextTokens: 5000 });
	state.worker = small;
	await policy.settings({ profile: "worker", patch: { contextTokens: 3000 } });
	assert.deepEqual(await policy.snapshot("worker"), { model: "fixture/small", contextTokens: 3000 });
	const attempt = store.startAttempt(task.id, { model: "fixture/large", workspace: "fixture-path" });
	const backupRoot = join(root, "backup");
	await snapshotTeamFiles(root, backupRoot);
	const restored = TeamStore.open(backupRoot);
	try {
		restored.recover();
		assert.equal(restored.getAttempt(attempt.id)?.status, "interrupted");
		assert.deepEqual(restored.getTask(task.id)?.profile, snapshot);
		assert.equal(restored.getTask(task.id)?.taskKind, "research");
		assert.deepEqual(restored.modelProfiles().worker, { contextTokens: 3000 });
		assert.deepEqual(restored.createTask(legacyInput), legacy);
		assert.deepEqual(restored.createTask(input), task);
		assert.deepEqual(restored.getCreatedTask(request.commandId, request), dispatched);
		assert.deepEqual(restored.createTask({ ...request, profile: await policy.snapshot("worker") }, request), dispatched);
		assert.throws(() => restored.getCreatedTask(request.commandId, { ...request, title: "Changed work order" }), { code: "conflict" });
		assert.throws(() => restored.createTask({ ...input, taskKind: "coding" }), { code: "conflict" });
		assert.throws(() => restored.createTask({ ...input, profile: { ...snapshot, contextTokens: 5001 } }), { code: "conflict" });
		const selected = await selectTeamModel(llm, "research", restored.getTask(task.id)!.profile!, runtime);
		assert.equal(selected?.id, "large");
		state.available = [small];
		await assert.rejects(selectTeamModel(llm, "research", snapshot, runtime), { code: "unavailable" });
	} finally {
		restored.close();
	}
});

test("team limits validate bounds, persist across reopens, and surface vision capability", async t => {
	const { store, root } = openStore(t);
	const { llm } = await source(root);
	const policy = new TeamModelPolicy(store, llm);
	const initial = await policy.settings({});
	assert.deepEqual(initial.limits, { workerMaxRounds: 24, maxParallel: 2 });
	assert.equal(initial.models.find(m => m.id === "fixture/small")?.supportsImages, false);
	assert.equal(initial.models.find(m => m.id === "fixture/large")?.supportsImages, true);

	await assert.rejects(policy.settings({ limits: { workerMaxRounds: 3 } }), { code: "bad_request" });
	await assert.rejects(policy.settings({ limits: { workerMaxRounds: 61 } }), { code: "bad_request" });
	await assert.rejects(policy.settings({ limits: { maxParallel: 0 } }), { code: "bad_request" });
	await assert.rejects(policy.settings({ limits: { maxParallel: 5 } }), { code: "bad_request" });
	await assert.rejects(policy.settings({ limits: { other: 1 } }), { code: "bad_request" });

	const cursor = store.cursor();
	const updated = await policy.settings({ limits: { workerMaxRounds: 48, maxParallel: 3 } });
	assert.deepEqual(updated.limits, { workerMaxRounds: 48, maxParallel: 3 });
	assert.equal(store.cursor(), cursor + 1);
	assert.deepEqual(store.events(cursor).map(e => e.type), ["settings.changed"]);

	const reopened = TeamStore.open(root);
	try {
		assert.deepEqual(reopened.teamLimits(), { workerMaxRounds: 48, maxParallel: 3 });
	} finally {
		reopened.close();
	}
});
