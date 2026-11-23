import type { Context } from "@deepseek-ai/cordis";
import type { DesktopModule, ModuleHost } from "../../desktop-module.ts";
import { PomodoroReview } from "./review.ts";
import { PomodoroTimer } from "./timer.ts";

declare module "@deepseek-ai/cordis" {
	interface Context {
		dfPomodoro: DesktopModule;
	}
}

export const name = "dreamflutter-pomodoro";
export const inject = ["dfDsh"];

export function apply(ctx: Context, host: ModuleHost): void {
	const timer = new PomodoroTimer(host);
	const review = new PomodoroReview(host.llm);
	const deactivate = () => {
		timer.deactivate();
		review.invalidate();
	};
	ctx.effect(() => deactivate);
	ctx.provide("dfPomodoro", {
		activate: () => timer.activate(),
		deactivate,
		dataForDisable: () => timer.dataForDisable(),
		snapshot: () => timer.snapshot(),
		action: (params) => timer.action(params),
		settings: (params) => timer.settings(params),
		review: () => review.run(timer.snapshot()),
	} satisfies DesktopModule);
}
