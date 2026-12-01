import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	listSwarmLiveSessions,
	loadSwarmBoardJsonl,
	loadSwarmLiveMeta,
	saveSwarmLiveMeta,
	SwarmBoard,
} from "@marsai-org/coding-agent/swarm/board";
import { buildSwarmMarkdownSummary } from "@marsai-org/coding-agent/swarm/summary";
import { SwarmTaskTracker } from "@marsai-org/coding-agent/swarm/tasks";
import { summarizeDeltaPatch } from "@marsai-org/coding-agent/swarm/worktree-bridge";

describe("SwarmTaskTracker", () => {
	it("validates dependencies, unblocks downstream tasks on done, and detects shared-workspace file overlaps", () => {
		let now = 1_000;
		const tracker = new SwarmTaskTracker(() => now);
		const t1 = tracker.create({ id: "t1", title: "Build parser", owner: "parser", files: ["src/parser.ts"] });
		const t2 = tracker.create({
			id: "t2",
			title: "Verify parser",
			owner: "verifier",
			dependsOn: ["t1"],
			files: ["test/parser.test.ts"],
		});
		expect(t1.status).toBe("pending");
		expect(t2.dependsOn).toEqual(["t1"]);
		expect(tracker.readyTaskIds()).toEqual(["t1"]);

		expect(() => tracker.create({ id: "t3", title: "Bad dep", dependsOn: ["missing"] })).toThrow(
			/unknown dependency/,
		);
		expect(() => tracker.create({ id: "t4", title: "Self dep", dependsOn: ["t4"] })).toThrow(
			/cannot depend on itself/,
		);

		now = 2_000;
		const done = tracker.update({ id: "t1", status: "done", summary: "Parser passes tests" });
		expect(done.task.status).toBe("done");
		expect(done.unblocked.map(t => t.id)).toEqual(["t2"]);
		expect(tracker.counts()).toEqual({ total: 2, done: 1, inProgress: 0, review: 0, pending: 1, failed: 0 });

		const overlaps = tracker.findFileOverlaps(
			"worker-b",
			["./src/parser/lexer.ts", "src/other.ts"],
			new Map([["worker-a", ["src/parser"]]]),
		);
		expect(overlaps).toEqual([{ file: "src/parser/lexer.ts", existingWorker: "worker-a" }]);
	});
});

describe("summarizeDeltaPatch", () => {
	it("summarizes unified diff deltas into sorted file list and insertion/deletion counts", () => {
		const diff = summarizeDeltaPatch({
			rootPatch: [
				"diff --git a/src/b.ts b/src/b.ts",
				"--- a/src/b.ts",
				"+++ b/src/b.ts",
				"@@ -1 +1,2 @@",
				"-old",
				"+new1",
				"+new2",
			].join("\n"),
			nestedPatches: [
				{
					relativePath: "sub",
					patch: ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1 +1 @@", "-x", "+y"].join("\n"),
				},
			],
		});
		expect(diff.hasChanges).toBe(true);
		expect(diff.files).toEqual(["src/b.ts", "sub/a.ts"]);
		expect(diff.insertions).toBe(3);
		expect(diff.deletions).toBe(2);
		expect(diff.nestedRepos).toEqual(["sub"]);
	});
});

describe("SwarmBoard & SwarmLiveMeta persistence", () => {
	it("persists meta.json + board.jsonl, lists newest first, and handles missing board via ENOENT", async () => {
		const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mars-swarm-meta-"));
		try {
			expect(await loadSwarmBoardJsonl(path.join(tempRoot, "missing.jsonl"))).toEqual([]);

			const board = new SwarmBoard({ swarmId: "swarm-a", baseDir: tempRoot });
			board.post("coordinator", "@worker-1 start");
			await board.flush();

			await saveSwarmLiveMeta(
				{
					version: 1,
					swarmId: "swarm-a",
					title: "Older Swarm",
					cwd: tempRoot,
					status: "disposed",
					createdAt: 100,
					updatedAt: 200,
					boardHead: 1,
					members: [],
					tasks: [],
				},
				tempRoot,
			);
			await saveSwarmLiveMeta(
				{
					version: 1,
					swarmId: "swarm-b",
					title: "Newer Swarm",
					cwd: tempRoot,
					status: "active",
					createdAt: 300,
					updatedAt: 400,
					boardHead: 3,
					members: [],
					tasks: [{ id: "t1", title: "Ship it", status: "done", dependsOn: [], files: [] }],
				},
				tempRoot,
			);

			const loaded = await loadSwarmLiveMeta("swarm-b", tempRoot);
			expect(loaded?.title).toBe("Newer Swarm");
			expect(loaded?.tasks[0]?.status).toBe("done");

			const list = await listSwarmLiveSessions(10, tempRoot);
			expect(list.map(s => s.swarmId)).toEqual(["swarm-b", "swarm-a"]);

			// Bun.JSONL.parseChunk resilience: ignores partially written trailing line
			const partialPath = path.join(tempRoot, "partial.jsonl");
			await Bun.write(
				partialPath,
				'{"seq":1,"agent":"coordinator","text":"hi","time":"2026-12-01 14:00:00","mentions":[]}\n{"seq":2,"agent":"broken',
			);
			const parsedPartial = await loadSwarmBoardJsonl(partialPath);
			expect(parsedPartial.map(m => m.seq)).toEqual([1]);
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});
});

describe("buildSwarmMarkdownSummary", () => {
	it("formats structured markdown with worker states, task DAG progress, stalled/unlanded alerts, and worktree diff stats", () => {
		const result = buildSwarmMarkdownSummary(
			{
				swarmId: "swarm-sum-1",
				title: "Ship Swarm Summary",
				members: [
					{
						name: "coordinator",
						role: "coordinator",
						state: "working",
						model: "anthropic/claude-opus-4-6",
						workspace: "inherit",
						outputTail: [],
					},
					{
						name: "impl",
						role: "worker",
						state: "waiting",
						model: "anthropic/claude-sonnet-4-5",
						workspace: "worktree",
						unlandedChanges: true,
						tokens: 1200,
						outputTail: [],
					},
					{
						name: "verifier",
						role: "worker",
						state: "stalled",
						model: "openai/gpt-5.2",
						workspace: "inherit",
						currentActivity: "Stalled (100s without activity)",
						outputTail: [],
					},
				],
				messages: [{ seq: 1, agent: "coordinator", text: "@impl build it", time: "14:00:00", mentions: ["impl"] }],
				tasks: [
					{ id: "t1", title: "Implement summary", owner: "impl", status: "done" },
					{ id: "t2", title: "Verify summary", owner: "verifier", status: "pending", dependsOn: ["t1"] },
				],
			},
			{
				worktreeStats: [
					{ name: "impl", hasChanges: true, files: ["src/swarm/summary.ts"], insertions: 42, deletions: 3 },
				],
				readyTaskIds: ["t2"],
			},
		);

		expect(result.alerts).toHaveLength(2);
		expect(result.alerts[0]).toContain("Stalled worker `verifier`");
		expect(result.alerts[1]).toContain("Unlanded worktree `impl` (+42/-3, 1 file(s))");
		expect(result.markdown).toContain("## Swarm Summary: Ship Swarm Summary (`swarm-sum-1`)");
		expect(result.markdown).toContain("**Tasks**: 1/2 done · ready: t2");
		expect(result.markdown).toContain("### Alerts");
		expect(result.markdown).toContain(
			"`impl` [waiting] · anthropic/claude-sonnet-4-5 · worktree (+42/-3, 1 file(s), unlanded)",
		);
		expect(result.markdown).toContain("- [x] `t1` Implement summary (@impl)");
		expect(result.markdown).toContain("- [ ] `t2` Verify summary (@verifier) [deps: t1]");
	});
});
