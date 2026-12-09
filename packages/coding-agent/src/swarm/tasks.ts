/**
 * Lightweight shared task checklist & file-ownership guard for live Mars Swarms.
 *
 * Tracks task lifecycle (`pending -> in_progress -> review -> done | failed`),
 * dependency readiness (`dependsOn`), and detects overlapping target file paths
 * across concurrent workers sharing `workspace: "inherit"`.
 */

import * as path from "node:path";

export type SwarmTaskStatus = "pending" | "in_progress" | "review" | "done" | "failed";

export interface SwarmTaskRecord {
	readonly id: string;
	readonly title: string;
	readonly owner?: string;
	readonly status: SwarmTaskStatus;
	readonly dependsOn: readonly string[];
	readonly files: readonly string[];
	readonly summary?: string;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface SwarmTaskCreateInput {
	readonly id?: string;
	readonly title: string;
	readonly owner?: string;
	readonly dependsOn?: readonly string[];
	readonly files?: readonly string[];
	readonly status?: SwarmTaskStatus;
}

export interface SwarmTaskUpdateInput {
	readonly id: string;
	readonly status?: SwarmTaskStatus;
	readonly owner?: string;
	readonly summary?: string;
	readonly files?: readonly string[];
}

export interface SwarmTaskUpdateResult {
	readonly task: SwarmTaskRecord;
	readonly unblocked: readonly SwarmTaskRecord[];
}

export interface SwarmFileOverlap {
	readonly file: string;
	readonly existingWorker: string;
}

export interface SwarmTaskCounts {
	readonly total: number;
	readonly done: number;
	readonly inProgress: number;
	readonly review: number;
	readonly pending: number;
	readonly failed: number;
}

const VALID_TASK_STATUSES = new Set<SwarmTaskStatus>(["pending", "in_progress", "review", "done", "failed"]);

/** Normalize a relative or absolute path for deterministic file-ownership comparison. */
export function normalizeSwarmFilePath(raw: string): string {
	const trimmed = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
	return trimmed ? path.posix.normalize(trimmed) : "";
}

function dedupeFiles(files?: readonly string[]): string[] {
	if (!files || files.length === 0) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of files) {
		const norm = normalizeSwarmFilePath(raw);
		if (!norm || seen.has(norm)) continue;
		seen.add(norm);
		out.push(norm);
	}
	return out;
}

/** File systems on Windows and macOS are case-insensitive by default. */
const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

function comparablePath(value: string): string {
	return CASE_INSENSITIVE_FS ? value.toLowerCase() : value;
}

/** Whether two normalized paths overlap (exact match or directory ancestor/descendant). */
function pathsOverlap(a: string, b: string): boolean {
	const left = comparablePath(a);
	const right = comparablePath(b);
	if (left === right) return true;
	const aPrefix = left.endsWith("/") ? left : `${left}/`;
	const bPrefix = right.endsWith("/") ? right : `${right}/`;
	return right.startsWith(aPrefix) || left.startsWith(bPrefix);
}

export class SwarmTaskTracker {
	readonly #tasks = new Map<string, SwarmTaskRecord>();
	readonly #now: () => number;
	#nextId = 1;

	constructor(now: () => number = () => Date.now()) {
		this.#now = now;
	}

	/** Create a new tracked task and validate dependency references. */
	create(input: SwarmTaskCreateInput): SwarmTaskRecord {
		const title = input.title.trim();
		if (!title) {
			throw new Error("Task title must be a non-empty string.");
		}
		let id = input.id?.trim();
		if (!id) {
			// Skip ids a caller already claimed explicitly (`t1`, `t2`, …).
			do {
				id = `t${this.#nextId++}`;
			} while (this.#tasks.has(id));
		}
		if (this.#tasks.has(id)) {
			throw new Error(`Task "${id}" already exists.`);
		}
		const status: SwarmTaskStatus = input.status ?? "pending";
		if (!VALID_TASK_STATUSES.has(status)) {
			throw new Error(`Invalid task status "${status}".`);
		}
		const dependsOn: string[] = [];
		const seenDeps = new Set<string>();
		for (const rawDep of input.dependsOn ?? []) {
			const dep = rawDep.trim();
			if (!dep || seenDeps.has(dep)) continue;
			if (dep === id) {
				throw new Error(`Task "${id}" cannot depend on itself.`);
			}
			if (!this.#tasks.has(dep)) {
				throw new Error(`Task "${id}" references unknown dependency "${dep}".`);
			}
			seenDeps.add(dep);
			dependsOn.push(dep);
		}
		const now = this.#now();
		const record: SwarmTaskRecord = {
			id,
			title,
			...(input.owner?.trim() ? { owner: input.owner.trim().toLowerCase() } : {}),
			status,
			dependsOn,
			files: dedupeFiles(input.files),
			createdAt: now,
			updatedAt: now,
		};
		this.#tasks.set(id, record);
		return record;
	}

	/** Update a task's status/owner/summary and return any pending tasks whose dependencies just became satisfied. */
	update(input: SwarmTaskUpdateInput): SwarmTaskUpdateResult {
		const id = input.id.trim();
		const existing = this.#tasks.get(id);
		if (!existing) {
			throw new Error(`Unknown task "${id}".`);
		}
		const nextStatus = input.status ?? existing.status;
		if (!VALID_TASK_STATUSES.has(nextStatus)) {
			throw new Error(`Invalid task status "${nextStatus}".`);
		}

		const previouslyReady = new Set(this.readyTaskIds());
		const next: SwarmTaskRecord = {
			...existing,
			status: nextStatus,
			...(input.owner !== undefined
				? input.owner.trim()
					? { owner: input.owner.trim().toLowerCase() }
					: {}
				: existing.owner
					? { owner: existing.owner }
					: {}),
			...(input.summary !== undefined ? { summary: input.summary.trim() } : {}),
			...(input.files !== undefined ? { files: dedupeFiles(input.files) } : {}),
			updatedAt: this.#now(),
		};
		this.#tasks.set(id, next);

		const unblocked: SwarmTaskRecord[] = [];
		if (nextStatus === "done" && existing.status !== "done") {
			for (const candidateId of this.readyTaskIds()) {
				if (!previouslyReady.has(candidateId) && candidateId !== id) {
					const candidate = this.#tasks.get(candidateId);
					if (candidate) unblocked.push(candidate);
				}
			}
		}

		return { task: next, unblocked };
	}

	get(id: string): SwarmTaskRecord | undefined {
		return this.#tasks.get(id.trim());
	}

	list(): readonly SwarmTaskRecord[] {
		return [...this.#tasks.values()];
	}

	/** Pending tasks whose `dependsOn` entries are all `done`. */
	readyTaskIds(): string[] {
		const ready: string[] = [];
		for (const task of this.#tasks.values()) {
			if (task.status !== "pending") continue;
			const allDone = task.dependsOn.every(depId => this.#tasks.get(depId)?.status === "done");
			if (allDone) ready.push(task.id);
		}
		return ready;
	}

	counts(): SwarmTaskCounts {
		let done = 0;
		let inProgress = 0;
		let review = 0;
		let pending = 0;
		let failed = 0;
		for (const task of this.#tasks.values()) {
			switch (task.status) {
				case "done":
					done += 1;
					break;
				case "in_progress":
					inProgress += 1;
					break;
				case "review":
					review += 1;
					break;
				case "pending":
					pending += 1;
					break;
				case "failed":
					failed += 1;
					break;
			}
		}
		return { total: this.#tasks.size, done, inProgress, review, pending, failed };
	}

	/**
	 * Detect file overlaps against other active workers sharing `workspace: "inherit"`.
	 * Passed `activeInheritFiles` maps active worker name -> owned normalized file paths.
	 */
	findFileOverlaps(
		candidateWorker: string,
		candidateFiles: readonly string[],
		activeInheritFiles: ReadonlyMap<string, readonly string[]>,
	): SwarmFileOverlap[] {
		const normalizedCandidate = dedupeFiles(candidateFiles);
		if (normalizedCandidate.length === 0) return [];
		const overlaps: SwarmFileOverlap[] = [];
		const seen = new Set<string>();
		const self = candidateWorker.trim().toLowerCase();

		for (const [otherWorker, otherFiles] of activeInheritFiles.entries()) {
			if (otherWorker.toLowerCase() === self) continue;
			for (const file of normalizedCandidate) {
				for (const other of otherFiles) {
					if (pathsOverlap(file, other)) {
						const key = `${otherWorker}:${file}`;
						if (!seen.has(key)) {
							seen.add(key);
							overlaps.push({ file, existingWorker: otherWorker });
						}
					}
				}
			}
		}
		return overlaps;
	}
}
