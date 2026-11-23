import assert from "node:assert/strict";
import test from "node:test";
import { PomodoroTimer, type PomodoroState } from "../src/dsh/plugins/packages/pomodoro/timer.ts";

function profile(initial?: PomodoroState) {
	let saved = initial;
	let changes = 0;
	const host = {
		get savedData() { return saved; },
		save(value: unknown) { saved = structuredClone(value as PomodoroState); },
		changed() { changes++; },
	};
	return { host, get changes() { return changes; } };
}

test("a deadline survives restart, frozen time survives disable, and completion counts once", t => {
	const db = profile();
	let now = Date.UTC(2026, 0, 1);
	t.mock.method(Date, "now", () => now);
	let clock = new PomodoroTimer(db.host);
	clock.settings({ focusMinutes: 1, breakMinutes: 2 });
	const start = clock.action({ action: "start", phase: "focus" });
	now += 20_000;
	clock = new PomodoroTimer(db.host);
	assert.equal(clock.snapshot().remainingMs, 40_000);
	assert.equal(clock.action({ action: "start" }).endsAt, start.endsAt);
	const disabled = clock.dataForDisable();
	assert.equal(disabled?.status, "paused");
	db.host.save(disabled);
	now += 3_600_000;
	clock = new PomodoroTimer(db.host);
	assert.equal(clock.snapshot().remainingMs, 40_000);
	clock.action({ action: "resume" });
	now += 40_001;
	clock = new PomodoroTimer(db.host);
	assert.equal(clock.snapshot().status, "completed");
	assert.equal(clock.snapshot().completedFocus, 1);
	assert.equal(new PomodoroTimer(db.host).snapshot().completedFocus, 1);
	clock.action({ action: "start", phase: "break" });
	now += 120_000;
	assert.equal(clock.snapshot().completedFocus, 1);
	assert.equal(clock.action({ action: "reset" }).remainingMs, 120_000);
});

test("an active timer publishes completion without polling, even on restoring an expired deadline", async () => {
	const base = profile();
	const initial = new PomodoroTimer(base.host).action({ action: "start" });
	const saved = profile({ ...initial, endsAt: Date.now() - 1 });
	let publish!: () => void;
	let guard: NodeJS.Timeout;
	const updated = new Promise<void>((resolve, reject) => {
		publish = resolve;
		guard = setTimeout(() => reject(new Error("no completion event")), 3000);
	});
	const timer = new PomodoroTimer({ ...saved.host, changed: publish });
	try {
		timer.activate();
		await updated;
		assert.equal(saved.host.savedData?.completedFocus, 1);
		assert.equal(timer.snapshot().endsAt, null);
	} finally {
		timer.deactivate();
		clearTimeout(guard!);
	}
});

test("invalid settings and writes leave the last usable timer intact", () => {
	const db = profile();
	const clock = new PomodoroTimer(db.host);
	const initial = clock.snapshot();
	assert.throws(() => clock.settings({ focusMinutes: 15, breakMinutes: 61 }));
	assert.deepEqual(clock.snapshot(), initial);
	const failure = new PomodoroTimer({ ...db.host, save: () => { throw new Error("disk full"); } });
	assert.throws(() => failure.action({ action: "start" }), /disk full/);
	assert.deepEqual(failure.snapshot(), initial);
	assert.equal(db.changes, 0);
});
