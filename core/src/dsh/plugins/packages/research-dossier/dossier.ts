import { randomUUID } from "node:crypto";
import { requireStr, RpcError, type Params } from "../../../../core.ts";
import type { DesktopModule, ModuleHost } from "../../desktop-module.ts";
import type { ConversationModule } from "../../../capabilities/conversation/contracts.ts";
import { reportConversation } from "./conversation.ts";
import type { ModuleDataLinks } from "../../../capabilities/module-contracts.ts";
import { studyMaterial } from "../../../contracts/study-material.ts";
import {
	activeSourceLimit, cite, digest, excerptLimit, lineStarts, nonempty, questionLimit, record, reportLimit,
	selectionLimit, sourceLimit, sourceNameLimit, sourceSummary, totalSourceBytes, type Report, type Source,
} from "./evidence.ts";
import type { ResearchSynthesis } from "./pipeline.ts";
import { extractResearchFile } from "./research-file.ts";

interface DossierData {
	version: 1;
	sources: Source[];
	activeSourceIds: string[];
	reports: Report[];
}

interface PendingResearch {
	controller: AbortController;
	question: string;
	sourceIds: string[];
	useModel: boolean;
	result: Promise<object>;
}

function isSafeTime(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hasName(value: unknown): value is string {
	return nonempty(value, sourceNameLimit) && !/[\x00-\x1f\x7f]/.test(value);
}

function hasSourceText(value: unknown): value is string {
	return nonempty(value, sourceLimit) && !value.includes("\0");
}

function isIdList(value: unknown, limit: number): value is string[] {
	return Array.isArray(value) && value.length <= limit && value.every(id => nonempty(id, 80)) && new Set(value).size === value.length;
}

function isSource(value: unknown): value is Source {
	const item = record(value);
	return nonempty(item?.id, 80) && hasName(item.name) && hasSourceText(item.text) && isSafeTime(item.addedAt)
		&& item.characterCount === item.text.length && item.sha256 === digest(item.text);
}

function isReport(value: unknown, sources: Map<string, { source: Source; starts: number[] }>): value is Report {
	const item = record(value);
	if (!nonempty(item?.id, 80) || !nonempty(item.question, questionLimit) || !isSafeTime(item.createdAt)
		|| (item.mode !== "local" && item.mode !== "model") || !isIdList(item.sourceIds, selectionLimit) || item.sourceIds.length < 2
		|| !item.sourceIds.every(id => sources.has(id)) || !Array.isArray(item.limitations) || item.limitations.length > 8
		|| !item.limitations.every(text => nonempty(text, 500)) || !Array.isArray(item.findings) || !item.findings.length || item.findings.length > 6) return false;
	const sourceIds = new Set(item.sourceIds);
	const covered = new Set<string>();
	for (const entry of item.findings) {
		const finding = record(entry);
		if (!nonempty(finding?.title, 120) || !nonempty(finding.text, 4_000) || !Array.isArray(finding.citations)
			|| !finding.citations.length || finding.citations.length > 6) return false;
		for (const value of finding.citations) {
			const citation = record(value);
			if (typeof citation?.sourceId !== "string" || !sourceIds.has(citation.sourceId)) return false;
			const { source, starts } = sources.get(citation.sourceId)!;
			const { startOffset, endOffset } = citation;
			if (!isSafeTime(startOffset) || !isSafeTime(endOffset) || startOffset >= endOffset || endOffset > source.text.length
				|| !nonempty(citation.quote, excerptLimit)) return false;
			const expected = cite(source, starts, startOffset, endOffset);
			if (citation.quote !== expected.quote || citation.sha256 !== expected.sha256 || citation.sourceName !== expected.sourceName
				|| citation.startLine !== expected.startLine || citation.endLine !== expected.endLine) return false;
			covered.add(citation.sourceId);
		}
	}
	return covered.size >= (item.mode === "model" ? 2 : 1);
}

function readData(value: unknown): DossierData {
	if (value === undefined) return { version: 1, sources: [], activeSourceIds: [], reports: [] };
	const data = record(value);
	const error = () => new Error("科研资料整理的资料快照或报告引用无效");
	if (data?.version !== 1 || !Array.isArray(data.sources) || !isIdList(data.activeSourceIds, activeSourceLimit)
		|| !Array.isArray(data.reports) || data.reports.length > reportLimit) throw error();
	const sources = new Map<string, { source: Source; starts: number[] }>();
	let bytes = 0;
	for (const source of data.sources) {
		if (!isSource(source) || sources.has(source.id)) throw error();
		const starts = lineStarts(source.text);
		bytes += Buffer.byteLength(source.text, "utf8");
		if (source.lineCount !== starts.length || bytes > totalSourceBytes) throw error();
		sources.set(source.id, { source, starts });
	}
	const retained = new Set(data.activeSourceIds);
	if (!data.activeSourceIds.every(id => sources.has(id))) throw error();
	const reports: Report[] = [];
	const reportIds = new Set<string>();
	for (const report of data.reports) {
		if (!isReport(report, sources) || reportIds.has(report.id)) throw error();
		reportIds.add(report.id);
		for (const id of report.sourceIds) retained.add(id);
		reports.push(report);
	}
	if (retained.size !== sources.size) throw error();
	return { version: 1, sources: [...sources.values()].map(entry => entry.source), activeSourceIds: data.activeSourceIds, reports };
}

function equalIds(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((id, index) => id === b[index]);
}

export class ResearchDossier implements DesktopModule {
	readonly extractFile = extractResearchFile;
	readonly links: ModuleDataLinks = { formats: [studyMaterial], export: (schema, resourceId) => {
		if (schema !== studyMaterial.id) throw new RpcError("incompatible", "不支持这个导出格式。");
		const report = this.findReport(resourceId);
		const sections = report.findings.map(finding => {
			const sources = finding.citations.map(cite =>
				`${cite.sourceName} · 第 ${cite.startLine}–${cite.endLine} 行`).join("；");
			return [finding.title, finding.text, `出处：${sources}`].join("\n");
		});
		return { title: Array.from(report.question).slice(0, 60).join(""),
			text: [report.question, ...sections, ...report.limitations, `来源报告：${report.id}`].join("\n\n") };
	} };
	readonly conversation: ConversationModule = { memory: "optional", resource: id => {
		this.findReport(id);
		return reportConversation(() => this.findReport(id));
	} };
	private readonly host: ModuleHost;
	private readonly synthesis: ResearchSynthesis;
	private data: DossierData;
	private active = false;
	private pending?: PendingResearch;

	constructor(host: ModuleHost, synthesis: ResearchSynthesis) {
		this.host = host;
		this.synthesis = synthesis;
		this.data = readData(host.savedData);
	}

	activate(): void { this.active = true; }

	deactivate(): void {
		this.active = false;
		this.cancel(new RpcError("unavailable", "科研资料整理已关闭，本次整理已取消。"));
	}

	dataForDisable(): undefined { return undefined; }

	snapshot() {
		const sources = new Map(this.data.sources.map(source => [source.id, sourceSummary(source)]));
		return {
			sources: this.data.activeSourceIds.map(id => sources.get(id)!),
			reports: this.data.reports.map(report => ({ ...report, sources: report.sourceIds.map(id => sources.get(id)!) })),
			running: !!this.pending,
		};
	}

	action(params: Params) {
		switch (params.action) {
			case "source": return this.source(params);
			case "import": this.importFiles(params.files); break;
			case "removeSource": this.removeSource(requireStr(params.sourceId, "sourceId")); break;
			case "deleteReport": this.deleteReport(requireStr(params.reportId, "reportId")); break;
			case "cancel": this.cancel(new RpcError("cancelled", "已取消整理。")); break;
			default: throw new RpcError("bad_request", "不支持这个研究资料操作。");
		}
		return this.snapshot();
	}

	settings(): never {
		throw new RpcError("not_found", "科研资料整理没有独立设置。");
	}

	async research(params: Params): Promise<object> {
		if (!this.active) throw new RpcError("unavailable", "科研资料整理还没有启用。");
		if (!nonempty(params.question, questionLimit)) throw new RpcError("bad_request", `请填写研究问题，最多 ${questionLimit} 字。`);
		if (params.useModel !== undefined && typeof params.useModel !== "boolean") throw new RpcError("bad_request", "模型选项需要是布尔值。");
		const question = params.question.trim();
		const sourceIds = params.sourceIds === undefined ? this.data.activeSourceIds : params.sourceIds;
		if (!isIdList(sourceIds, selectionLimit) || sourceIds.length < 2) throw new RpcError("bad_request", `请选取 2 至 ${selectionLimit} 份不同的资料。`);
		if (!sourceIds.every(id => this.data.activeSourceIds.includes(id))) throw new RpcError("not_found", "选中的资料已被移除，请重新选择。");
		const useModel = params.useModel === true;
		if (this.pending) {
			if (this.pending.question === question && this.pending.useModel === useModel && equalIds(this.pending.sourceIds, sourceIds)) return this.pending.result;
			throw new RpcError("busy", "正在整理另一份报告，请稍后重试。");
		}
		if (this.data.reports.length >= reportLimit) throw new RpcError("bad_request", `最多保存 ${reportLimit} 份报告，请先删除一份。`);
		const selected = sourceIds.map(id => this.data.sources.find(source => source.id === id)!);
		const controller = new AbortController();
		const result = this.generate(question, selected, useModel, controller.signal).finally(() => {
			if (this.pending?.controller === controller) {
				this.pending = undefined;
				this.host.changed();
			}
		}).then(() => this.snapshot());
		this.pending = { controller, question, sourceIds, useModel, result };
		this.host.changed();
		return result;
	}

	private async generate(question: string, sources: Source[], useModel: boolean, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		const summary = await this.synthesis.run(question, sources, useModel, signal);
		signal.throwIfAborted();
		const report: Report = { id: randomUUID(), question, createdAt: Date.now(), sourceIds: sources.map(source => source.id), ...summary };
		this.save({ ...this.data, reports: [report, ...this.data.reports] });
	}

	private source(params: Params): Source {
		const id = requireStr(params.sourceId, "sourceId");
		if (params.reportId !== undefined) {
			const report = this.findReport(requireStr(params.reportId, "reportId"));
			if (!report.sourceIds.includes(id)) throw new RpcError("not_found", "这份原文不属于所选报告。");
		}
		const source = this.data.sources.find(entry => entry.id === id);
		if (!source) throw new RpcError("not_found", "找不到这份原文快照。");
		return source;
	}

	private importFiles(value: unknown): void {
		if (!Array.isArray(value) || !value.length || value.length > selectionLimit) throw new RpcError("bad_request", `每次可导入 1 至 ${selectionLimit} 份资料。`);
		const files = value.map(item => {
			const file = record(item);
			if (!hasName(file?.name) || !hasSourceText(file.text)) {
				throw new RpcError("bad_request", `资料名称需在 ${sourceNameLimit} 字以内，正文须为非空文本且最多 ${sourceLimit} 字。`);
			}
			return { name: file.name.trim(), text: file.text, sha256: digest(file.text) };
		});
		const sources = [...this.data.sources];
		const active = new Set(this.data.activeSourceIds);
		let bytes = sources.reduce((total, source) => total + Buffer.byteLength(source.text, "utf8"), 0);
		for (const file of files) {
			let source = sources.find(item => item.sha256 === file.sha256 && item.name === file.name);
			if (!source) {
				bytes += Buffer.byteLength(file.text, "utf8");
				if (bytes > totalSourceBytes) throw new RpcError("bad_request", "原文快照达到本地容量上限，请删除用不到的资料或报告后重试。");
				source = { ...file, id: randomUUID(), characterCount: file.text.length, lineCount: lineStarts(file.text).length, addedAt: Date.now() };
				sources.push(source);
			}
			active.add(source.id);
		}
		if (active.size > activeSourceLimit) throw new RpcError("bad_request", `资料夹最多保留 ${activeSourceLimit} 份活动资料，请先移除一些。`);
		if (active.size === this.data.activeSourceIds.length) return;
		this.save({ ...this.data, sources, activeSourceIds: [...active] });
		this.host.changed();
	}

	private removeSource(id: string): void {
		if (!this.data.activeSourceIds.includes(id)) return;
		if (this.pending?.sourceIds.includes(id)) throw new RpcError("busy", "这份资料正在整理，请先取消或等待完成。");
		this.prune({ ...this.data, activeSourceIds: this.data.activeSourceIds.filter(sourceId => id !== sourceId) });
	}

	private findReport(id: string): Report {
		const report = this.data.reports.find(entry => entry.id === id);
		if (!report) throw new RpcError("not_found", "找不到这份报告。");
		return report;
	}

	private deleteReport(id: string): void {
		if (!this.data.reports.some(report => report.id === id)) return;
		this.prune({ ...this.data, reports: this.data.reports.filter(report => report.id !== id) });
		this.host.forgetConversation?.(id);
	}

	private prune(data: DossierData): void {
		const retained = new Set([...data.activeSourceIds, ...data.reports.flatMap(report => report.sourceIds)]);
		this.save({ ...data, sources: data.sources.filter(source => retained.has(source.id)) });
		this.host.changed();
	}

	private cancel(reason: RpcError): void {
		const pending = this.pending;
		if (!pending) return;
		this.pending = undefined;
		pending.controller.abort(reason);
		if (this.active) this.host.changed();
	}

	private save(data: DossierData): void {
		this.host.save(data);
		this.data = data;
	}
}
