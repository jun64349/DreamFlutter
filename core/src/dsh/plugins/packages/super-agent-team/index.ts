import type { Context } from "@deepseek-ai/cordis";
import type { DesktopModule } from "../../desktop-module.ts";
import { superAgentTeamBundle, teamEvent, teamResourceId, type TeamModuleHost } from "./manifest.ts";
import { TeamService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
	interface Context {
		dfSuperAgentTeam: DesktopModule;
	}
}

export const name = superAgentTeamBundle.manifest.name;
export const inject = ["dfDsh"];

export function apply(ctx: Context, host: TeamModuleHost): void {
	const team = new TeamService(host.core, host.llm, host.dataDir, record => host.publish(teamEvent, record), {
		available: () => host.memory.available(),
		context: prompt => host.memory.context(teamResourceId, prompt),
	});
	let closing: Promise<void> | undefined;
	const close = () => closing ??= Promise.resolve().then(() => team.close());
	ctx.effect(() => close);
	ctx.provide(superAgentTeamBundle.service, {
		activate: () => team.activate(),
		async deactivate() {
			try { await team.deactivate(); }
			finally { await close(); }
		},
		close,
		dataForDisable: () => undefined,
		snapshot: () => team.snapshot(),
		action: params => team.action(params),
		settings: params => team.settings(params),
	} satisfies DesktopModule);
}
