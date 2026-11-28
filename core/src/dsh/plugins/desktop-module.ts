import type { Params } from "../../core.ts";
import type { Llm } from "../../modules/llm.ts";
import type { ConversationModule, ModuleConversationHandle } from "../capabilities/conversation/contracts.ts";
import type { ModuleDataLinks } from "../capabilities/module-contracts.ts";

export interface ModuleHost {
	readonly savedData: unknown;
	readonly curatedData?: unknown;
	readonly dataDir: string;
	readonly llm: Llm;
	readonly conversations: ModuleConversationHandle;
	readonly memory: { available(): boolean; context(resourceId: string, prompt: string): string };
	save(data: unknown): void;
	changed(): void;
	publish(event: string, record: object): void;
	forgetConversation?(resourceId: string): void;
}

export interface DesktopModule {
	readonly links?: ModuleDataLinks;
	readonly conversation?: ConversationModule;
	activate(): void;
	deactivate(): void | Promise<void>;
	/** Close this instance at process shutdown, when user enablement is unchanged. */
	close?(): void | Promise<void>;
	/** Returns replacement data for the same atomic write as the disablement. */
	dataForDisable(): unknown;
	snapshot(): object;
	action(params: Params): object;
	settings(params: Params): object;
}
