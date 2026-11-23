import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import * as experiment from "../src/dsh/plugins/packages/experiment-compare/index.ts";
import presets from "../../scripts/curated-modules/experiment-compare.1.0.0.json" with { type: "json" };
import update from "../../scripts/curated-modules/experiment-compare.1.0.1.json" with { type: "json" };

test("a metric resource update preserves original inputs, units and zero-baseline results", async () => {
	const ctx = new Context();
	ctx.provide("dfDsh", {} as never);
	let saved: unknown;
	const host = (curatedData: unknown) => ({
		curatedData, savedData: saved,
		save: (next: unknown) => { saved = next; }, changed() {},
	});
	const installed = ctx.plugin(experiment, host(presets));
	await installed;
	try {
		const service = ctx.get("dfExperimentCompare")!;
		const action = { action: "compare", title: "重试后耗时", metric: "latency", baseline: [30, 60], candidate: [20, 40] };
		const result = service.action(action) as { records: { before: number; after: number; percent: number; outcome: string }[] };
		assert.equal(result.records[0]?.before, 45);
		assert.equal(result.records[0]?.after, 30);
		assert.equal(result.records[0]?.outcome, "improved");
		assert.ok(Math.abs(result.records[0]!.percent + 100 / 3) < 1e-12);
		assert.throws(() => service.action({ ...action, baseline: [Infinity] }), /测量值/);
		service.action({ ...action, metric: "throughput", baseline: [0], candidate: [10] });
	} finally { await installed.dispose(); }
	const patched = ctx.plugin(experiment, host(update));
	await patched;
	try {
		const service = ctx.get("dfExperimentCompare")!;
		const state = service.snapshot() as { records: { id: string; outcome: string; percent: number | null; baseline: number[] }[]; presets: { id: string }[] };
		assert.ok(state.presets.some(p => p.id === "recovery"));
		assert.deepEqual(state.records.map(r => r.baseline), [[0], [30, 60]]);
		assert.equal(state.records[0]?.percent, null);
		assert.equal(state.records[0]?.outcome, "improved");
		const next = service.action({ action: "remove", recordId: state.records[0]?.id }) as { records: unknown[] };
		assert.equal(next.records.length, 1);
	} finally { await patched.dispose(); }
});
