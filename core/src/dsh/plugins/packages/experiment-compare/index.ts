import { randomUUID } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import { RpcError } from "../../../../core.ts";
import type { DesktopModule, ModuleHost } from "../../desktop-module.ts";

declare module "@deepseek-ai/cordis" {
	interface Context {
		dfExperimentCompare: DesktopModule;
	}
}

export const name = "dreamflutter-experiment-compare";
export const inject = ["dfDsh"];

interface Metric {
	id: string;
	label: string;
	unit: string;
	lowerIsBetter: boolean;
}

interface Comparison {
	id: string;
	title: string;
	createdAt: string;
	metric: Metric;
	baseline: number[];
	candidate: number[];
}

function isMetric(value: unknown): value is Metric {
	return typeof value === "object" && value !== null &&
		"id" in value && typeof value.id === "string" &&
		"label" in value && typeof value.label === "string" && value.label.length > 0 &&
		"unit" in value && typeof value.unit === "string" &&
		"lowerIsBetter" in value && typeof value.lowerIsBetter === "boolean";
}

function measurements(value: unknown): value is number[] {
	return Array.isArray(value) && value.length >= 1 && value.length <= 500 &&
		value.every(n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1e15);
}

function validRecord(value: unknown): value is Comparison {
	return typeof value === "object" && value !== null &&
		"id" in value && typeof value.id === "string" &&
		"title" in value && typeof value.title === "string" &&
		"createdAt" in value && typeof value.createdAt === "string" &&
		"metric" in value && isMetric(value.metric) &&
		"baseline" in value && measurements(value.baseline) &&
		"candidate" in value && measurements(value.candidate);
}

function mean(values: number[]): number {
	return values.reduce((sum, n) => sum + n, 0) / values.length;
}

function describe(record: Comparison) {
	const before = mean(record.baseline);
	const after = mean(record.candidate);
	const difference = after - before;
	const percent = before > 0 ? difference / before * 100 : null;
	return {
		...record, before, after, difference,
		percent: percent !== null && Number.isFinite(percent) ? percent : null,
		outcome: difference === 0 ? "same" : (difference < 0) === record.metric.lowerIsBetter ? "improved" : "regressed",
	};
}

export function apply(ctx: Context, host: Pick<ModuleHost, "curatedData" | "savedData" | "save" | "changed">): void {
	const pack = host.curatedData;
	if (!pack || typeof pack !== "object" || !("schemaVersion" in pack) || pack.schemaVersion !== 1 ||
		!("presets" in pack) || !Array.isArray(pack.presets) || !pack.presets.length || !pack.presets.every(isMetric)) {
		throw new Error("实验对照的指标包无效，请重新安装模块。");
	}
	const presets: Metric[] = pack.presets;
	const saved = host.savedData;
	let records: Comparison[] = [];
	if (saved !== undefined && saved !== null) {
		if (typeof saved !== "object" || !("records" in saved) || !Array.isArray(saved.records) || !saved.records.every(validRecord)) {
			throw new Error("实验记录格式无效，原有数据已保留。");
		}
		records = saved.records;
	}
	const snapshot = () => ({ presets, records: records.map(describe) });
	const store = (next: Comparison[]) => {
		host.save({ records: next });
		records = next;
		host.changed();
		return snapshot();
	};
	ctx.provide("dfExperimentCompare", {
		activate() {}, deactivate() {},
		dataForDisable: () => ({ records }),
		snapshot,
		settings: snapshot,
		action(params) {
			if (params.action === "remove") {
				if (!records.some(item => item.id === params.recordId)) throw new RpcError("not_found", "找不到这次对照。");
				return store(records.filter(item => item.id !== params.recordId));
			}
			if (params.action !== "compare") throw new RpcError("invalid_params", "无法识别这项操作。");
			const metric = presets.find(item => item.id === params.metric);
			const title = typeof params.title === "string" ? params.title.trim() : "";
			if (!metric || !title || title.length > 120) throw new RpcError("invalid_params", "请选择指标，并填写 120 字以内的实验名称。");
			if (!measurements(params.baseline) || !measurements(params.candidate)) {
				throw new RpcError("invalid_params", "每组可输入 1 至 500 个测量值，数值应在 0 到 10¹⁵ 之间。");
			}
			if (records.length >= 100) throw new RpcError("conflict", "已保存 100 次对照，请先移除一条旧记录。");
			return store([{ id: randomUUID(), createdAt: new Date().toISOString(), title, metric: { ...metric },
				baseline: params.baseline, candidate: params.candidate }, ...records]);
		},
	} satisfies DesktopModule);
}
