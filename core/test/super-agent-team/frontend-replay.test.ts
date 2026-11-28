import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { TeamEvent, TeamSnapshot } from "../../src/dsh/plugins/packages/super-agent-team/store-types.ts";

type Fixture = { snapshot: TeamSnapshot; pushes: {event: string; id: string; record: TeamEvent}[];
	expected: {cursor: number; completedTasks: number; deliverables: number} };

test("the documented snapshot and ordered pushes replay two live jobs through delivery", () => {
	const url = new URL("../../../docs/api/examples/super-agent-team.json", import.meta.url);
	const example: Fixture = JSON.parse(readFileSync(url, "utf8"));
	const tasks = new Map(example.snapshot.tasks.map(task => [task.id, task]));
	const files = new Map(example.snapshot.artifacts.map(file => [file.id, file]));
	let cursor = example.snapshot.cursor;
	assert.equal([...tasks.values()].filter(task => task.status === "running").length, 2);
	for (const {event, id, record} of example.pushes) {
		assert.equal(event, "modules.team.event");
		assert.equal(id, "super-agent-team");
		assert.equal(record.seq, ++cursor);
		if (record.data.task) {
			const task = record.data.task as TeamSnapshot["tasks"][number];
			tasks.set(task.id, task);
		}
		if (record.data.artifact) {
			const file = record.data.artifact as TeamSnapshot["artifacts"][number];
			assert.ok(file.consumes.length > 0);
			files.set(file.id, file);
		}
	}
	assert.equal([...tasks.values()].filter(task => task.status === "completed").length, example.expected.completedTasks);
	assert.equal(files.size, example.expected.deliverables);
	assert.equal(cursor, example.expected.cursor);
});
