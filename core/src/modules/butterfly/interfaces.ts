import { GOAL_STATUSES } from "../goals/types.ts";

/** Built-in product surface; the host supplies all foundation and lifecycle contracts. */
export const interfaces = {
	state: ["butterfly.info", "butterfly.outbox"],
	commands: ["slot.open", "slot.send", "butterfly.import", "butterfly.handOff", "butterfly.prepare", "butterfly.start", "butterfly.answer", "butterfly.cancel"],
	settings: [],
	tasks: ["butterfly.chat.tasks", "butterfly.chat.artifact", "goals.control", "butterfly.tasks"],
	recovery: ["butterfly.recovery", "butterfly.resolveRecovery"],
	events: ["slot.changed", "slot.record", "butterfly.outbox", "butterfly.delivery", "butterfly.prepared", "butterfly.recovery.changed", "tasks.changed"],
	business: {
		version: 1,
		states: [
			{ method: "butterfly.chat.tasks", field: "[].status", values: [...GOAL_STATUSES, "uncertain"], docs: "api/butterfly.md#butterflychattasks" },
			{ method: "butterfly.chat.tasks", field: "[].delivery.state", values: ["planned", "running", "completed", "failed", "uncertain"], docs: "api/butterfly.md#butterflychattasks" },
			{ method: "butterfly.tasks", field: "[].status", values: ["in_progress", "waiting", "completed", "failed"], docs: "api/butterfly.md#butterflytasks" },
			{ method: "butterfly.tasks", field: "[].intent.state", values: ["waiting", "needs_input", "starting"], docs: "api/butterfly.md#butterflytasks" },
			{ method: "butterfly.prepare", field: "state", values: ["waiting", "needs_input"], docs: "api/butterfly.md#butterflyprepare" },
		],
		actions: [
			{ method: "slot.open", selector: null, values: [], docs: "api/sessions.md#slotopen" },
			{ method: "slot.send", selector: "record.type", values: ["prompt", "steer", "follow_up", "abort"], docs: "api/sessions.md#slotsend" },
			{ method: "goals.control", selector: "action", values: ["pause", "stop_run", "cancel", "resume", "emergency", "clear_emergency"], docs: "api/goals-schedules.md#goalscontrol" },
			{ method: "butterfly.import", selector: null, values: [], docs: "api/butterfly.md#butterflyimport" },
			{ method: "butterfly.handOff", selector: null, values: [], docs: "api/butterfly.md#butterflyhandoff" },
			{ method: "butterfly.prepare", selector: null, values: [], docs: "api/butterfly.md#butterflyprepare" },
			{ method: "butterfly.start", selector: null, values: [], docs: "api/butterfly.md#butterflystart" },
			{ method: "butterfly.answer", selector: null, values: [], docs: "api/butterfly.md#butterflyanswer" },
			{ method: "butterfly.cancel", selector: null, values: [], docs: "api/butterfly.md#butterflycancel" },
			{ method: "butterfly.resolveRecovery", selector: "outcome", values: ["completed", "not_executed"], docs: "api/butterfly.md#butterflyresolverecovery" },
		],
		records: [
			{ method: "butterfly.info", fields: ["home", "distro", "inbox", "outbox", "workspaceDir"], docs: "api/butterfly.md#butterflyinfo" },
			{ method: "butterfly.outbox", fields: ["[].name", "[].path", "[].size", "[].modifiedAt"], docs: "api/butterfly.md#butterflyoutbox" },
			{ method: "butterfly.chat.tasks", fields: ["[].goalId", "[].title", "[].plan", "[].reason", "[].inputs", "[].deliverables", "[].delivery"], docs: "api/butterfly.md#butterflychattasks" },
			{ method: "butterfly.chat.artifact", fields: ["name", "path", "size"], docs: "api/butterfly.md#butterflychatartifact" },
			{ method: "butterfly.tasks", fields: ["[].id", "[].sessionFile", "[].progress", "[].delivery", "[].intent"], docs: "api/butterfly.md#butterflytasks" },
			{ method: "butterfly.recovery", fields: ["items[].id", "items[].runId", "items[].taskId", "items[].sessionFile", "items[].tool", "items[].action", "items[].reason"], docs: "api/butterfly.md#butterflyrecovery" },
		],
		docs: ["api/butterfly.md#butterflychattasks", "api/butterfly.md#停用与恢复", "api/goals-schedules.md#goalscontrol"],
	},
};
