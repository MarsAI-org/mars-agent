/**
 * CLI interface for Mars Model Combos
 * (`mars combo [list|show|validate|use|create|delete|export|import]`).
 */

import { Args, Command, Flags } from "@marsai-org/utils/cli";
import { comboHelp as commandHelp } from "../cli/command-help";
import {
	buildModelComboFromSelectors,
	deleteCombo,
	formatComboDetails,
	formatComboDryRun,
	formatComboSummaryTag,
	getCombo,
	getComboInScope,
	importCombos,
	listCombos,
	listCombosInScope,
	type ComboWriteScope,
	type ModelCombo,
	saveCombo,
	validateComboImport,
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
		"mars combo export --all --out combos.json",
		"mars combo import coding.json --scope project",
		"mars combo import combos.json --dry-run",
		"mars combo create coding anthropic/claude-opus-4-6 openai/gpt-5.2",
		"mars combo delete coding --scope project",
	];
	static args = {
		action: Args.string({
			description: "Action: list (default), show, validate, use, create, delete, export, or import",
			required: false,
		}),
		name: Args.string({
			description: "Model combo name (show/use/create/delete/export), or JSON file (import; `-` reads stdin)",
			required: false,
		}),
		models: Args.string({
			description: "Model selectors for create: primary, then fallbacks",
			multiple: true,
			required: false,
		}),
	};
	static flags = {
		json: Flags.boolean({ description: "Output JSON" }),
		"dry-run": Flags.boolean({ char: "n", description: "Preview a combo, or validate an import without writing" }),
		"agent-dir": Flags.string({ description: "Override agent directory" }),
		scope: Flags.string({
			description: "Storage scope for create/delete/export/import",
			options: ["global", "project"],
		}),
		description: Flags.string({ description: "Combo description (create; default derives from the selectors)" }),
		out: Flags.string({ description: "Write the exported document to a file instead of stdout" }),
		all: Flags.boolean({ description: "Export every saved combo (export only)" }),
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
			const scope = resolveScope(flags.scope);
			if (flags.scope !== undefined && scope === undefined) {
				process.stderr.write('error: --scope must be "global" or "project".\n');
				process.exitCode = 1;
				return;
			}
			let combos: readonly ModelCombo[];
			if (flags.all) {
				combos = scope ? await listCombosInScope(ctx, scope) : (await listCombos(ctx)).map(entry => entry.combo);
			} else {
				if (!args.name) {
					process.stderr.write(
						"error: missing combo name. Usage: mars combo export <name> [--out <file>], or --all\n",
					);
					process.exitCode = 1;
					return;
				}
				const combo = scope
					? await getComboInScope(ctx, args.name, scope)
					: (await getCombo(ctx, args.name))?.combo;
				if (!combo) {
					process.stderr.write(`error: model combo "${args.name}" not found.\n`);
					process.exitCode = 1;
					return;
				}
				combos = [combo];
			}
			if (combos.length === 0) {
				process.stderr.write("error: no model combos saved to export.\n");
				process.exitCode = 1;
				return;
			}
			const document = { version: 1 as const, combos: [...combos] };
			const text = `${JSON.stringify(document, null, 2)}\n`;
			if (flags.out) {
				await Bun.write(flags.out, text);
				const names = combos.map(combo => combo.name).join(", ");
				process.stdout.write(`Wrote ${combos.length} model combo(s) to ${flags.out}: ${names}\n`);
			} else {
				process.stdout.write(text);
			}
			return;
		}

		if (action === "import") {
			if (!args.name) {
				process.stderr.write(
					"error: missing import file. Usage: mars combo import <file|-> [--scope global|project] [--dry-run]\n",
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
			const targetScope = scope ?? "global";
			if (flags["dry-run"]) {
				const validated = validateComboImport(payload);
				if (!validated.valid) {
					if (flags.json) {
						process.stdout.write(`${JSON.stringify({ ok: false, errors: validated.errors }, null, 2)}\n`);
					} else {
						process.stderr.write("error: import rejected; nothing would be written:\n");
						for (const err of validated.errors) process.stderr.write(`    - ${err}\n`);
					}
					process.exitCode = 1;
					return;
				}
				const names = validated.combos.map(combo => combo.name).join(", ");
				if (flags.json) {
					process.stdout.write(
						`${JSON.stringify({ ok: true, dryRun: true, scope: targetScope, combos: validated.combos.map(combo => combo.name) }, null, 2)}\n`,
					);
					return;
				}
				process.stdout.write(
					`Would import ${validated.combos.length} model combo(s) into the ${targetScope} store: ${names}\n`,
				);
				return;
			}
			const result = await importCombos(ctx, payload, targetScope);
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
					`${JSON.stringify(
						{
							ok: true,
							path: result.path,
							combos: result.saved.map(combo => combo.name),
							added: result.added.map(combo => combo.name),
							updated: result.updated.map(combo => combo.name),
						},
						null,
						2,
					)}\n`,
				);
				return;
			}
			const names = result.saved.map(combo => combo.name).join(", ");
			const detail =
				result.updated.length > 0 ? ` (${result.added.length} new, ${result.updated.length} updated)` : "";
			process.stdout.write(
				`Imported ${result.saved.length} model combo(s)${detail} into ${result.path}: ${names}\n`,
			);
			return;
		}

		if (action === "create") {
			const scope = resolveScope(flags.scope);
			if (flags.scope !== undefined && scope === undefined) {
				process.stderr.write('error: --scope must be "global" or "project".\n');
				process.exitCode = 1;
				return;
			}
			if (!args.name) {
				process.stderr.write(
					"error: missing combo name. Usage: mars combo create <name> <primary> [fallback...] [--scope global|project] [--description <text>]\n",
				);
				process.exitCode = 1;
				return;
			}
			const selectors = (args.models ?? []).map(selector => selector.trim()).filter(Boolean);
			if (selectors.length === 0) {
				process.stderr.write("error: create needs at least one model selector as the primary.\n");
				process.exitCode = 1;
				return;
			}
			try {
				const combo = buildModelComboFromSelectors(args.name, selectors, flags.description);
				const saved = await saveCombo(ctx, combo, scope ?? "global");
				process.stdout.write(`Saved model combo "${combo.name}" to ${saved.path}\n`);
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				process.stderr.write(`error: ${detail}\n`);
				process.exitCode = 1;
			}
			return;
		}

		if (action === "delete" || action === "remove") {
			const scope = resolveScope(flags.scope);
			if (flags.scope !== undefined && scope === undefined) {
				process.stderr.write('error: --scope must be "global" or "project".\n');
				process.exitCode = 1;
				return;
			}
			if (!args.name) {
				process.stderr.write(
					"error: missing combo name. Usage: mars combo delete <name> [--scope global|project]\n",
				);
				process.exitCode = 1;
				return;
			}
			try {
				const result = await deleteCombo(ctx, args.name, scope ?? "global");
				if (!result.deleted) {
					process.stderr.write(`error: model combo "${args.name}" not found in the ${scope ?? "global"} store.\n`);
					process.exitCode = 1;
					return;
				}
				process.stdout.write(`Deleted model combo "${args.name}" from ${result.path}\n`);
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				process.stderr.write(`error: ${detail}\n`);
				process.exitCode = 1;
			}
			return;
		}

		process.stderr.write(
			`error: unknown action "${action}". Expected list, show, validate, use, create, delete, export, or import.\n`,
		);
		process.exitCode = 1;
	}
}
