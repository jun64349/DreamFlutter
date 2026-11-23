import type { AssistantMessage, ContentBlock, ToolResultMessage } from "@deepseek-ai/dsh-llm";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { ModuleMemoryItem, RememberModuleMemory } from "../../../memory/module-memory.ts";
import type { DshSlotContent } from "../../session-content.ts";

export const conversationInterfaceVersion = 1;
export const conversationDataVersion = 1;

export interface ConversationTool {
	readonly historyVersion: number;
	readonly definition: ToolDefinition;
}

export interface ConversationResource {
	readonly system: string;
	readonly tools: readonly ConversationTool[];
}

export interface ConversationModule {
	resource(resourceId: string): ConversationResource;
	readonly defaultResourceId?: string;
	readonly memory?: "optional" | "required";
}

export interface RuntimeSelection {
	readonly id: string;
	readonly version: string;
}

export type HistoryEvent =
	| { kind: "assistant"; id: string; event: SessionEvent<"assistant/message"> }
	| { kind: "tool"; id: string; name: string; historyVersion: number; event: SessionEvent<"tool/result"> };

export type TurnStatus = "completed" | "cancelled" | "failed";

export interface ConversationTurnResult {
	turnId: string;
	status: TurnStatus;
	error?: string;
}

export interface ConversationMessage {
	id: string;
	turnId: string;
	role: "user" | "assistant";
	text: string;
	attachments?: { attachmentId: string; mimeType: string }[];
	toolResults?: { eventId: string; name: string }[];
}

export interface ConversationSnapshot {
	version: typeof conversationInterfaceVersion;
	moduleId: string;
	resourceId: string;
	sessionId: string;
	revision: number;
	messages: ConversationMessage[];
	activeTurnId: string | null;
	lastTurn: ConversationTurnResult | null;
}

export interface ConversationInput {
	sessionId: string;
	turnId: string;
	text: string;
	images?: { mimeType: string; data: string }[];
}

export interface ConversationMemorySnapshot {
	version: typeof conversationInterfaceVersion;
	moduleId: string;
	resourceId: string;
	sessionId: string;
	text: string;
}

/** A module's own in-process capability, usable only during that mount's active lifetime. */
export interface ModuleConversationHandle {
	open(resourceId: string): Promise<ConversationSnapshot>;
	snapshot(sessionId: string): Promise<ConversationSnapshot>;
	send(input: ConversationInput): Promise<ConversationSnapshot>;
	run(input: ConversationInput): Promise<{ snapshot: ConversationSnapshot; turn: ConversationTurnResult }>;
	cancel(sessionId: string, turnId: string): Promise<ConversationSnapshot>;
	readonly memory: {
		snapshot(sessionId: string, query?: string): Promise<ConversationMemorySnapshot>;
		list(sessionId: string, query?: string): Promise<ModuleMemoryItem[]>;
		remember(sessionId: string, input: RememberModuleMemory): Promise<ModuleMemoryItem>;
	};
}

export interface ConversationTurn {
	readonly id: string;
	readonly input: readonly ContentBlock[];
	readonly answer: string;
	readonly events: readonly HistoryEvent[];
}

export interface ReplayTurn {
	readonly input: readonly ContentBlock[];
	readonly steps: readonly ReplayStep[];
}

export interface ReplayStep {
	readonly time: number;
	readonly assistant?: AssistantMessage;
	readonly tools: readonly ToolResultMessage[];
	readonly historicalText: readonly string[];
}

export interface RuntimeRequest {
	readonly moduleId: string;
	readonly sessionId: string;
	readonly turnId: string;
	readonly resource: ConversationResource;
	readonly input: ContentBlock[];
	readonly attachments: DshSlotContent;
	readonly history: readonly ReplayTurn[];
	readonly signal: AbortSignal;
	text(text: string): void;
	record(event: Omit<Extract<HistoryEvent, { kind: "assistant" }>, "id"> | Omit<Extract<HistoryEvent, { kind: "tool" }>, "id">): void;
}

export interface ConversationRuntime extends RuntimeSelection {
	readonly interfaceVersion: number;
	readonly dataVersions: readonly number[];
	readonly supportsImages: boolean;
	/** Historical tools outside this contract are supplied as source-linked text. */
	acceptsToolHistory(name: string, historyVersion: number): boolean;
	/** Parse stored history and attachment references without a model request or tool execution. */
	validateReplay?(history: readonly ReplayTurn[]): void;
	run(request: RuntimeRequest): Promise<{ status: TurnStatus; error?: string }>;
}
