import type { Plugin } from "@deepseek-ai/cordis";
import cordisManifest from "@deepseek-ai/cordis/package.json" with { type: "json" };
import sessionManifest from "@deepseek-ai/dsh-session/package.json" with { type: "json" };
import statsManifest from "@deepseek-ai/dsh-session-stats/package.json" with { type: "json" };
import shortcutsProtocolManifest from "@deepseek-ai/dsh-client-shortcuts/package.json" with { type: "json" };
import tokenMeterManifest from "@deepseek-ai/dsh-token-meter/package.json" with { type: "json" };
import llmManifest from "@deepseek-ai/dsh-llm/package.json" with { type: "json" };
import { readFile } from "node:fs/promises";
import type { ModuleHost } from "./desktop-module.ts";
import { interfaces as workbenchInterfaces } from "../../modules/workbench/interfaces.ts";
import { interfaces as butterflyInterfaces } from "../../modules/butterfly/interfaces.ts";
import usageManifest from "./packages/usage-dashboard/package.json" with { type: "json" };
import shortcutsManifest from "./packages/window-shortcuts/package.json" with { type: "json" };
import pomodoroManifest from "./packages/pomodoro/package.json" with { type: "json" };
import learningAssistantManifest from "./packages/learning-assistant/package.json" with { type: "json" };
import researchDossierManifest from "./packages/research-dossier/package.json" with { type: "json" };
import experimentCompareManifest from "./packages/experiment-compare/package.json" with { type: "json" };

export const dshVersion: string = sessionManifest.version;

export const builtinCatalog = [
	{ id: "workbench", title: "工作台", description: "在工作区对话、改文件和运行命令。", service: "dfWorkbench", interfaces: workbenchInterfaces },
	{ id: "butterfly", title: "蝶君", description: "交办任务，由蝶君在自己的工作区继续处理。", service: "dfButterfly", interfaces: butterflyInterfaces },
] as const;

export type BuiltinModuleId = typeof builtinCatalog[number]["id"];

const testedDependencies = new Map([cordisManifest, statsManifest, shortcutsProtocolManifest, tokenMeterManifest, llmManifest]
	.map(({ name, version }) => [name, version]));

/** Explicit allowlist of the packages distributed and exercised with this Windows build. */
export const catalog = [
	{
		id: "usage-dashboard",
		title: "用量仪表盘",
		description: "查看最近七天的请求、Token 用量和花费。",
		service: "dfUsageDashboard",
		manifest: usageManifest,
	},
	{
		id: "window-shortcuts",
		title: "窗口快捷键",
		description: "在梦蝶窗口按 Ctrl+Shift+U 打开花费。",
		service: "dfWindowShortcuts",
		manifest: shortcutsManifest,
	},
	{
		id: "pomodoro",
		title: "番茄钟",
		description: "在独立页面安排专注和休息，记录完成的专注次数。",
		service: "dfPomodoro",
		manifest: pomodoroManifest,
		module: { id: "pomodoro", view: "pomodoro", settings: "pomodoro" },
	},
	{
		id: "learning-assistant",
		title: "学习助手",
		description: "根据资料生成讲解和练习，作答后查看反馈和学习记录。",
		service: "dfLearningAssistant",
		manifest: learningAssistantManifest,
		module: { id: "learning-assistant", view: "learning-assistant", settings: "learning-assistant" },
	},
	{
		id: "research-dossier",
		title: "科研资料整理",
		description: "按问题整理多份资料，查看引用位置和原文。",
		service: "dfResearchDossier",
		manifest: researchDossierManifest,
		module: { id: "research-dossier", view: "research-dossier" },
	},
	{
		id: "experiment-compare",
		title: "实验对照",
		description: "输入两组重复测量，比较均值、变化幅度与原始数值。",
		service: "dfExperimentCompare",
		manifest: experimentCompareManifest,
		module: { id: "experiment-compare", view: "experiment-compare" },
	},
] as const;

export type CatalogBundle = typeof catalog[number];
export type ModuleBundle = Extract<CatalogBundle, { module: object }>;

/** Resolve the one insert in a bundled DSH manifest; the user's profile only chooses which bundles participate. */
export async function loadBundle(bundle: CatalogBundle): Promise<Plugin.Object<ModuleHost | undefined> & { inject: string[] }> {
	const { manifest, id } = bundle;
	if (manifest.engines.dsh !== dshVersion ||
		Object.entries(manifest.peerDependencies).some(([name, version]) => testedDependencies.get(name) !== version)) {
		throw new Error(`${manifest.name} 与当前 DSH 或 Cordis 依赖版本不匹配`);
	}
	const root = new URL(`./packages/${id}/`, import.meta.url);
	const patch = JSON.parse(await readFile(new URL(manifest.dsh.bundle.patch, root), "utf8"));
	const insert = Array.isArray(patch) && patch.length === 1 ? patch[0]?.insert : undefined;
	if (!Array.isArray(insert) || insert.length !== 1 || insert[0]?.id !== id || insert[0]?.name !== manifest.name) {
		throw new Error(`${manifest.name} 的插件装配清单无效`);
	}
	const entry = await import(new URL(manifest.exports["."], root).href);
	if (typeof entry.apply !== "function" || !Array.isArray(entry.inject)) {
		throw new Error(`${manifest.name} 的 Cordis 入口无效`);
	}
	return entry;
}
