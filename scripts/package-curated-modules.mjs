import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { curatedModuleId, curatedReleases } from "../core/src/dsh/plugins/curated-policy.ts";

const [release, output, optionalFlag] = process.argv.slice(2);
if (!release || !output || (optionalFlag && optionalFlag !== "--if-supported")) {
	throw new Error("Usage: node scripts/package-curated-modules.mjs <app-version> <output-directory> [--if-supported]");
}
const resource = curatedReleases.get(release.replace(/^v/, ""));
if (resource) {
	const source = new URL(`./curated-modules/${curatedModuleId}.${resource.version}.json`, import.meta.url);
	const parsed = JSON.parse((await readFile(source, "utf8")).replace(/^\uFEFF/, ""));
	const content = Buffer.from(JSON.stringify(parsed) + "\n", "utf8");
	const sha256 = createHash("sha256").update(content).digest("hex");
	if (content.length !== resource.bytes || sha256 !== resource.sha256) {
		throw new Error(`Approved module ${resource.file} has changed. Review and version the payload before packaging.`);
	}
	await mkdir(output, { recursive: true });
	await writeFile(join(output, resource.file), content);
	console.log(`${sha256}  ${resource.file}`);
} else if (!optionalFlag) {
	throw new Error(`No curated module release for ${release}`);
}
