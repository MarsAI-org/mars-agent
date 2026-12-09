import * as path from "node:path";
import { hexToOklch, mixHex, oklchToHex, relativeLuminance } from "@marsai-org/utils";
import {
	auditThemeContrast,
	contrastPairsFor,
	contrastRatio,
	resolveSurfaceHex,
	resolveTokenHex,
	themeJsonIsLight,
} from "../src/theme/contrast";
import type { ColorValue, ThemeColor, ThemeJson } from "../src/theme/schema";

const THEME_DIR = path.join(import.meta.dir, "..", "src", "theme");
const DARK_PATH = path.join(THEME_DIR, "dark.json");
const LIGHT_PATH = path.join(THEME_DIR, "light.json");
const DEFAULTS_PATH = path.join(THEME_DIR, "defaults.json");

const checkOnly = process.argv.includes("--check");

const WHITE = "#ffffff";
const BLACK = "#000000";

interface Adjustment {
	readonly from: string;
	readonly to: string;
}

interface NormalizeResult {
	adjusted: number;
	warnings: string[];
}

interface FileResult extends NormalizeResult {
	current: string;
	next: string;
}

function clamp01(value: number): number {
	return Math.max(0, Math.min(1, value));
}

function countReferences(json: ThemeJson, name: string): number {
	let count = 0;
	const visit = (value: ColorValue | undefined) => {
		if (value === name) count++;
	};
	for (const value of Object.values((json.colors ?? {}) as Record<string, ColorValue>)) visit(value);
	for (const value of Object.values(json.vars ?? {})) visit(value);
	const terminal = json.terminal;
	if (terminal) {
		visit(terminal.background);
		visit(terminal.foreground);
		visit(terminal.chrome);
		visit(terminal.widget);
		for (const value of terminal.ansi ?? []) visit(value);
	}
	const exported = json.export;
	if (exported) {
		visit(exported.pageBg);
		visit(exported.cardBg);
		visit(exported.infoBg);
	}
	return count;
}

/**
 * Write the adjusted color where it costs least: a var referenced by exactly
 * one token keeps its indirection, everything else gets a token-local hex.
 */
function applyTokenValue(json: ThemeJson, token: ThemeColor, hex: string): void {
	const colors = json.colors as Record<string, ColorValue>;
	const raw = colors[token];
	const vars = json.vars;
	if (typeof raw === "string" && raw !== "" && !raw.startsWith("#") && vars?.[raw] !== undefined) {
		if (countReferences(json, raw) === 1) {
			vars[raw] = hex;
			return;
		}
	}
	colors[token] = hex;
}

interface Constraint {
	readonly surface: string;
	readonly min: number;
	readonly background: string;
	readonly direction: number;
}

/** Which extreme offers more contrast against this surface. */
function bestDirection(luminance: number): number {
	const toWhite = 1.05 / (luminance + 0.05);
	const toBlack = (luminance + 0.05) / 0.05;
	return toWhite >= toBlack ? 1 : -1;
}

/** Find the nearest lightness that satisfies every pair constraining `token`. */
function findContrastingColor(json: ThemeJson, token: ThemeColor, isLight: boolean): Adjustment | null {
	const from = resolveTokenHex(json, token, isLight);
	if (!from) return null;

	const constraints: Constraint[] = [];
	for (const pair of contrastPairsFor(token)) {
		const background = resolveSurfaceHex(json, pair.surface, isLight);
		const luminance = relativeLuminance(background);
		if (luminance === undefined) continue;
		constraints.push({
			surface: pair.surface,
			min: pair.min,
			background,
			direction: bestDirection(luminance),
		});
	}
	if (constraints.length === 0) return null;

	const passes = (hex: string, subset: readonly Constraint[]): boolean =>
		subset.every(constraint => contrastRatio(hex, constraint.background) >= constraint.min);

	if (passes(from, constraints)) return null;

	const base = hexToOklch(from);

	const tryDirection = (subset: readonly Constraint[], direction: number): string | null => {
		// Minimal lightness step: keep hue and chroma, step toward the readable end.
		for (let step = 1; step <= 100; step++) {
			const l = clamp01(base.l + direction * step * 0.01);
			const hex = oklchToHex({ l, c: base.c, h: base.h });
			if (passes(hex, subset)) return hex;
			if (l === 0 || l === 1) break;
		}

		// Chroma is fighting the extreme: fade it out while approaching black/white.
		const distance = direction > 0 ? 1 - base.l : base.l;
		for (let step = 1; step <= 100; step++) {
			const t = step / 100;
			const l = clamp01(base.l + direction * distance * t);
			const hex = oklchToHex({ l, c: base.c * (1 - t), h: base.h });
			if (passes(hex, subset)) return hex;
		}
		return null;
	};

	const search = (subset: readonly Constraint[]): string | null => {
		const directions = [...new Set(subset.map(constraint => constraint.direction))];
		const preferred = subset.find(constraint => constraint.surface === "statusLineBg")?.direction ?? directions[0]!;
		for (const direction of [preferred, ...directions.filter(value => value !== preferred)]) {
			const hex = tryDirection(subset, direction);
			if (hex) return hex;
		}
		return null;
	};

	// Prefer one color that satisfies every surface this token is drawn on.
	const all = search(constraints);
	if (all) return { from, to: all };

	// Opposite-luminance surfaces cannot share a color; the status line wins.
	const statusLine = constraints.filter(constraint => constraint.surface === "statusLineBg");
	const priority = statusLine.length > 0 ? statusLine : constraints.slice(0, 1);
	const partial = search(priority);
	if (partial) return { from, to: partial };

	const fallback = priority[0]!.direction > 0 ? WHITE : BLACK;
	return { from, to: fallback };
}

/** Add `thinkingMax` one step beyond `thinkingXhigh` so `max` is distinguishable. */
function ensureThinkingMax(json: ThemeJson, isLight: boolean): void {
	const colors = json.colors as Record<string, ColorValue>;
	if (colors.thinkingMax !== undefined) return;
	const xhigh = resolveTokenHex(json, "thinkingXhigh", isLight);
	if (!xhigh) return;
	const base = hexToOklch(xhigh);
	const direction = isLight ? -1 : 1;
	colors.thinkingMax = oklchToHex({ l: clamp01(base.l + direction * 0.08), c: base.c, h: base.h });
}

/** Add the documented `mdLink`/`text` blend as an explicit token. */
function ensureMdExtensionLink(json: ThemeJson, isLight: boolean): void {
	const colors = json.colors as Record<string, ColorValue>;
	if (colors.mdExtensionLink !== undefined) return;
	const link = resolveTokenHex(json, "mdLink", isLight);
	const text = resolveTokenHex(json, "text", isLight);
	if (!link || !text) return;
	colors.mdExtensionLink = mixHex(link, text, 0.55);
}

/** Make the exported HTML use the same ground, status surface and selection. */
function alignExport(json: ThemeJson, isLight: boolean): void {
	const exported = (json.export ??= {});
	const pageBg = resolveSurfaceHex(json, "ground", isLight);
	const cardBg = resolveSurfaceHex(json, "statusLineBg", isLight);
	const infoBg = resolveSurfaceHex(json, "selectedBg", isLight);
	if (pageBg) exported.pageBg = pageBg;
	if (cardBg) exported.cardBg = cardBg;
	if (infoBg) exported.infoBg = infoBg;
}

function normalizeTheme(json: ThemeJson, label: string): NormalizeResult {
	const isLight = themeJsonIsLight(json);
	const warnings: string[] = [];
	let adjusted = 0;

	// `link` was never a theme token; nothing reads it.
	delete (json.colors as Record<string, unknown>).link;

	ensureThinkingMax(json, isLight);
	ensureMdExtensionLink(json, isLight);

	// Several passes cover tokens whose adjustment changes which pairs fail.
	for (let pass = 0; pass < 4; pass++) {
		const violations = auditThemeContrast(json);
		if (violations.length === 0) break;
		let progress = false;
		for (const token of new Set(violations.map(violation => violation.token))) {
			const adjustment = findContrastingColor(json, token, isLight);
			if (!adjustment) continue;
			applyTokenValue(json, token, adjustment.to);
			adjusted++;
			progress = true;
		}
		if (!progress) break;
	}

	alignExport(json, isLight);

	const remaining = auditThemeContrast(json);
	if (remaining.length > 0) {
		warnings.push(`${label}: ${remaining.length} contrast pair(s) still below floor`);
	}
	return { adjusted, warnings };
}

function serialize(value: unknown): string {
	return `${JSON.stringify(value, null, "\t")}\n`;
}

async function load<T>(file: string): Promise<{ json: T; text: string }> {
	return { json: (await Bun.file(file).json()) as T, text: await Bun.file(file).text() };
}

async function commit(file: string, current: string, next: string): Promise<void> {
	if (current !== next && !checkOnly) await Bun.write(file, next);
}

async function main(): Promise<void> {
	const dark = await load<ThemeJson>(DARK_PATH);
	const light = await load<ThemeJson>(LIGHT_PATH);
	const defaults = await load<Record<string, ThemeJson>>(DEFAULTS_PATH);

	const darkResult = normalizeTheme(dark.json, "dark");
	const lightResult = normalizeTheme(light.json, "light");
	const defaultResults: NormalizeResult = { adjusted: 0, warnings: [] };
	for (const [name, json] of Object.entries(defaults.json)) {
		const result = normalizeTheme(json, name);
		defaultResults.adjusted += result.adjusted;
		defaultResults.warnings.push(...result.warnings);
	}

	const files: FileResult[] = [
		{ ...darkResult, current: dark.text, next: serialize(dark.json) },
		{ ...lightResult, current: light.text, next: serialize(light.json) },
		{ ...defaultResults, current: defaults.text, next: serialize(defaults.json) },
	];
	const names = ["dark.json", "light.json", "defaults.json"];

	let stale = false;
	const warnings: string[] = [];
	for (const [index, result] of files.entries()) {
		await commit(path.join(THEME_DIR, names[index]!), result.current, result.next);
		if (result.current !== result.next) stale = true;
		warnings.push(...result.warnings);
		console.log(`${names[index]}: ${result.adjusted} token(s) adjusted`);
	}

	const uniqueWarnings = [...new Set(warnings)];
	for (const warning of uniqueWarnings.slice(0, 40)) console.warn(`warning: ${warning}`);
	if (uniqueWarnings.length > 40) console.warn(`warning: … ${uniqueWarnings.length - 40} more`);

	if (checkOnly) {
		if (stale) {
			console.error("theme data is stale — run `bun run gen:themes`");
			process.exitCode = 1;
		} else {
			console.log("theme data is up to date");
		}
		return;
	}
	console.log(`normalized ${files.reduce((total, file) => total + file.adjusted, 0)} token(s)`);
}

await main();
