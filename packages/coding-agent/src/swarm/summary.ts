/**
 * Structured Markdown status report builder for Mars live Swarm sessions.
 *
 * Pure and UI-free so it can be used by `swarm{action:"summary"}` and tested
 * directly without booting an `AgentSession`.
 */

import type { SwarmBoardSnapshot } from "@marsai-org/tui/apps/swarm-board";
import type { SwarmTaskCounts } from "./tasks";

export interface SwarmSummaryWorktreeStat {
	readonly name: string;
	readonly hasChanges: boolean;
	readonly files: readonly string[];
	readonly insertions: number;
	readonly deletions: number;
	readonly error?: string;
}

export interface SwarmMarkdownSummaryOptions {
	readonly worktreeStats?: readonly SwarmSummaryWorktreeStat[];
	readonly taskCounts?: SwarmTaskCounts;
	readonly readyTaskIds?: readonly string[];
}

export interface SwarmMarkdownSummaryResult {
	readonly markdown: string;
	readonly alerts: readonly string[];
}

function taskCheckbox(status: string): string {
	switch (status) {
		case "done":
			return "[x]";
		case "in_progress":
		case "review":
			return "[~]";
		case "failed":
			return "[!]";
		default:
			return "[ ]";
	}
}

/** Build a concise, structured Markdown report of workers, task DAG, alerts, and worktree diffs. */
export function buildSwarmMarkdownSummary(
	snapshot: SwarmBoardSnapshot,
	options: SwarmMarkdownSummaryOptions = {},
): SwarmMarkdownSummaryResult {
	const workers = snapshot.members.filter(m => m.role === "worker");
	const working = workers.filter(m => m.state === "working").length;
	const waiting = workers.filter(m => m.state === "waiting").length;
	const stalled = workers.filter(m => m.state === "stalled");
	const killed = workers.filter(m => m.state === "killed").length;

	const statsByWorker = new Map<string, SwarmSummaryWorktreeStat>();
	for (const stat of options.worktreeStats ?? []) {
		statsByWorker.set(stat.name.toLowerCase(), stat);
	}

	const unlandedWorkers = workers.filter(worker => {
		if (worker.state === "killed" || worker.workspace !== "worktree") return false;
		const stat = statsByWorker.get(worker.name.toLowerCase());
		return stat ? stat.hasChanges : Boolean(worker.unlandedChanges);
	});

	const alerts: string[] = [];
	for (const member of stalled) {
		const activity = member.currentActivity ? ` (${member.currentActivity})` : "";
		alerts.push(`Stalled worker \`${member.name}\`${activity} — revive or kill.`);
	}
	for (const member of unlandedWorkers) {
		const stat = statsByWorker.get(member.name.toLowerCase());
		const diffNote = stat ? ` (+${stat.insertions}/-${stat.deletions}, ${stat.files.length} file(s))` : "";
		alerts.push(`Unlanded worktree \`${member.name}\`${diffNote} — run \`land\` before \`kill\`.`);
	}

	const tasks = snapshot.tasks ?? [];
	const doneTasks = options.taskCounts?.done ?? tasks.filter(t => t.status === "done").length;
	const totalTasks = options.taskCounts?.total ?? tasks.length;
	const readyIds = options.readyTaskIds ?? [];

	const lines: string[] = [
		`## Swarm Summary: ${snapshot.title} (\`${snapshot.swarmId}\`)`,
		"",
		`- **Workers**: ${workers.length} total (${working} working, ${waiting} waiting${stalled.length > 0 ? `, ${stalled.length} stalled` : ""}${killed > 0 ? `, ${killed} killed` : ""})`,
		`- **Board**: #${snapshot.messages.length} post(s)`,
	];
	if (totalTasks > 0) {
		const readyNote = readyIds.length > 0 ? ` · ready: ${readyIds.join(", ")}` : "";
		lines.push(`- **Tasks**: ${doneTasks}/${totalTasks} done${readyNote}`);
	}

	if (alerts.length > 0) {
		lines.push("", "### Alerts");
		for (const alert of alerts) {
			lines.push(`- ⚠ ${alert}`);
		}
	}

	lines.push("", "### Roster");
	if (workers.length === 0) {
		lines.push("- _No workers spawned yet._");
	} else {
		for (const member of workers) {
			const stat = statsByWorker.get(member.name.toLowerCase());
			let wsLabel: string = member.workspace;
			if (member.workspace === "worktree") {
				if (stat?.error) {
					wsLabel = `worktree (diff error: ${stat.error})`;
				} else if (stat?.hasChanges) {
					wsLabel = `worktree (+${stat.insertions}/-${stat.deletions}, ${stat.files.length} file(s), unlanded)`;
				} else if (member.unlandedChanges) {
					wsLabel = "worktree (unlanded)";
				} else {
					wsLabel = "worktree (clean)";
				}
			}
			const tok = member.tokens ? ` · ${member.tokens} tok` : "";
			const activity = member.currentActivity ? ` — ${member.currentActivity}` : "";
			lines.push(`- \`${member.name}\` [${member.state}] · ${member.model} · ${wsLabel}${tok}${activity}`);
		}
	}

	if (tasks.length > 0) {
		lines.push("", "### Tasks");
		for (const task of tasks) {
			const owner = task.owner ? ` (@${task.owner})` : "";
			const deps = task.dependsOn && task.dependsOn.length > 0 ? ` [deps: ${task.dependsOn.join(", ")}]` : "";
			lines.push(`- ${taskCheckbox(task.status)} \`${task.id}\` ${task.title}${owner}${deps}`);
		}
	}

	return { markdown: lines.join("\n"), alerts };
}
