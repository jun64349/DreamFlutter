import type { TeamMessage, TeamStore } from "./store.ts";

const directives =
	/优先|决定|确定|改成|先做|停下|暂停|记住|必须|已经|完成|改为|instead|prefer|pause|decided|completed/i;

// The archive remains authoritative. Each extract retains its message ID for exact lookup.
export function routerHistory(store: TeamStore, user: TeamMessage, contextTokens?: number) {
	const previous = (["user", "router"] as const)
		.flatMap((role) => store.recentMessages({ role, limit: 100 }))
		.filter((m) => m.createdSeq < user.createdSeq && m.state === "completed")
		.sort((a, b) => a.createdSeq - b.createdSeq);
	const recent = previous.slice(-12);
	const older = previous.slice(0, -12);
	const extracts = older.map((m) => {
		const sentences = m.text.split(/(?<=[。！？.!?])\s*|\n+/u).filter((s) => s.trim());
		const text = (
			sentences
				.filter((s) => directives.test(s))
				.slice(0, 2)
				.join(" ") ||
			sentences[0] ||
			""
		).slice(0, 220);
		return { messageId: m.id, role: m.role, text };
	});
	// Exact names in a follow-up can also recall an original outside the recent history.
	const words = [...new Set(user.text.match(/[A-Za-z0-9_-]{4,}|[\u3400-\u9fff]{2,6}/g) ?? [])].slice(0, 5);
	const matches = new Map<string, { messageId: string; role: string; text: string }>();
	for (const word of words) {
		for (const m of store.searchMessages(word, 6)) {
			if (m.createdSeq >= user.createdSeq || m.state !== "completed" || recent.some((r) => r.id === m.id)) continue;
			matches.set(m.id, { messageId: m.id, role: m.role, text: m.text.slice(0, 280) });
		}
	}
	const history = {
		recent: recent.map((m) => ({ messageId: m.id, role: m.role, text: m.text.slice(-1400) })),
		extracts: extracts.slice(-32),
		matched: [...matches.values()].slice(0, 8),
	};
	if (contextTokens === undefined) return history;
	// Leave room for the current request, memory, tools, tool replies and response.
	// Only the excerpts sent on this turn change; IDs always refer to the full originals.
	const budget = Math.floor(contextTokens / 4);
	const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
	if (size(history) <= budget) return history;
	for (const row of history.recent) row.text = Array.from(row.text).slice(-220).join("");
	const sections = [history.recent, history.extracts, history.matched];
	while (size(history) > budget) {
		const largest = sections.reduce((a, b) => size(a) >= size(b) ? a : b);
		if (!largest.length) break;
		largest.shift();
	}
	return history;
}
