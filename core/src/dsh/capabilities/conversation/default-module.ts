import { RpcError } from "../../../core.ts";
import type { ConversationModule } from "./contracts.ts";

/** Every product module can talk, with an explicit shared entry and no implicit business-data access. */
export function defaultModuleConversation(title: string): ConversationModule {
	const defaultResourceId = "module";
	return {
		defaultResourceId, memory: "optional",
		resource(resourceId) {
			if (resourceId !== defaultResourceId) throw new RpcError("not_found", "模块对话资源不存在。");
			return { tools: [], system: `你是梦蝶「${title}」模块的对话助手。根据用户当前输入和对话历史回答。你没有这个模块的业务数据访问权限；缺少资料时请询问用户。` };
		},
	};
}
