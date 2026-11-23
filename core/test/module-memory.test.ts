import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { PRIORITY } from "../src/memory/jobs.ts";
import type { MemoryItem } from "../src/memory/types.ts";
import { MemoryModule } from "../src/modules/memory.ts";
import { compactMemoryHistory } from "../src/storage/memory-maintenance.ts";
import { expectRpcError, startContractHarness } from "./api-contract/harness.ts";

test("module memory checks host ownership at read and write; workbench reads only its own and shared entries", async t => {
	const api = await startContractHarness(t, { dshWorkbench: true, dshStandardWorkbench: true });
	const memory = api.core.module(MemoryModule)!;
	const reader = memory.bindModule("reader", () => true);
	const research = memory.bindModule("research", () => true);
	const preference = "用户喜欢把橙色星图用作解释";
	const readerOnly = "阅读器青色星图";
	const bookOnly = "上册金色星图";
	const researchOnly = "科研模块紫色星图";
	const workspaceOnly = "工作区棕色星图";
	const shared = reader.remember("vol-1", { content: preference, kind: "preference" });
	const readerPrivate = reader.remember("vol-1", { content: readerOnly });
	const bookPrivate = reader.remember("vol-1", { content: bookOnly, scope: "module", resourceOnly: true });
	const researchPrivate = research.remember("vol-1", { content: researchOnly, scope: "module" });
	const legacy = await api.call<{ item: MemoryItem }>("memory.save", {
		content: workspaceOnly, kind: "preference", scope: "workspace", cwd: api.workspace, pinned: true,
	});
	const legacyShared = await api.call<{ item: MemoryItem }>("memory.save", {
		content: "用户在海湾市居住", kind: "background",
	});
	assert.equal(reader.remember("vol-2", { content: preference, kind: "preference" }).id, shared.id, "shared save is safe to retry across resources");
	assert.equal(reader.remember("vol-1", { content: bookOnly, scope: "module", resourceOnly: true }).id, bookPrivate.id);
	assert.equal(reader.get("vol-1", legacyShared.item.id)?.scope, "shared");
	assert.equal(reader.get("vol-1", legacy.item.id), undefined);
	assert.equal(reader.get("vol-2", readerPrivate.id)?.id, readerPrivate.id);
	assert.equal(reader.get("vol-2", bookPrivate.id), undefined);
	assert.equal(research.get("vol-1", readerPrivate.id), undefined);
	assert.equal(reader.get("vol-1", researchPrivate.id), undefined);
	assert.equal(research.get("vol-1", researchPrivate.id)?.id, researchPrivate.id);
	assert.deepEqual(new Set(reader.list("vol-1", "星图").map(item => item.id)), new Set([shared.id, readerPrivate.id, bookPrivate.id]));
	assert.deepEqual(new Set(research.list("vol-1", "星图").map(item => item.id)), new Set([shared.id, researchPrivate.id]));
	const readerContext = reader.context("vol-1", "星图");
	for (const marker of [preference, readerOnly, bookOnly]) assert.ok(readerContext.includes(marker));
	assert.doesNotMatch(readerContext, /紫色星图|棕色星图/);
	assert.doesNotMatch(reader.context("vol-2", "星图"), /金色星图/);
	assert.doesNotMatch(research.context("vol-1", "星图"), /青色星图|金色星图|棕色星图/);

	const listed = await api.call<MemoryItem[]>("memory.items", { cwd: api.workspace, query: "星图" });
	assert.deepEqual(new Set(listed.map(item => item.id)), new Set([shared.id, legacy.item.id]));
	await expectRpcError(api.call("memory.item", { id: readerPrivate.id, moduleId: "reader" }), "not_found");
	await expectRpcError(api.call("memory.items", { scope: "module", moduleId: "reader" }), "bad_request");
	await expectRpcError(api.call("memory.save", { scope: "module", moduleId: "reader", content: "私有内容" }), "bad_request");
	await expectRpcError(api.call("memory.clear", { scope: "module", moduleId: "reader" }), "bad_request");
	assert.doesNotMatch(JSON.stringify(await api.call("memory.export")), /青色星图|金色星图|紫色星图/);

	let firstRequest: string | undefined;
	let toolResponse: string | undefined;
	api.respond(context => {
		firstRequest = JSON.stringify(context.messages);
		return fauxAssistantMessage([fauxToolCall("memory_search", { query: "橙色星图" })], { stopReason: "toolUse" });
	}, context => {
		toolResponse = JSON.stringify(context.messages.filter(message => message.role === "toolResult"));
		return fauxAssistantMessage("检查完成");
	});
	const from = api.events.length;
	await api.call("slot.open", { slotId: "workbench-memory", cwd: api.workspace, agentMode: "standard" });
	await api.call("slot.send", { slotId: "workbench-memory", record: { type: "prompt", id: "workbench-memory-turn", message: "请解释星图" } });
	await api.waitForEvent("slot.record", event => event.slotId === "workbench-memory" &&
		(event.record as { type: string }).type === "agent_settled", from);
	assert.match(firstRequest ?? "", /橙色星图/);
	assert.match(firstRequest ?? "", /棕色星图/);
	assert.doesNotMatch(firstRequest ?? "", /青色星图|金色星图|紫色星图/);
	assert.match(toolResponse ?? "", /橙色星图/);
	assert.doesNotMatch(toolResponse ?? "", /青色星图|金色星图|紫色星图/);

	for (const content of ["海风", "船票", "灯塔", "雨衣", "长靴"]) {
		await api.call("memory.save", { kind: "preference", content: "用户喜欢" + content });
	}
	let organizing = "";
	api.respond(context => {
		organizing = JSON.stringify(context.messages);
		return fauxAssistantMessage("无需整理");
	});
	const job = memory.work.jobs.enqueue({ kind: "snapshot", scopeKey: "global", priority: PRIORITY.snapshot });
	await api.call("memory.runJobs");
	assert.equal(memory.work.jobs.get(job.id)?.status, "done");
	assert.match(organizing, /橙色星图/);
	assert.doesNotMatch(organizing, /青色星图|金色星图|紫色星图|棕色星图/);
	assert.equal(reader.get("vol-1", readerPrivate.id)?.content, readerOnly);
});

test("shared eligibility is tied to the exact user-approved text and survives history compaction", async t => {
	const api = await startContractHarness(t);
	const memory = api.core.module(MemoryModule)!;
	const reader = memory.bindModule("reader", () => true);
	const day = 24 * 60 * 60 * 1000;
	let time = Date.now() - 440 * day;
	memory.clock = () => time;
	const { item } = await api.call<{ item: MemoryItem }>("memory.save", { content: "用户喜欢软木", kind: "preference" });
	time += day;
	const current = await api.call<{ item: MemoryItem }>("memory.update", { id: item.id, content: "用户喜欢樱桃木" });
	time += day;
	memory.store.commit({ actor: "system", ops: [{ kind: "edit", id: item.id, patch: { lastVerifiedAt: time } }] });
	time += day;
	memory.store.commit({ actor: "system", ops: [{ kind: "edit", id: item.id, patch: { nextReviewAt: time } }] });
	assert.equal(reader.get("volume", item.id)?.content, current.item.content);
	compactMemoryHistory(api.core.db, join(api.dir, "history-backup"), Date.now());
	assert.equal(reader.get("volume", item.id)?.content, current.item.content);

	const inferred = memory.store.commit({ actor: "system", ops: [{ kind: "edit", id: item.id, patch: { content: "未经确认的紫檀木" } }] });
	assert.equal(inferred.applied.length, 1);
	assert.equal(reader.get("volume", item.id), undefined, "the item still has its previous confidence but its text changed");
	await api.call("memory.update", { id: item.id, pinned: true });
	assert.equal(reader.get("volume", item.id), undefined, "pinning did not approve text for other modules");
	await api.call("memory.update", { id: item.id, content: "用户喜欢松木" });
	assert.equal(reader.get("volume", item.id)?.content, "用户喜欢松木");
	await api.call("memory.setStatus", { id: item.id, status: "forgotten" });
	assert.equal(reader.get("volume", item.id), undefined);
	assert.throws(() => reader.remember("volume", { content: "资料笔记", kind: "decision", scope: "shared" }), /个人偏好或个人资料/);
	assert.throws(() => reader.remember("volume", { content: "密码是 fakesample" }), /密钥、密码或令牌/);
});

test("turning memory off or revoking a module suspends access and keeps the saved item", async t => {
	const api = await startContractHarness(t);
	const memory = api.core.module(MemoryModule)!;
	let active = true;
	const reader = memory.bindModule("reader", () => active);
	const item = reader.remember("volume", { content: "每章先看摘要", resourceOnly: true });
	active = false;
	assert.equal(reader.available(), false);
	assert.equal(reader.context("volume", "摘要"), "");
	assert.throws(() => reader.get("volume", item.id), { code: "unavailable" });
	active = true;
	api.core.settings.update({ memoryEnabled: false });
	assert.equal(reader.available(), false);
	assert.equal(reader.context("volume", "摘要"), "");
	assert.throws(() => reader.list("volume"), { code: "unavailable" });
	assert.throws(() => reader.remember("volume", { content: "未受理的记忆" }), { code: "unavailable" });
	api.core.settings.update({ memoryEnabled: true });
	assert.equal(reader.get("volume", item.id)?.content, item.content);
	await api.call("plugins.disable", { id: "memory" });
	await api.close();
	await api.core.shutdown();
	const detached = await startContractHarness(t, {}, api.dir);
	try {
		assert.equal(detached.core.module(MemoryModule), undefined);
		await detached.call("plugins.enable", { id: "memory" });
	} finally {
		await detached.close();
		await detached.core.shutdown();
	}
	const restored = await startContractHarness(t, {}, api.dir);
	try {
		const reopened = restored.core.module(MemoryModule)!.bindModule("reader", () => true);
		assert.deepEqual(reopened.list("volume"), [item]);
	} finally {
		await restored.close();
		await restored.core.shutdown();
	}
});
