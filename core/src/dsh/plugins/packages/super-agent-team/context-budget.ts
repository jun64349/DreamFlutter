// An explicit limit needs room for both the input and at least one output token.
export const minimumTeamContextTokens = 2;

const context = String.raw`(?:上下文(?:窗口)?(?:预算|上限|限制|长度)?|contextTokens|\bcontext(?:\s+(?:window|budget|limit))?)`;
const amount = String.raw`(?<![\d.,-])(\d+(?:,\d{3})*(?:\.\d+)?)\s*(k|万)?(?:\s*(?:tokens?|令牌))?(?![a-z]|[.,]?\d)`;
const contextFirst = new RegExp(String.raw`${context}\s*(?:设置?成|设置?为|改成|改为|调整为|控制在|限制在|不超过|用|为|是|[=:]|(?:to|of|is|at)\b)?\s*${amount}`, "giu");
const amountFirst = new RegExp(String.raw`${amount}\s*(?:的|of)?\s*${context}`, "giu");
const directive = /用|设|改|调整|控制|限制在|不超过|这次|本次|这单|以后|默认|[=:]|\b(?:set|use|cap|allocate|this task|this run|by default)\b/iu;
const inherited = /(?:沿用|继承|跟随|照用|按照?|保持|保留)(?:团队|模块|当前|原来|现有|执行者|平台)?的?(?:设置|默认|自动)|(?:上下文(?:窗口)?(?:预算)?|context(?:\s+budget)?)\s*(?:用|设为|[=:])?\s*(?:自动|继承|auto\b|default\b)|\b(?:use|keep|inherit|follow)\s+(?:the\s+)?(?:team\s+|existing\s+)?(?:defaults?|settings?)\b/iu;
const negative = /不要|无需|不必|不能|不应|别(?:再|把|用|设|改|调|限|加)|\b(?:do not|don['’]t|no need to|never)\s+(?:use|set|change|cap|limit)\b/iu;
const readOnly = /(?:查|看|了解|比较|列出|说明|支持|示例|建议).{0,12}(?:上下文|context)|(?:上下文|context).{0,16}(?:是多少|够吗|的模型|的资料)|\b(?:show|find|check|compare|list|explain)\b.{0,24}\bcontext\b/iu;
const clearing = /(?:恢复|改回|切回|重置|改成|设为|用)\s*(?:自动|继承|团队默认)|\b(?:reset|restore|revert)\b.{0,32}\b(?:auto|automatic|default|inherit)\b/iu;
const persistent = /以后|今后|往后|默认|长期|总是|每次|\b(?:always|by default|from now on|default setting)\b/iu;
const contextKey = new RegExp(context, "iu");

function instructionClauses(text: string): string[] {
	return text.normalize("NFKC")
		.replace(/```[^]*?```|^[ \t]*>[^\n]*$/gm, " ")
		.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"\n]*"|`[^`\n]*`/gu, quote => /\d/.test(quote) ? " " : quote.slice(1, -1))
		.split(/[。！？!?；;\r\n]|,(?!\d{3}(?!\d))/u);
}

/** A model may suggest other controls. Budget changes need evidence in this user turn. */
export function userSpecifiedContextBudget(text: string, requested: unknown, saveDefault = false): boolean {
	return instructionClauses(text).some(clause => {
		if (negative.test(clause) || readOnly.test(clause) || (saveDefault && !persistent.test(clause))) return false;
		if (requested === null) return contextKey.test(clause) && clearing.test(clause);
		if (typeof requested !== "number" || !directive.test(clause) || inherited.test(clause)) return false;
		for (const [, raw, unit] of [...clause.matchAll(contextFirst), ...clause.matchAll(amountFirst)]) {
			const value = Number(raw!.replaceAll(",", ""));
			// The team's standard 32k/64k/128k presets are binary. Non-preset k is decimal.
			const multiplier = unit === "万" ? 10_000
				: unit?.toLowerCase() === "k" ? ([32, 64, 128].includes(value) ? 1_024 : 1_000) : 1;
			if (value * multiplier === requested) return true;
		}
		return false;
	});
}
