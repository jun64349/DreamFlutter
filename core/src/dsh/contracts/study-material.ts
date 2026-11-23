import type { ModuleDataFormat } from "../capabilities/module-contracts.ts";

export interface StudyMaterial { title: string; text: string }

function boundedText(value: unknown, limit: number): value is string {
	return typeof value === "string" && value.length <= limit && value.trim().length > 0;
}

export const studyMaterial = {
	id: "dreamflutter.study-material@1",
	fields: { title: true, text: true },
	// This envelope accommodates any JSON escaping of the two UTF-16 limits.
	maxBytes: 192 * 1024,
	validate(data: unknown): data is StudyMaterial {
		return !!data && typeof data === "object" && "title" in data && "text" in data &&
			boundedText(data.title, 120) && boundedText(data.text, 30_000);
	},
} satisfies ModuleDataFormat;
