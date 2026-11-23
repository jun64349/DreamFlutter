import { createHash } from "node:crypto";

export const sourceLimit = 60_000;
export const sourceNameLimit = 160;
export const selectionLimit = 12;
export const activeSourceLimit = 30;
export const reportLimit = 30;
export const totalSourceBytes = 12 * 1024 * 1024;
export const questionLimit = 300;
export const excerptLimit = 420;

export interface Source {
	id: string;
	name: string;
	text: string;
	sha256: string;
	characterCount: number;
	lineCount: number;
	addedAt: number;
}

export interface Citation {
	sourceId: string;
	sourceName: string;
	sha256: string;
	startLine: number;
	endLine: number;
	startOffset: number;
	endOffset: number;
	quote: string;
}

export interface Finding {
	title: string;
	text: string;
	citations: Citation[];
}

export interface Report {
	id: string;
	question: string;
	createdAt: number;
	mode: "local" | "model";
	sourceIds: string[];
	findings: Finding[];
	limitations: string[];
}

export function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function nonempty(value: unknown, limit: number): value is string {
	return typeof value === "string" && value.length <= limit && value.trim().length > 0 && !/[\uD800-\uDFFF]/u.test(value);
}

export function digest(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export function lineStarts(text: string): number[] {
	return [0, ...Array.from(text.matchAll(/\r\n|\r|\n/g), match => match.index + match[0].length)];
}

function lineAt(starts: readonly number[], offset: number): number {
	let lower = 0;
	let upper = starts.length;
	while (upper - lower > 1) {
		const middle = Math.floor((lower + upper) / 2);
		if (starts[middle]! > offset) upper = middle;
		else lower = middle;
	}
	return lower + 1;
}

export function cite(source: Source, starts: readonly number[], startOffset: number, endOffset: number): Citation {
	return {
		sourceId: source.id, sourceName: source.name, sha256: source.sha256, startOffset, endOffset,
		startLine: lineAt(starts, startOffset), endLine: lineAt(starts, endOffset - 1),
		quote: source.text.slice(startOffset, endOffset),
	};
}

export function sourceSummary({ id, name, sha256, characterCount, lineCount, addedAt }: Source): Omit<Source, "text"> {
	return { id, name, sha256, characterCount, lineCount, addedAt };
}
