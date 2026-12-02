import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildSafeFtsQuery, RecallIndex } from "../../src/memory";

const tempDirs: string[] = [];

async function makeTempDbPath(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mars-recall-index-"));
	tempDirs.push(dir);
	return path.join(dir, "recall.sqlite");
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("RecallIndex (bun:sqlite WAL + FTS5)", () => {
	it("enables WAL mode, ranks title matches higher via BM25, and cleanly checkpoints WAL on close", async () => {
		const dbPath = await makeTempDbPath();
		const index = new RecallIndex({ dbPath });

		try {
			expect(index.journalMode()).toBe("wal");

			index.upsert({
				id: "e1",
				sessionId: "sess-1",
				cwd: "/repo/alpha",
				kind: "decision",
				title: "OAuth token rotation architecture",
				content: "Rotate refresh tokens with sliding expiration and audit logging.",
				createdAt: 1_000,
			});
			index.upsert({
				id: "e2",
				sessionId: "sess-1",
				cwd: "/repo/alpha",
				kind: "session",
				title: "UI polish pass",
				content: "Mentioned OAuth briefly in passing while tuning sidebar spacing.",
				createdAt: 2_000,
			});

			expect(index.count()).toBe(2);

			const hits = index.search("OAuth");
			expect(hits.length).toBe(2);
			// Title match (`e1`) must outrank body-only match (`e2`) under BM25 (more negative rank = better).
			expect(hits[0]?.entry.id).toBe("e1");
			expect(hits[0]?.rank).toBeLessThan(hits[1]!.rank);
			expect(hits[0]?.snippet).toContain("Rotate refresh tokens");
		} finally {
			index.close();
		}

		expect(index.isClosed).toBe(true);
		// Re-opening after WAL checkpoint preserves all persisted entries cleanly.
		const reopened = new RecallIndex({ dbPath });
		try {
			expect(reopened.count()).toBe(2);
			expect(reopened.search("rotation").map(h => h.entry.id)).toEqual(["e1"]);
		} finally {
			reopened.close();
		}
	});

	it("sanitizes FTS5 punctuation/operator queries without syntax errors and scopes by cwd & kind", async () => {
		expect(buildSafeFtsQuery("auth/login-bug")).toBe('"auth"* "login"* "bug"*');
		expect(buildSafeFtsQuery("foo:bar NOT baz*")).toBe('"foo"* "bar"* "NOT" "baz"*');
		expect(buildSafeFtsQuery("/// --- :::")).toBe("");

		const dbPath = await makeTempDbPath();
		const index = new RecallIndex({ dbPath });

		try {
			index.upsert({
				id: "a1",
				sessionId: "s-a",
				cwd: "/repo/alpha",
				kind: "checkpoint",
				title: "Fix auth/login-bug redirect loop",
				content: "Resolved foo:bar header mismatch in middleware.",
				createdAt: 10_000,
			});
			index.upsert({
				id: "b1",
				sessionId: "s-b",
				cwd: "/repo/beta",
				kind: "prompt",
				title: "Fix auth/login-bug in beta service",
				content: "Unrelated repo copy of foo:bar issue.",
				createdAt: 20_000,
			});

			// Punctuation-heavy queries execute cleanly without throwing sqlite3 FTS5 syntax errors.
			expect(index.search("auth/login-bug").map(h => h.entry.id)).toEqual(["a1", "b1"]);
			expect(index.search("foo:bar").map(h => h.entry.id)).toEqual(["a1", "b1"]);
			expect(index.search("/// --- :::")).toEqual([]);

			// Repo cwd scoping & kind filtering
			const alphaHits = index.search("auth/login-bug", { cwd: "/repo/alpha" });
			expect(alphaHits.map(h => h.entry.id)).toEqual(["a1"]);

			const promptHits = index.search("foo:bar", { kind: "prompt" });
			expect(promptHits.map(h => h.entry.id)).toEqual(["b1"]);

			// Recent returns newest-first and honors cwd filter
			expect(index.recent().map(e => e.id)).toEqual(["b1", "a1"]);
			expect(index.recent({ cwd: "/repo/alpha" }).map(e => e.id)).toEqual(["a1"]);
		} finally {
			index.close();
		}
	});

	it("handles upsert idempotency (updating FTS5 index) and removeBySession cleanup", async () => {
		const dbPath = await makeTempDbPath();
		const index = new RecallIndex({ dbPath });

		try {
			index.upsert({
				id: "dup-1",
				sessionId: "sess-x",
				cwd: "/repo/gamma",
				kind: "decision",
				title: "Initial legacy keyword",
				content: "Original body with obsoleteterm",
				createdAt: 1_000,
			});
			expect(index.search("obsoleteterm").map(h => h.entry.id)).toEqual(["dup-1"]);

			// Upsert with same id replaces content and removes stale FTS5 tokens via trigger
			index.upsert({
				id: "dup-1",
				sessionId: "sess-x",
				cwd: "/repo/gamma",
				kind: "decision",
				title: "Updated modern keyword",
				content: "Refreshed body with moderntoken",
				createdAt: 2_000,
			});
			expect(index.count()).toBe(1);
			expect(index.search("obsoleteterm")).toEqual([]);
			expect(index.search("moderntoken").map(h => h.entry.id)).toEqual(["dup-1"]);

			index.upsert({
				id: "keep-1",
				sessionId: "sess-y",
				cwd: "/repo/gamma",
				kind: "session",
				title: "Keep me",
				content: "Still searchable after removing sess-x",
				createdAt: 3_000,
			});

			const removed = index.removeBySession("sess-x");
			expect(removed).toBe(1);
			expect(index.count()).toBe(1);
			expect(index.search("moderntoken")).toEqual([]);
			expect(index.search("searchable").map(h => h.entry.id)).toEqual(["keep-1"]);
		} finally {
			index.close();
		}
	});
});
