export type TeamRole = "user" | "router" | "worker" | "watchdog";
export type TeamTaskStatus = "queued" | "running" | "pausing" | "paused" | "needs_recovery" | "completed" | "failed" | "cancelled";
export type TeamAttemptStatus = "running" | "completed" | "failed" | "paused" | "cancelled" | "interrupted";
export type TeamAttemptPhase = "starting" | "model" | "tool" | "approval" | "idle";
export type TeamMessageState = "streaming" | "completed" | "failed" | "interrupted";
export type TeamRouterTool = "team_dispatch" | "team_status" | "team_control" | "team_models" | "team_configure";
export type TeamRouterProgress =
	| { phase: "queued" | "starting" | "model" | "reasoning" | "replying" | "stopping" }
	| { phase: "tool"; tool: TeamRouterTool };
export type TeamTaskKind = "general" | "research" | "coding";
export type TeamProfileKey = "router" | "worker" | "research" | "coding";
export type TeamProfile = { model?: string; reasoningEffort?: string; contextTokens?: number };
export type TeamProfilePatch = { [Key in keyof TeamProfile]?: TeamProfile[Key] | null };
export type TeamProfiles = Record<TeamProfileKey, TeamProfile>;
export type TeamLimits = { workerMaxRounds: number; maxParallel: number };
export type TeamLimitsPatch = Partial<TeamLimits>;
export type TeamMessageUsage = {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	contextWindow: number;
	model: string;
};

/** Cost is the known USD subtotal in millionths of a dollar. */
export type TeamUsage = { tokens: number; costMicros: number; rounds: number; unpricedRounds?: number };
export type TeamTaskLimits = { maxParallel?: number; maxRounds?: number; maxTokens?: number; maxCostMicros?: number };
export type TeamTask = {
	id: string;
	title: string;
	instructions: string;
	outputName?: string;
	taskKind?: TeamTaskKind;
	profile?: TeamProfile;
	status: TeamTaskStatus;
	priority: number;
	limits: TeamTaskLimits;
	usage: TeamUsage;
	generation: number;
	dependencies: string[];
	inputArtifactIds: string[];
	sourceMessageId?: string;
	sourceIds: string[];
	parentTaskId?: string;
	parentAttemptId?: string;
	failedDependencyId?: string;
	pauseReason?: string;
	autoResume?: boolean;
	summary?: string;
	error?: string;
	createdAt: number;
	updatedAt: number;
};

export type TeamAttemptLease = { attemptId: string; generation: number };
export type TeamWorkerScope = { instructions?: string; readArtifactIds?: string[]; readSourceIds?: string[]; tools?: string[] };
export type TeamAttempt = TeamAttemptLease & {
	id: string;
	taskId: string;
	role: "worker";
	model: string;
	workspace: string;
	parentAttemptId?: string;
	scope?: TeamWorkerScope;
	status: TeamAttemptStatus;
	phase: TeamAttemptPhase;
	phaseSince: number;
	tool?: string;
	lastActivityAt: number;
	lastProgressAt: number;
	operationKey?: string;
	repeatedOperations: number;
	usage: TeamUsage;
	summary?: string;
	error?: string;
	startedAt: number;
	endedAt?: number;
};

export type TeamReceipt = { status: "applied" | "not_applied" | "unknown"; evidence?: string };
export type TeamOperation = {
	id: string;
	taskId: string;
	attemptId: string;
	generation: number;
	key: string;
	kind: string;
	target?: string;
	details?: Record<string, unknown>;
	status: "pending" | TeamReceipt["status"];
	evidence?: string;
	actor?: string;
	createdAt: number;
	updatedAt: number;
};

export type TeamArtifact = {
	id: string;
	taskId: string;
	attemptId: string;
	name: string;
	path: string;
	digest?: string;
	version: number;
	consumes: string[];
	createdAt: number;
};

export type TeamMessage = {
	id: string;
	commandId?: string;
	taskId?: string;
	attemptId?: string;
	turnId?: string;
	role: TeamRole;
	state: TeamMessageState;
	text: string;
	error?: string;
	usage?: TeamMessageUsage;
	progress?: TeamRouterProgress;
	sourceMessageIds: string[];
	sourceIds: string[];
	createdSeq: number;
	createdAt: number;
	updatedAt: number;
};

export type TeamEdge = {
	id: string;
	kind: "assigned" | "delegated" | "depends_on" | "workspace" | "provided" | "produced" | "consumes" | "inspected";
	from: string;
	to: string;
};

export type TeamAlertKind = "repeated_operation" | "no_progress" | "budget" | "state_conflict";
export type TeamAlert = {
	id: string;
	kind: TeamAlertKind;
	taskId: string;
	attemptId?: string;
	evidence: string;
	at: number;
};

export type TeamAvailability = { available: boolean; reason?: string };
export type TeamEvent = {
	version: 1;
	seq: number;
	type: string;
	at: number;
	taskId?: string;
	attemptId?: string;
	data: Record<string, unknown>;
};
export type TeamSnapshot = {
	version: 1;
	cursor: number;
	availability: TeamAvailability;
	tasks: TeamTask[];
	attempts: TeamAttempt[];
	operations: TeamOperation[];
	artifacts: TeamArtifact[];
	messages: TeamMessage[];
	edges: TeamEdge[];
	alerts: TeamAlert[];
	routerUsage?: TeamMessageUsage;
};

export type CreateTeamTask = {
	id?: string;
	commandId?: string;
	title: string;
	instructions: string;
	outputName?: string;
	taskKind?: TeamTaskKind;
	profile?: TeamProfile;
	priority?: number;
	limits?: TeamTaskLimits;
	dependencies?: string[];
	inputArtifactIds?: string[];
	sourceMessageId?: string;
	sourceIds?: string[];
	parentTaskId?: string;
	parentAttemptId?: string;
};

export type StartTeamAttempt = {
	id?: string;
	model: string;
	workspace: string;
	parentAttemptId?: string;
	scope?: TeamWorkerScope;
};

export type RecordTeamActivity = {
	phase?: TeamAttemptPhase;
	text?: string;
	model?: string;
	tool?: string;
	operationKey?: string;
	usage?: Partial<TeamUsage>;
	progress?: boolean;
	now?: number;
};

export type FinishTeamAttempt = {
	status: "completed" | "failed" | "paused";
	summary?: string;
	error?: string;
};

export type TeamTaskControl = {
	action: "pause" | "resume" | "retry" | "cancel" | "priority";
	priority?: number;
	commandId?: string;
};

export type RecordTeamIntent = {
	id?: string;
	key?: string;
	kind: string;
	target?: string;
	details?: Record<string, unknown>;
};

export type PublishTeamArtifact = {
	id?: string;
	name: string;
	path: string;
	digest?: string;
	consumes?: string[];
};

export type RecordTeamMessage = {
	id?: string;
	commandId?: string;
	role: TeamRole;
	text: string;
	error?: string;
	usage?: TeamMessageUsage;
	progress?: TeamRouterProgress;
	taskId?: string;
	turnId?: string;
	lease?: TeamAttemptLease;
	state?: TeamMessageState;
	sourceMessageIds?: string[];
	sourceIds?: string[];
};

export type AcceptTeamRouterTurn = {
	id: string;
	replyId: string;
	commandId: string;
	turnId: string;
	text: string;
	sourceIds?: string[];
};

export type TeamWatchdogOptions = {
	now?: number;
	idleMs?: number;
	modelMs?: number;
	toolMs?: number;
	thresholdRepeats?: number;
};
