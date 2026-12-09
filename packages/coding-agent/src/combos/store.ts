/**
 * Layered persistence store for Mars Model Combos.
 *
 * Precedence order (highest wins on name collision):
 *   project (`<cwd>/.mars/combos.json`) > global (`<agentDir>/combos.json`)
 *
 * Uses `Bun.file` + `isEnoent` + `Bun.write` (zero `file.exists()` TOCTOU races).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, LEGACY_CONFIG_DIR_NAME } from "@marsai-org/utils";
import { getAgentDir } from "@marsai-org/utils/dirs";
import {
	type ComboFileDocument,
	type ComboSource,
	isValidComboName,
	type ModelCombo,
	type ResolvedCombo,
	validateComboDefinition,
	validateComboFile,
	validateComboImport,
} from "./schema";

export type ComboWriteScope = ComboSource;

export interface ComboStoreContext {
	readonly cwd: string;
	readonly agentDir?: string;
}

export interface ComboFileCheckReport {
	readonly scope: ComboWriteScope;
	readonly filePath: string;
	readonly exists: boolean;
	readonly valid: boolean;
	readonly count: number;
	readonly errors: readonly string[];
}

const COMBOS_FILENAME = "combos.json";

/** Resolve the JSON file path for a given combo storage scope. */
export function getComboFilePath(ctx: ComboStoreContext, scope: ComboWriteScope): string {
	if (scope === "project") {
		return path.join(ctx.cwd, ".mars", COMBOS_FILENAME);
	}
	return path.join(ctx.agentDir ?? getAgentDir(), COMBOS_FILENAME);
}

/** Canonical write target first, then the pre-rebrand project file. */
function getComboReadPaths(ctx: ComboStoreContext, scope: ComboWriteScope): string[] {
	const canonical = getComboFilePath(ctx, scope);
	if (scope === "global") return [canonical];
	return [canonical, path.join(ctx.cwd, LEGACY_CONFIG_DIR_NAME, COMBOS_FILENAME)];
}

/**
 * Read one scope's combos, canonical first. A name present in both files takes
 * the canonical definition; a legacy-only combo still resolves.
 */
async function readComboLayer(
	ctx: ComboStoreContext,
	scope: ComboWriteScope,
): Promise<{ combos: readonly ModelCombo[]; errors: readonly string[] }> {
	const byName = new Map<string, ModelCombo>();
	const errors: string[] = [];
	for (const filePath of getComboReadPaths(ctx, scope)) {
		const read = await readComboFileRaw(filePath);
		if (read.errors.length > 0) errors.push(...read.errors);
		for (const combo of read.combos) {
			if (!byName.has(combo.name)) byName.set(combo.name, combo);
		}
	}
	return { combos: [...byName.values()], errors };
}

async function readComboFileRaw(
	filePath: string,
): Promise<{ exists: boolean; combos: readonly ModelCombo[]; errors: readonly string[] }> {
	let text: string;
	try {
		text = await Bun.file(filePath).text();
	} catch (err) {
		if (isEnoent(err)) {
			return { exists: false, combos: [], errors: [] };
		}
		const detail = err instanceof Error ? err.message : String(err);
		return { exists: true, combos: [], errors: [`Failed to read ${filePath}: ${detail}`] };
	}

	if (!text.trim()) {
		return { exists: true, combos: [], errors: [] };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		return { exists: true, combos: [], errors: [`Invalid JSON in ${filePath}: ${detail}`] };
	}

	const validated = validateComboFile(parsed);
	return { exists: true, combos: validated.combos, errors: validated.errors };
}

async function writeComboFile(filePath: string, combos: readonly ModelCombo[]): Promise<void> {
	const doc: ComboFileDocument = {
		version: 1,
		combos: [...combos].sort((a, b) => a.name.localeCompare(b.name)),
	};
	await Bun.write(filePath, `${JSON.stringify(doc, null, 2)}\n`);
}

/** Serializes read-modify-write cycles for one combos file within this process. */
const fileLocks = new Map<string, Promise<void>>();

async function withFileLock<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
	const previous = fileLocks.get(filePath) ?? Promise.resolve();
	const next = previous.catch(() => undefined).then(operation);
	const tail = next.then(
		() => undefined,
		() => undefined,
	);
	fileLocks.set(filePath, tail);
	try {
		return await next;
	} finally {
		if (fileLocks.get(filePath) === tail) fileLocks.delete(filePath);
	}
}

function readComboFileSyncRaw(filePath: string): { exists: boolean; combos: readonly ModelCombo[] } {
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf8");
	} catch (err) {
		if (isEnoent(err)) return { exists: false, combos: [] };
		return { exists: false, combos: [] };
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		const validated = validateComboFile(parsed);
		return { exists: true, combos: validated.combos };
	} catch {
		return { exists: true, combos: [] };
	}
}

/** One scope's combos for the synchronous reader, canonical-first over legacy. */
function readComboLayerSync(ctx: ComboStoreContext, scope: ComboWriteScope): readonly ModelCombo[] {
	const byName = new Map<string, ModelCombo>();
	for (const filePath of getComboReadPaths(ctx, scope)) {
		for (const combo of readComboFileSyncRaw(filePath).combos) {
			if (!byName.has(combo.name)) byName.set(combo.name, combo);
		}
	}
	return [...byName.values()];
}

/**
 * Synchronous variant of {@link listCombos} for synchronous TUI overlay mount
 * paths (`/model` hub and `Alt+P` picker).
 */
export function listCombosSync(ctx: ComboStoreContext): ResolvedCombo[] {
	const byName = new Map<string, ResolvedCombo>();

	for (const combo of readComboLayerSync(ctx, "global")) {
		byName.set(combo.name, { combo, source: "global" });
	}
	for (const combo of readComboLayerSync(ctx, "project")) {
		byName.set(combo.name, { combo, source: "project" });
	}

	return [...byName.values()].sort((a, b) => a.combo.name.localeCompare(b.combo.name));
}

/**
 * List all resolved model combos across `global` and `project` layers
 * with precedence `project > global`.
 */
export async function listCombos(ctx: ComboStoreContext): Promise<ResolvedCombo[]> {
	const byName = new Map<string, ResolvedCombo>();

	const [globalRead, projectRead] = await Promise.all([readComboLayer(ctx, "global"), readComboLayer(ctx, "project")]);

	for (const combo of globalRead.combos) {
		byName.set(combo.name, { combo, source: "global" });
	}
	for (const combo of projectRead.combos) {
		byName.set(combo.name, { combo, source: "project" });
	}

	const items = [...byName.values()];
	const sourceRank: Record<ComboSource, number> = { project: 0, global: 1 };
	items.sort((a, b) => {
		const rankDiff = sourceRank[a.source] - sourceRank[b.source];
		if (rankDiff !== 0) return rankDiff;
		return a.combo.name.localeCompare(b.combo.name);
	});
	return items;
}

/** Resolve a single model combo by exact name (case-insensitive normalized to lowercase). */
export async function getCombo(ctx: ComboStoreContext, name: string): Promise<ResolvedCombo | undefined> {
	const target = name.trim().toLowerCase();
	if (!target) return undefined;
	const all = await listCombos(ctx);
	return all.find(entry => entry.combo.name === target);
}

/** Resolve one combo inside a specific layer, even when the other layer shadows it. */
export async function getComboInScope(
	ctx: ComboStoreContext,
	name: string,
	scope: ComboWriteScope,
): Promise<ModelCombo | undefined> {
	const target = name.trim().toLowerCase();
	if (!target) return undefined;
	const read = await readComboLayer(ctx, scope);
	return read.combos.find(combo => combo.name === target);
}

/** Every combo saved in one layer, in file order. */
export async function listCombosInScope(
	ctx: ComboStoreContext,
	scope: ComboWriteScope,
): Promise<readonly ModelCombo[]> {
	return (await readComboLayer(ctx, scope)).combos;
}

/**
 * A portable document for one combo, ready for `JSON.stringify`. The same
 * `combos.json` shape means an exported document can be dropped into a repo or
 * re-imported verbatim.
 */
export function exportComboDocument(combo: ModelCombo): ComboFileDocument {
	return { version: 1, combos: [combo] };
}

export interface ComboImportResult {
	/** Every combo written, in input order. */
	readonly saved: readonly ModelCombo[];
	/** Names not present in the target scope before the import. */
	readonly added: readonly ModelCombo[];
	/** Existing names the import replaced. */
	readonly updated: readonly ModelCombo[];
	/** Validation failures; when non-empty nothing was written. */
	readonly errors: readonly string[];
	/** File the combos were written to. */
	readonly path: string;
}

/**
 * Validate a portable payload (a `combos.json` document, an array, or a single
 * combo) and upsert every valid entry into `global` or `project` storage.
 *
 * All-or-nothing: a single invalid entry aborts the import so a shared file
 * cannot leave a half-applied set behind. Re-importing an existing name updates
 * it in place, which is what makes export → edit → import a safe round trip.
 */
export async function importCombos(
	ctx: ComboStoreContext,
	raw: unknown,
	scope: ComboWriteScope = "global",
): Promise<ComboImportResult> {
	const path = getComboFilePath(ctx, scope);
	const validated = validateComboImport(raw);
	if (!validated.valid) {
		return { saved: [], added: [], updated: [], errors: validated.errors, path };
	}
	const existing = new Set((await listCombosInScope(ctx, scope)).map(combo => combo.name));
	const saved: ModelCombo[] = [];
	const added: ModelCombo[] = [];
	const updated: ModelCombo[] = [];
	for (const combo of validated.combos) {
		const result = await saveCombo(ctx, combo, scope);
		saved.push(result.combo);
		(existing.has(result.combo.name) ? updated : added).push(result.combo);
	}
	return { saved, added, updated, errors: [], path };
}

/** Validate and upsert a model combo definition into `global` or `project` storage. */
export async function saveCombo(
	ctx: ComboStoreContext,
	combo: ModelCombo,
	scope: ComboWriteScope = "global",
): Promise<{ path: string; combo: ModelCombo }> {
	const validated = validateComboDefinition(combo);
	if (!validated.valid) {
		throw new Error(`Invalid combo definition:\n- ${validated.errors.join("\n- ")}`);
	}
	const filePath = getComboFilePath(ctx, scope);
	return withFileLock(filePath, async () => {
		const existing = await readComboFileRaw(filePath);
		if (existing.exists && existing.errors.length > 0) {
			throw new Error(
				`Cannot save combo because ${filePath} has validation errors:\n- ${existing.errors.join("\n- ")}`,
			);
		}
		const next = existing.combos.filter(item => item.name !== validated.combo.name);
		next.push(validated.combo);
		await writeComboFile(filePath, next);
		return { path: filePath, combo: validated.combo };
	});
}

/** Delete a saved model combo by name from `global` or `project` storage. */
export async function deleteCombo(
	ctx: ComboStoreContext,
	name: string,
	scope: ComboWriteScope = "global",
): Promise<{ deleted: boolean; path: string }> {
	const target = name.trim().toLowerCase();
	const filePath = getComboFilePath(ctx, scope);
	const legacyPath = scope === "project" ? path.join(ctx.cwd, LEGACY_CONFIG_DIR_NAME, COMBOS_FILENAME) : undefined;

	const removeFrom = (p: string) =>
		withFileLock(p, async () => {
			const existing = await readComboFileRaw(p);
			if (!existing.exists) return false;
			// Rewriting a partially invalid file would silently drop the entries the
			// validator rejected; refuse instead, matching save/rename.
			if (existing.errors.length > 0) {
				throw new Error(
					`Cannot delete combo because ${p} has validation errors:\n- ${existing.errors.join("\n- ")}`,
				);
			}
			const next = existing.combos.filter(item => item.name !== target);
			if (next.length === existing.combos.length) return false;
			await writeComboFile(p, next);
			return true;
		});

	// A name present in both project files must leave both, or the shadowed
	// legacy copy resurfaces the moment the canonical one is deleted. Validate
	// the legacy file before touching either so a bad shadow file cannot strand
	// the delete halfway.
	if (legacyPath) {
		const legacy = await readComboFileRaw(legacyPath);
		if (legacy.exists && legacy.errors.length > 0) {
			throw new Error(
				`Cannot delete combo because ${legacyPath} has validation errors:\n- ${legacy.errors.join("\n- ")}`,
			);
		}
	}
	const canonicalDeleted = await removeFrom(filePath);
	const legacyDeleted = legacyPath ? await removeFrom(legacyPath) : false;
	return { deleted: canonicalDeleted || legacyDeleted, path: filePath };
}

/**
 * Rename a saved model combo within `global` or `project` storage.
 * Returns the renamed `ResolvedCombo`, or `null` if `oldName` does not exist in `scope`.
 * Throws if `newName` is invalid or already exists in `scope`.
 */
export async function renameCombo(
	ctx: ComboStoreContext,
	oldName: string,
	newName: string,
	scope: ComboWriteScope = "global",
): Promise<ResolvedCombo | null> {
	const from = oldName.trim().toLowerCase();
	const to = newName.trim().toLowerCase();
	if (!to || !isValidComboName(to)) {
		throw new Error(`Invalid combo name "${newName}". Use lowercase letters, digits, '-' or '_' (max 40 chars).`);
	}
	const filePath = getComboFilePath(ctx, scope);
	return withFileLock(filePath, async () => {
		const existing = await readComboFileRaw(filePath);
		if (!existing.exists) return null;
		if (existing.errors.length > 0) {
			throw new Error(
				`Cannot rename combo because ${filePath} has validation errors:\n- ${existing.errors.join("\n- ")}`,
			);
		}
		const targetIndex = existing.combos.findIndex(item => item.name === from);
		if (targetIndex === -1) return null;
		if (from === to) {
			return { combo: existing.combos[targetIndex]!, source: scope };
		}
		if (existing.combos.some(item => item.name === to)) {
			throw new Error(`Model combo "${to}" already exists in ${scope} store.`);
		}
		const renamed: ModelCombo = {
			...existing.combos[targetIndex]!,
			name: to,
		};
		const next = existing.combos.map((item, idx) => (idx === targetIndex ? renamed : item));
		await writeComboFile(filePath, next);
		return { combo: renamed, source: scope };
	});
}

/** Validate both global and project `combos.json` files (used by `mars combo validate`). */
export async function validateComboFiles(ctx: ComboStoreContext): Promise<ComboFileCheckReport[]> {
	const scopes: readonly ComboWriteScope[] = ["global", "project"];
	const reports: ComboFileCheckReport[] = [];
	for (const scope of scopes) {
		const filePath = getComboFilePath(ctx, scope);
		const read = await readComboFileRaw(filePath);
		reports.push({
			scope,
			filePath,
			exists: read.exists,
			valid: read.errors.length === 0,
			count: read.combos.length,
			errors: read.errors,
		});
	}
	return reports;
}
