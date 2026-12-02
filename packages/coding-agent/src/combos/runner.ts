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
	const totalFallbacks = combo.fallbackChains
		? Object.values(combo.fallbackChains).reduce((sum, chain) => sum + chain.length, 0)
		: 0;
	const fbCount = defaultFallbacks > 0 ? defaultFallbacks : totalFallbacks;

	const parts: string[] = [];
	if (fbCount > 0) {
		parts.push(`${primary} -> +${fbCount} ${fbCount === 1 ? "fallback" : "fallbacks"}`);
	} else {
		parts.push(primary);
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
 * Atomically apply a `ModelCombo` to `Settings` (`modelRoles`, `defaultThinkingLevel`, `retry.fallbackChains`).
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

	let appliedThinkingLevel: Effort | typeof AUTO_THINKING | undefined;
	if (combo.defaultThinkingLevel) {
		const matched = ALLOWED_THINKING_LEVELS.find(level => level === combo.defaultThinkingLevel);
		if (!matched) {
			throw new Error(
				`Invalid defaultThinkingLevel "${combo.defaultThinkingLevel}". Expected one of: ${ALLOWED_THINKING_LEVELS.join(", ")}.`,
			);
		}
		appliedThinkingLevel = matched;
	}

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
