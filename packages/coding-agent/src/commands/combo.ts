/**
 * CLI interface for Mars Model Combos (`mars combo [list|show|validate|use]`).
 */

import { Args, Command, Flags } from "@marsai-org/utils/cli";
import { comboHelp as commandHelp } from "../cli/command-help";
import {
	formatComboDetails,
	formatComboDryRun,
	formatComboSummaryTag,
	getCombo,
	listCombos,
	validateComboFiles,
} from "../combos";

export default class Combo extends Command {
	static description = commandHelp.description;
	static examples = [
		"mars combo list",
		"mars combo list --json",
		"mars combo show coding",
		"mars combo validate",
		"mars combo use coding --dry-run",
	];
	static args = {
		action: Args.string({
			description: "Action: list (default), show, validate, or use",
			required: false,
		}),
		name: Args.string({
			description: "Model combo name (for show/use)",
			required: false,
		}),
	};
	static flags = {
		json: Flags.boolean({ description: "Output JSON" }),
		"dry-run": Flags.boolean({ char: "n", description: "Preview model combo without applying" }),
		"agent-dir": Flags.string({ description: "Override agent directory" }),
	};

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Combo);
		const action = (args.action ?? "list").toLowerCase();
		const ctx = { cwd: process.cwd(), agentDir: flags["agent-dir"] };

		if (action === "list" || action === "ls") {
			const combos = await listCombos(ctx);
			if (flags.json) {
				process.stdout.write(`${JSON.stringify(combos, null, 2)}\n`);
				return;
			}
			if (combos.length === 0) {
				process.stdout.write(
					"No model combos saved yet. Run `/combo save <name>` or `/combo create <name> <primary> [fallback...]`.\n",
				);
				return;
			}
			for (const { combo, source } of combos) {
				const summary = formatComboSummaryTag(combo);
				const summaryText = summary ? ` (${summary})` : "";
				process.stdout.write(`${combo.name}  [${source}]${summaryText} — ${combo.description}\n`);
			}
			return;
		}

		if (action === "show" || action === "inspect") {
			if (!args.name) {
				process.stderr.write("error: missing combo name. Usage: mars combo show <name>\n");
				process.exitCode = 1;
				return;
			}
			const resolved = await getCombo(ctx, args.name);
			if (!resolved) {
				process.stderr.write(`error: model combo "${args.name}" not found.\n`);
				process.exitCode = 1;
				return;
			}
			if (flags.json) {
				process.stdout.write(`${JSON.stringify(resolved, null, 2)}\n`);
			} else {
				process.stdout.write(`${formatComboDetails(resolved)}\n`);
			}
			return;
		}

		if (action === "validate") {
			const reports = await validateComboFiles(ctx);
			const allValid = reports.every(r => r.valid);
			if (flags.json) {
				process.stdout.write(`${JSON.stringify({ ok: allValid, files: reports }, null, 2)}\n`);
			} else {
				for (const report of reports) {
					const icon = report.valid ? "✓" : "✗";
					const state = report.exists ? `${report.count} combo(s)` : "not present";
					process.stdout.write(`${icon} [${report.scope}] ${report.filePath} (${state})\n`);
					for (const err of report.errors) {
						process.stdout.write(`    - ${err}\n`);
					}
				}
			}
			if (!allValid) process.exitCode = 1;
			return;
		}

		if (action === "use" || action === "run") {
			if (!args.name) {
				process.stderr.write("error: missing combo name. Usage: mars combo use <name> [--dry-run]\n");
				process.exitCode = 1;
				return;
			}
			const resolved = await getCombo(ctx, args.name);
			if (!resolved) {
				process.stderr.write(`error: model combo "${args.name}" not found.\n`);
				process.exitCode = 1;
				return;
			}
			const preview = formatComboDryRun(resolved);
			if (flags.json) {
				process.stdout.write(
					`${JSON.stringify({ dryRun: Boolean(flags["dry-run"]), combo: resolved, preview }, null, 2)}\n`,
				);
				return;
			}
			process.stdout.write(`${preview}\n`);
			if (!flags["dry-run"]) {
				process.stdout.write(
					`\nTip: run \`/combo use ${resolved.combo.name}\` inside interactive \`mars\` to activate live.\n`,
				);
			}
			return;
		}

		process.stderr.write(`error: unknown action "${action}". Expected list, show, validate, or use.\n`);
		process.exitCode = 1;
	}
}
