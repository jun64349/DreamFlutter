/** Built-in product surface; the host supplies all foundation and lifecycle contracts. */
export const interfaces = {
	state: ["sessions.list", "slot.list"],
	commands: ["slot.open", "slot.send", "slot.close"],
	settings: ["settings.get", "settings.update"],
	tasks: ["tasks.list", "runs.list"],
	events: ["slot.changed", "slot.record", "run.finished", "tasks.changed", "settings.changed"],
	business: {
		version: 1,
		states: [
			{ method: "sessions.list", field: "[].sessionType", values: ["ordinary", "side"], docs: "api/sessions.md#sessionslist" },
			{ method: "sessions.list", field: "[].archived", values: [false, true], docs: "api/sessions.md#sessionslist" },
			{ method: "slot.list", field: "[].running", values: [false, true], docs: "api/sessions.md#slotlist" },
			{ method: "slot.list", field: "[].compacting", values: [false, true], docs: "api/sessions.md#slotlist" },
			{ method: "slot.list", field: "[].agentMode", values: [null, "standard", "minimal"], docs: "api/sessions.md#slotopen" },
			{ method: "tasks.list", field: "[].status", values: ["waiting", "running", "needs_input", "done", "no_change", "failed", "interrupted"], docs: "api/butterfly.md#taskslist" },
			{ method: "runs.list", field: "[].status", values: ["running", "done", "failed", "aborted", "interrupted"], docs: "api/sessions.md#runslist" },
		],
		actions: [
			{ method: "slot.open", selector: null, values: [], docs: "api/sessions.md#slotopen" },
			{ method: "slot.send", selector: "record.type", values: ["prompt", "steer", "follow_up", "abort"], docs: "api/sessions.md#slotsend" },
			{ method: "slot.close", selector: null, values: [], docs: "api/sessions.md#slotclose" },
			{ method: "settings.update", selector: null, values: [], docs: "api/core.md#settingsupdate" },
		],
		records: [
			{ method: "sessions.list", fields: ["[].path", "[].cwd", "[].sessionId", "[].parentSession", "[].title", "[].modifiedAt", "[].pinned"], docs: "api/sessions.md#sessionslist" },
			{ method: "slot.open", fields: ["slotId", "sessionFile", "sessionId", "model", "sandbox", "incognito", "pendingDialogs", "readOnly"], docs: "api/sessions.md#slotopen" },
			{ method: "slot.record", fields: ["slotId", "record.type", "record"], docs: "api/events.md#slotrecord" },
			{ method: "tasks.list", fields: ["[].id", "[].sessionFile", "[].currentStep", "[].result", "[].error"], docs: "api/butterfly.md#taskslist" },
			{ method: "runs.list", fields: ["[].id", "[].taskId", "[].sessionFile", "[].startedAt", "[].endedAt", "[].error"], docs: "api/sessions.md#runslist" },
			{ method: "settings.get", fields: ["defaultModel", "agentMode", "approvalMode"], docs: "api/core.md#settingsget" },
		],
		docs: ["api/sessions.md#slotopen", "api/events.md#slotrecord", "api/butterfly.md#taskslist"],
	},
};
