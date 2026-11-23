import { setImmediate } from "node:timers/promises";
import { cite, excerptLimit, lineStarts, type Citation, type Finding, type Source } from "./evidence.ts";

const sentences = new Intl.Segmenter("zh", { granularity: "sentence" });
const words = new Intl.Segmenter("zh", { granularity: "word" });
const stopWords = new Set((
	"about after also among and are based before between both can could data did does each for from had has have how into its more most not of on or " +
	"other our paper report result results should source study such than that the their these they this through under use used using was were what when " +
	"where which who why will with would your across agree compare comparison difference differences find describe discuss same common research evidence ms min kpa pdf " +
	"什么 如何 是否 哪些 这个 那个 可以 以及 相关 进行 使用 结果 情况 分别 都有 报告 研究 文献 资料 根据 对比 比较 相同 共同 不同 差别 差异 发现 说明 总结 哪些 有哪些 怎么 为什么 之间 关于"
).split(" "));

interface Passage {
	key: string;
	citation: Citation;
	terms: Set<string>;
	completeSentence: boolean;
	score: number;
	queryMatches: number;
}

export interface Evidence {
	bySource: Passage[][];
	queryTerms: Set<string>;
}

function termsOf(text: string): Set<string> {
	const terms = new Set<string>();
	for (const { segment, isWordLike } of words.segment(text.normalize("NFKC").toLowerCase())) {
		if (isWordLike && segment.length >= 2 && /\p{L}/u.test(segment) && !stopWords.has(segment)) terms.add(segment);
	}
	return terms;
}

function sourcePassages(source: Source): Passage[] {
	const passages: Passage[] = [];
	const starts = lineStarts(source.text);
	const seen = new Set<string>();
	for (const line of source.text.matchAll(/[^\r\n]+/g)) {
		const markdownHeading = /^\s{0,3}#{1,6}(?:\s|$)/u.test(line[0]);
		for (const sentence of sentences.segment(line[0])) {
			const original = sentence.segment;
			for (let offset = 0; offset < original.length;) {
				let end = Math.min(offset + excerptLimit, original.length);
				if (end < original.length) {
					const space = original.slice(offset, end).search(/[\s，、；][^\s，、；]{0,90}$/u);
					if (space > 0) end = offset + space + 1;
					if (/[\uDC00-\uDFFF]/u.test(original[end]!)) end--;
				}
				const piece = original.slice(offset, end);
				const quote = piece.trim();
				const startOffset = line.index + sentence.index + offset + piece.length - piece.trimStart().length;
				offset = end;
				if (!quote || seen.has(quote)) continue;
				seen.add(quote);
				passages.push({
					key: `${source.id}:${startOffset}`,
					citation: cite(source, starts, startOffset, startOffset + quote.length),
					terms: termsOf(quote), score: 0, queryMatches: 0,
					completeSentence: !markdownHeading && piece.length === original.length && /[。！.!][”’"'）)\]】》]*$/u.test(quote),
				});
			}
		}
	}
	return passages;
}

export async function findEvidence(question: string, sources: readonly Source[], signal: AbortSignal): Promise<Evidence> {
	const queryTerms = termsOf(question);
	const bySource: Passage[][] = [];
	for (const source of sources) {
		await setImmediate();
		signal.throwIfAborted();
		bySource.push(sourcePassages(source));
	}
	const frequencies = new Map<string, number>();
	const passageCount = bySource.reduce((count, passages) => count + passages.length, 0);
	for (const passages of bySource) {
		for (const passage of passages) {
			for (const term of passage.terms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
		}
	}
	for (const passages of bySource) {
		for (const passage of passages) {
			let relevance = 0;
			for (const term of queryTerms) {
				if (!passage.terms.has(term)) continue;
				passage.queryMatches++;
				relevance += Math.log1p(passageCount / (frequencies.get(term) ?? 1));
			}
			passage.score = relevance + Math.min(passage.terms.size / 30, 0.7);
		}
		passages.sort((a, b) => b.score - a.score || a.citation.startOffset - b.citation.startOffset);
	}
	return { bySource, queryTerms };
}

function compactQuote(quote: string): string {
	const compact = quote.replace(/\s+/g, " ");
	const characters = Array.from(compact);
	return characters.length > 140 ? characters.slice(0, 140).join("") + "…" : compact;
}

function comparisonText(passages: Passage[]): string {
	const quotes = passages.map(({ citation }) => `《${citation.sourceName}》记载「${compactQuote(citation.quote)}」`);
	const lead = quotes.join("；") + "。";
	if (new Set(passages.map(({ citation }) => citation.quote)).size === 1) {
		return lead + "所引段落文字相同，核对资料之间是否相互转引。";
	}
	// Compare only an unambiguous same-unit value within each excerpt. The
	// surrounding conditions remain visible in the citations.
	const values = passages.map(({ citation }) => [...citation.quote.normalize("NFKC").matchAll(
		/(?<![.,\dA-Za-z-])(-?\d+(?:\.\d+)?)\s*(%|[μµ]s\b|ms\b|s\b|min\b|kPa\b|Pa\b|毫秒|微秒|秒|分钟|摄氏度|°C)/gi,
	)]);
	if (values.some(matches => matches.length !== 1)) return lead;
	const units: Record<string, string> = { "毫秒": "ms", "微秒": "μs", "µs": "μs", "秒": "s", "分钟": "min", "摄氏度": "°c" };
	const readings = values.map(([match]) => ({ value: Number(match![1]), unit: units[match![2]!] ?? match![2]!.toLowerCase() }));
	if (!readings.every(reading => Number.isFinite(reading.value))) return lead;
	if (new Set(readings.map(reading => reading.unit)).size !== 1) return lead;
	if (new Set(readings.map(reading => reading.value)).size <= 1) return lead;
	return lead + `这些摘录中出现的同单位数值不同（${readings.map(reading => reading.value).join("、")} ${readings[0]!.unit}）。可点开引文核对指标和测试条件。`;
}

function focusedEvidence(bySource: Passage[][]): { passages: Passage[][]; complete: boolean } | undefined {
	const matching = bySource.map(passages => passages.filter(passage => passage.queryMatches > 0));
	if (!matching.some(passages => passages.length)) return undefined;
	const sentences = matching.map(passages => passages.filter(passage => passage.completeSentence));
	const complete = sentences.some(passages => passages.length);
	const candidates = complete ? sentences : matching;
	const normalized = (passage: Passage) => passage.citation.quote.normalize("NFKC").replace(/\s+/gu, " ").toLowerCase();
	const frequency = new Map<string, number>();
	for (const passages of candidates) {
		for (const text of new Set(passages.map(normalized))) frequency.set(text, (frequency.get(text) ?? 0) + 1);
	}
	const passages = candidates.map(passages => {
		const strongest = passages.reduce((best, passage) => Math.max(best, passage.queryMatches), 0);
		const relevant = passages.filter(passage => passage.queryMatches >= Math.ceil(strongest * 2 / 3));
		const distinct = relevant.filter(passage => frequency.get(normalized(passage)) === 1);
		// Shared text can be the only matching observation. Suppress it only when
		// this source has comparable, distinctive evidence on the question.
		return distinct.length ? distinct : relevant;
	});
	return { passages, complete };
}

function sharedTopics({ bySource, queryTerms }: Evidence, requireQuestionTerm: boolean): { term: string; passages: Passage[]; score: number }[] {
	const matches = new Map<string, Map<string, Passage>>();
	for (const passages of bySource) {
		for (const passage of passages.slice(0, 8)) {
			for (const term of passage.terms) {
				if (term.length < 2 || term.length > 36) continue;
				if (requireQuestionTerm && !queryTerms.has(term)) continue;
				let topic = matches.get(term);
				if (!topic) matches.set(term, topic = new Map());
				if (!topic.has(passage.citation.sourceId)) topic.set(passage.citation.sourceId, passage);
			}
		}
	}
	return [...matches].flatMap(([term, sources]) => {
		const passages = [...sources.values()];
		if (passages.length < 2) return [];
		const strength = passages.reduce((sum, passage) => sum + passage.score, 0) / passages.length;
		return [{ term, passages, score: (queryTerms.has(term) ? 10 : 0) + passages.length + strength + Math.min(term.length, 10) / 10 }];
	}).sort((a, b) => b.score - a.score);
}

export function localSynthesis(evidence: Evidence): { findings: Finding[]; limitations: string[] } {
	const findings: Finding[] = [];
	const cited = new Set<string>();
	const covered = new Set<string>();
	const focused = focusedEvidence(evidence.bySource);
	const bySource = focused?.passages ?? evidence.bySource;
	for (const topic of sharedTopics({ ...evidence, bySource }, focused !== undefined)) {
		const passages = topic.passages.slice(0, 6);
		if (passages.every(passage => cited.has(passage.key))) continue;
		for (const passage of passages) {
			cited.add(passage.key);
			covered.add(passage.citation.sourceId);
		}
		findings.push({ title: `「${topic.term}」的跨资料对照`, text: comparisonText(passages), citations: passages.map(passage => passage.citation) });
		if (findings.length === 3) break;
	}
	const ungrouped = bySource.flatMap(([first]) => first && !covered.has(first.citation.sourceId) ? [first] : []);
	for (let start = 0; start < ungrouped.length; start += 6) {
		const passages = ungrouped.slice(start, start + 6);
		findings.push({
			title: "各资料的独立线索",
			text: passages.map(({ citation }) => `《${citation.sourceName}》记载「${compactQuote(citation.quote)}」`).join("；") + "。",
			citations: passages.map(passage => passage.citation),
		});
	}
	const limitations = ["本地整理按词项检索和对照原文，语义是否一致、证据是否充分需要结合上下文判断。"];
	if (!cited.size) limitations.push("选中的相关摘录没有足够的共同词项，报告列出各资料的独立线索。");
	const relevantSources = bySource.filter(passages => passages.some(passage => passage.queryMatches > 0)).length;
	if (!relevantSources) {
		limitations.push("未检出与问题用词直接匹配的原文，当前选段按资料内容选取。");
	} else if (relevantSources < evidence.bySource.length) {
		const detail = focused?.complete ? "完整选段" : "选段";
		limitations.push(`在 ${relevantSources} 份资料中检出了与问题用词匹配的${detail}。其他资料可从报告的来源列表查阅。`);
	}
	return { findings, limitations };
}
