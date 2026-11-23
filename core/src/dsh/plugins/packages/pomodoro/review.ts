import { RpcError } from "../../../../core.ts";
import type { Llm } from "../../../../modules/llm.ts";
import type { PomodoroState } from "./timer.ts";

type FocusStats = Pick<PomodoroState, "completedFocus" | "focusMinutes" | "breakMinutes">;

const instructions = "你在帮用户回顾番茄钟专注情况。用简短中文概括现有统计，并给出一条可尝试的建议。专注和休息分钟数是当前设置，不能用来估算过去的总时长。只依据统计，避免推测用户做了什么或表现如何。";

export class PomodoroReview {
	private readonly llm: Llm;
	private readonly lifetime = new AbortController();
	private pending?: Promise<{ text: string }>;

	constructor(llm: Llm) { this.llm = llm; }

	run(stats: FocusStats): Promise<{ text: string }> {
		const { signal } = this.lifetime;
		if (signal.aborted) return Promise.reject(signal.reason);
		return this.pending ??= this.request(stats, signal).finally(() => { this.pending = undefined; });
	}

	invalidate(): void {
		this.lifetime.abort(new RpcError("unavailable", "番茄钟已关闭，专注回顾已取消。"));
	}

	private async request({ completedFocus, focusMinutes, breakMinutes }: FocusStats, signal: AbortSignal): Promise<{ text: string }> {
		const prompt = `已完成的专注次数：${completedFocus}\n当前专注设置：${focusMinutes} 分钟\n当前休息设置：${breakMinutes} 分钟`;
		let onAbort!: () => void;
		const cancelled = new Promise<never>((_, reject) => {
			onAbort = () => reject(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
		});
		try {
			const text = (await Promise.race([this.llm.complete(prompt, {
				system: instructions, signal, maxTokens: 300, timeoutMs: 30_000,
			}), cancelled])).trim();
			signal.throwIfAborted();
			if (!text) throw new Error("模型没有返回文字");
			return { text };
		} catch {
			signal.throwIfAborted();
			throw new RpcError("review_failed", "无法生成专注回顾，请检查模型设置后重试。");
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}
}
