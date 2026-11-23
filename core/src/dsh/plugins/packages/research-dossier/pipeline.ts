import type { Context } from "@deepseek-ai/cordis";
import type { Llm } from "../../../../modules/llm.ts";
import type { Report, Source } from "./evidence.ts";
import { modelSynthesis } from "./model.ts";
import { findEvidence, localSynthesis } from "./synthesis.ts";

type SynthesisResult = Pick<Report, "mode" | "findings" | "limitations">;

export interface ResearchSynthesis {
	run(question: string, sources: Source[], useModel: boolean, signal: AbortSignal): Promise<SynthesisResult>;
}

declare module "@deepseek-ai/cordis" {
	interface Context {
		dfResearchEvidence: { find: typeof findEvidence };
		dfResearchSynthesis: ResearchSynthesis;
	}
}

export const evidencePlugin = {
	name: "dreamflutter-research-evidence",
	apply(ctx: Context): void {
		ctx.provide("dfResearchEvidence", { find: findEvidence });
	},
};

export const synthesisPlugin = {
	name: "dreamflutter-research-synthesis",
	inject: ["dfResearchEvidence", "llm", "tokenMeter"],
	apply(ctx: Context, llm: Llm): void {
		ctx.provide("dfResearchSynthesis", {
			async run(question, sources, useModel, signal) {
				const evidence = await ctx.dfResearchEvidence.find(question, sources, signal);
				signal.throwIfAborted();
				if (useModel) {
					const deadline = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
					try {
						const result = await abortable(modelSynthesis(llm, ctx.tokenMeter, question, evidence, deadline), deadline);
						return { mode: "model", ...result };
					} catch {
						signal.throwIfAborted();
					}
				}
				const result = localSynthesis(evidence);
				if (useModel) result.limitations.unshift("模型未返回可核对的报告，已使用本地整理。可检查模型设置后重试。");
				return { mode: "local", ...result };
			},
		} satisfies ResearchSynthesis);
	},
};

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	let abort!: () => void;
	const cancelled = new Promise<never>((_, reject) => {
		abort = () => reject(signal.reason);
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
	});
	try { return await Promise.race([work, cancelled]); }
	finally { signal.removeEventListener("abort", abort); }
}
