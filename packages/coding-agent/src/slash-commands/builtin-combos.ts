import {
	applyModelCombo,
	buildModelComboFromSelectors,
	type ComboStoreContext,
	type ComboWriteScope,
	deleteCombo,
	formatComboDetails,
	formatComboDryRun,
	formatComboSummaryTag,
	getCombo,
	isValidComboName,
	listCombos,
	renameCombo,
	type ResolvedCombo,
	saveCombo,
	snapshotCurrentModelCombo,
} from "../combos";
import { clearSubmittedText } from "./helpers/draft";
import { commandConsumed, parseSubcommand, usage } from "./helpers/parse";
import type { SlashCommandResult, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime } from "./types";

const COMBO_USAGE =
	"Usage: /combo [new|list|show <name>|use <name> [--dry-run]|save <name> [--project]|create <name> <primary> [fallback...] [--project]|rename <old> <new> [--project]|delete <name> [--project]]";

/** Parse `/combo use <name> [--dry-run]` arguments. */
export function parseComboUseArgs(rest: string): { name: string; dryRun: boolean } | { error: string } {
	const tokens = rest.trim().split(/\s+/).filter(Boolean);
	let name: string | undefined;
	let dryRun = false;
	for (const token of tokens) {
		if (token === "--dry-run" || token === "-n") {
			dryRun = true;
		} else if (!name) {
			name = token;
		} else {
			return { error: "Usage: /combo use <name> [--dry-run]" };
		}
	}
	if (!name) return { error: "Usage: /combo use <name> [--dry-run]" };
	return { name, dryRun };
}

/** Render a concise formatted list of saved model combos for `/combo list`. */
export function formatComboListText(combos: readonly ResolvedCombo[]): string {
	const heading = `Mars Model Combos (${combos.length})`;
	if (combos.length === 0) {
		return [
			heading,
			"  No model combos saved yet.",
			"  Run `/combo save <name>` to snapshot your current models, or `/combo create <name> <primary> [fallback...]`.",
		].join("\n");
	}
	const lines: string[] = [heading];
	for (const { combo, source } of combos) {
		const summary = formatComboSummaryTag(combo);
		const summaryText = summary ? ` (${summary})` : "";
		lines.push(`  ${combo.name}  [${source}]${summaryText} — ${combo.description}`);
	}
	lines.push("", "Run `/combo` to open the launcher, `/combo show <name>`, or `/combo use <name> [--dry-run]`.");
	return lines.join("\n");
}

function parseScopedFlagArgs(rest: string): { tokens: string[]; scope: ComboWriteScope } {
	let scope: ComboWriteScope = "global";
	const tokens: string[] = [];
	for (const token of rest.trim().split(/\s+/).filter(Boolean)) {
		if (token === "--project" || token === "-p") {
			scope = "project";
		} else if (token === "--global" || token === "-g") {
			scope = "global";
		} else {
			tokens.push(token);
		}
	}
	return { tokens, scope };
}

async function handleComboSubcommand(
	args: string,
	ctx: ComboStoreContext,
	settings: SlashCommandRuntime["settings"],
	emit: (text: string) => Promise<void> | void,
	options?: {
		openLauncher?: (launchOptions?: { initialMode?: "list" | "create" }) => void;
		activateCombo?: (resolved: ResolvedCombo) => Promise<void>;
	},
): Promise<SlashCommandResult> {
	const { verb, rest } = parseSubcommand(args);

	if (!verb) {
		if (options?.openLauncher) {
			options.openLauncher({ initialMode: "list" });
			return commandConsumed();
		}
		const combos = await listCombos(ctx);
		await emit(formatComboListText(combos));
		return commandConsumed();
	}

	if (verb === "new" || verb === "add") {
		if (options?.openLauncher) {
			options.openLauncher({ initialMode: "create" });
			return commandConsumed();
		}
		await emit(
			"Interactive combo creator requires the TUI. Use `/combo create <name> <primary> [fallback...]` or `/combo save <name>`.",
		);
		return commandConsumed();
	}

	if (verb === "list" || verb === "ls") {
		if (rest.trim()) {
			await emit("Usage: /combo list");
			return commandConsumed({ failed: true });
		}
		const combos = await listCombos(ctx);
		await emit(formatComboListText(combos));
		return commandConsumed();
	}

	if (verb === "show" || verb === "inspect") {
		const name = rest.trim();
		if (!name) {
			await emit("Usage: /combo show <name>");
			return commandConsumed({ failed: true });
		}
		const resolved = await getCombo(ctx, name);
		if (!resolved) {
			await emit(`Model combo "${name}" not found. Run /combo list to see saved combos.`);
			return commandConsumed({ failed: true });
		}
		await emit(formatComboDetails(resolved));
		return commandConsumed();
	}

	if (verb === "use" || verb === "run") {
		const parsed = parseComboUseArgs(rest);
		if ("error" in parsed) {
			await emit(parsed.error);
			return commandConsumed({ failed: true });
		}
		const resolved = await getCombo(ctx, parsed.name);
		if (!resolved) {
			await emit(`Model combo "${parsed.name}" not found. Run /combo list to see saved combos.`);
			return commandConsumed({ failed: true });
		}
		if (parsed.dryRun) {
			await emit(formatComboDryRun(resolved));
			return commandConsumed();
		}
		if (options?.activateCombo) {
			await options.activateCombo(resolved);
			return commandConsumed();
		}
		const result = applyModelCombo(resolved.combo, settings);
		const rolesCount = Object.keys(result.appliedRoles).length;
		const chainsCount = Object.keys(result.appliedFallbackChains).length;
		const parts = [`Activated model combo "${resolved.combo.name}"`];
		if (rolesCount > 0) parts.push(`${rolesCount} role${rolesCount === 1 ? "" : "s"}`);
		if (result.appliedThinkingLevel) parts.push(`thinking=${result.appliedThinkingLevel}`);
		if (chainsCount > 0) parts.push(`${chainsCount} fallback chain${chainsCount === 1 ? "" : "s"}`);
		await emit(parts.join(" · "));
		return commandConsumed();
	}

	if (verb === "save" || verb === "save-model") {
		const { tokens, scope } = parseScopedFlagArgs(rest);
		const name = tokens[0]?.trim().toLowerCase();
		if (!name || !isValidComboName(name)) {
			await emit("Usage: /combo save <name> [--project] (lowercase letters, digits, '-' or '_')");
			return commandConsumed({ failed: true });
		}
		try {
			const combo = snapshotCurrentModelCombo(settings, name);
			const saved = await saveCombo(ctx, combo, scope);
			await emit(`Saved model combo "${combo.name}" (${scope}) -> ${saved.path}`);
			return commandConsumed();
		} catch (err) {
			await emit(err instanceof Error ? err.message : String(err));
			return commandConsumed({ failed: true });
		}
	}

	if (verb === "create") {
		const { tokens, scope } = parseScopedFlagArgs(rest);
		const name = tokens[0]?.trim().toLowerCase();
		const selectors = tokens.slice(1);
		if (!name || !isValidComboName(name) || selectors.length === 0) {
			await emit("Usage: /combo create <name> <primary> [fallback1] [fallback2...] [--project]");
			return commandConsumed({ failed: true });
		}
		try {
			const combo = buildModelComboFromSelectors(name, selectors);
			const saved = await saveCombo(ctx, combo, scope);
			const summary = formatComboSummaryTag(combo);
			await emit(`Created model combo "${combo.name}" (${scope}${summary ? `, ${summary}` : ""}) -> ${saved.path}`);
			return commandConsumed();
		} catch (err) {
			await emit(err instanceof Error ? err.message : String(err));
			return commandConsumed({ failed: true });
		}
	}

	if (verb === "rename" || verb === "mv") {
		const { tokens, scope } = parseScopedFlagArgs(rest);
		const oldName = tokens[0]?.trim().toLowerCase();
		const newName = tokens[1]?.trim().toLowerCase();
		if (!oldName || !newName) {
			await emit("Usage: /combo rename <old> <new> [--project]");
			return commandConsumed({ failed: true });
		}
		try {
			const renamed = await renameCombo(ctx, oldName, newName, scope);
			if (!renamed) {
				await emit(`Model combo "${oldName}" not found in ${scope} store.`);
				return commandConsumed({ failed: true });
			}
			await emit(`Renamed model combo "${oldName}" -> "${renamed.combo.name}" (${scope}).`);
			return commandConsumed();
		} catch (err) {
			await emit(err instanceof Error ? err.message : String(err));
			return commandConsumed({ failed: true });
		}
	}

	if (verb === "delete" || verb === "rm") {
		const { tokens, scope } = parseScopedFlagArgs(rest);
		const name = tokens[0]?.trim().toLowerCase();
		if (!name) {
			await emit("Usage: /combo delete <name> [--project]");
			return commandConsumed({ failed: true });
		}
		const res = await deleteCombo(ctx, name, scope);
		if (!res.deleted) {
			await emit(`Model combo "${name}" not found in ${scope} store (${res.path}).`);
			return commandConsumed({ failed: true });
		}
		await emit(`Deleted model combo "${name}" from ${scope} store (${res.path}).`);
		return commandConsumed();
	}

	await emit(COMBO_USAGE);
	return commandConsumed({ failed: true });
}

export const BUILTIN_COMBO_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "combo",
		aliases: ["combos"],
		icon: "agents",
		description: "Open Mars Model Combos launcher or manage/activate saved model combos",
		acpDescription: "List, inspect, create, or activate saved Mars model combos",
		inlineHint: "[new|list|show|use|save|create|rename|delete]",
		subcommands: [
			{ name: "new", description: "Open interactive 3-step model combo creator" },
			{ name: "list", description: "List saved model combos" },
			{ name: "show", description: "Show a model combo's roles and fallback chains", usage: "<name>" },
			{ name: "use", description: "Activate a saved model combo", usage: "<name> [--dry-run]" },
			{ name: "save", description: "Snapshot active model roles & fallbacks", usage: "<name> [--project]" },
			{
				name: "create",
				description: "Create a model combo from primary + fallback models",
				usage: "<name> <primary> [fallback...] [--project]",
			},
			{ name: "rename", description: "Rename a saved model combo", usage: "<old> <new> [--project]" },
			{ name: "delete", description: "Delete a saved model combo", usage: "<name> [--project]" },
		],
		subcommandOptional: true,
		allowArgs: true,
		handle: async (command, runtime) => {
			if (!command.args.trim()) {
				const combos = await listCombos({ cwd: runtime.cwd });
				await runtime.output(formatComboListText(combos));
				return commandConsumed();
			}
			const result = await handleComboSubcommand(
				command.args,
				{ cwd: runtime.cwd },
				runtime.settings,
				runtime.output,
			);
			return result ?? usage(COMBO_USAGE, runtime);
		},
		handleTui: async (command, runtime: TuiSlashCommandRuntime) => {
			clearSubmittedText(runtime);
			const cwd = runtime.ctx.sessionManager.getCwd();
			await handleComboSubcommand(
				command.args,
				{ cwd },
				runtime.ctx.settings,
				text => runtime.ctx.showStatus(text),
				{
					openLauncher: runtime.ctx.showComboLauncher ? opts => runtime.ctx.showComboLauncher?.(opts) : undefined,
					activateCombo: runtime.ctx.activateCombo ? resolved => runtime.ctx.activateCombo!(resolved) : undefined,
				},
			);
		},
	},
];
