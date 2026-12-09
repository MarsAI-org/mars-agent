import {
	applyModelComboToSession,
	buildModelComboFromSelectors,
	type ComboMaxRetries,
	type ComboStoreContext,
	type ComboWriteScope,
	deleteCombo,
	exportComboDocument,
	formatComboDetails,
	formatComboDryRun,
	formatComboSummaryTag,
	getCombo,
	getComboInScope,
	importCombos,
	isValidComboName,
	listCombos,
	type ModelCombo,
	parseComboMaxRetries,
	renameCombo,
	type ResolvedCombo,
	saveCombo,
	snapshotCurrentModelCombo,
	testModelCombo,
	validateComboImport,
} from "../combos";
import { clearSubmittedText } from "./helpers/draft";
import { commandConsumed, parseSubcommand, usage } from "./helpers/parse";
import type { SlashCommandResult, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime } from "./types";

const COMBO_USAGE =
	"Usage: /combo [new|list|show <name>|use <name> [--dry-run]|edit <name>|retries <name> <n|unlimited> [--project]|test <name>|save <name> [--project]|create <name> <primary> [fallback...] [--retries <n|unlimited>] [--project]|rename <old> <new> [--project]|delete <name> [--project]|export <name> <file> [--project]|import <file> [--project] [--dry-run]]";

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

function parseScopedFlagArgs(rest: string): {
	tokens: string[];
	scope: ComboWriteScope;
	explicitScope: boolean;
	maxRetries?: ComboMaxRetries;
	retriesError?: string;
} {
	let scope: ComboWriteScope = "global";
	let explicitScope = false;
	let maxRetries: ComboMaxRetries | undefined;
	let retriesError: string | undefined;
	const rawTokens = rest.trim().split(/\s+/).filter(Boolean);
	const tokens: string[] = [];
	for (let i = 0; i < rawTokens.length; i++) {
		const token = rawTokens[i]!;
		if (token === "--project" || token === "-p") {
			scope = "project";
			explicitScope = true;
		} else if (token === "--global" || token === "-g") {
			scope = "global";
			explicitScope = true;
		} else if (token === "--retries" || token === "--max-retries") {
			const next = rawTokens[i + 1];
			if (!next) {
				retriesError = 'Missing value for --retries. Use a non-negative integer or "unlimited".';
			} else {
				i++;
				const parsed = parseComboMaxRetries(next);
				if (parsed === undefined) {
					retriesError = `Invalid --retries value "${next}". Use a non-negative integer or "unlimited".`;
				} else {
					maxRetries = parsed;
				}
			}
		} else if (token.startsWith("--retries=") || token.startsWith("--max-retries=")) {
			const rawValue = token.slice(token.indexOf("=") + 1);
			const parsed = parseComboMaxRetries(rawValue);
			if (parsed === undefined) {
				retriesError = `Invalid --retries value "${rawValue}". Use a non-negative integer or "unlimited".`;
			} else {
				maxRetries = parsed;
			}
		} else {
			tokens.push(token);
		}
	}
	return { tokens, scope, explicitScope, maxRetries, retriesError };
}

async function handleComboSubcommand(
	args: string,
	ctx: ComboStoreContext,
	settings: SlashCommandRuntime["settings"],
	emit: (text: string) => Promise<void> | void,
	options?: {
		openLauncher?: (launchOptions?: { initialMode?: "list" | "create" | "edit"; initialEditName?: string }) => void;
		activateCombo?: (resolved: ResolvedCombo) => Promise<void>;
		modelRegistry?: SlashCommandRuntime["session"]["modelRegistry"];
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
		// Session-scoped: a headless `/combo use` must not rewrite the user's
		// config with roles, fallback chains or a retry ceiling. `replace` makes a
		// second activation a switch, not a merge with the previous combo.
		const { result } = applyModelComboToSession(resolved.combo, settings, { replace: true });
		const rolesCount = Object.keys(result.appliedRoles).length;
		const chainsCount = Object.keys(result.appliedFallbackChains).length;
		const parts = [`Activated model combo "${resolved.combo.name}" for this session`];
		if (rolesCount > 0) parts.push(`${rolesCount} role${rolesCount === 1 ? "" : "s"}`);
		if (result.appliedThinkingLevel) parts.push(`thinking=${result.appliedThinkingLevel}`);
		if (chainsCount > 0) parts.push(`${chainsCount} fallback chain${chainsCount === 1 ? "" : "s"}`);
		if (result.appliedMaxRetries !== undefined) parts.push(`retries=${result.appliedMaxRetries}`);
		await emit(parts.join(" · "));
		return commandConsumed();
	}

	if (verb === "edit") {
		const name = rest.trim();
		if (!name) {
			await emit("Usage: /combo edit <name>");
			return commandConsumed({ failed: true });
		}
		const resolved = await getCombo(ctx, name);
		if (!resolved) {
			await emit(`Model combo "${name}" not found. Run /combo list to see saved combos.`);
			return commandConsumed({ failed: true });
		}
		if (options?.openLauncher) {
			options.openLauncher({ initialMode: "edit", initialEditName: resolved.combo.name });
			return commandConsumed();
		}
		const scopeFlag = resolved.source === "project" ? " --project" : "";
		await emit(
			`Interactive combo editor requires the TUI. Use \`/combo create ${resolved.combo.name} <primary> [fallback...]${scopeFlag}\` to overwrite it.`,
		);
		return commandConsumed();
	}

	if (verb === "retries" || verb === "retry") {
		const { tokens, scope, explicitScope } = parseScopedFlagArgs(rest);
		const name = tokens[0]?.trim().toLowerCase();
		const rawLimit = tokens[1]?.trim().toLowerCase();
		if (!name || !rawLimit || tokens.length > 2) {
			await emit("Usage: /combo retries <name> <n|unlimited|default> [--project]");
			return commandConsumed({ failed: true });
		}
		const scopedCombo = explicitScope ? await getComboInScope(ctx, name, scope) : undefined;
		const resolved = explicitScope
			? scopedCombo
				? { combo: scopedCombo, source: scope }
				: undefined
			: await getCombo(ctx, name);
		if (!resolved) {
			await emit(
				explicitScope
					? `Model combo "${name}" not found in ${scope} store.`
					: `Model combo "${name}" not found. Run /combo list to see saved combos.`,
			);
			return commandConsumed({ failed: true });
		}
		let nextMaxRetries: ComboMaxRetries | undefined;
		if (rawLimit !== "default" && rawLimit !== "reset" && rawLimit !== "none") {
			const parsed = parseComboMaxRetries(rawLimit);
			if (parsed === undefined) {
				await emit(`Invalid retry limit "${rawLimit}". Use a non-negative integer, "unlimited", or "default".`);
				return commandConsumed({ failed: true });
			}
			nextMaxRetries = parsed;
		}
		const { maxRetries: _prev, ...baseCombo } = resolved.combo;
		const updated: ModelCombo =
			nextMaxRetries !== undefined ? { ...baseCombo, maxRetries: nextMaxRetries } : baseCombo;
		const targetScope = resolved.source;
		await saveCombo(ctx, updated, targetScope);
		const label = nextMaxRetries === undefined ? "default" : String(nextMaxRetries);
		await emit(`Updated retries for model combo "${updated.name}" -> ${label} (${targetScope}).`);
		return commandConsumed();
	}

	if (verb === "test" || verb === "check") {
		const name = rest.trim();
		if (!name) {
			await emit("Usage: /combo test <name>");
			return commandConsumed({ failed: true });
		}
		const resolved = await getCombo(ctx, name);
		if (!resolved) {
			await emit(`Model combo "${name}" not found. Run /combo list to see saved combos.`);
			return commandConsumed({ failed: true });
		}
		const registry = options?.modelRegistry;
		const available = registry?.getAvailable() ?? [];
		const all = registry?.getAll() ?? available;
		const report = testModelCombo(resolved.combo, available, all, settings);
		await emit(report.lines.join("\n"));
		return commandConsumed(report.ok ? undefined : { failed: true });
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
		const { tokens, scope, maxRetries, retriesError } = parseScopedFlagArgs(rest);
		if (retriesError) {
			await emit(retriesError);
			return commandConsumed({ failed: true });
		}
		const name = tokens[0]?.trim().toLowerCase();
		const selectors = tokens.slice(1);
		if (!name || !isValidComboName(name) || selectors.length === 0) {
			await emit(
				"Usage: /combo create <name> <primary> [fallback1] [fallback2...] [--retries <n|unlimited>] [--project]",
			);
			return commandConsumed({ failed: true });
		}
		try {
			const combo = buildModelComboFromSelectors(name, selectors, undefined, maxRetries);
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
		const { tokens, scope, explicitScope } = parseScopedFlagArgs(rest);
		const oldName = tokens[0]?.trim().toLowerCase();
		const newName = tokens[1]?.trim().toLowerCase();
		if (!oldName || !newName) {
			await emit("Usage: /combo rename <old> <new> [--project]");
			return commandConsumed({ failed: true });
		}
		const targetScope = explicitScope ? scope : (await getCombo(ctx, oldName))?.source;
		if (!targetScope) {
			await emit(`Model combo "${oldName}" not found. Run /combo list to see saved combos.`);
			return commandConsumed({ failed: true });
		}
		try {
			const renamed = await renameCombo(ctx, oldName, newName, targetScope);
			if (!renamed) {
				await emit(`Model combo "${oldName}" not found in ${targetScope} store.`);
				return commandConsumed({ failed: true });
			}
			await emit(`Renamed model combo "${oldName}" -> "${renamed.combo.name}" (${targetScope}).`);
			return commandConsumed();
		} catch (err) {
			await emit(err instanceof Error ? err.message : String(err));
			return commandConsumed({ failed: true });
		}
	}

	if (verb === "delete" || verb === "rm") {
		const { tokens, scope, explicitScope } = parseScopedFlagArgs(rest);
		const name = tokens[0]?.trim().toLowerCase();
		if (!name) {
			await emit("Usage: /combo delete <name> [--project]");
			return commandConsumed({ failed: true });
		}
		const targetScope = explicitScope ? scope : (await getCombo(ctx, name))?.source;
		if (!targetScope) {
			await emit(`Model combo "${name}" not found. Run /combo list to see saved combos.`);
			return commandConsumed({ failed: true });
		}
		const res = await deleteCombo(ctx, name, targetScope);
		if (!res.deleted) {
			await emit(`Model combo "${name}" not found in ${targetScope} store (${res.path}).`);
			return commandConsumed({ failed: true });
		}
		await emit(`Deleted model combo "${name}" from ${targetScope} store (${res.path}).`);
		return commandConsumed();
	}

	if (verb === "export") {
		// `/combo export <name> <file> [--project]` — a shareable document for
		// `mars combo import` or another project's `.mars/combos.json`.
		const { tokens, scope } = parseScopedFlagArgs(rest);
		const name = tokens[0]?.trim().toLowerCase();
		const file = tokens[1]?.trim();
		if (!name || !file || tokens.length > 2) {
			await emit("Usage: /combo export <name> <file> [--project]");
			return commandConsumed({ failed: true });
		}
		const resolved = await getCombo(ctx, name);
		if (!resolved) {
			await emit(`Model combo "${name}" not found. Run /combo list to see saved combos.`);
			return commandConsumed({ failed: true });
		}
		await Bun.write(file, `${JSON.stringify(exportComboDocument(resolved.combo), null, 2)}\n`);
		await emit(`Exported model combo "${resolved.combo.name}" (${resolved.source}) -> ${file}`);
		return commandConsumed();
	}

	if (verb === "import") {
		// `/combo import <file> [--project] [--dry-run]` — same all-or-nothing
		// contract as `mars combo import`.
		const tokens: string[] = [];
		let dryRun = false;
		let scope: ComboWriteScope = "global";
		for (const raw of rest.trim().split(/\s+/).filter(Boolean)) {
			if (raw === "--dry-run" || raw === "-n") dryRun = true;
			else if (raw === "--project") scope = "project";
			else if (raw === "--global") scope = "global";
			else tokens.push(raw);
		}
		const file = tokens[0]?.trim();
		if (!file || tokens.length > 1) {
			await emit("Usage: /combo import <file> [--project] [--dry-run]");
			return commandConsumed({ failed: true });
		}
		let payload: unknown;
		try {
			payload = JSON.parse(await Bun.file(file).text());
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			await emit(`Cannot read ${file} as JSON: ${detail}`);
			return commandConsumed({ failed: true });
		}
		if (dryRun) {
			const validated = validateComboImport(payload);
			if (!validated.valid) {
				await emit(`Import rejected; nothing would be written:\n- ${validated.errors.join("\n- ")}`);
				return commandConsumed({ failed: true });
			}
			await emit(
				`Would import ${validated.combos.length} model combo(s) into the ${scope} store: ${validated.combos.map(combo => combo.name).join(", ")}`,
			);
			return commandConsumed();
		}
		const result = await importCombos(ctx, payload, scope);
		if (result.errors.length > 0) {
			await emit(`Import rejected; nothing was written:\n- ${result.errors.join("\n- ")}`);
			return commandConsumed({ failed: true });
		}
		const names = result.saved.map(combo => combo.name).join(", ");
		await emit(`Imported ${result.saved.length} model combo(s) into ${scope} store (${result.path}): ${names}`);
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
		inlineHint: "[new|list|show|use|edit|retries|test|save|create|rename|delete|export|import]",
		subcommands: [
			{ name: "new", description: "Open interactive 3-step model combo creator" },
			{ name: "list", description: "List saved model combos" },
			{ name: "show", description: "Show a model combo's roles and fallback chains", usage: "<name>" },
			{ name: "use", description: "Activate a saved model combo", usage: "<name> [--dry-run]" },
			{ name: "edit", description: "Edit a saved model combo in the interactive wizard", usage: "<name>" },
			{
				name: "retries",
				description: "Set max retries (or unlimited) for a saved model combo",
				usage: "<name> <n|unlimited|default> [--project]",
			},
			{ name: "test", description: "Verify availability & credentials for every model in a combo", usage: "<name>" },
			{ name: "save", description: "Snapshot active model roles & fallbacks", usage: "<name> [--project]" },
			{
				name: "create",
				description: "Create a model combo from primary + fallback models",
				usage: "<name> <primary> [fallback...] [--project]",
			},
			{ name: "rename", description: "Rename a saved model combo", usage: "<old> <new> [--project]" },
			{ name: "delete", description: "Delete a saved model combo", usage: "<name> [--project]" },
			{
				name: "export",
				description: "Write a combo as a portable JSON document for `mars combo import`",
				usage: "<name> <file> [--project]",
			},
			{
				name: "import",
				description: "Import combos from a portable JSON document (all-or-nothing)",
				usage: "<file> [--project] [--dry-run]",
			},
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
				{ modelRegistry: runtime.session?.modelRegistry },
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
					modelRegistry: runtime.ctx.session?.modelRegistry,
				},
			);
		},
	},
];
