/**
 * Execution, snapshot, builder, and formatting engine for Mars Model Combos.
 *
 * Atomically updates Mars's existing `cfgModelRoles`, `cfgDefaultThinkingLevel`,
 * and `cfgRetryFallbackChains` settings.
 */

import type { Effort, Model } from "@marsai-org/ai";
import { THINKING_EFFORTS } from "@marsai-org/catalog/effort";
import { AUTO_THINKING } from "@marsai-org/tui/thinking";
import { resolveModelRoleValue } from "../config/model-resolver";
import { cfgModelRoles } from "../config/model-settings";
import type { SettingValueOf } from "../config/registry";
import type { Settings } from "../config/settings";
import { cfgDefaultThinkingLevel, cfgRetryFallbackChains, cfgRetryMaxRetries } from "../session/settings";
import { type ComboMaxRetries, isValidComboName, type ModelCombo, type ResolvedCombo } from "./schema";

const ALLOWED_THINKING_LEVELS: readonly (Effort | typeof AUTO_THINKING)[] = [...THINKING_EFFORTS, AUTO_THINKING];

export interface ModelComboApplyResult {
	readonly appliedRoles: Readonly<Record<string, string>>;
	readonly appliedThinkingLevel?: string;
	readonly appliedFallbackChains: Readonly<Record<string, readonly string[]>>;
	readonly appliedMaxRetries?: ComboMaxRetries;
	readonly dryRun: boolean;
	readonly summary: string;
}

/** Validate a combo's thinking level once for both the persisted and session-scoped paths. */
function resolveComboThinkingLevel(combo: ModelCombo): Effort | typeof AUTO_THINKING | undefined {
	const raw = combo.defaultThinkingLevel;
	if (!raw) return undefined;
	const matched = ALLOWED_THINKING_LEVELS.find(level => level === raw);
	if (!matched) {
		throw new Error(`Invalid defaultThinkingLevel "${raw}". Expected one of: ${ALLOWED_THINKING_LEVELS.join(", ")}.`);
	}
	return matched;
}

function shortModelName(spec: string): string {
	const trimmed = spec.trim();
	const slash = trimmed.lastIndexOf("/");
	return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

function isResolvedCombo(value: ResolvedCombo | ModelCombo): value is ResolvedCombo {
	return "combo" in value && "source" in value;
}

/**
 * Compact one-line tag summarizing a model combo for lists and the Combo Launcher
 * (e.g. `claude-opus-4-6 -> +2 fallbacks`).
 */
export function formatComboSummaryTag(combo: ModelCombo): string {
	const entries = Object.entries(combo.modelRoles);
	const primarySpec = combo.modelRoles.default ?? entries[0]?.[1] ?? "";
	const primary = primarySpec ? shortModelName(primarySpec) : "unassigned";
	const defaultFallbacks = combo.fallbackChains?.default?.length ?? 0;
	const roleChainCount = combo.fallbackChains
		? Object.entries(combo.fallbackChains).filter(([role, chain]) => role !== "default" && chain.length > 0).length
		: 0;

	const parts: string[] = [];
	if (defaultFallbacks > 0) {
		parts.push(`${primary} -> +${defaultFallbacks} ${defaultFallbacks === 1 ? "fallback" : "fallbacks"}`);
	} else {
		parts.push(primary);
	}
	if (defaultFallbacks === 0 && roleChainCount > 0) {
		parts.push(`${roleChainCount} fallback ${roleChainCount === 1 ? "chain" : "chains"}`);
	}
	if (entries.length > 1) {
		parts.push(`${entries.length} roles`);
	}
	if (combo.defaultThinkingLevel) {
		parts.push(`think:${combo.defaultThinkingLevel}`);
	}
	if (combo.maxRetries !== undefined) {
		parts.push(`retries: ${combo.maxRetries}`);
	}
	return parts.join(" · ");
}

/** Build structured preview lines suitable for `ComboLauncherComponent` (`packages/tui`). */
export function formatComboPreviewLines(input: ResolvedCombo | ModelCombo): string[] {
	const combo = isResolvedCombo(input) ? input.combo : input;
	const sourceLabel = isResolvedCombo(input) ? `  [${input.source}]` : "";
	const lines: string[] = [`${combo.name}${sourceLabel}`, combo.description];
	if (combo.tags && combo.tags.length > 0) {
		lines.push(`tags: ${combo.tags.join(", ")}`);
	}
	lines.push("");
	lines.push("Model Roles:");
	for (const [role, spec] of Object.entries(combo.modelRoles)) {
		lines.push(`  ${role}: ${spec}`);
	}
	if (combo.defaultThinkingLevel) {
		lines.push(`Thinking: ${combo.defaultThinkingLevel}`);
	}
	if (combo.fallbackChains && Object.keys(combo.fallbackChains).length > 0) {
		lines.push("Fallback Chains:");
		for (const [role, chain] of Object.entries(combo.fallbackChains)) {
			lines.push(`  ${role}: ${chain.join(" -> ")}`);
		}
	}
	if (combo.maxRetries !== undefined) {
		lines.push(`Max Retries: ${combo.maxRetries}`);
	}
	return lines;
}

/** Render a human-readable multi-line detail view for `/combo show <name>` and `mars combo show`. */
export function formatComboDetails(resolved: ResolvedCombo): string {
	return formatComboPreviewLines(resolved).join("\n");
}

/** Render a side-effect-free dry-run preview for a Model Combo. */
export function formatComboDryRun(input: ResolvedCombo | ModelCombo): string {
	const combo = isResolvedCombo(input) ? input.combo : input;
	const sourceSuffix = isResolvedCombo(input) ? ` (${input.source})` : "";
	const lines: string[] = [`Dry run: model combo "${combo.name}"${sourceSuffix}`];
	lines.push("Would apply model roles:");
	for (const [role, spec] of Object.entries(combo.modelRoles)) {
		lines.push(`  - ${role} = ${spec}`);
	}
	if (combo.defaultThinkingLevel) {
		lines.push(`Would set defaultThinkingLevel = ${combo.defaultThinkingLevel}`);
	}
	if (combo.fallbackChains && Object.keys(combo.fallbackChains).length > 0) {
		lines.push("Would set retry.fallbackChains:");
		for (const [role, chain] of Object.entries(combo.fallbackChains)) {
			lines.push(`  - ${role}: ${chain.join(" -> ")}`);
		}
	}
	if (combo.maxRetries !== undefined) {
		lines.push(
			`Would set retry.maxRetries = ${combo.maxRetries === "unlimited" ? "unlimited (-1)" : combo.maxRetries}`,
		);
	}
	return lines.join("\n");
}

/**
 * Build a `ModelCombo` directly from an ordered list of model selectors:
 * `selectors[0]` -> `modelRoles.default`, and `selectors.slice(1)` -> `fallbackChains.default`.
 */
export function buildModelComboFromSelectors(
	name: string,
	selectors: readonly string[],
	description?: string,
	maxRetries?: ComboMaxRetries,
): ModelCombo {
	const normalizedName = name.trim().toLowerCase();
	if (!isValidComboName(normalizedName)) {
		throw new Error(`Invalid combo name "${name}". Must match /^[a-z0-9][a-z0-9_-]{0,39}$/.`);
	}
	const cleaned = selectors.map(s => s.trim()).filter(Boolean);
	if (cleaned.length === 0) {
		throw new Error("At least one primary model selector is required.");
	}
	const primary = cleaned[0]!;
	const fallbacks = cleaned.slice(1);
	const defaultDescription =
		fallbacks.length > 0
			? `${primary} with ${fallbacks.length} fallback${fallbacks.length === 1 ? "" : "s"} (${fallbacks.join(" -> ")})`
			: `Primary model ${primary}`;

	return {
		name: normalizedName,
		description: description?.trim() || defaultDescription,
		modelRoles: { default: primary },
		...(fallbacks.length > 0 ? { fallbackChains: { default: fallbacks } } : {}),
		...(maxRetries !== undefined ? { maxRetries } : {}),
	};
}

/**
 * Atomically apply a `ModelCombo` to persisted `Settings` (`modelRoles`,
 * `defaultThinkingLevel`, `retry.fallbackChains`).
 *
 * Interactive activation uses {@link applyModelComboToSession} instead: a combo
 * the user picks inside a session must not become a default setting.
 */
export function applyModelCombo(
	combo: ModelCombo,
	settings: Settings,
	options: { dryRun?: boolean } = {},
): ModelComboApplyResult {
	const dryRun = options.dryRun === true;
	const appliedRoles: Record<string, string> = { ...combo.modelRoles };
	const appliedFallbackChains: Record<string, readonly string[]> = {};
	if (combo.fallbackChains) {
		for (const [role, chain] of Object.entries(combo.fallbackChains)) {
			appliedFallbackChains[role] = [...chain];
		}
	}

	const appliedThinkingLevel = resolveComboThinkingLevel(combo);

	const appliedMaxRetries = combo.maxRetries;

	if (!dryRun) {
		const nextRoles = { ...cfgModelRoles.get(settings), ...appliedRoles };
		cfgModelRoles.set(settings, nextRoles);

		if (appliedThinkingLevel) {
			cfgDefaultThinkingLevel.set(settings, appliedThinkingLevel);
		}

		if (Object.keys(appliedFallbackChains).length > 0) {
			const nextChains: Record<string, string[]> = { ...cfgRetryFallbackChains.get(settings) };
			for (const [role, chain] of Object.entries(appliedFallbackChains)) {
				nextChains[role] = [...chain];
			}
			cfgRetryFallbackChains.set(settings, nextChains);
		}

		if (appliedMaxRetries !== undefined) {
			cfgRetryMaxRetries.set(settings, appliedMaxRetries === "unlimited" ? -1 : appliedMaxRetries);
		}
	}

	const roleCount = Object.keys(appliedRoles).length;
	const chainCount = Object.keys(appliedFallbackChains).length;
	const parts = [`${roleCount} role(s)`];
	if (appliedThinkingLevel) parts.push(`thinking=${appliedThinkingLevel}`);
	if (chainCount > 0) parts.push(`${chainCount} fallback chain(s)`);
	if (appliedMaxRetries !== undefined) parts.push(`retries=${appliedMaxRetries}`);
	const prefix = dryRun ? "[dry-run] Would apply" : "Applied";
	return {
		appliedRoles,
		...(appliedThinkingLevel ? { appliedThinkingLevel } : {}),
		appliedFallbackChains,
		...(appliedMaxRetries !== undefined ? { appliedMaxRetries } : {}),
		dryRun,
		summary: `${prefix} model combo "${combo.name}" (${parts.join(", ")}).`,
	};
}

/**
 * Effective settings a session-scoped combo replaced, plus whether each was
 * already a runtime override. Restoring an override rather than clearing it
 * keeps a value a caller had pinned for this process.
 */
export interface ModelComboSessionSnapshot {
	readonly modelRoles: SettingValueOf<typeof cfgModelRoles>;
	readonly fallbackChains: SettingValueOf<typeof cfgRetryFallbackChains>;
	readonly thinkingLevel: SettingValueOf<typeof cfgDefaultThinkingLevel>;
	readonly maxRetries: SettingValueOf<typeof cfgRetryMaxRetries>;
	readonly rolesWereOverridden: boolean;
	readonly chainsWereOverridden: boolean;
	readonly thinkingWasOverridden: boolean;
	readonly retriesWereOverridden: boolean;
}

export interface ModelComboSessionActivation {
	readonly result: ModelComboApplyResult;
	readonly snapshot: ModelComboSessionSnapshot;
}

export interface ModelComboSessionOptions {
	/**
	 * Drop earlier runtime overrides before applying. Use when switching
	 * combos outside the interactive controller, so a combo that declares no
	 * fallback/retry/thinking value does not inherit the previous combo's.
	 */
	readonly replace?: boolean;
}

/**
 * Apply a combo as a session-scoped overlay. The live session sees its roles,
 * thinking level, fallback chains and retry ceiling, but nothing is written to
 * the user's config: a combo the user stops using cannot leave a fallback chain
 * behind in the defaults.
 */
export function applyModelComboToSession(
	combo: ModelCombo,
	settings: Settings,
	options: ModelComboSessionOptions = {},
): ModelComboSessionActivation {
	const appliedThinkingLevel = resolveComboThinkingLevel(combo);
	const appliedRoles = { ...combo.modelRoles };
	const appliedFallbackChains: Record<string, string[]> = {};
	if (combo.fallbackChains) {
		for (const [role, chain] of Object.entries(combo.fallbackChains)) {
			appliedFallbackChains[role] = [...chain];
		}
	}
	const appliedMaxRetries = combo.maxRetries === "unlimited" ? -1 : combo.maxRetries;

	const snapshot: ModelComboSessionSnapshot = {
		modelRoles: structuredClone(cfgModelRoles.get(settings)),
		fallbackChains: structuredClone(cfgRetryFallbackChains.get(settings)),
		thinkingLevel: cfgDefaultThinkingLevel.get(settings),
		maxRetries: cfgRetryMaxRetries.get(settings),
		rolesWereOverridden: cfgModelRoles.provenance(settings) === "runtime",
		chainsWereOverridden: cfgRetryFallbackChains.provenance(settings) === "runtime",
		thinkingWasOverridden: cfgDefaultThinkingLevel.provenance(settings) === "runtime",
		retriesWereOverridden: cfgRetryMaxRetries.provenance(settings) === "runtime",
	};

	if (options.replace === true) {
		// Switch profiles instead of layering: drop the previous combo's runtime
		// overrides so fields the new combo omits fall back to the user's settings.
		cfgModelRoles.clearOverride(settings);
		cfgRetryFallbackChains.clearOverride(settings);
		cfgDefaultThinkingLevel.clearOverride(settings);
		cfgRetryMaxRetries.clearOverride(settings);
	}

	const baseRoles = cfgModelRoles.get(settings);
	const baseChains = cfgRetryFallbackChains.get(settings);
	cfgModelRoles.override(settings, { ...baseRoles, ...appliedRoles });
	if (Object.keys(appliedFallbackChains).length > 0) {
		cfgRetryFallbackChains.override(settings, { ...baseChains, ...appliedFallbackChains });
	}
	if (appliedThinkingLevel) cfgDefaultThinkingLevel.override(settings, appliedThinkingLevel);
	if (appliedMaxRetries !== undefined) cfgRetryMaxRetries.override(settings, appliedMaxRetries);

	const parts = [`${Object.keys(appliedRoles).length} role(s)`];
	if (appliedThinkingLevel) parts.push(`thinking=${appliedThinkingLevel}`);
	if (Object.keys(appliedFallbackChains).length > 0) {
		parts.push(`${Object.keys(appliedFallbackChains).length} fallback chain(s)`);
	}
	if (combo.maxRetries !== undefined) parts.push(`retries=${combo.maxRetries}`);

	return {
		result: {
			appliedRoles,
			...(appliedThinkingLevel ? { appliedThinkingLevel } : {}),
			appliedFallbackChains,
			...(combo.maxRetries !== undefined ? { appliedMaxRetries: combo.maxRetries } : {}),
			dryRun: false,
			summary: `Applied model combo "${combo.name}" for this session (${parts.join(", ")}).`,
		},
		snapshot,
	};
}

/** Put back the effective values captured before {@link applyModelComboToSession}. */
export function restoreModelComboSession(snapshot: ModelComboSessionSnapshot, settings: Settings): void {
	if (snapshot.rolesWereOverridden) cfgModelRoles.override(settings, { ...snapshot.modelRoles });
	else cfgModelRoles.clearOverride(settings);

	if (snapshot.chainsWereOverridden) cfgRetryFallbackChains.override(settings, { ...snapshot.fallbackChains });
	else cfgRetryFallbackChains.clearOverride(settings);

	if (snapshot.thinkingWasOverridden) cfgDefaultThinkingLevel.override(settings, snapshot.thinkingLevel);
	else cfgDefaultThinkingLevel.clearOverride(settings);

	if (snapshot.retriesWereOverridden) cfgRetryMaxRetries.override(settings, snapshot.maxRetries);
	else cfgRetryMaxRetries.clearOverride(settings);
}

/** Snapshot current active `modelRoles`, `defaultThinkingLevel`, and `retry.fallbackChains` into a `ModelCombo`. */
export function snapshotCurrentModelCombo(
	settings: Settings,
	name: string,
	options: { description?: string; tags?: readonly string[] } = {},
): ModelCombo {
	const currentRoles = cfgModelRoles.get(settings);
	const modelRoles: Record<string, string> = {};
	for (const [role, spec] of Object.entries(currentRoles)) {
		if (typeof spec === "string" && spec.trim().length > 0) {
			modelRoles[role] = spec.trim();
		}
	}
	if (Object.keys(modelRoles).length === 0) {
		throw new Error("No model roles are currently configured to snapshot. Set a model first (e.g. via /model).");
	}

	const thinking = cfgDefaultThinkingLevel.get(settings);
	const currentChains = cfgRetryFallbackChains.get(settings);
	const fallbackChains: Record<string, readonly string[]> = {};
	for (const [role, chain] of Object.entries(currentChains)) {
		if (Array.isArray(chain) && chain.length > 0) {
			fallbackChains[role] = [...chain];
		}
	}

	const currentMaxRetries = cfgRetryMaxRetries.get(settings);
	const maxRetries: ComboMaxRetries | undefined =
		typeof currentMaxRetries === "number" ? (currentMaxRetries < 0 ? "unlimited" : currentMaxRetries) : undefined;

	return {
		name: name.trim().toLowerCase(),
		description: options.description?.trim() || `Saved model combo (${Object.keys(modelRoles).join(", ")})`,
		modelRoles,
		...(thinking ? { defaultThinkingLevel: thinking } : {}),
		...(Object.keys(fallbackChains).length > 0 ? { fallbackChains } : {}),
		...(maxRetries !== undefined ? { maxRetries } : {}),
		...(options.tags && options.tags.length > 0 ? { tags: [...options.tags] } : { tags: ["saved"] }),
	};
}

export interface ModelComboTestEntry {
	readonly label: string;
	readonly selector: string;
	readonly ok: boolean;
	readonly resolvedModel?: string;
	readonly reason?: string;
}

export interface ModelComboTestResult {
	readonly ok: boolean;
	readonly total: number;
	readonly availableCount: number;
	readonly entries: readonly ModelComboTestEntry[];
	readonly lines: readonly string[];
	readonly summary: string;
}

/**
 * Check every model selector declared in a `ModelCombo`'s `modelRoles` and
 * `fallbackChains` against currently available (authenticated) models vs all
 * catalog models.
 */
export function testModelCombo(
	combo: ModelCombo,
	availableModels: readonly Model[],
	allModels: readonly Model[],
	settings?: Settings,
): ModelComboTestResult {
	const entries: ModelComboTestEntry[] = [];
	const availableList = [...availableModels];
	const allList = [...allModels];
	const checkSelector = (label: string, selector: string): void => {
		const availMatch = resolveModelRoleValue(selector, availableList, { settings });
		if (availMatch.model) {
			entries.push({
				label,
				selector,
				ok: true,
				resolvedModel: `${availMatch.model.provider}/${availMatch.model.id}`,
			});
			return;
		}
		const catalogMatch = resolveModelRoleValue(selector, allList, { settings });
		entries.push({
			label,
			selector,
			ok: false,
			reason: catalogMatch.model ? "unavailable / no credentials" : "unknown model selector",
		});
	};

	const roleNames = Object.keys(combo.modelRoles).sort((a, b) =>
		a === "default" ? -1 : b === "default" ? 1 : a.localeCompare(b),
	);
	for (const role of roleNames) {
		const spec = combo.modelRoles[role];
		if (spec) checkSelector(role, spec);
	}

	if (combo.fallbackChains) {
		const chainRoles = Object.keys(combo.fallbackChains).sort((a, b) =>
			a === "default" ? -1 : b === "default" ? 1 : a.localeCompare(b),
		);
		for (const role of chainRoles) {
			const chain = combo.fallbackChains[role] ?? [];
			for (let i = 0; i < chain.length; i++) {
				const spec = chain[i];
				if (spec) {
					const label = role === "default" ? `fallback[${i + 1}]` : `${role} fallback[${i + 1}]`;
					checkSelector(label, spec);
				}
			}
		}
	}

	const total = entries.length;
	const availableCount = entries.filter(e => e.ok).length;
	const ok = total > 0 && availableCount === total;
	const missingCount = total - availableCount;
	const summary = ok
		? `✓ ${availableCount}/${total} model${total === 1 ? "" : "s"} ready`
		: `⚠ ${availableCount}/${total} models ready (${missingCount} unavailable)`;

	const lines = [
		`Model Combo Test · "${combo.name}" — ${summary}`,
		...entries.map(entry =>
			entry.ok
				? `  ✓ ${entry.label}: ${entry.resolvedModel}`
				: `  ✗ ${entry.label}: ${entry.selector} (${entry.reason})`,
		),
	];

	return { ok, total, availableCount, entries, lines, summary };
}
