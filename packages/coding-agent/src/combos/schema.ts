/**
 * Schema and runtime validation for Mars Model Combos.
 *
 * A Model Combo bundles role assignments (`modelRoles`), optional
 * `defaultThinkingLevel`, and automatic `fallbackChains` (`retry.fallbackChains`)
 * into a single named profile.
 */

import { isRecord } from "@marsai-org/utils";

export type ComboSource = "global" | "project";

/** Per-combo retry ceiling: a non-negative integer or `"unlimited"` (maps to `retry.maxRetries = -1`). */
export type ComboMaxRetries = number | "unlimited";

export interface ModelCombo {
	readonly name: string;
	readonly description: string;
	readonly modelRoles: Readonly<Record<string, string>>;
	readonly defaultThinkingLevel?: string;
	readonly fallbackChains?: Readonly<Record<string, readonly string[]>>;
	readonly maxRetries?: ComboMaxRetries;
	readonly tags?: readonly string[];
}

export type ComboDefinition = ModelCombo;

export interface ResolvedCombo {
	readonly combo: ModelCombo;
	readonly source: ComboSource;
}

export interface ComboFileDocument {
	readonly version: 1;
	readonly combos: readonly ModelCombo[];
}

export type ComboValidationResult =
	| { readonly valid: true; readonly combo: ModelCombo }
	| { readonly valid: false; readonly errors: readonly string[] };

export interface ComboFileValidationResult {
	readonly valid: boolean;
	readonly combos: readonly ModelCombo[];
	readonly errors: readonly string[];
}

const COMBO_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Whether `name` is a valid lowercase combo identifier (`[a-z0-9][a-z0-9_-]{0,39}`). */
export function isValidComboName(name: string): boolean {
	return COMBO_NAME_PATTERN.test(name);
}

/**
 * Parse a user-supplied retry limit string (`"unlimited"`, `"inf"`, `"infinity"`, `"-1"`, or a non-negative integer).
 * Returns `undefined` when invalid.
 */
export function parseComboMaxRetries(raw: string): ComboMaxRetries | undefined {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return undefined;
	if (trimmed === "unlimited" || trimmed === "inf" || trimmed === "infinity" || trimmed === "-1") {
		return "unlimited";
	}
	if (/^\d+$/.test(trimmed)) {
		const parsed = Number.parseInt(trimmed, 10);
		if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
	}
	return undefined;
}

function validateStringArray(raw: unknown, fieldPath: string, errors: string[]): string[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) {
		errors.push(`${fieldPath}: expected an array of non-empty strings.`);
		return undefined;
	}
	const out: string[] = [];
	for (let i = 0; i < raw.length; i++) {
		const entry = raw[i];
		if (typeof entry !== "string" || entry.trim().length === 0) {
			errors.push(`${fieldPath}[${i}]: expected a non-empty string.`);
		} else {
			out.push(entry.trim());
		}
	}
	return out;
}

/** Validate a single raw model combo object and return either the normalized `ModelCombo` or actionable errors. */
export function validateComboDefinition(raw: unknown, pathPrefix = "combo"): ComboValidationResult {
	const errors: string[] = [];
	if (!isRecord(raw)) {
		return { valid: false, errors: [`${pathPrefix}: expected a JSON object.`] };
	}

	const rawName = typeof raw.name === "string" ? raw.name.trim() : "";
	if (!isValidComboName(rawName)) {
		errors.push(
			`${pathPrefix}.name: must match /^[a-z0-9][a-z0-9_-]{0,39}$/ (got ${JSON.stringify(raw.name ?? "")}).`,
		);
	}

	const rawDescription = typeof raw.description === "string" ? raw.description.trim() : "";
	if (!rawDescription) {
		errors.push(`${pathPrefix}.description: must be a non-empty string.`);
	}

	const tags = validateStringArray(raw.tags, `${pathPrefix}.tags`, errors);

	const roles: Record<string, string> = {};
	if (!isRecord(raw.modelRoles)) {
		errors.push(`${pathPrefix}.modelRoles: expected an object mapping role names to model specs.`);
	} else {
		const entries = Object.entries(raw.modelRoles);
		if (entries.length === 0) {
			errors.push(`${pathPrefix}.modelRoles: must contain at least one role assignment.`);
		}
		for (const [role, spec] of entries) {
			if (!role.trim() || typeof spec !== "string" || !spec.trim()) {
				errors.push(`${pathPrefix}.modelRoles.${role}: expected a non-empty model spec string.`);
			} else {
				roles[role.trim()] = spec.trim();
			}
		}
	}

	let defaultThinkingLevel: string | undefined;
	if (raw.defaultThinkingLevel !== undefined) {
		if (typeof raw.defaultThinkingLevel !== "string" || !raw.defaultThinkingLevel.trim()) {
			errors.push(`${pathPrefix}.defaultThinkingLevel: expected a non-empty string.`);
		} else {
			defaultThinkingLevel = raw.defaultThinkingLevel.trim();
		}
	}

	let fallbackChains: Record<string, readonly string[]> | undefined;
	if (raw.fallbackChains !== undefined) {
		if (!isRecord(raw.fallbackChains)) {
			errors.push(`${pathPrefix}.fallbackChains: expected an object mapping role names to model arrays.`);
		} else {
			fallbackChains = {};
			for (const [role, chain] of Object.entries(raw.fallbackChains)) {
				const parsed = validateStringArray(chain, `${pathPrefix}.fallbackChains.${role}`, errors);
				if (parsed && parsed.length > 0) {
					fallbackChains[role.trim()] = parsed;
				}
			}
		}
	}

	let maxRetries: ComboMaxRetries | undefined;
	if (raw.maxRetries !== undefined) {
		if (raw.maxRetries === "unlimited") {
			maxRetries = "unlimited";
		} else if (typeof raw.maxRetries === "number" && Number.isInteger(raw.maxRetries) && raw.maxRetries >= 0) {
			maxRetries = raw.maxRetries;
		} else {
			errors.push(
				`${pathPrefix}.maxRetries: expected "unlimited" or a non-negative integer (got ${JSON.stringify(raw.maxRetries)}).`,
			);
		}
	}

	if (errors.length > 0) return { valid: false, errors };
	return {
		valid: true,
		combo: {
			name: rawName,
			description: rawDescription,
			modelRoles: roles,
			...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
			...(fallbackChains && Object.keys(fallbackChains).length > 0 ? { fallbackChains } : {}),
			...(maxRetries !== undefined ? { maxRetries } : {}),
			...(tags && tags.length > 0 ? { tags } : {}),
		},
	};
}

/** Validate a parsed `combos.json` document (`{ version?: 1, combos: [...] }` or a bare array). */
export function validateComboFile(raw: unknown): ComboFileValidationResult {
	let rawEntries: unknown[];
	if (Array.isArray(raw)) {
		rawEntries = raw;
	} else if (isRecord(raw) && Array.isArray(raw.combos)) {
		if (raw.version !== undefined && raw.version !== 1) {
			return {
				valid: false,
				combos: [],
				errors: [`combos.json: unsupported schema version ${JSON.stringify(raw.version)} (expected 1).`],
			};
		}
		rawEntries = raw.combos;
	} else {
		return {
			valid: false,
			combos: [],
			errors: ['combos.json: expected `{ "version": 1, "combos": [...] }` or an array of model combo definitions.'],
		};
	}

	const combos: ModelCombo[] = [];
	const errors: string[] = [];
	const seen = new Set<string>();

	for (let i = 0; i < rawEntries.length; i++) {
		const res = validateComboDefinition(rawEntries[i], `combos[${i}]`);
		if (!res.valid) {
			errors.push(...res.errors);
			continue;
		}
		if (seen.has(res.combo.name)) {
			errors.push(`combos[${i}].name: duplicate combo name "${res.combo.name}".`);
			continue;
		}
		seen.add(res.combo.name);
		combos.push(res.combo);
	}

	return { valid: errors.length === 0, combos, errors };
}

/**
 * Validate an imported combo payload. Accepts everything {@link validateComboFile}
 * accepts, plus a single bare combo definition (the shape `mars combo export`
 * writes into a document, or a hand-written one-off combo).
 */
export function validateComboImport(raw: unknown): ComboFileValidationResult {
	if (!Array.isArray(raw) && !(isRecord(raw) && Array.isArray(raw.combos))) {
		const single = validateComboDefinition(raw, "combo");
		return {
			valid: single.valid,
			combos: single.valid ? [single.combo] : [],
			errors: single.valid ? [] : single.errors,
		};
	}
	return validateComboFile(raw);
}
