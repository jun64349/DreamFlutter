import type { Params } from "../../core.ts";
import type { Llm } from "../../modules/llm.ts";
import type { ConversationModule, ModuleConversationHandle } from "../capabilities/conversation/contracts.ts";
import type { ModuleDataLinks } from "../capabilities/module-contracts.ts";

export interface ModuleHost {
	readonly savedData: unknown;
	readonly curatedData?: unknown;
	readonly llm: Llm;
	readonly conversations: ModuleConversationHandle;
	save(data: unknown): void;
	changed(): void;
	forgetConversation?(resourceId: string): void;
}

export interface DesktopModule {
	readonly links?: ModuleDataLinks;
	readonly conversation?: ConversationModule;
	activate(): void;
	deactivate(): void;
	/** Returns replacement data for the same atomic write as the disablement. */
	dataForDisable(): unknown;
	snapshot(): object;
	action(params: Params): object;
	settings(params: Params): object;
	review?(): Promise<object>;
	learn?(params: Params): Promise<object>;
	research?(params: Params): Promise<object>;
	extractFile?(params: Params): Promise<{ text: string }>;
}
