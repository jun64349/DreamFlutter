import type { Context } from "@deepseek-ai/cordis";
import type { DesktopModule, ModuleHost } from "../../desktop-module.ts";
import { LearningAssistant } from "./learning.ts";

declare module "@deepseek-ai/cordis" {
	interface Context {
		dfLearningAssistant: DesktopModule;
	}
}

export const name = "dreamflutter-learning-assistant";
export const inject = ["dfDsh"];

export function apply(ctx: Context, host: ModuleHost): void {
	const learning = new LearningAssistant(host);
	ctx.effect(() => () => learning.deactivate());
	ctx.provide("dfLearningAssistant", learning);
}
