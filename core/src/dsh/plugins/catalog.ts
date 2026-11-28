import type { Plugin } from "@deepseek-ai/cordis";
import cordisManifest from "@deepseek-ai/cordis/package.json" with { type: "json" };
import sessionManifest from "@deepseek-ai/dsh-session/package.json" with { type: "json" };
import tokenMeterManifest from "@deepseek-ai/dsh-token-meter/package.json" with { type: "json" };
import llmManifest from "@deepseek-ai/dsh-llm/package.json" with { type: "json" };
import { readFile } from "node:fs/promises";
import type { Core } from "../../core.ts";
import type { ModuleInterfaceDeclaration } from "../capabilities/module-contracts.ts";
import type { RuntimeSelection } from "../capabilities/conversation/contracts.ts";
import type { ModuleHost } from "./desktop-module.ts";
import { interfaces as workbenchInterfaces } from "../../modules/workbench/interfaces.ts";
import { interfaces as butterflyInterfaces } from "../../modules/butterfly/interfaces.ts";
import { superAgentTeamBundle } from "./packages/super-agent-team/manifest.ts";

export const dshVersion: string = sessionManifest.version;

export const builtinCatalog = [
	{ id: "workbench", title: "工作台", description: "在工作区对话、改文件和运行命令。", service: "dfWorkbench", interfaces: workbenchInterfaces },
	{ id: "butterfly", title: "蝶君", description: "交办任务，由蝶君在自己的工作区继续处理。", service: "dfButterfly", interfaces: butterflyInterfaces },
] as const;

export type BuiltinModuleId = typeof builtinCatalog[number]["id"];

const testedDependencies = new Map([cordisManifest, tokenMeterManifest, llmManifest]
	.map(({ name, version }) => [name, version]));

export function testedDependencyVersion(name: string): string | undefined {
	return testedDependencies.get(name);
}

export interface CatalogBundle {
	readonly id: string;
	readonly title: string;
	readonly description: string;
	readonly service: string;
	readonly manifest: {
		readonly name: string;
		readonly version: string;
		readonly engines: { readonly dsh: string };
		readonly exports: { readonly ".": string };
		readonly dsh: { readonly bundle: { readonly patch: string } };
		readonly peerDependencies: Readonly<Record<string, string>>;
		readonly dreamflutter?: {
			readonly interfaces?: ModuleInterfaceDeclaration;
			readonly conversation?: { readonly runtime?: RuntimeSelection } | {
				readonly protocol: "custom";
				readonly runtime: RuntimeSelection;
				readonly defaultResourceId: string;
				readonly memory: "optional" | "required";
			};
		};
	};
	readonly module?: { readonly id: string; readonly view: string; readonly settings?: string };
	readonly extendHost?: (core: Core, host: ModuleHost) => ModuleHost;
}

export type ModuleBundle = CatalogBundle & { readonly module: NonNullable<CatalogBundle["module"]> };

/** Explicit allowlist of trusted packages bundled by a developer for this build. */
export const catalog: readonly CatalogBundle[] = [superAgentTeamBundle];

/** Resolve the one insert in a bundled DSH manifest; the user's profile only chooses which bundles participate. */
export async function loadBundle(bundle: CatalogBundle): Promise<Plugin.Object<ModuleHost | undefined> & { inject: string[] }> {
	const { manifest, id } = bundle;
	if (manifest.engines.dsh !== dshVersion ||
		Object.entries(manifest.peerDependencies).some(([name, version]) => testedDependencyVersion(name) !== version)) {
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
