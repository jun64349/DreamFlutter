import type { Context } from "@deepseek-ai/cordis";
import type { DesktopModule, ModuleHost } from "../../desktop-module.ts";
import { ResearchDossier } from "./dossier.ts";
import { evidencePlugin, synthesisPlugin } from "./pipeline.ts";

declare module "@deepseek-ai/cordis" {
	interface Context {
		dfResearchDossier: DesktopModule;
	}
}

export const name = "dreamflutter-research-dossier";
export const inject = ["dfDsh", "llm", "tokenMeter"];

const workspacePlugin = {
	name: "dreamflutter-research-workspace",
	inject: ["dfResearchSynthesis"],
	apply(ctx: Context, host: ModuleHost): void {
		const dossier = new ResearchDossier(host, ctx.dfResearchSynthesis);
		ctx.effect(() => () => dossier.deactivate());
		ctx.provide("dfResearchDossier", dossier);
	},
};

export async function apply(ctx: Context, host: ModuleHost): Promise<void> {
	const scope = ctx.isolate("dfResearchEvidence").isolate("dfResearchSynthesis");
	await scope.plugin(evidencePlugin);
	await scope.plugin(synthesisPlugin, host.llm);
	await scope.plugin(workspacePlugin, host);
}
