import type { Core } from "../../../../core.ts";
import type { ModuleBundle } from "../../catalog.ts";
import type { ModuleHost } from "../../desktop-module.ts";

export const teamId = "super-agent-team";
export const teamEvent = "modules.team.event";
export const teamResourceId = "module";
const dshVersion = "0.2.2-rc.5";
const stateDocs = "api/super-agent-team.md#modulesstate";
const actionDocs = "api/super-agent-team.md#modulesaction";
const eventDocs = "api/super-agent-team.md#modulesteamevent";

export interface TeamModuleHost extends ModuleHost {
	readonly core: Core;
}

export const superAgentTeamBundle = {
	id: teamId,
	title: "超级 Agent 团队",
	description: "在同一个对话里交办任务、查进度和领取成果。",
	service: "dfSuperAgentTeam",
	module: { id: teamId, view: teamId, settings: teamId },
	manifest: {
		name: "dreamflutter-super-agent-team",
		version: "1.0.0",
		engines: { dsh: dshVersion },
		exports: { ".": "./index.ts" },
		dsh: { bundle: { patch: "./cordis.patch.json" } },
		peerDependencies: { "@deepseek-ai/cordis": "4.1.0", "@deepseek-ai/dsh-llm": dshVersion },
		dreamflutter: {
			conversation: {
				protocol: "custom", runtime: { id: "dsh-super-agent-team", version: dshVersion },
				defaultResourceId: teamResourceId, memory: "required",
			},
			interfaces: {
				resource: "module",
				memory: "required",
				agentLoop: { methods: ["modules.action"], event: teamEvent },
				memoryMethods: [],
				state: ["modules.state"], commands: ["modules.action"], settings: ["modules.settings"],
				tasks: ["modules.action"], recovery: ["modules.action"], events: [teamEvent],
				business: {
					version: 1,
					states: [{ method: "modules.state", field: "tasks[].status",
						values: ["queued", "running", "pausing", "paused", "needs_recovery", "completed", "failed", "cancelled"], docs: stateDocs }],
					actions: [{ method: "modules.action", selector: "action", values: [
						"open", "send", "router.cancel", "events", "history", "task", "message", "artifact", "source.add", "source",
						"task.priority", "task.pause", "task.resume", "task.cancel", "recovery.resolve",
					], docs: actionDocs }],
					records: [
						{ method: "modules.state", fields: ["sessionId", "tasks", "sources"], docs: stateDocs },
						{ method: teamEvent, fields: ["id", "record"], docs: eventDocs },
					],
					docs: [stateDocs, actionDocs, eventDocs],
				},
			},
		},
	},
	extendHost: (core, host): TeamModuleHost => ({ ...host, core }),
} satisfies ModuleBundle;
