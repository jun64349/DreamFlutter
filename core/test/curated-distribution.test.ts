import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CuratedDistribution } from "../src/dsh/plugins/curated-distribution.ts";
import { curatedFeedDirectory, type CuratedModulePolicy } from "../src/dsh/plugins/curated-policy.ts";

function approved(version: string, content: string) {
	const file = `Fixture-${version}.json`;
	return { version, file, bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex") };
}

test("a future bundled module can sync, validate and update only its approved resource data", async t => {
	const root = await mkdtemp(join(tmpdir(), "df-resource-policy-"));
	const appRoot = join(root, "current");
	const feed = join(root, curatedFeedDirectory);
	await Promise.all([mkdir(appRoot), mkdir(feed)]);
	const appVersion = "3.0.0-preview.1";
	await writeFile(join(appRoot, "build-info.json"), JSON.stringify({ version: appVersion, build: "1", platform: "win32", arch: "x64" }));
	const first = '{"fixture":"旧资源"}';
	const second = '{"fixture":"新资源"}';
	const base = approved("1.0.0", first);
	const next = approved("1.0.1", second);
	const policy: CuratedModulePolicy = {
		moduleId: "sample-bundle", resources: [base, next], releases: new Map([[appVersion, next]]),
	};
	const distributor = new CuratedDistribution(policy, { appRoot });
	t.after(() => distributor.stop());
	assert.equal(distributor.enabled, true);
	assert.equal(distributor.available(), null);
	await assert.rejects(distributor.download(), { code: "unavailable" });
	await assert.rejects(distributor.sync(feed), { code: "not_found" });
	await writeFile(join(feed, base.file), first);
	assert.deepEqual(await distributor.sync(feed), { availableVersion: base.version });
	const initial = await distributor.download();
	assert.deepEqual(distributor.read(initial), { fixture: "旧资源" });
	await assert.rejects(distributor.download(next.version), { code: "conflict" });

	const corrupt = second.replace("新", "错");
	await writeFile(join(feed, next.file), corrupt);
	assert.deepEqual(await distributor.sync(feed), { availableVersion: next.version });
	await assert.rejects(distributor.download(initial.version), { code: "hash_mismatch" });
	assert.deepEqual(distributor.read(initial), { fixture: "旧资源" });
	await writeFile(join(feed, next.file), second);
	const updated = await distributor.download(initial.version);
	assert.deepEqual(distributor.read(updated), { fixture: "新资源" });
	assert.throws(() => distributor.read({ ...updated, content: corrupt }), { code: "hash_mismatch" });

	const offline = new CuratedDistribution(policy, { appRoot });
	t.after(() => offline.stop());
	assert.equal(offline.available(), null);
	assert.deepEqual(offline.read(updated), { fixture: "新资源" });
});
