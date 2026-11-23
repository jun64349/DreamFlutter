import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { curatedPolicies } from "../core/src/dsh/plugins/curated-policy.ts";

const [version, directory, ...flags] = process.argv.slice(2);
if (!version || !directory || flags.some(flag => flag !== "--if-supported") || flags.length > 1) {
	throw new Error("Usage: node scripts/package-curated-modules.mjs <app-version> <output-directory> [--if-supported]");
}

const approved = new Map();
for (const policy of curatedPolicies) {
	const resource = policy.releases.get(version.replace(/^v/, ""));
	if (!resource) continue;
	if (!/^[a-z0-9-]+$/.test(policy.moduleId) || !/^[0-9A-Za-z.-]+$/.test(resource.version) ||
		!/^[0-9A-Za-z][0-9A-Za-z.-]*\.json$/.test(resource.file) || approved.has(resource.file.toLowerCase())) {
		throw new Error(`Invalid or repeated curated asset name for ${policy.moduleId}`);
	}
	if (!policy.resources.includes(resource)) throw new Error(`Asset ${resource.file} is not in the approved resource list`);

	const source = new URL(`./curated-modules/${policy.moduleId}.${resource.version}.json`, import.meta.url);
	const parsed = JSON.parse((await readFile(source, "utf8")).replace(/^\uFEFF/, ""));
	const content = Buffer.from(JSON.stringify(parsed) + "\n", "utf8");
	const hash = createHash("sha256").update(content).digest("hex");
	if (content.length !== resource.bytes || hash !== resource.sha256) {
		throw new Error(`Approved module ${resource.file} changed. Review and version the asset before packaging.`);
	}
	approved.set(resource.file.toLowerCase(), { filename: resource.file, content, hash });
}

let existing = [];
try {
	const destination = await lstat(directory);
	if (!destination.isDirectory() || destination.isSymbolicLink()) throw new Error("Use a plain output directory.");
	existing = await readdir(directory, { withFileTypes: true });
} catch (error) {
	if (error.code !== "ENOENT") throw error;
}
for (const entry of existing) {
	if (!entry.isFile() || approved.get(entry.name.toLowerCase())?.filename !== entry.name) {
		throw new Error(`Unexpected existing file ${entry.name}. Use an empty output directory.`);
	}
}
if (!approved.size && !flags.length) throw new Error(`No curated module resources approved for ${version}`);
if (approved.size) {
	await mkdir(directory, { recursive: true });
	for (const { filename, content, hash } of approved.values()) {
		await writeFile(join(directory, filename), content);
		console.log(`${hash}  ${filename}`);
	}
}
