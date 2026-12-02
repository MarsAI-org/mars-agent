/**
 * Local cross-session recall engine backed by `bun:sqlite` (WAL + FTS5).
 *
 * Indexes past sessions, checkpoints, architectural decisions, and prompts
 * locally so Mars Agent can retrieve relevant context across sessions with
 * BM25 ranking, punctuation-safe FTS5 queries, and optional repository (`cwd`)
 * scoping.
 */

import { constants, Database, type SQLQueryBindings } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@marsai-org/utils/dirs";

export type RecallEntryKind = "session" | "checkpoint" | "decision" | "prompt";

export interface RecallEntry {
	readonly id: string;
	readonly sessionId: string;
	readonly cwd: string;
	readonly kind: RecallEntryKind;
	readonly title: string;
	readonly content: string;
	readonly createdAt: number;
}

export interface RecallSearchOptions {
	readonly cwd?: string;
	readonly kind?: RecallEntryKind;
	readonly limit?: number;
}

export interface RecallSearchHit {
	readonly entry: RecallEntry;
	readonly snippet: string;
	readonly rank: number;
}

export interface RecallIndexOptions {
	/** SQLite database file path or `":memory:"`. Defaults to `<agentDir>/memory/recall.sqlite`. */
	readonly dbPath?: string;
}

interface EntryRow {
	readonly id: string;
	readonly session_id: string;
	readonly cwd: string;
	readonly kind: RecallEntryKind;
	readonly title: string;
	readonly content: string;
	readonly created_at: number;
}

interface SearchRow extends EntryRow {
	readonly snippet: string | null;
	readonly rank: number;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const VALID_KINDS = new Set<RecallEntryKind>(["session", "checkpoint", "decision", "prompt"]);
const FTS_RESERVED_KEYWORDS = new Set(["and", "or", "not", "near"]);

function normalizeCwd(cwd: string): string {
	const trimmed = cwd.trim();
	if (!trimmed) return "";
	return path.resolve(trimmed);
}

function clampLimit(limit?: number): number {
	if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(limit)));
}

function rowToEntry(row: EntryRow): RecallEntry {
	return {
		id: row.id,
		sessionId: row.session_id,
		cwd: row.cwd,
		kind: row.kind,
		title: row.title,
		content: row.content,
		createdAt: row.created_at,
	};
}

/**
 * Convert arbitrary user text (including punctuation/operators like `-`, `/`, `:`,
 * `"`, `*`, `AND`, `NOT`) into a safe FTS5 `MATCH` expression that never throws
 * a `sqlite3` syntax error.
 */
export function buildSafeFtsQuery(raw: string): string {
	const tokens = raw
		.trim()
		.split(/[^\p{L}\p{N}_]+/u)
		.map(token => token.trim())
		.filter(token => token.length > 0);

	if (tokens.length === 0) return "";

	const parts: string[] = [];
	const seen = new Set<string>();
	for (const token of tokens) {
		const lower = token.toLowerCase();
		if (seen.has(lower)) continue;
		seen.add(lower);
		const escaped = token.replace(/"/g, '""');
		// Quote every token so FTS5 operators (AND/OR/NOT/NEAR) and symbols are treated literally.
		// Use prefix matching on non-keyword tokens of length >= 2 for ergonomic partial recall.
		if (escaped.length >= 2 && !FTS_RESERVED_KEYWORDS.has(lower)) {
			parts.push(`"${escaped}"*`);
		} else {
			parts.push(`"${escaped}"`);
		}
	}
	return parts.join(" ");
}

export class RecallIndex {
	readonly dbPath: string;
	readonly #db: Database;
	readonly #isMemory: boolean;
	#closed = false;

	constructor(options: RecallIndexOptions = {}) {
		this.dbPath = options.dbPath ?? path.join(getAgentDir(), "memory", "recall.sqlite");
		this.#isMemory = this.dbPath === ":memory:";

		if (!this.#isMemory) {
			fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
		}

		this.#db = new Database(this.dbPath, { create: true });
		if (!this.#isMemory) {
			this.#db.run("PRAGMA journal_mode = WAL;");
			this.#db.run("PRAGMA synchronous = NORMAL;");
		}
		this.#db.run("PRAGMA busy_timeout = 5000;");
		this.#initSchema();
	}

	get isClosed(): boolean {
		return this.#closed;
	}

	/** Current SQLite journal mode (e.g. `"wal"` for file-backed databases). */
	journalMode(): string {
		this.#assertOpen();
		const row = this.#db.query<{ journal_mode: string }, []>("PRAGMA journal_mode;").get();
		return (row?.journal_mode ?? "").toLowerCase();
	}

	/** Insert or update a recall entry idempotently by `entry.id`. */
	upsert(entry: RecallEntry): void {
		this.#assertOpen();
		const id = entry.id.trim();
		const sessionId = entry.sessionId.trim();
		if (!id) throw new Error("RecallEntry.id must be non-empty.");
		if (!sessionId) throw new Error("RecallEntry.sessionId must be non-empty.");
		if (!VALID_KINDS.has(entry.kind)) {
			throw new Error(`Invalid RecallEntry.kind "${entry.kind}".`);
		}

		const normalizedCwd = normalizeCwd(entry.cwd);
		const createdAt = Number.isFinite(entry.createdAt) ? Math.trunc(entry.createdAt) : Date.now();

		this.#db
			.query(
				`INSERT INTO entries (id, session_id, cwd, kind, title, content, created_at)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
				 ON CONFLICT(id) DO UPDATE SET
				   session_id = excluded.session_id,
				   cwd = excluded.cwd,
				   kind = excluded.kind,
				   title = excluded.title,
				   content = excluded.content,
				   created_at = excluded.created_at`,
			)
			.run(id, sessionId, normalizedCwd, entry.kind, entry.title, entry.content, createdAt);
	}

	/** BM25-ranked FTS5 search with safe query sanitization and optional `cwd`/`kind` scoping. */
	search(query: string, options: RecallSearchOptions = {}): RecallSearchHit[] {
		this.#assertOpen();
		const ftsQuery = buildSafeFtsQuery(query);
		if (!ftsQuery) return [];

		const whereClauses: string[] = ["entries_fts MATCH ?1"];
		const params: SQLQueryBindings[] = [ftsQuery];
		let nextParam = 2;

		if (options.cwd !== undefined && options.cwd.trim().length > 0) {
			whereClauses.push(`e.cwd = ?${nextParam++}`);
			params.push(normalizeCwd(options.cwd));
		}
		if (options.kind !== undefined) {
			whereClauses.push(`e.kind = ?${nextParam++}`);
			params.push(options.kind);
		}
		const limit = clampLimit(options.limit);
		params.push(limit);

		const sql = `
			SELECT
				e.id,
				e.session_id,
				e.cwd,
				e.kind,
				e.title,
				e.content,
				e.created_at,
				snippet(entries_fts, 1, '[', ']', '…', 18) AS snippet,
				bm25(entries_fts, 2.0, 1.0) AS rank
			FROM entries_fts
			JOIN entries e ON e.rowid = entries_fts.rowid
			WHERE ${whereClauses.join(" AND ")}
			ORDER BY rank ASC, e.created_at DESC
			LIMIT ?${nextParam}
		`;

		const rows = this.#db.query<SearchRow, SQLQueryBindings[]>(sql).all(...params);
		return rows.map(row => {
			const entry = rowToEntry(row);
			const fallbackSnippet = entry.content.length > 160 ? `${entry.content.slice(0, 159)}…` : entry.content;
			const snippet = row.snippet && row.snippet.trim().length > 0 ? row.snippet.trim() : fallbackSnippet;
			return { entry, snippet, rank: row.rank };
		});
	}

	/** Return the most recent entries ordered newest-first, with optional `cwd`/`kind` filtering. */
	recent(options: RecallSearchOptions = {}): RecallEntry[] {
		this.#assertOpen();
		const whereClauses: string[] = [];
		const params: SQLQueryBindings[] = [];
		let nextParam = 1;

		if (options.cwd !== undefined && options.cwd.trim().length > 0) {
			whereClauses.push(`cwd = ?${nextParam++}`);
			params.push(normalizeCwd(options.cwd));
		}
		if (options.kind !== undefined) {
			whereClauses.push(`kind = ?${nextParam++}`);
			params.push(options.kind);
		}
		const limit = clampLimit(options.limit);
		params.push(limit);

		const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
		const sql = `
			SELECT id, session_id, cwd, kind, title, content, created_at
			FROM entries
			${whereSql}
			ORDER BY created_at DESC, rowid DESC
			LIMIT ?${nextParam}
		`;

		const rows = this.#db.query<EntryRow, SQLQueryBindings[]>(sql).all(...params);
		return rows.map(rowToEntry);
	}

	/** Remove all recall entries belonging to `sessionId` and return the number of deleted rows. */
	removeBySession(sessionId: string): number {
		this.#assertOpen();
		const trimmed = sessionId.trim();
		if (!trimmed) return 0;
		const result = this.#db.query("DELETE FROM entries WHERE session_id = ?1").run(trimmed);
		return result.changes;
	}

	/** Return total entry count (optionally scoped by `cwd` and/or `kind`). */
	count(options: Pick<RecallSearchOptions, "cwd" | "kind"> = {}): number {
		this.#assertOpen();
		const whereClauses: string[] = [];
		const params: SQLQueryBindings[] = [];
		let nextParam = 1;

		if (options.cwd !== undefined && options.cwd.trim().length > 0) {
			whereClauses.push(`cwd = ?${nextParam++}`);
			params.push(normalizeCwd(options.cwd));
		}
		if (options.kind !== undefined) {
			whereClauses.push(`kind = ?${nextParam++}`);
			params.push(options.kind);
		}

		const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
		const row = this.#db
			.query<{ total: number }, SQLQueryBindings[]>(`SELECT COUNT(*) AS total FROM entries ${whereSql}`)
			.get(...params);
		return row?.total ?? 0;
	}

	/** Perform clean WAL teardown (`SQLITE_FCNTL_PERSIST_WAL = 0` + `wal_checkpoint(TRUNCATE)`) and close SQLite. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		if (!this.#isMemory) {
			try {
				if (typeof constants?.SQLITE_FCNTL_PERSIST_WAL === "number") {
					this.#db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);
				}
				this.#db.run("PRAGMA wal_checkpoint(TRUNCATE);");
			} catch {
				// Best-effort WAL cleanup during shutdown.
			}
		}
		this.#db.close();
	}

	#assertOpen(): void {
		if (this.#closed) {
			throw new Error("RecallIndex has already been closed.");
		}
	}

	#initSchema(): void {
		this.#db.run(`
			CREATE TABLE IF NOT EXISTS entries (
				rowid INTEGER PRIMARY KEY AUTOINCREMENT,
				id TEXT NOT NULL UNIQUE,
				session_id TEXT NOT NULL,
				cwd TEXT NOT NULL,
				kind TEXT NOT NULL,
				title TEXT NOT NULL,
				content TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_entries_session ON entries(session_id);
			CREATE INDEX IF NOT EXISTS idx_entries_cwd_created ON entries(cwd, created_at DESC);
			CREATE INDEX IF NOT EXISTS idx_entries_kind_created ON entries(kind, created_at DESC);

			CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
				title,
				content,
				content='entries',
				content_rowid='rowid',
				tokenize='unicode61'
			);

			CREATE TRIGGER IF NOT EXISTS entries_ai AFTER INSERT ON entries BEGIN
				INSERT INTO entries_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
			END;

			CREATE TRIGGER IF NOT EXISTS entries_ad AFTER DELETE ON entries BEGIN
				INSERT INTO entries_fts(entries_fts, rowid, title, content)
				VALUES ('delete', old.rowid, old.title, old.content);
			END;

			CREATE TRIGGER IF NOT EXISTS entries_au AFTER UPDATE ON entries BEGIN
				INSERT INTO entries_fts(entries_fts, rowid, title, content)
				VALUES ('delete', old.rowid, old.title, old.content);
				INSERT INTO entries_fts(rowid, title, content)
				VALUES (new.rowid, new.title, new.content);
			END;
		`);
	}
}
