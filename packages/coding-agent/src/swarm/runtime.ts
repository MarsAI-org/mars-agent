/**
 * Live Antigravity-style Swarm Session Runtime.
 *
 * Owns:
 * - Swarm identity (`swarmId`, `title`) and shared {@link SwarmBoard} + persisted `meta.json`.
 * - Persistent multi-turn worker sessions (each backed by a real Mars
 *   `AgentSession` with full coding tools + swarm messaging tools, and optional
 *   isolated worktree checkout with diff/land lifecycle).
 * - Shared {@link SwarmTaskTracker} for structured task DAG & file-ownership guards.
 * - Event-driven reactive wakeup loop + turn stall watchdog & `revive` recovery.
 * - Live snapshot projection matching `SwarmBoardSnapshot` and `SwarmStatusSummary`.
 */

import type { AgentTool } from "@marsai-org/agent-core";
import type { Model } from "@marsai-org/ai";
import type {
	SwarmBoardMemberSnapshot,
	SwarmBoardMessageSnapshot,
	SwarmBoardSnapshot,
	SwarmBoardTaskSnapshot,
	SwarmMemberState,
} from "@marsai-org/tui/apps/swarm-board";
import { logger, prompt } from "@marsai-org/utils";
import type { ModelRegistry } from "../config/model-registry";
import { resolveCliModel } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import swarmTurnPromptTemplate from "../prompts/system/swarm-turn.md" with { type: "text" };
import swarmWorkerPromptTemplate from "../prompts/system/swarm-worker.md" with { type: "text" };
import { createAgentSession } from "../sdk";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import type { AuthStorage } from "../session/auth-storage";
import { SessionManager } from "../session/session-manager";
import type { IsolationHandle, WorktreeBaseline } from "../task/worktree";
import {
	messageMentionsMember,
	saveSwarmLiveMeta,
	SwarmBoard,
	type SwarmBoardMessage,
	type SwarmLiveMeta,
} from "./board";
import { buildSwarmMarkdownSummary, type SwarmSummaryWorktreeStat } from "./summary";
import {
	normalizeSwarmFilePath,
	type SwarmTaskCreateInput,
	type SwarmTaskRecord,
	SwarmTaskTracker,
	type SwarmTaskUpdateInput,
	type SwarmTaskUpdateResult,
} from "./tasks";
import { createSwarmWorkerTools } from "./tools";
import {
	defaultSwarmIsolationProvider,
	type SwarmIsolationProvider,
	type SwarmWorktreeDiff,
	type SwarmWorktreeLandResult,
} from "./worktree-bridge";

export type {
	SwarmBoardMemberSnapshot,
	SwarmBoardMessageSnapshot,
	SwarmBoardSnapshot,
	SwarmBoardTaskSnapshot,
	SwarmMemberState,
};

export interface SwarmStatusSummary {
	readonly title: string;
	readonly activeWorkers: number;
	readonly totalWorkers: number;
	readonly stalledWorkers: number;
	readonly doneTasks: number;
	readonly totalTasks: number;
}

export interface SwarmWorkerUsageStats {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	readonly totalTokens: number;
	readonly cost: number;
	readonly turns: number;
	readonly toolCalls: number;
}

export interface SwarmWorkerUsageEntry extends SwarmWorkerUsageStats {
	readonly name: string;
	readonly state: SwarmMemberState;
	readonly model: string;
}

export interface SwarmUsageSummary {
	readonly title: string;
	readonly workerCount: number;
	readonly activeWorkers: number;
	readonly totalInputTokens: number;
	readonly totalOutputTokens: number;
	readonly totalCacheReadTokens: number;
	readonly totalCacheWriteTokens: number;
	readonly totalTokens: number;
	readonly totalCost: number;
	readonly totalTurns: number;
	readonly totalToolCalls: number;
	readonly workers: readonly SwarmWorkerUsageEntry[];
}

export interface SwarmWorkerHandle {
	prompt(text: string): Promise<void>;
	abort(): Promise<void>;
	dispose(): Promise<void>;
	setModel?(model: Model): Promise<void>;
	subscribe?(listener: (event: AgentSessionEvent) => void): () => void;
	getModelLabel?(): string;
	getEnabledToolNames?(): string[];
	getUsageStats?(): SwarmWorkerUsageStats;
}

export interface SwarmWorkerSpawnParams {
	readonly name: string;
	readonly cwd: string;
	readonly workspace: "inherit" | "worktree";
	readonly model?: Model;
	readonly modelPattern?: string;
	readonly systemPrompt: string;
	readonly swarmTools: AgentTool[];
	readonly runtime: SwarmSessionRuntime;
}

export type SwarmWorkerFactory = (params: SwarmWorkerSpawnParams) => Promise<SwarmWorkerHandle>;

export interface SwarmSessionRuntimeOptions {
	readonly swarmId?: string;
	readonly title?: string;
	readonly cwd: string;
	readonly settings: Settings;
	readonly authStorage: AuthStorage;
	readonly modelRegistry: ModelRegistry;
	readonly coordinatorModel?: Model;
	readonly boardBaseDir?: string;
	readonly persistBoard?: boolean;
	/** Inactivity threshold (ms) before a working worker is flagged `stalled`. Set `0` to disable. Default: 90_000. */
	readonly stallTimeoutMs?: number;
	/** Injectable clock (ms) for deterministic stall watchdog & persistence tests. */
	readonly now?: () => number;
	/** Injectable worker session factory for deterministic unit tests (defaults to real `createAgentSession`). */
	readonly workerFactory?: SwarmWorkerFactory;
	/** Injectable isolation creator/diff/land/cleanup for unit tests. */
	readonly isolationProvider?: SwarmIsolationProvider;
}

export interface SwarmAddWorkerOptions {
	readonly name: string;
	readonly brief: string;
	readonly model?: string;
	readonly workspace?: "inherit" | "worktree";
	readonly n?: number;
	readonly tasks?: readonly string[];
	readonly files?: readonly string[];
	readonly addedBy?: string;
}

export interface SwarmAddWorkerResult {
	readonly added: readonly string[];
	readonly seqs: readonly number[];
	readonly warnings: readonly string[];
}

export interface SwarmKillWorkerOptions {
	readonly force?: boolean;
}

export interface SwarmModelEntry {
	readonly provider: string;
	readonly id: string;
	readonly label: string;
}

interface WorkerRecord {
	readonly name: string;
	readonly role: "coordinator" | "worker";
	state: SwarmMemberState;
	modelLabel: string;
	readonly workspace: "inherit" | "worktree";
	readonly cwd: string;
	readonly ownedFiles: string[];
	currentActivity?: string;
	lastPostSeq?: number;
	lastSeenSeq: number;
	lastActivityAt: number;
	tokens: number;
	finalUsage?: SwarmWorkerUsageStats;
	readonly outputTail: string[];
	handle?: SwarmWorkerHandle;
	unsubscribeSession?: () => void;
	isolationHandle?: IsolationHandle;
	isolationBaseline?: WorktreeBaseline;
	unlandedChanges: boolean;
	turnPromise?: Promise<void>;
	pendingWake: boolean;
	autoWakeCount?: number;
	/** Start of the sliding wakeup window that `autoWakeCount` counts. */
	autoWakeWindowStartedAt?: number;
}

/** Allowed worker roster name: lowercase, starts with letter/digit, up to 24 chars. */
const WORKER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const OUTPUT_TAIL_CAP = 80;
const OUTPUT_LINE_MAX_CHARS = 240;
const MAX_SHARD_COUNT = 16;
const DEFAULT_STALL_TIMEOUT_MS = 90_000;
/** Board wakeups allowed inside {@link WAKE_WINDOW_MS} before a worker is stopped. */
const WAKE_LIMIT = 50;
/** Sliding window for {@link WAKE_LIMIT}; a healthy long-lived worker resets across idle gaps. */
const WAKE_WINDOW_MS = 60_000;

export const SWARM_COORDINATOR_READ_ONLY_TOOLS = ["read", "grep", "glob"] as const;
export const SWARM_OPEN_BOARD_HINT = "Run /swarm board (or press Alt+S) to open the live board.";

/** Validate a single worker roster name against swarm naming rules. */
export function validateSwarmWorkerName(name: string): string | undefined {
	if (!name || !WORKER_NAME_PATTERN.test(name)) {
		return `Invalid worker name "${name}". Must be lowercase [a-z0-9_-], start with a letter or digit, and be at most 24 characters.`;
	}
	if (name === "all" || name === "coordinator" || name.startsWith("coordinator-")) {
		return `Worker name "${name}" is reserved (cannot be "all", "coordinator", or "coordinator-*").`;
	}
	return undefined;
}

function formatModelLabel(model?: Model, fallback?: string): string {
	if (model) return `${model.provider}/${model.id}`;
	return fallback?.trim() || "default";
}

function sanitizeTailLine(raw: string): string {
	const cleaned = raw.replace(/\r/g, "").replace(/\t/g, "   ").trim();
	return cleaned.length > OUTPUT_LINE_MAX_CHARS ? `${cleaned.slice(0, OUTPUT_LINE_MAX_CHARS - 1)}…` : cleaned;
}

function formatBoardMessagesForPrompt(messages: readonly SwarmBoardMessage[]): string {
	return messages.map(msg => `[#${msg.seq} ${msg.agent} ${msg.time}]\n${msg.text}`).join("\n\n");
}

function extractActivityFromEvent(event: AgentSessionEvent): {
	activity?: string;
	outputLine?: string;
	tokens?: number;
	mutatedFile?: boolean;
} {
	if (event.type === "tool_execution_start") {
		const argsPreview =
			event.args && typeof event.args === "object"
				? Object.values(event.args as Record<string, unknown>)
						.filter(v => typeof v === "string" && v.trim().length > 0)
						.map(v => String(v).trim())
						.slice(0, 1)
						.join("")
				: "";
		const summary = argsPreview ? `${event.toolName}: ${sanitizeTailLine(argsPreview)}` : event.toolName;
		return { activity: summary, outputLine: `→ ${summary}` };
	}
	if (event.type === "tool_execution_end") {
		const mark = event.isError ? "✘" : "✓";
		const mutatedFile =
			!event.isError &&
			(event.toolName === "write" ||
				event.toolName === "edit" ||
				event.toolName === "apply_patch" ||
				event.toolName === "bash");
		return { outputLine: `${mark} ${event.toolName}`, mutatedFile };
	}
	if (event.type === "message_end" && event.message.role === "assistant") {
		const usage = event.message.usage;
		const totalTokens = usage?.totalTokens ?? (usage ? usage.input + usage.output : undefined);
		const textParts = event.message.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map(part => part.text.trim())
			.filter(Boolean);
		const lastLine =
			textParts.length > 0 ? textParts[textParts.length - 1]?.split(/\r?\n/).find(l => l.trim()) : undefined;
		return {
			...(lastLine ? { outputLine: sanitizeTailLine(lastLine) } : {}),
			...(totalTokens !== undefined ? { tokens: totalTokens } : {}),
		};
	}
	return {};
}

export class SwarmSessionRuntime {
	readonly swarmId: string;
	readonly board: SwarmBoard;
	readonly tasks: SwarmTaskTracker;
	readonly cwd: string;
	readonly #settings: Settings;
	readonly #authStorage: AuthStorage;
	readonly #modelRegistry: ModelRegistry;
	readonly #coordinatorModel?: Model;
	readonly #boardBaseDir?: string;
	readonly #persistBoard: boolean;
	readonly #stallTimeoutMs: number;
	readonly #now: () => number;
	readonly #createdAt: number;
	readonly #workerFactory: SwarmWorkerFactory;
	readonly #isolationProvider: SwarmIsolationProvider;
	readonly #members = new Map<string, WorkerRecord>();
	readonly #changeListeners = new Set<() => void>();
	readonly #unsubscribeBoard: () => void;
	#stallTimer: NodeJS.Timeout | undefined;
	#metaWriteChain: Promise<void> = Promise.resolve();
	#title: string;
	#disposed = false;

	constructor(options: SwarmSessionRuntimeOptions) {
		this.#now = options.now ?? (() => Date.now());
		this.#createdAt = this.#now();
		this.swarmId = options.swarmId ?? `swarm-${this.#createdAt.toString(36)}`;
		this.#title = options.title?.trim() || "Live Swarm";
		this.cwd = options.cwd;
		this.#settings = options.settings;
		this.#authStorage = options.authStorage;
		this.#modelRegistry = options.modelRegistry;
		this.#coordinatorModel = options.coordinatorModel;
		this.#boardBaseDir = options.boardBaseDir;
		this.#persistBoard = options.persistBoard ?? true;
		this.#stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;

		this.board = new SwarmBoard({
			swarmId: this.swarmId,
			baseDir: options.boardBaseDir,
			persist: this.#persistBoard,
			now: () => new Date(this.#now()),
		});
		this.tasks = new SwarmTaskTracker(this.#now);
		this.#workerFactory = options.workerFactory ?? (params => this.#createRealWorkerSession(params));
		this.#isolationProvider = options.isolationProvider ?? defaultSwarmIsolationProvider;

		this.#members.set("coordinator", {
			name: "coordinator",
			role: "coordinator",
			state: "working",
			modelLabel: formatModelLabel(options.coordinatorModel),
			workspace: "inherit",
			cwd: options.cwd,
			ownedFiles: [],
			currentActivity: "Coordinating swarm",
			lastSeenSeq: 0,
			lastActivityAt: this.#createdAt,
			tokens: 0,
			outputTail: [],
			unlandedChanges: false,
			pendingWake: false,
		});

		this.#unsubscribeBoard = this.board.onPost(message => {
			this.#onBoardPost(message);
		});

		if (this.#stallTimeoutMs > 0) {
			const intervalMs = Math.max(1_000, Math.min(15_000, Math.floor(this.#stallTimeoutMs / 3)));
			this.#stallTimer = setInterval(() => {
				this.checkStalls();
			}, intervalMs);
			this.#stallTimer.unref?.();
		}

		this.#scheduleMetaPersist();
	}

	get title(): string {
		return this.#title;
	}

	get isDisposed(): boolean {
		return this.#disposed;
	}

	/** Subscribe to runtime state changes (roster, tasks, board posts) for live UI invalidation. */
	subscribe(listener: () => void): () => void {
		this.#changeListeners.add(listener);
		return () => {
			this.#changeListeners.delete(listener);
		};
	}

	setTitle(title: string): string {
		const trimmed = title.trim();
		if (!trimmed) {
			throw new Error("Swarm title must be a non-empty string.");
		}
		this.#title = trimmed;
		this.#notifyChange();
		return this.#title;
	}

	setCoordinatorState(state: SwarmMemberState, activity?: string): void {
		const coord = this.#members.get("coordinator");
		if (!coord) return;
		coord.state = state;
		coord.lastActivityAt = this.#now();
		if (activity !== undefined) {
			coord.currentActivity = activity;
		}
		this.#notifyChange();
	}

	/** List configured models available for spawning or switching workers. */
	listModels(): SwarmModelEntry[] {
		return this.#modelRegistry.getAll().map(model => ({
			provider: model.provider,
			id: model.id,
			label: `${model.provider}/${model.id}`,
		}));
	}

	/** Create a tracked task in the shared swarm checklist. */
	createTask(input: SwarmTaskCreateInput): SwarmTaskRecord {
		const task = this.tasks.create(input);
		this.#notifyChange();
		return task;
	}

	/** Update a tracked task and post concise board updates on review/done/failed or unblocked dependencies. */
	updateTask(input: SwarmTaskUpdateInput, actorName = "coordinator"): SwarmTaskUpdateResult {
		const result = this.tasks.update(input);
		const { task, unblocked } = result;
		if (task.status === "review" || task.status === "done" || task.status === "failed") {
			const detail = task.summary ? ` — ${task.summary}` : "";
			const unblockMentions = unblocked
				.map(next => (next.owner ? `@${next.owner} (${next.id}: ${next.title})` : `${next.id}: ${next.title}`))
				.join(", ");
			const unblockSuffix = unblockMentions ? ` · unblocked: ${unblockMentions}` : "";
			const tag = task.status === "done" ? "[done]" : `[${task.status}]`;
			this.board.post(actorName, `Task ${task.id} ${tag} ${task.title}${detail}${unblockSuffix}`);
		}
		this.#notifyChange();
		return result;
	}

	/** Spawn one worker (or a numbered group via `n` or `tasks`), post briefs, and kick off turns asynchronously. */
	async addWorkers(options: SwarmAddWorkerOptions): Promise<SwarmAddWorkerResult> {
		if (this.#disposed) {
			throw new Error("Swarm session has been disposed.");
		}
		const baseName = options.name.trim().toLowerCase();
		const brief = options.brief.trim();
		if (!brief) {
			throw new Error('Swarm action "add" requires a non-empty "brief".');
		}
		const workspace: "inherit" | "worktree" = options.workspace === "worktree" ? "worktree" : "inherit";
		const addedBy = options.addedBy?.trim() || "coordinator";
		const normalizedFiles = (options.files ?? []).map(normalizeSwarmFilePath).filter(Boolean);

		const targets: Array<{ name: string; fullBrief: string }> = [];
		if (options.tasks && options.tasks.length > 0) {
			if (options.tasks.length > MAX_SHARD_COUNT) {
				throw new Error(`Cannot spawn more than ${MAX_SHARD_COUNT} workers in one add call.`);
			}
			for (let i = 0; i < options.tasks.length; i++) {
				const slice = options.tasks[i]?.trim();
				if (!slice) {
					throw new Error(`Task slice at index ${i} must be a non-empty string.`);
				}
				const workerName = `${baseName}-${i + 1}`;
				targets.push({
					name: workerName,
					fullBrief: `${brief}\n\nAssigned slice: ${slice}`,
				});
			}
		} else if (options.n !== undefined) {
			if (!Number.isInteger(options.n) || options.n < 1 || options.n > MAX_SHARD_COUNT) {
				throw new Error(`"n" must be an integer between 1 and ${MAX_SHARD_COUNT}.`);
			}
			if (options.n === 1) {
				targets.push({ name: baseName, fullBrief: brief });
			} else {
				for (let i = 1; i <= options.n; i++) {
					targets.push({ name: `${baseName}-${i}`, fullBrief: brief });
				}
			}
		} else {
			targets.push({ name: baseName, fullBrief: brief });
		}

		for (const target of targets) {
			const invalidReason = validateSwarmWorkerName(target.name);
			if (invalidReason) throw new Error(invalidReason);
			const existing = this.#members.get(target.name);
			if (existing && existing.state !== "killed") {
				throw new Error(`Worker "${target.name}" already exists (state: ${existing.state}).`);
			}
		}

		const resolvedModel = this.#resolveRequestedModel(options.model);
		if (options.model?.trim() && !resolvedModel) {
			throw new Error(`Model "${options.model.trim()}" could not be resolved from configured models.`);
		}
		const modelLabel = formatModelLabel(resolvedModel, options.model ?? formatModelLabel(this.#coordinatorModel));

		const added: string[] = [];
		const seqs: number[] = [];
		const warnings: string[] = [];
		const pendingPosts: Array<{ name: string; fullBrief: string }> = [];
		const batchStartSeq = this.board.head;

		// Owned files of workers that will actually share this workspace. A worker
		// whose isolation request fails is added here after the fallback decision.
		const activeInheritFiles = new Map<string, readonly string[]>();
		for (const member of this.#members.values()) {
			if (member.role === "worker" && member.state !== "killed" && member.workspace === "inherit") {
				activeInheritFiles.set(member.name, member.ownedFiles);
			}
		}

		try {
			for (const target of targets) {
				let workerCwd = this.cwd;
				let isolationHandle: IsolationHandle | undefined;
				let isolationBaseline: WorktreeBaseline | undefined;
				if (workspace === "worktree") {
					try {
						isolationHandle = await this.#isolationProvider.ensure(this.cwd, `${this.swarmId}-${target.name}`);
						workerCwd = isolationHandle.mergedDir;
						if (this.#isolationProvider.captureBaseline) {
							try {
								isolationBaseline = await this.#isolationProvider.captureBaseline(workerCwd, this.cwd);
							} catch (baselineErr) {
								const detail = baselineErr instanceof Error ? baselineErr.message : String(baselineErr);
								warnings.push(
									`Worker "${target.name}" worktree baseline capture failed (${detail}); falling back to shared workspace.`,
								);
								try {
									await this.#isolationProvider.cleanup(isolationHandle);
								} catch {
									// Best-effort cleanup; the worker simply runs in the parent checkout.
								}
								isolationHandle = undefined;
								isolationBaseline = undefined;
								workerCwd = this.cwd;
							}
						}
					} catch (err) {
						const detail = err instanceof Error ? err.message : String(err);
						warnings.push(
							`Worker "${target.name}" worktree isolation unavailable (${detail}); falling back to shared workspace.`,
						);
					}
				}

				// Check ownership after the isolation decision, so a failed worktree
				// request that falls back to the shared checkout is still guarded.
				const effectiveWorkspace = isolationHandle ? "worktree" : "inherit";
				if (effectiveWorkspace === "inherit" && normalizedFiles.length > 0) {
					for (const overlap of this.tasks.findFileOverlaps(target.name, normalizedFiles, activeInheritFiles)) {
						warnings.push(
							`File ownership overlap on "${overlap.file}" between "${target.name}" and "${overlap.existingWorker}" (shared workspace). Consider workspace:"worktree".`,
						);
					}
					activeInheritFiles.set(target.name, normalizedFiles);
				}

				const renderedSystemPrompt = prompt.render(swarmWorkerPromptTemplate, {
					workerName: target.name,
				});
				const swarmTools = createSwarmWorkerTools(this, target.name);

				const handle = await this.#workerFactory({
					name: target.name,
					cwd: workerCwd,
					workspace: isolationHandle ? "worktree" : "inherit",
					model: resolvedModel,
					modelPattern: options.model,
					systemPrompt: renderedSystemPrompt,
					swarmTools,
					runtime: this,
				});

				const record: WorkerRecord = {
					name: target.name,
					role: "worker",
					state: "waiting",
					modelLabel: handle.getModelLabel?.() ?? modelLabel,
					workspace: isolationHandle ? "worktree" : "inherit",
					cwd: workerCwd,
					ownedFiles: [...normalizedFiles],
					currentActivity: "Starting assignment…",
					lastSeenSeq: batchStartSeq,
					lastActivityAt: this.#now(),
					tokens: 0,
					outputTail: [],
					handle,
					isolationHandle,
					isolationBaseline,
					unlandedChanges: false,
					pendingWake: false,
				};

				if (handle.subscribe) {
					record.unsubscribeSession = handle.subscribe(event => {
						this.#onWorkerSessionEvent(record, event);
					});
				}

				this.#members.set(target.name, record);
				added.push(target.name);
				pendingPosts.push({ name: target.name, fullBrief: target.fullBrief });
			}
			for (const post of pendingPosts) {
				// Post assignment on the board after all batch members are registered so @all posts are never missed.
				const posted = this.board.post(addedBy, `@${post.name} ${post.fullBrief}`);
				seqs.push(posted.seq);
			}
		} catch (err) {
			for (const name of added) {
				await this.killWorker(name, { force: true }).catch(() => {});
			}
			throw err;
		}

		this.#notifyChange();
		return { added, seqs, warnings };
	}

	/** Inspect uncommitted/committed delta in an isolated worktree worker before landing. */
	async diffWorker(name: string): Promise<SwarmWorktreeDiff> {
		const normalized = name.trim().toLowerCase();
		const record = this.#members.get(normalized);
		if (!record || record.role !== "worker") {
			throw new Error(`Unknown worker "${name}".`);
		}
		if (record.state === "killed") {
			throw new Error(`Worker "${normalized}" is killed.`);
		}
		if (record.workspace !== "worktree" || !record.isolationHandle || !record.isolationBaseline) {
			throw new Error(`Worker "${normalized}" does not have an isolated worktree with a captured baseline.`);
		}
		if (!this.#isolationProvider.diff) {
			throw new Error("Worktree diff is unavailable for the configured isolation provider.");
		}
		const diff = await this.#isolationProvider.diff(record.cwd, record.isolationBaseline);
		record.unlandedChanges = diff.hasChanges;
		this.#notifyChange();
		return diff;
	}

	/** Commit and cherry-pick an isolated worktree worker's changes back into the parent repository. */
	async landWorker(name: string): Promise<SwarmWorktreeLandResult> {
		const normalized = name.trim().toLowerCase();
		const record = this.#members.get(normalized);
		if (!record || record.role !== "worker") {
			throw new Error(`Unknown worker "${name}".`);
		}
		if (record.state === "killed") {
			throw new Error(`Worker "${normalized}" is killed.`);
		}
		if (record.state === "working" || record.turnPromise !== undefined) {
			throw new Error(`Worker "${normalized}" has a turn in flight; wait until it finishes before landing.`);
		}
		if (record.workspace !== "worktree" || !record.isolationHandle || !record.isolationBaseline) {
			throw new Error(`Worker "${normalized}" is not running in an isolated worktree.`);
		}
		if (!this.#isolationProvider.land) {
			throw new Error("Worktree landing is unavailable for the configured isolation provider.");
		}

		const result = await this.#isolationProvider.land({
			isolationDir: record.cwd,
			baseline: record.isolationBaseline,
			taskId: `${this.swarmId}-${normalized}`,
			description: `swarm(${this.swarmId}): land ${normalized}`,
		});

		if (result.landed) {
			record.unlandedChanges = false;
			if (this.#isolationProvider.captureBaseline) {
				try {
					record.isolationBaseline = await this.#isolationProvider.captureBaseline(record.cwd, this.cwd);
				} catch {
					// Keep previous baseline if re-capture fails.
				}
			}
			this.#pushOutputLine(record, result.summary);
			if (result.hasChanges) {
				this.board.post("coordinator", `Landed worktree from @${normalized}: ${result.summary}`);
			}
		} else {
			record.unlandedChanges = true;
			this.#pushOutputLine(record, result.summary);
		}
		this.#notifyChange();
		return result;
	}

	/**
	 * Revive a `stopped` or `stalled` worker (resets the wakeup window and
	 * optionally delivers a nudge). A stalled worker can still have a live turn,
	 * so the turn is aborted and awaited before a new prompt is scheduled; one
	 * session must never run two prompts concurrently.
	 */
	async reviveWorker(name: string, nudge?: string): Promise<{ name: string; state: SwarmMemberState }> {
		const normalized = name.trim().toLowerCase();
		const record = this.#members.get(normalized);
		if (!record || record.role !== "worker") {
			throw new Error(`Unknown worker "${name}".`);
		}
		if (record.state === "killed") {
			throw new Error(`Worker "${normalized}" is permanently killed and cannot be revived.`);
		}

		if (record.turnPromise) {
			const turn = record.turnPromise;
			try {
				await record.handle?.abort();
			} catch {
				// Best-effort abort; the wait below is what prevents concurrent prompts.
			}
			const settled = await Promise.race([
				turn.then(() => true).catch(() => true),
				Bun.sleep(2_000).then(() => false),
			]);
			if (!settled || record.turnPromise !== undefined) {
				// The old turn is still live. Let its finally-drain pick up the wake
				// instead of starting a second prompt on the same session.
				record.pendingWake = true;
				record.currentActivity = "Reviving after the current turn settles";
				this.#notifyChange();
				return { name: normalized, state: record.state };
			}
		}

		record.autoWakeCount = 0;
		record.autoWakeWindowStartedAt = undefined;
		record.lastActivityAt = this.#now();
		if (record.state === "stopped" || record.state === "stalled") {
			record.state = "waiting";
			record.currentActivity = "Revived — waiting on board";
			this.#pushOutputLine(record, "Worker revived");
		}
		if (nudge?.trim()) {
			this.board.post("coordinator", `@${normalized} ${nudge.trim()}`);
		} else if (record.state === "waiting") {
			const unread = this.board
				.read({ since: record.lastSeenSeq, limit: Math.max(50, this.board.head + 1) })
				.messages.some(msg => messageMentionsMember(msg, record.name));
			if (unread) {
				this.#scheduleWorkerTurn(record);
			}
		}
		this.#notifyChange();
		return { name: normalized, state: record.state };
	}

	/** Check all working workers for inactivity beyond `stallTimeoutMs` and flag stalled ones. */
	checkStalls(): string[] {
		if (this.#disposed || this.#stallTimeoutMs <= 0) return [];
		const now = this.#now();
		const newlyStalled: string[] = [];
		for (const record of this.#members.values()) {
			if (record.role !== "worker" || record.state !== "working") continue;
			if (now - record.lastActivityAt < this.#stallTimeoutMs) continue;
			record.state = "stalled";
			const elapsedSec = Math.round((now - record.lastActivityAt) / 1_000);
			record.currentActivity = `Stalled (${elapsedSec}s without activity)`;
			this.#pushOutputLine(record, `Stalled: no activity for ${elapsedSec}s`);
			newlyStalled.push(record.name);
			this.board.post(
				record.name,
				`@coordinator Worker "${record.name}" appears stalled (${elapsedSec}s without activity). Use swarm{action:"revive", name:"${record.name}"} or kill it.`,
			);
		}
		if (newlyStalled.length > 0) {
			this.#notifyChange();
		}
		return newlyStalled;
	}

	/** Switch a waiting worker's model in-place, preserving its conversation history. */
	async switchWorkerModel(name: string, modelPattern: string): Promise<{ name: string; model: string }> {
		const normalized = name.trim().toLowerCase();
		const record = this.#members.get(normalized);
		if (!record || record.role !== "worker") {
			throw new Error(`Unknown worker "${name}".`);
		}
		if (record.state === "killed") {
			throw new Error(`Worker "${normalized}" is killed and cannot switch models.`);
		}
		if (record.state === "working" || record.turnPromise !== undefined) {
			throw new Error(
				`Worker "${normalized}" has a turn in flight; wait until it is waiting before switching models.`,
			);
		}
		const resolved = this.#resolveRequestedModel(modelPattern);
		if (!resolved) {
			throw new Error(`Model "${modelPattern}" could not be resolved from configured models.`);
		}
		if (record.handle?.setModel) {
			await record.handle.setModel(resolved);
		}
		record.modelLabel = formatModelLabel(resolved);
		this.#pushOutputLine(record, `Switched model to ${record.modelLabel}`);
		this.#notifyChange();
		return { name: normalized, model: record.modelLabel };
	}

	/** Permanently kill a worker, aborting any active turn and cleaning up its session + worktree. */
	async killWorker(name: string, options?: SwarmKillWorkerOptions): Promise<boolean> {
		const normalized = name.trim().toLowerCase();
		const record = this.#members.get(normalized);
		if (!record || record.role !== "worker") {
			return false;
		}
		if (record.state === "killed") {
			return true;
		}

		// Guard against accidentally discarding unlanded worktree edits unless `force: true`.
		// A provider without a captured baseline can still have tracked mutations.
		if (!options?.force && record.workspace === "worktree" && record.isolationHandle) {
			let hasUnlanded = record.unlandedChanges;
			let filesSummary = "";
			if (this.#isolationProvider.diff && record.isolationBaseline) {
				try {
					const diff = await this.#isolationProvider.diff(record.cwd, record.isolationBaseline);
					hasUnlanded = diff.hasChanges;
					record.unlandedChanges = diff.hasChanges;
					if (diff.files.length > 0) {
						filesSummary = ` (${diff.files.slice(0, 5).join(", ")}${diff.files.length > 5 ? ", …" : ""})`;
					}
				} catch {
					// If diff fails, rely on tracked unlandedChanges flag.
				}
			}
			if (hasUnlanded) {
				throw new Error(
					`Worker "${normalized}" has unlanded worktree changes${filesSummary}. Run swarm{action:"land", name:"${normalized}"} first, or pass force:true to discard them.`,
				);
			}
		}

		record.state = "killed";
		record.pendingWake = false;
		record.unlandedChanges = false;
		record.currentActivity = "Killed";
		this.#pushOutputLine(record, "Worker killed");

		record.unsubscribeSession?.();
		record.unsubscribeSession = undefined;

		if (record.handle) {
			const handle = record.handle;
			record.finalUsage = this.#readWorkerUsage(record);
			record.handle = undefined;
			try {
				await handle.abort();
			} catch {
				// Best-effort abort during kill.
			}
			if (record.turnPromise) {
				await Promise.race([record.turnPromise.catch(() => undefined), Bun.sleep(2_000)]);
			}
			if (handle.getUsageStats) {
				try {
					record.finalUsage = handle.getUsageStats();
				} catch {
					// Keep pre-abort snapshot if session stats are unavailable.
				}
			}
			try {
				await handle.dispose();
			} catch (err) {
				logger.debug("swarm worker session dispose failed", {
					worker: normalized,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}

		if (record.isolationHandle) {
			const iso = record.isolationHandle;
			record.isolationHandle = undefined;
			record.isolationBaseline = undefined;
			try {
				await this.#isolationProvider.cleanup(iso);
			} catch (err) {
				logger.warn("swarm worker worktree cleanup failed", {
					worker: normalized,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}

		this.#notifyChange();
		return true;
	}

	/**
	 * Stop all active workers without destroying the board log (used by Ctrl+X
	 * on the board). Unlanded worktree edits are protected by default: such a
	 * worker is skipped with a board warning unless `force: true`.
	 */
	async stopAllWorkers(options: { force?: boolean } = {}): Promise<void> {
		const workers = [...this.#members.values()].filter(m => m.role === "worker" && m.state !== "killed");
		await Promise.allSettled(
			workers.map(async worker => {
				try {
					await this.killWorker(worker.name, { force: options.force === true });
				} catch (err) {
					const detail = err instanceof Error ? err.message : String(err);
					this.board.post("coordinator", `@coordinator Worker "${worker.name}" was not stopped: ${detail}`);
					this.#pushOutputLine(worker, `Stop skipped: ${detail}`);
					this.#notifyChange();
				}
			}),
		);
	}

	/** Compact live swarm summary for the Mars status line segment. */
	statusSummary(): SwarmStatusSummary {
		const workers = [...this.#members.values()].filter(m => m.role === "worker" && m.state !== "killed");
		const activeWorkers = workers.filter(m => m.state === "working").length;
		const stalledWorkers = workers.filter(m => m.state === "stalled").length;
		const counts = this.tasks.counts();
		return {
			title: this.#title,
			activeWorkers,
			totalWorkers: workers.length,
			stalledWorkers,
			doneTasks: counts.done,
			totalTasks: counts.total,
		};
	}

	/** Aggregate token, cost, turn, and tool-call usage across all swarm workers (live + killed). */
	getSwarmUsageSummary(): SwarmUsageSummary {
		const workers: SwarmWorkerUsageEntry[] = [];
		let activeWorkers = 0;
		let totalInputTokens = 0;
		let totalOutputTokens = 0;
		let totalCacheReadTokens = 0;
		let totalCacheWriteTokens = 0;
		let totalTokens = 0;
		let totalCost = 0;
		let totalTurns = 0;
		let totalToolCalls = 0;

		for (const member of this.#members.values()) {
			if (member.role !== "worker") continue;
			if (member.state === "working") {
				activeWorkers += 1;
			}
			const stats = this.#readWorkerUsage(member);
			totalInputTokens += stats.inputTokens;
			totalOutputTokens += stats.outputTokens;
			totalCacheReadTokens += stats.cacheReadTokens;
			totalCacheWriteTokens += stats.cacheWriteTokens;
			totalTokens += stats.totalTokens;
			totalCost += stats.cost;
			totalTurns += stats.turns;
			totalToolCalls += stats.toolCalls;
			workers.push({
				name: member.name,
				state: member.state,
				model: member.modelLabel,
				...stats,
			});
		}

		return {
			title: this.#title,
			workerCount: workers.length,
			activeWorkers,
			totalInputTokens,
			totalOutputTokens,
			totalCacheReadTokens,
			totalCacheWriteTokens,
			totalTokens,
			totalCost,
			totalTurns,
			totalToolCalls,
			workers,
		};
	}

	#readWorkerUsage(record: WorkerRecord): SwarmWorkerUsageStats {
		if (record.handle?.getUsageStats) {
			try {
				return record.handle.getUsageStats();
			} catch {
				// Fall back to snapshotted or event-tracked tokens.
			}
		}
		if (record.finalUsage) {
			return record.finalUsage;
		}
		return {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: record.tokens,
			cost: 0,
			turns: 0,
			toolCalls: 0,
		};
	}

	/** Build a structured Markdown summary including live worktree diff stats and alerts. */
	async buildMarkdownSummary(): Promise<{
		markdown: string;
		summary: SwarmStatusSummary;
		worktreeStats: SwarmSummaryWorktreeStat[];
		alerts: readonly string[];
	}> {
		const worktreeStats: SwarmSummaryWorktreeStat[] = [];
		for (const member of this.#members.values()) {
			if (member.role !== "worker" || member.state === "killed" || member.workspace !== "worktree") continue;
			if (!member.isolationHandle || !member.isolationBaseline || !this.#isolationProvider.diff) continue;
			try {
				const diff = await this.#isolationProvider.diff(member.cwd, member.isolationBaseline);
				member.unlandedChanges = diff.hasChanges;
				worktreeStats.push({
					name: member.name,
					hasChanges: diff.hasChanges,
					files: diff.files,
					insertions: diff.insertions,
					deletions: diff.deletions,
				});
			} catch (err) {
				worktreeStats.push({
					name: member.name,
					hasChanges: member.unlandedChanges,
					files: [],
					insertions: 0,
					deletions: 0,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}

		const snap = this.snapshot();
		const built = buildSwarmMarkdownSummary(snap, {
			worktreeStats,
			taskCounts: this.tasks.counts(),
			readyTaskIds: this.tasks.readyTaskIds(),
		});
		return {
			markdown: built.markdown,
			summary: this.statusSummary(),
			worktreeStats,
			alerts: built.alerts,
		};
	}

	/** Return a read-only snapshot matching `@marsai-org/tui/apps/swarm-board`'s `SwarmBoardSnapshot`. */
	snapshot(): SwarmBoardSnapshot {
		const members: SwarmBoardMemberSnapshot[] = [...this.#members.values()].map(member => ({
			name: member.name,
			role: member.role,
			state: member.state,
			model: member.modelLabel,
			workspace: member.workspace,
			...(member.unlandedChanges ? { unlandedChanges: true } : {}),
			...(member.currentActivity !== undefined ? { currentActivity: member.currentActivity } : {}),
			...(member.lastPostSeq !== undefined ? { lastPostSeq: member.lastPostSeq } : {}),
			outputTail: [...member.outputTail],
			...(member.tokens > 0 ? { tokens: member.tokens } : {}),
		}));
		const messages: SwarmBoardMessageSnapshot[] = this.board.getAllMessages().map(msg => ({
			seq: msg.seq,
			agent: msg.agent,
			text: msg.text,
			time: msg.time,
			mentions: [...msg.mentions],
		}));
		const taskList: SwarmBoardTaskSnapshot[] = this.tasks.list().map(task => ({
			id: task.id,
			title: task.title,
			...(task.owner ? { owner: task.owner } : {}),
			status: task.status,
			...(task.dependsOn.length > 0 ? { dependsOn: [...task.dependsOn] } : {}),
		}));
		return {
			swarmId: this.swarmId,
			title: this.#title,
			members,
			messages,
			...(taskList.length > 0 ? { tasks: taskList } : {}),
		};
	}

	/** Concise multi-line summary for `/swarm status`. */
	formatStatusText(): string {
		const snap = this.snapshot();
		const workers = snap.members.filter(m => m.role === "worker");
		const working = workers.filter(m => m.state === "working").length;
		const stalled = workers.filter(m => m.state === "stalled").length;
		const waiting = workers.filter(m => m.state === "waiting").length;
		const taskCounts = this.tasks.counts();
		const taskBit = taskCounts.total > 0 ? ` · ${taskCounts.done}/${taskCounts.total} tasks` : "";
		const stalledBit = stalled > 0 ? `, ${stalled} stalled` : "";
		const lines: string[] = [
			`Swarm "${snap.title}" (${snap.swarmId}) — ${workers.length} worker(s) (${working} working${stalledBit}, ${waiting} waiting)${taskBit} · board #${this.board.head}`,
		];
		for (const member of snap.members) {
			const lastPost = member.lastPostSeq !== undefined ? ` last=#${member.lastPostSeq}` : "";
			const ws = member.workspace === "worktree" ? (member.unlandedChanges ? " [worktree*]" : " [worktree]") : "";
			const activity = member.currentActivity ? ` — ${member.currentActivity}` : "";
			lines.push(`  [${member.state}] ${member.name} (${member.model})${ws}${lastPost}${activity}`);
		}
		lines.push(`  ${SWARM_OPEN_BOARD_HINT}`);
		return lines.join("\n");
	}

	/** Wait for board JSONL and meta.json writes to flush to disk. */
	async flush(): Promise<void> {
		await Promise.all([this.board.flush(), this.#metaWriteChain]);
	}

	/** Abort & dispose all workers, waiters, timers, and active registry binding. */
	async dispose(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		if (this.#stallTimer !== undefined) {
			clearInterval(this.#stallTimer);
			this.#stallTimer = undefined;
		}
		this.#unsubscribeBoard();
		this.board.dispose();
		await this.stopAllWorkers({ force: true });
		this.#scheduleMetaPersist();
		await this.flush();
		this.#changeListeners.clear();
		if (activeSwarmSession === this) {
			activeSwarmSession = undefined;
		}
	}

	#notifyChange(): void {
		this.#scheduleMetaPersist();
		for (const listener of Array.from(this.#changeListeners)) {
			try {
				listener();
			} catch {
				// Listener errors must never disrupt swarm orchestration.
			}
		}
	}

	#scheduleMetaPersist(): void {
		if (!this.#persistBoard) return;
		const meta: SwarmLiveMeta = {
			version: 1,
			swarmId: this.swarmId,
			title: this.#title,
			cwd: this.cwd,
			status: this.#disposed ? "disposed" : "active",
			createdAt: this.#createdAt,
			updatedAt: this.#now(),
			boardHead: this.board.head,
			members: [...this.#members.values()].map(member => ({
				name: member.name,
				role: member.role,
				state: member.state,
				model: member.modelLabel,
				workspace: member.workspace,
				...(member.tokens > 0 ? { tokens: member.tokens } : {}),
				...(member.lastPostSeq !== undefined ? { lastPostSeq: member.lastPostSeq } : {}),
				...(member.unlandedChanges ? { unlandedChanges: true } : {}),
			})),
			tasks: this.tasks.list().map(task => ({
				id: task.id,
				title: task.title,
				...(task.owner ? { owner: task.owner } : {}),
				status: task.status,
				dependsOn: [...task.dependsOn],
				files: [...task.files],
				...(task.summary ? { summary: task.summary } : {}),
			})),
		};
		this.#metaWriteChain = this.#metaWriteChain
			.then(() => saveSwarmLiveMeta(meta, this.#boardBaseDir))
			.catch(() => {
				// Persistence errors must never crash an active swarm.
			});
	}

	#resolveRequestedModel(pattern?: string): Model | undefined {
		const trimmed = pattern?.trim();
		if (!trimmed) return this.#coordinatorModel;
		const resolved = resolveCliModel({
			cliModel: trimmed,
			modelRegistry: this.#modelRegistry,
		});
		return resolved.model;
	}

	#pushOutputLine(record: WorkerRecord, line: string): void {
		const sanitized = sanitizeTailLine(line);
		if (!sanitized) return;
		record.outputTail.push(sanitized);
		if (record.outputTail.length > OUTPUT_TAIL_CAP) {
			record.outputTail.splice(0, record.outputTail.length - OUTPUT_TAIL_CAP);
		}
	}

	#onWorkerSessionEvent(record: WorkerRecord, event: AgentSessionEvent): void {
		if (record.state === "killed") return;
		record.lastActivityAt = this.#now();
		if (record.state === "stalled") {
			record.state = "working";
		}
		const update = extractActivityFromEvent(event);
		if (update.activity !== undefined) {
			record.currentActivity = update.activity;
		}
		if (update.outputLine !== undefined) {
			this.#pushOutputLine(record, update.outputLine);
		}
		if (update.tokens !== undefined && update.tokens > 0) {
			record.tokens += update.tokens;
		}
		if (update.mutatedFile && record.workspace === "worktree") {
			record.unlandedChanges = true;
		}
		this.#notifyChange();
	}

	/** Advance a worker's seen sequence after an in-turn `read_board` / `swarm_wait` call. */
	markMemberSeenSeq(memberName: string, seq: number): void {
		const record = this.#members.get(memberName.trim().toLowerCase());
		if (record && record.role === "worker" && seq > record.lastSeenSeq) {
			record.lastSeenSeq = seq;
		}
	}

	#onBoardPost(message: SwarmBoardMessage): void {
		const sender = this.#members.get(message.agent.toLowerCase());
		if (sender) {
			sender.lastPostSeq = message.seq;
			sender.lastActivityAt = this.#now();
		}
		if (this.#disposed) return;

		for (const member of this.#members.values()) {
			if (member.role !== "worker") continue;
			if (member.state === "killed" || member.state === "stopped") continue;
			if (!messageMentionsMember(message, member.name)) continue;

			if (member.turnPromise !== undefined && (member.state === "working" || member.state === "stalled")) {
				// Worker is mid-turn; mark pendingWake so it drains new posts immediately upon settling.
				member.pendingWake = true;
				continue;
			}
			this.#scheduleWorkerTurn(member);
		}
		this.#notifyChange();
	}

	#scheduleWorkerTurn(record: WorkerRecord): void {
		if (this.#disposed || record.state === "killed" || record.state === "stopped" || !record.handle) return;
		if (record.turnPromise !== undefined) {
			// One session, one prompt: drain when the active turn settles.
			record.pendingWake = true;
			return;
		}
		const unread = this.board.read({ since: record.lastSeenSeq, limit: Math.max(50, this.board.head + 1) }).messages;
		if (unread.length === 0) return;

		const nowMs = this.#now();
		let wakeCount = record.autoWakeCount ?? 0;
		if (record.autoWakeWindowStartedAt === undefined || nowMs - record.autoWakeWindowStartedAt >= WAKE_WINDOW_MS) {
			wakeCount = 0;
			record.autoWakeWindowStartedAt = nowMs;
		}
		wakeCount += 1;
		if (wakeCount > WAKE_LIMIT) {
			record.state = "stopped";
			record.pendingWake = false;
			record.autoWakeCount = wakeCount;
			record.currentActivity = "Stopped (wakeup limit)";
			this.#pushOutputLine(
				record,
				`Stopped: exceeded ${WAKE_LIMIT} board wakeups within ${Math.round(WAKE_WINDOW_MS / 1_000)}s`,
			);
			this.board.post(
				record.name,
				`@coordinator Worker stopped automatically after ${WAKE_LIMIT} wakeups in ${Math.round(WAKE_WINDOW_MS / 1_000)}s to prevent a mention loop.`,
			);
			this.#notifyChange();
			return;
		}
		record.autoWakeCount = wakeCount;

		const nextSeenSeq = unread[unread.length - 1]?.seq ?? record.lastSeenSeq;
		record.lastSeenSeq = nextSeenSeq;
		record.lastActivityAt = this.#now();
		record.state = "working";
		record.pendingWake = false;
		record.currentActivity = `Processing board #${unread[0]?.seq ?? nextSeenSeq}…`;

		const turnPrompt = prompt.render(swarmTurnPromptTemplate, {
			nextSeenSeq,
			messagesBlock: formatBoardMessagesForPrompt(unread),
			workerName: record.name,
		});

		const handle = record.handle;
		const run = (async () => {
			try {
				await handle.prompt(turnPrompt);
			} catch (err) {
				if (record.state !== "killed" && !this.#disposed) {
					const detail = err instanceof Error ? err.message : String(err);
					this.#pushOutputLine(record, `Error: ${detail}`);
					this.board.post(record.name, `@coordinator Error during turn: ${detail}`);
				}
			} finally {
				// The turn is no longer in flight; a revive may now schedule the next one.
				record.turnPromise = undefined;
				if (record.state !== "killed") {
					record.state = "waiting";
					record.lastActivityAt = this.#now();
					record.currentActivity = "Waiting on board";
					this.#notifyChange();
					// If new messages mentioning this worker landed mid-turn, wake immediately.
					if (record.pendingWake && !this.#disposed) {
						record.pendingWake = false;
						const missed = this.board
							.read({ since: record.lastSeenSeq, limit: Math.max(50, this.board.head + 1) })
							.messages.some(msg => messageMentionsMember(msg, record.name));
						if (missed) {
							this.#scheduleWorkerTurn(record);
						}
					}
				}
			}
		})();

		record.turnPromise = run;
		this.#notifyChange();
		void run;
	}

	async #createRealWorkerSession(params: SwarmWorkerSpawnParams): Promise<SwarmWorkerHandle> {
		const sessionManager = SessionManager.inMemory(params.cwd);
		const created = await createAgentSession({
			cwd: params.cwd,
			authStorage: this.#authStorage,
			modelRegistry: this.#modelRegistry,
			settings: this.#settings,
			sessionManager,
			model: params.model,
			...(params.modelPattern ? { modelPattern: params.modelPattern } : {}),
			appendSystemPrompt: params.systemPrompt,
			hasUI: false,
			cacheWarming: "off",
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		const session: AgentSession = created.session;
		const baseTools = session.getEnabledToolNames().filter(name => name !== "orchestrate" && name !== "swarm");
		await session.activateSwarmTools(params.swarmTools, baseTools);

		return {
			prompt: async text => {
				await session.prompt(text);
			},
			abort: () => session.abort(),
			dispose: () => session.dispose(),
			setModel: async model => {
				await session.setModel(model);
			},
			subscribe: listener => session.subscribe(listener),
			getModelLabel: () => formatModelLabel(session.model, params.modelPattern),
			getEnabledToolNames: () => session.getEnabledToolNames(),
			getUsageStats: () => {
				const stats = session.getSessionStats();
				return {
					inputTokens: stats.tokens.input,
					outputTokens: stats.tokens.output,
					cacheReadTokens: stats.tokens.cacheRead,
					cacheWriteTokens: stats.tokens.cacheWrite,
					totalTokens: stats.tokens.total,
					cost: stats.cost,
					turns: stats.assistantMessages,
					toolCalls: stats.toolCalls,
				};
			},
		};
	}
}

let activeSwarmSession: SwarmSessionRuntime | undefined;

export function getActiveSwarmSession(): SwarmSessionRuntime | undefined {
	if (activeSwarmSession?.isDisposed) {
		activeSwarmSession = undefined;
	}
	return activeSwarmSession;
}

export function setActiveSwarmSession(runtime: SwarmSessionRuntime | undefined): void {
	activeSwarmSession = runtime;
}

export function clearActiveSwarmSession(): void {
	activeSwarmSession = undefined;
}
