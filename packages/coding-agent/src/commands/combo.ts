/**
 * CLI interface for Mars Model Combos
 * (`mars combo [list|show|validate|use|export|import]`).
 */

import { Args, Command, Flags } from "@marsai-org/utils/cli";
import { comboHelp as commandHelp } from "../cli/command-help";
import {
	exportComboDocument,
	formatComboDetails,
	formatComboDryRun,
	formatComboSummaryTag,
	getCombo,
	getComboInScope,
	importCombos,
	listCombos,
	type ComboWriteScope,
	validateComboFiles,
} from "../combos";

function resolveScope(value: string | undefined): ComboWriteScope | undefined {
	if (value === undefined) return undefined;
	const scope = value.toLowerCase();
	return scope === "global" || scope === "project" ? scope : undefined;
}

export default class Combo extends Command {
	static description = commandHelp.description;
	static examples = [
		"mars combo list",
		"mars combo list --json",
		"mars combo show coding",
		"mars combo validate",
		"mars combo use coding --dry-run",
		"mars combo export coding > coding.json",
		"mars combo import coding.json --scope project",
	];
	static args = {
		action: Args.string({
			description: "Action: list (default), show, validate, use, export, or import",
			required: false,
		}),
		name: Args.string({
			description: "Model combo name (show/use/export), or JSON file (import; `-` reads stdin)",
			required: false,
		}),
	};
	static flags = {
		json: Flags.boolean({ description: "Output JSON" }),
		"dry-run": Flags.boolean({ char: "n", description: "Preview model combo without applying" }),
		"agent-dir": Flags.string({ description: "Override agent directory" }),
		scope: Flags.string({ description: "Storage scope for export/import: global or project" }),
		out: Flags.string({ description: "Write the exported document to a file instead of stdout" }),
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

		if (action === "export") {
			if (!args.name) {
				process.stderr.write("error: missing combo name. Usage: mars combo export <name> [--out <file>]\n");
				process.exitCode = 1;
				return;
			}
			const scope = resolveScope(flags.scope);
			if (flags.scope !== undefined && scope === undefined) {
				process.stderr.write('error: --scope must be "global" or "project".\n');
				process.exitCode = 1;
				return;
			}
			const combo = scope ? await getComboInScope(ctx, args.name, scope) : (await getCombo(ctx, args.name))?.combo;
			if (!combo) {
				process.stderr.write(`error: model combo "${args.name}" not found.\n`);
				process.exitCode = 1;
				return;
			}
			const document = exportComboDocument(combo);
			const text = `${JSON.stringify(document, null, 2)}\n`;
			if (flags.out) {
				await Bun.write(flags.out, text);
				process.stdout.write(`Wrote model combo "${combo.name}" to ${flags.out}\n`);
			} else {
				process.stdout.write(text);
			}
			return;
		}

		if (action === "import") {
			if (!args.name) {
				process.stderr.write(
					"error: missing import file. Usage: mars combo import <file|-> [--scope global|project]\n",
				);
				process.exitCode = 1;
				return;
			}
			const scope = resolveScope(flags.scope);
			if (flags.scope !== undefined && scope === undefined) {
				process.stderr.write('error: --scope must be "global" or "project".\n');
				process.exitCode = 1;
				return;
			}
			let text: string;
			try {
				text = args.name === "-" ? await Bun.stdin.text() : await Bun.file(args.name).text();
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				process.stderr.write(`error: cannot read ${args.name}: ${detail}\n`);
				process.exitCode = 1;
				return;
			}
			let payload: unknown;
			try {
				payload = JSON.parse(text);
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				process.stderr.write(`error: ${args.name} is not valid JSON: ${detail}\n`);
				process.exitCode = 1;
				return;
			}
			const result = await importCombos(ctx, payload, scope ?? "global");
			if (result.errors.length > 0) {
				if (flags.json) {
					process.stdout.write(
						`${JSON.stringify({ ok: false, errors: result.errors, path: result.path }, null, 2)}\n`,
					);
				} else {
					process.stderr.write(`error: import rejected; nothing was written:\n`);
					for (const err of result.errors) process.stderr.write(`    - ${err}\n`);
				}
				process.exitCode = 1;
				return;
			}
			if (flags.json) {
				process.stdout.write(
					`${JSON.stringify({ ok: true, path: result.path, combos: result.saved.map(combo => combo.name) }, null, 2)}\n`,
				);
				return;
			}
			const names = result.saved.map(combo => combo.name).join(", ");
			process.stdout.write(`Imported ${result.saved.length} model combo(s) into ${result.path}: ${names}\n`);
			return;
		}

		process.stderr.write(
			`error: unknown action "${action}". Expected list, show, validate, use, export, or import.\n`,
		);
		process.exitCode = 1;
	}
}
