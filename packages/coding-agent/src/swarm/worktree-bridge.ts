/**
 * Worktree diff and landing bridge for live Mars Swarm workers.
 *
 * Wraps the central isolation/git helpers in `../task/worktree.ts` so isolated
 * (`workspace: "worktree"`) workers can be inspected (`diff`) and cherry-picked
 * back into the parent repository (`land`) before cleanup — preventing silent
 * loss of edits when a worker is killed.
 */

import {
	applyNestedPatches,
	captureDeltaPatch,
	captureIsolationBaseline,
	cleanupIsolation,
	cleanupTaskBranches,
	commitToBranch,
	type DeltaPatchResult,
	ensureIsolation,
	getRepoRoot,
	type IsolationHandle,
	mergeTaskBranches,
	type WorktreeBaseline,
} from "../task/worktree";
import { patchSectionPaths, splitPatchSections } from "../utils/git-diff-paths";

export interface SwarmWorktreeDiff {
	readonly hasChanges: boolean;
	readonly files: readonly string[];
	readonly insertions: number;
	readonly deletions: number;
	readonly patchPreview: string;
	readonly truncated: boolean;
	readonly nestedRepos: readonly string[];
}

export interface SwarmWorktreeLandResult {
	readonly landed: boolean;
	readonly hasChanges: boolean;
	readonly files: readonly string[];
	readonly branchName?: string;
	readonly conflict?: string;
	readonly summary: string;
}

export interface SwarmIsolationProvider {
	ensure(baseCwd: string, id: string): Promise<IsolationHandle>;
	cleanup(handle: IsolationHandle): Promise<void>;
	captureBaseline?(isolationDir: string, baseCwd: string): Promise<WorktreeBaseline>;
	diff?(isolationDir: string, baseline: WorktreeBaseline): Promise<SwarmWorktreeDiff>;
	land?(params: {
		isolationDir: string;
		baseline: WorktreeBaseline;
		taskId: string;
		description: string;
	}): Promise<SwarmWorktreeLandResult>;
}

const DIFF_PREVIEW_MAX_CHARS = 8_000;

/** Summarize a unified diff delta into touched files, line stats, and a bounded preview. */
export function summarizeDeltaPatch(delta: DeltaPatchResult): SwarmWorktreeDiff {
	const files = new Set<string>();
	let insertions = 0;
	let deletions = 0;

	const countPatch = (patch: string, prefix = ""): void => {
		if (!patch.trim()) return;
		for (const section of splitPatchSections(patch)) {
			for (const file of patchSectionPaths(section)) {
				files.add(prefix ? `${prefix}/${file}` : file);
			}
		}
		for (const line of patch.split(/\r?\n/)) {
			if (line.startsWith("+") && !line.startsWith("+++")) {
				insertions += 1;
			} else if (line.startsWith("-") && !line.startsWith("---")) {
				deletions += 1;
			}
		}
	};

	countPatch(delta.rootPatch);
	const nestedRepos: string[] = [];
	for (const nested of delta.nestedPatches) {
		if (nested.patch.trim()) {
			nestedRepos.push(nested.relativePath);
			countPatch(nested.patch, nested.relativePath);
		}
	}

	const combined = [
		delta.rootPatch.trim(),
		...delta.nestedPatches.map(n => `# nested: ${n.relativePath}\n${n.patch.trim()}`),
	]
		.filter(Boolean)
		.join("\n\n");
	const hasChanges = combined.length > 0;
	const truncated = combined.length > DIFF_PREVIEW_MAX_CHARS;
	const patchPreview = truncated ? `${combined.slice(0, DIFF_PREVIEW_MAX_CHARS)}\n... [truncated]` : combined;

	return {
		hasChanges,
		files: [...files].sort(),
		insertions,
		deletions,
		patchPreview,
		truncated,
		nestedRepos,
	};
}

/** Default production isolation provider backed by `../task/worktree.ts`. */
export const defaultSwarmIsolationProvider: SwarmIsolationProvider = {
	ensure: ensureIsolation,
	cleanup: cleanupIsolation,
	async captureBaseline(isolationDir: string, baseCwd: string): Promise<WorktreeBaseline> {
		const repoRoot = await getRepoRoot(baseCwd);
		return captureIsolationBaseline(isolationDir, repoRoot);
	},
	async diff(isolationDir: string, baseline: WorktreeBaseline): Promise<SwarmWorktreeDiff> {
		const delta = await captureDeltaPatch(isolationDir, baseline);
		return summarizeDeltaPatch(delta);
	},
	async land(params): Promise<SwarmWorktreeLandResult> {
		const delta = await captureDeltaPatch(params.isolationDir, params.baseline);
		const summary = summarizeDeltaPatch(delta);
		if (!summary.hasChanges) {
			return {
				landed: true,
				hasChanges: false,
				files: [],
				summary: "No changes to land.",
			};
		}

		const repoRoot = params.baseline.root.repoRoot;
		const committed = await commitToBranch(
			params.isolationDir,
			params.baseline,
			params.taskId,
			params.description,
			undefined,
			delta,
		);

		if (!committed) {
			return {
				landed: true,
				hasChanges: false,
				files: [],
				summary: "No changes to land.",
			};
		}

		if (committed.branchName) {
			const merged = await mergeTaskBranches(repoRoot, [
				{
					branchName: committed.branchName,
					taskId: params.taskId,
					description: params.description,
					...(committed.baseSha ? { baseSha: committed.baseSha } : {}),
				},
			]);
			if (merged.conflict || !merged.merged.includes(committed.branchName)) {
				return {
					landed: false,
					hasChanges: true,
					files: summary.files,
					branchName: committed.branchName,
					conflict: merged.conflict ?? `Failed to merge branch ${committed.branchName}`,
					summary: `Merge conflict landing ${committed.branchName}: ${merged.conflict ?? "unknown error"}`,
				};
			}
			await cleanupTaskBranches(repoRoot, [committed.branchName]);
		}

		if (committed.nestedPatches.length > 0) {
			await applyNestedPatches(repoRoot, committed.nestedPatches);
		}

		return {
			landed: true,
			hasChanges: true,
			files: summary.files,
			...(committed.branchName ? { branchName: committed.branchName } : {}),
			summary: `Landed ${summary.files.length} file(s) (+${summary.insertions}/-${summary.deletions}).`,
		};
	},
};
