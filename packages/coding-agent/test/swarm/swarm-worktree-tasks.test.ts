import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@marsai-org/agent-core";
import { runSwarmCliCommand } from "@marsai-org/coding-agent/commands/swarm";
import { ModelRegistry } from "@marsai-org/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@marsai-org/coding-agent/config/settings";
import { SwarmRunStore } from "@marsai-org/coding-agent/orchestrator/run-store";
import { AuthStorage } from "@marsai-org/coding-agent/session/auth-storage";
import { listSwarmLiveSessions, loadSwarmBoardJsonl, loadSwarmLiveMeta } from "@marsai-org/coding-agent/swarm/board";
import {
	clearActiveSwarmSession,
	getActiveSwarmSession,
	SwarmSessionRuntime,
	type SwarmWorkerHandle,
	type SwarmWorkerSpawnParams,
} from "@marsai-org/coding-agent/swarm/runtime";
import { SwarmTaskTracker } from "@marsai-org/coding-agent/swarm/tasks";
import { createSwarmCoordinatorTools } from "@marsai-org/coding-agent/swarm/tools";
import { summarizeDeltaPatch } from "@marsai-org/coding-agent/swarm/worktree-bridge";
import { parseIsolationBackend, type WorktreeBaseline } from "@marsai-org/coding-agent/task/worktree";

afterEach(async () => {
	const active = getActiveSwarmSession();
	if (active) {
		await active.dispose();
	}
	clearActiveSwarmSession();
	resetSettingsForTest();
	vi.restoreAllMocks();
});

async function createTestRegistry(): Promise<{
	settings: Settings;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
}> {
	const settings = Settings.isolated({});
	const authStorage = await AuthStorage.create(":memory:");
	const modelRegistry = new ModelRegistry(authStorage);
	return { settings, authStorage, modelRegistry };
}

function makeFakeBaseline(repoRoot: string): WorktreeBaseline {
	return {
		root: {
			repoRoot,
			headCommit: "abc1234",
			staged: "",
			unstaged: "",
			untracked: [],
			untrackedPatch: "",
		},
		nested: [],
	};
}

describe("SwarmTaskTracker & worktree diff summary", () => {
	it("tracks dependencies, unblocks downstream tasks on done, and detects shared-workspace file overlaps", () => {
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

	it("summarizes unified diff deltas into sorted file list and line counts", () => {
		const diff = summarizeDeltaPatch({
			rootPatch: [
				"diff --git a/src/a.ts b/src/a.ts",
				"--- a/src/a.ts",
				"+++ b/src/a.ts",
				"@@ -1 +1,2 @@",
				"-old",
				"+new1",
				"+new2",
			].join("\n"),
			nestedPatches: [],
		});
		expect(diff.hasChanges).toBe(true);
		expect(diff.files).toEqual(["src/a.ts"]);
		expect(diff.insertions).toBe(2);
		expect(diff.deletions).toBe(1);
	});
});

describe("SwarmSessionRuntime modernization contracts", () => {
	it("guards unlanded worktree edits on kill, supports diff/land, and allows force kill", async () => {
		const { settings, authStorage, modelRegistry } = await createTestRegistry();
		let hasDirtyChanges = true;
		let landCalls = 0;
		const cleaned: string[] = [];

		const runtime = new SwarmSessionRuntime({
			swarmId: "swarm-wt-guard",
			cwd: "/tmp/repo",
			settings,
			authStorage,
			modelRegistry,
			persistBoard: false,
			stallTimeoutMs: 0,
			workerFactory: async (params: SwarmWorkerSpawnParams): Promise<SwarmWorkerHandle> => ({
				prompt: async () => {
					params.runtime.board.post(params.name, "@coordinator [done] edited src/app.ts");
				},
				abort: async () => {},
				dispose: async () => {},
			}),
			isolationProvider: {
				ensure: async (_cwd, id) => ({
					mergedDir: `/tmp/wt/${id}`,
					backend: parseIsolationBackend("rcopy")!,
					fellBack: false,
					fallbackReason: null,
				}),
				captureBaseline: async (_isoDir, baseCwd) => makeFakeBaseline(baseCwd),
				diff: async () => ({
					hasChanges: hasDirtyChanges,
					files: hasDirtyChanges ? ["src/app.ts"] : [],
					insertions: hasDirtyChanges ? 4 : 0,
					deletions: hasDirtyChanges ? 1 : 0,
					patchPreview: hasDirtyChanges ? "+export const ok = true;" : "",
					truncated: false,
					nestedRepos: [],
				}),
				land: async () => {
					landCalls += 1;
					hasDirtyChanges = false;
					return {
						landed: true,
						hasChanges: true,
						files: ["src/app.ts"],
						branchName: "mars/task/swarm-wt-guard-coder",
						summary: "Landed 1 file(s) (+4/-1).",
					};
				},
				cleanup: async handle => {
					cleaned.push(handle.mergedDir);
				},
			},
		});

		const tools = new Map<string, AgentTool>(createSwarmCoordinatorTools(runtime).map(t => [t.name, t]));
		const swarmTool = tools.get("swarm")!;

		await swarmTool.execute("a1", {
			action: "add",
			name: "coder",
			brief: "Edit src/app.ts",
			workspace: "worktree",
		} as never);
		await Bun.sleep(15);

		// Diff marks unlandedChanges and surfaces files
		const diffRes = await swarmTool.execute("a2", { action: "diff", name: "coder" } as never);
		const diffDetails = diffRes.details as { hasChanges: boolean; files: string[] };
		expect(diffDetails.hasChanges).toBe(true);
		expect(diffDetails.files).toEqual(["src/app.ts"]);
		expect(runtime.snapshot().members.find(m => m.name === "coder")?.unlandedChanges).toBe(true);

		// Kill without force is rejected while unlanded edits exist
		const blockedKill = await swarmTool.execute("a3", { action: "kill", name: "coder" } as never);
		expect((blockedKill.details as { error?: string }).error).toContain("unlanded worktree changes");
		expect(cleaned).toEqual([]);

		// Land commits/merges edits and clears unlanded flag
		const landRes = await swarmTool.execute("a4", { action: "land", name: "coder" } as never);
		expect((landRes.details as { landed: boolean }).landed).toBe(true);
		expect(landCalls).toBe(1);
		expect(runtime.snapshot().members.find(m => m.name === "coder")?.unlandedChanges).toBeUndefined();

		// Kill now succeeds and cleans up worktree
		const killRes = await swarmTool.execute("a5", { action: "kill", name: "coder" } as never);
		expect((killRes.details as { killed: string }).killed).toBe("coder");
		expect(cleaned).toEqual(["/tmp/wt/swarm-wt-guard-coder"]);

		// Spawn second worker with dirty edits and force-kill discards cleanly
		hasDirtyChanges = true;
		await swarmTool.execute("a6", {
			action: "add",
			name: "scratch",
			brief: "Try experiment",
			workspace: "worktree",
		} as never);
		await Bun.sleep(15);
		const forceKillRes = await swarmTool.execute("a7", {
			action: "kill",
			name: "scratch",
			force: true,
		} as never);
		expect((forceKillRes.details as { killed: string }).killed).toBe("scratch");
		expect(cleaned).toContain("/tmp/wt/swarm-wt-guard-scratch");

		await runtime.dispose();
	});

	it("rechecks ownership when worktree isolation falls back to the shared workspace", async () => {
		const { settings, authStorage, modelRegistry } = await createTestRegistry();
		const cleaned: string[] = [];
		const runtime = new SwarmSessionRuntime({
			swarmId: "swarm-wt-fallback",
			cwd: "/tmp/repo",
			settings,
			authStorage,
			modelRegistry,
			persistBoard: false,
			stallTimeoutMs: 0,
			workerFactory: async (): Promise<SwarmWorkerHandle> => ({
				prompt: async () => {},
				abort: async () => {},
				dispose: async () => {},
			}),
			isolationProvider: {
				ensure: async (_cwd, id) => ({
					mergedDir: `/tmp/wt/${id}`,
					backend: parseIsolationBackend("rcopy")!,
					fellBack: false,
					fallbackReason: null,
				}),
				captureBaseline: async () => {
					throw new Error("baseline unavailable");
				},
				cleanup: async handle => {
					cleaned.push(handle.mergedDir);
				},
			},
		});
		try {
			await runtime.addWorkers({ name: "alpha", brief: "first", files: ["src/core.ts"] });
			const beta = await runtime.addWorkers({
				name: "beta",
				brief: "second",
				files: ["src/core.ts"],
				workspace: "worktree",
			});

			const warnings = beta.warnings.join("\n");
			expect(warnings).toContain("baseline capture failed");
			expect(warnings).toContain("File ownership overlap");
			expect(runtime.snapshot().members.find(member => member.name === "beta")?.workspace).toBe("inherit");
			expect(cleaned).toEqual(["/tmp/wt/swarm-wt-fallback-beta"]);
		} finally {
			await runtime.dispose();
		}
	});

	it("stopAllWorkers preserves unlanded worktree edits unless forced", async () => {
		const { settings, authStorage, modelRegistry } = await createTestRegistry();
		const runtime = new SwarmSessionRuntime({
			swarmId: "swarm-wt-stop-all",
			cwd: "/tmp/repo",
			settings,
			authStorage,
			modelRegistry,
			persistBoard: false,
			stallTimeoutMs: 0,
			workerFactory: async (): Promise<SwarmWorkerHandle> => ({
				prompt: async () => {},
				abort: async () => {},
				dispose: async () => {},
			}),
			isolationProvider: {
				ensure: async (_cwd, id) => ({
					mergedDir: `/tmp/wt/${id}`,
					backend: parseIsolationBackend("rcopy")!,
					fellBack: false,
					fallbackReason: null,
				}),
				captureBaseline: async (_isoDir, baseCwd) => makeFakeBaseline(baseCwd),
				diff: async () => ({
					hasChanges: true,
					files: ["src/app.ts"],
					insertions: 1,
					deletions: 0,
					patchPreview: "",
					truncated: false,
					nestedRepos: [],
				}),
				cleanup: async () => {},
			},
		});
		try {
			await runtime.addWorkers({ name: "coder", brief: "edit", workspace: "worktree" });
			await Bun.sleep(10);

			await runtime.stopAllWorkers();
			expect(runtime.snapshot().members.find(member => member.name === "coder")?.state).not.toBe("killed");
			expect(runtime.board.getAllMessages().some(message => message.text.includes("was not stopped"))).toBe(true);

			await runtime.stopAllWorkers({ force: true });
			expect(runtime.snapshot().members.find(member => member.name === "coder")?.state).toBe("killed");
		} finally {
			await runtime.dispose();
		}
	});

	it("detects stalled workers via watchdog, revives them, tracks tasks/overlaps, and lists models", async () => {
		const { settings, authStorage, modelRegistry } = await createTestRegistry();
		let now = 10_000;
		let changeCount = 0;

		const runtime = new SwarmSessionRuntime({
			swarmId: "swarm-watchdog-test",
			cwd: "/tmp/repo",
			settings,
			authStorage,
			modelRegistry,
			persistBoard: false,
			stallTimeoutMs: 30_000,
			now: () => now,
			workerFactory: async (): Promise<SwarmWorkerHandle> => {
				const gate = Promise.withResolvers<void>();
				return {
					prompt: async () => {
						await gate.promise;
					},
					abort: async () => {
						gate.resolve();
					},
					dispose: async () => {},
				};
			},
		});

		const unsub = runtime.subscribe(() => {
			changeCount += 1;
		});

		const tools = new Map<string, AgentTool>(createSwarmCoordinatorTools(runtime).map(t => [t.name, t]));
		const swarmTool = tools.get("swarm")!;

		// Models listing returns configured models
		const modelsRes = await swarmTool.execute("m1", { action: "models" } as never);
		expect((modelsRes.details as { count: number }).count).toBeGreaterThan(0);

		// Shared task creation & update
		await swarmTool.execute("t1", {
			action: "task",
			taskOp: "create",
			taskId: "t1",
			taskTitle: "Implement core",
			owner: "alpha",
		} as never);
		await swarmTool.execute("t2", {
			action: "task",
			taskOp: "create",
			taskId: "t2",
			taskTitle: "Verify core",
			owner: "beta",
			dependsOn: ["t1"],
		} as never);

		// Spawn two workers with overlapping inherit files -> warning emitted
		await swarmTool.execute("w1", {
			action: "add",
			name: "alpha",
			brief: "Work on core",
			files: ["src/core.ts"],
		} as never);
		const overlapAdd = await swarmTool.execute("w2", {
			action: "add",
			name: "beta",
			brief: "Also touch core",
			files: ["src/core.ts"],
		} as never);
		expect((overlapAdd.details as { warnings?: string[] }).warnings?.[0]).toContain("File ownership overlap");

		// Advance clock past stallTimeoutMs -> watchdog flags working workers stalled
		now = 50_000;
		const stalled = runtime.checkStalls();
		expect(stalled).toEqual(["alpha", "beta"]);
		expect(runtime.statusSummary().stalledWorkers).toBe(2);
		expect(runtime.board.getAllMessages().some(m => m.text.includes("appears stalled"))).toBe(true);

		// Revive unsticks stalled worker
		const reviveRes = await swarmTool.execute("r1", { action: "revive", name: "alpha" } as never);
		expect((reviveRes.details as { state: string }).state).toBe("waiting");
		expect(runtime.statusSummary().stalledWorkers).toBe(1);

		// Completing t1 unblocks t2 and posts to board
		const updateRes = await swarmTool.execute("t3", {
			action: "task",
			taskOp: "update",
			taskId: "t1",
			taskStatus: "done",
			summary: "Core done",
		} as never);
		expect((updateRes.details as { unblocked: Array<{ id: string }> }).unblocked.map(t => t.id)).toEqual(["t2"]);
		expect(runtime.statusSummary().doneTasks).toBe(1);
		expect(runtime.statusSummary().totalTasks).toBe(2);
		expect(changeCount).toBeGreaterThan(0);

		unsub();
		await runtime.dispose();
	});

	it("persists live swarm meta.json and exposes live sessions in mars swarm list/status", async () => {
		const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mars-swarm-cli-live-"));
		const liveDir = path.join(tempRoot, "live");
		const runsDir = path.join(tempRoot, "runs");
		try {
			const { settings, authStorage, modelRegistry } = await createTestRegistry();
			const runtime = new SwarmSessionRuntime({
				swarmId: "swarm-live-cli-1",
				title: "Modernize Swarm",
				cwd: tempRoot,
				settings,
				authStorage,
				modelRegistry,
				boardBaseDir: liveDir,
				persistBoard: true,
				stallTimeoutMs: 0,
			});
			runtime.createTask({ id: "t1", title: "Ship bridge", status: "done" });
			runtime.board.post("coordinator", "@all kickoff");
			await runtime.flush();

			const meta = await loadSwarmLiveMeta("swarm-live-cli-1", liveDir);
			expect(meta?.title).toBe("Modernize Swarm");
			expect(meta?.tasks.length).toBe(1);

			const sessions = await listSwarmLiveSessions(10, liveDir);
			expect(sessions.map(s => s.swarmId)).toEqual(["swarm-live-cli-1"]);

			// Missing board file returns [] cleanly (isEnoent path)
			expect(await loadSwarmBoardJsonl(path.join(tempRoot, "does-not-exist.jsonl"))).toEqual([]);

			const store = new SwarmRunStore({ baseDir: runsDir });
			const listRes = await runSwarmCliCommand({
				action: "list",
				store,
				liveBaseDir: liveDir,
			});
			expect(listRes.exitCode).toBe(0);
			expect(listRes.output).toContain("swarm-live-cli-1");
			expect(listRes.output).toContain("Modernize Swarm");
			expect(listRes.output).toContain("1/1 tasks");

			const statusRes = await runSwarmCliCommand({
				action: "status",
				target: "swarm-live-cli-1",
				store,
				liveBaseDir: liveDir,
			});
			expect(statusRes.exitCode).toBe(0);
			expect(statusRes.output).toContain("Live Swarm: swarm-live-cli-1");
			expect(statusRes.output).toContain("Ship bridge");
			expect(statusRes.output).toContain("#1 coordinator: @all kickoff");

			await runtime.dispose();
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});
});
