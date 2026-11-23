import { RpcError, type Params } from "../../../../core.ts";
import type { ModuleHost } from "../../desktop-module.ts";

export type PomodoroPhase = "focus" | "break";
export type PomodoroStatus = "idle" | "running" | "paused" | "completed";

export interface PomodoroState {
	phase: PomodoroPhase;
	status: PomodoroStatus;
	durationMs: number;
	remainingMs: number;
	endsAt: number | null;
	focusMinutes: number;
	breakMinutes: number;
	completedFocus: number;
}

const minute = 60_000;
const focusLimit = 120;
const breakLimit = 60;

function isPhase(value: unknown): value is PomodoroPhase {
	return value === "focus" || value === "break";
}

function integerBetween(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function storedState(data: unknown): PomodoroState {
	if (data === undefined) {
		return { phase: "focus", status: "idle", durationMs: 25 * minute, remainingMs: 25 * minute,
			endsAt: null, focusMinutes: 25, breakMinutes: 5, completedFocus: 0 };
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("番茄钟记录格式无效");
	const state = data as Partial<PomodoroState>;
	const { phase, status, durationMs, remainingMs, endsAt, focusMinutes, breakMinutes, completedFocus } = state;
	if (!isPhase(phase) || (status !== "idle" && status !== "running" && status !== "paused" && status !== "completed") ||
		!integerBetween(durationMs, minute, (phase === "focus" ? focusLimit : breakLimit) * minute) ||
		!integerBetween(remainingMs, 0, durationMs) ||
		(status === "running" ? !integerBetween(endsAt, 1, Number.MAX_SAFE_INTEGER) : endsAt !== null) ||
		(status === "idle" && remainingMs !== durationMs) ||
		(status === "completed" ? remainingMs !== 0 : remainingMs === 0) ||
		!integerBetween(focusMinutes, 1, focusLimit) || !integerBetween(breakMinutes, 1, breakLimit) ||
		!integerBetween(completedFocus, 0, Number.MAX_SAFE_INTEGER)) throw new Error("番茄钟记录格式无效");
	return { phase, status, durationMs, remainingMs, endsAt: endsAt ?? null, focusMinutes, breakMinutes, completedFocus };
}

function minutesSetting(value: unknown, current: number, label: string, max: number): number {
	if (value === undefined) return current;
	if (!integerBetween(value, 1, max)) throw new RpcError("bad_request", `${label}需要填写 1 到 ${max} 之间的整数分钟。`);
	return value;
}

export class PomodoroTimer {
	private readonly host: Pick<ModuleHost, "savedData" | "save" | "changed">;
	private current: PomodoroState;
	private active = false;
	private timeout?: NodeJS.Timeout;

	constructor(host: Pick<ModuleHost, "savedData" | "save" | "changed">) {
		this.host = host;
		this.current = storedState(host.savedData);
	}

	activate(): void {
		this.active = true;
		this.arm();
	}

	deactivate(): void {
		this.active = false;
		clearTimeout(this.timeout);
		this.timeout = undefined;
	}

	/** Disabling must persist the frozen timestamp in the same write as the plugin selection. */
	dataForDisable(): PomodoroState | undefined {
		const now = Date.now();
		const { endsAt } = this.current;
		if (endsAt === null) return undefined;
		return this.finishedAt(now) ?? { ...this.current, status: "paused", endsAt: null, remainingMs: this.remainingAt(now) };
	}

	snapshot(): PomodoroState {
		const now = Date.now();
		this.settle(now);
		return this.snapshotAt(now);
	}

	action({ action, phase }: Params): PomodoroState {
		if (phase !== undefined && (action !== "start" || !isPhase(phase))) {
			throw new RpcError("bad_request", "开始时可以选择专注或休息。");
		}
		const now = Date.now();
		this.settle(now);
		const state = this.current;
		switch (action) {
			case "start": {
				const chosen = isPhase(phase) ? phase : state.phase;
				if (state.status === "running" && chosen === state.phase) break;
				if (state.endsAt !== null || state.status === "paused") throw new RpcError("conflict", "请先结束当前计时。");
				const durationMs = (chosen === "focus" ? state.focusMinutes : state.breakMinutes) * minute;
				this.commit({ ...state, phase: chosen, status: "running", durationMs, remainingMs: durationMs, endsAt: now + durationMs });
				break;
			}
			case "pause":
				if (state.status === "paused") break;
				if (state.endsAt === null) throw new RpcError("conflict", "现在没有正在运行的计时。");
				this.commit({ ...state, status: "paused", remainingMs: this.remainingAt(now), endsAt: null });
				break;
			case "resume":
				if (state.status === "running") break;
				if (state.status !== "paused") throw new RpcError("conflict", "现在没有暂停的计时。");
				this.commit({ ...state, status: "running", endsAt: now + state.remainingMs });
				break;
			case "reset":
				if (state.status !== "idle") this.commit(this.idle(state));
				break;
			default:
				throw new RpcError("bad_request", "不支持这个计时操作。");
		}
		return this.snapshotAt(now);
	}

	settings({ focusMinutes, breakMinutes }: Params): PomodoroState {
		const nextFocus = minutesSetting(focusMinutes, this.current.focusMinutes, "专注时长", focusLimit);
		const nextBreak = minutesSetting(breakMinutes, this.current.breakMinutes, "休息时长", breakLimit);
		const now = Date.now();
		this.settle(now);
		const state = this.current;
		if (nextFocus !== state.focusMinutes || nextBreak !== state.breakMinutes) {
			const next = { ...state, focusMinutes: nextFocus, breakMinutes: nextBreak };
			this.commit(next.status === "idle" ? this.idle(next) : next);
		}
		return this.snapshotAt(now);
	}

	private idle(state: PomodoroState): PomodoroState {
		const durationMs = (state.phase === "focus" ? state.focusMinutes : state.breakMinutes) * minute;
		return { ...state, status: "idle", durationMs, remainingMs: durationMs, endsAt: null };
	}

	private remainingAt(now: number): number {
		const { endsAt, durationMs, remainingMs } = this.current;
		return endsAt === null ? remainingMs : Math.max(0, Math.min(endsAt - now, durationMs));
	}

	private snapshotAt(now: number): PomodoroState {
		return { ...this.current, remainingMs: this.remainingAt(now) };
	}

	private finishedAt(now: number): PomodoroState | undefined {
		const { endsAt, phase, completedFocus } = this.current;
		if (endsAt === null || endsAt > now) return undefined;
		return { ...this.current, status: "completed", remainingMs: 0, endsAt: null,
			completedFocus: phase === "focus" ? completedFocus + 1 : completedFocus };
	}

	private settle(now: number): void {
		const finished = this.finishedAt(now);
		if (finished) this.commit(finished);
	}

	private commit(state: PomodoroState): void {
		this.host.save(state);
		this.current = state;
		this.arm();
		this.host.changed();
	}

	private arm(retryAfter?: number): void {
		clearTimeout(this.timeout);
		const { endsAt } = this.current;
		if (!this.active || endsAt === null) {
			this.timeout = undefined;
			return;
		}
		const delay = retryAfter ?? Math.min(this.current.durationMs, Math.max(0, endsAt - Date.now()));
		this.timeout = setTimeout(() => {
			if (!this.active) return;
			try {
				const finished = this.finishedAt(Date.now());
				if (finished) this.commit(finished);
				else this.arm();
			} catch {
				// Maintenance or a temporarily unwritable profile can delay settlement.
				this.arm(1000);
			}
		}, delay);
		this.timeout.unref();
	}
}
