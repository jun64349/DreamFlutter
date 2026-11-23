import { randomUUID } from "node:crypto";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type { Db } from "../../../db.ts";
import { conversationDataVersion, type ConversationTurn, type HistoryEvent, type RuntimeSelection, type TurnStatus } from "./contracts.ts";

export interface StoredSession {
	id: string;
	module_id: string;
	resource_id: string;
	revision: number;
}

export interface StoredTurn {
	ordinal: number;
	id: string;
	text: string;
	input: string;
	answer: string;
	status: TurnStatus | "running";
	error: string | null;
}

export class ConversationStore {
	private readonly db: Db;

	constructor(db: Db) { this.db = db; }

	byResource(moduleId: string, resourceId: string) {
		return this.db.get<StoredSession>("SELECT * FROM module_conversations WHERE module_id = ? AND resource_id = ?", moduleId, resourceId);
	}

	byId(moduleId: string, sessionId: string) {
		return this.db.get<StoredSession>("SELECT * FROM module_conversations WHERE module_id = ? AND id = ?", moduleId, sessionId);
	}

	forModule(moduleId: string): StoredSession[] {
		return this.db.all<StoredSession>("SELECT * FROM module_conversations WHERE module_id = ?", moduleId);
	}

	create(moduleId: string, resourceId: string): StoredSession {
		const id = randomUUID();
		this.db.run("INSERT INTO module_conversations (id, module_id, resource_id, data_version) VALUES (?, ?, ?, ?)",
			id, moduleId, resourceId, conversationDataVersion);
		return { id, module_id: moduleId, resource_id: resourceId, revision: 0 };
	}

	turns(sessionId: string): StoredTurn[] {
		return this.db.all("SELECT * FROM module_conversation_turns WHERE session_id = ? ORDER BY ordinal", sessionId);
	}

	addTurn(sessionId: string, turnId: string, text: string, input: ContentBlock[]): number {
		return this.db.transaction(() => {
			const turn = this.db.run("INSERT INTO module_conversation_turns (session_id, id, text, input, status) VALUES (?, ?, ?, ?, 'running')",
				sessionId, turnId, text, JSON.stringify(input));
			this.bump(sessionId);
			return turn.lastInsertRowid;
		});
	}

	setInput(sessionId: string, ordinal: number, input: ContentBlock[]): void {
		this.db.transaction(() => {
			this.db.run("UPDATE module_conversation_turns SET input = ? WHERE ordinal = ?", JSON.stringify(input), ordinal);
			this.bump(sessionId);
		});
	}

	record(sessionId: string, ordinal: number, record: HistoryEvent): void {
		const save = () => this.db.run("INSERT INTO module_conversation_events (turn, record) VALUES (?, ?)", ordinal, JSON.stringify(record));
		if (record.kind !== "tool") { save(); return; }
		this.db.transaction(() => { save(); this.bump(sessionId); });
	}

	answer(sessionId: string, ordinal: number, answer: string): number {
		return this.db.transaction(() => {
			this.db.run("UPDATE module_conversation_turns SET answer = ? WHERE ordinal = ? AND status = 'running'", answer, ordinal);
			return this.bump(sessionId);
		});
	}

	finish(sessionId: string, ordinal: number, status: TurnStatus, error?: string): void {
		this.db.transaction(() => {
			this.db.run("UPDATE module_conversation_turns SET status = ?, error = ? WHERE ordinal = ? AND status = 'running'", status, error ?? null, ordinal);
			this.bump(sessionId);
		});
	}

	recoverInterrupted(): void {
		this.db.transaction(() => {
			this.db.run(`UPDATE module_conversations SET revision = revision + 1
				WHERE id IN (SELECT session_id FROM module_conversation_turns WHERE status = 'running')`);
			this.db.run(`UPDATE module_conversation_turns SET status = 'failed', error = '后台退出时本轮尚未完成，可以继续提问。' WHERE status = 'running'`);
		});
	}

	events(ordinal: number): HistoryEvent[] {
		return this.db.all<{ record: string }>("SELECT record FROM module_conversation_events WHERE turn = ? ORDER BY ordinal", ordinal)
			.map(({ record }) => JSON.parse(record) as HistoryEvent);
	}

	toolResults(ordinal: number): { eventId: string; name: string }[] {
		return this.db.all(`SELECT json_extract(record, '$.id') AS eventId, json_extract(record, '$.name') AS name
			FROM module_conversation_events WHERE turn = ? AND json_extract(record, '$.kind') = 'tool' ORDER BY ordinal`, ordinal);
	}

	toolResult(sessionId: string, turnId: string, eventId: string): Extract<HistoryEvent, { kind: "tool" }> | undefined {
		const row = this.db.get<{ record: string }>(`SELECT e.record FROM module_conversation_events AS e
			JOIN module_conversation_turns AS t ON t.ordinal = e.turn
			WHERE t.session_id = ? AND t.id = ? AND json_extract(e.record, '$.kind') = 'tool'
				AND json_extract(e.record, '$.id') = ?`, sessionId, turnId, eventId);
		return row ? JSON.parse(row.record) : undefined;
	}

	history(sessionId: string, limit = 40): ConversationTurn[] {
		return this.db.all<StoredTurn>("SELECT * FROM module_conversation_turns WHERE session_id = ? AND status <> 'running' ORDER BY ordinal DESC LIMIT ?", sessionId, limit)
			.reverse().map(turn => ({ id: turn.id, input: this.input(turn), answer: turn.answer, events: this.events(turn.ordinal) }));
	}

	input(turn: StoredTurn): ContentBlock[] { return JSON.parse(turn.input) as ContentBlock[]; }

	hasImages(moduleId: string): boolean {
		return !!this.db.get(`SELECT 1 FROM module_conversation_turns AS t
			JOIN module_conversations AS c ON c.id = t.session_id, json_each(t.input) AS block
			WHERE c.module_id = ? AND json_extract(block.value, '$.type') = 'image' LIMIT 1`, moduleId);
	}

	dataVersions(moduleId: string): number[] {
		return this.db.all<{ data_version: number }>("SELECT DISTINCT data_version FROM module_conversations WHERE module_id = ?", moduleId)
			.map(row => row.data_version);
	}

	savedRuntime(moduleId: string): RuntimeSelection | undefined {
		return this.db.get<RuntimeSelection>("SELECT runtime_id AS id, runtime_version AS version FROM module_conversation_runtimes WHERE module_id = ?", moduleId);
	}

	rejectedRuntime(moduleId: string): (RuntimeSelection & { reason: string }) | undefined {
		return this.db.get("SELECT rejected_id AS id, rejected_version AS version, rejected_reason AS reason FROM module_conversation_runtimes WHERE module_id = ? AND rejected_id IS NOT NULL", moduleId);
	}

	saveRuntime(moduleId: string, runtime: RuntimeSelection): void {
		this.db.run(`INSERT INTO module_conversation_runtimes (module_id, runtime_id, runtime_version) VALUES (?, ?, ?)
			ON CONFLICT (module_id) DO UPDATE SET runtime_id = excluded.runtime_id, runtime_version = excluded.runtime_version,
			rejected_id = NULL, rejected_version = NULL, rejected_reason = NULL`,
			moduleId, runtime.id, runtime.version);
	}

	rejectRuntime(moduleId: string, current: RuntimeSelection, rejected: RuntimeSelection, reason: string): void {
		this.db.run(`INSERT INTO module_conversation_runtimes
			(module_id, runtime_id, runtime_version, rejected_id, rejected_version, rejected_reason) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (module_id) DO UPDATE SET rejected_id = excluded.rejected_id, rejected_version = excluded.rejected_version,
			rejected_reason = excluded.rejected_reason`, moduleId, current.id, current.version, rejected.id, rejected.version, reason);
	}

	remove(sessionId: string): void {
		this.db.run("DELETE FROM module_conversations WHERE id = ?", sessionId);
	}

	private bump(sessionId: string): number {
		return this.db.get<{ revision: number }>("UPDATE module_conversations SET revision = revision + 1 WHERE id = ? RETURNING revision", sessionId)!.revision;
	}
}
