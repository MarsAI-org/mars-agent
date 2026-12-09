import { colorLuma, relativeLuminance } from "@marsai-org/utils";
import { resolveToHex, resolveVarRefs } from "./color";
import type { ColorValue, ThemeBg, ThemeColor, ThemeJson } from "./schema";

/** WCAG AA floor for body text. */
export const BODY_CONTRAST = 4.5;
/** WCAG floor for emphasis/secondary text and UI glyphs. */
export const EMPHASIS_CONTRAST = 3;

/** A foreground token and the surface it is actually drawn on. */
export interface ContrastPair {
	readonly token: ThemeColor;
	readonly surface: "ground" | ThemeBg;
	readonly min: number;
}

/**
 * The token→surface pairs the appearance contract covers. Decorative tokens
 * (`statusLineSep`, `mdHr`, `mdQuoteBorder`, `mdCodeBlockBorder`,
 * `toolDiffContext`, borders) are intentionally absent: they are quiet rules,
 * not text.
 */
export const THEME_CONTRAST_PAIRS: readonly ContrastPair[] = [
	// Chat and markdown prose on the terminal ground.
	{ token: "text", surface: "ground", min: BODY_CONTRAST },
	{ token: "mdHeading", surface: "ground", min: BODY_CONTRAST },
	{ token: "mdLink", surface: "ground", min: BODY_CONTRAST },
	{ token: "mdExtensionLink", surface: "ground", min: BODY_CONTRAST },
	{ token: "mdCode", surface: "ground", min: BODY_CONTRAST },
	{ token: "mdCodeBlock", surface: "ground", min: BODY_CONTRAST },
	{ token: "mdQuote", surface: "ground", min: BODY_CONTRAST },
	{ token: "mdListBullet", surface: "ground", min: BODY_CONTRAST },
	{ token: "thinkingText", surface: "ground", min: BODY_CONTRAST },

	// Syntax highlighting.
	{ token: "syntaxComment", surface: "ground", min: BODY_CONTRAST },
	{ token: "syntaxKeyword", surface: "ground", min: BODY_CONTRAST },
	{ token: "syntaxFunction", surface: "ground", min: BODY_CONTRAST },
	{ token: "syntaxVariable", surface: "ground", min: BODY_CONTRAST },
	{ token: "syntaxString", surface: "ground", min: BODY_CONTRAST },
	{ token: "syntaxNumber", surface: "ground", min: BODY_CONTRAST },
	{ token: "syntaxType", surface: "ground", min: BODY_CONTRAST },
	{ token: "syntaxOperator", surface: "ground", min: BODY_CONTRAST },
	{ token: "syntaxPunctuation", surface: "ground", min: BODY_CONTRAST },

	// Message bubbles.
	{ token: "userMessageText", surface: "userMessageBg", min: BODY_CONTRAST },
	{ token: "customMessageText", surface: "customMessageBg", min: BODY_CONTRAST },
	{ token: "customMessageLabel", surface: "customMessageBg", min: BODY_CONTRAST },

	// Tool cards.
	{ token: "toolTitle", surface: "toolPendingBg", min: BODY_CONTRAST },
	{ token: "toolOutput", surface: "toolPendingBg", min: BODY_CONTRAST },
	{ token: "toolTitle", surface: "toolSuccessBg", min: BODY_CONTRAST },
	{ token: "toolOutput", surface: "toolSuccessBg", min: BODY_CONTRAST },
	{ token: "toolTitle", surface: "toolErrorBg", min: BODY_CONTRAST },
	{ token: "toolOutput", surface: "toolErrorBg", min: BODY_CONTRAST },
	{ token: "toolDiffAdded", surface: "toolSuccessBg", min: BODY_CONTRAST },
	{ token: "toolDiffRemoved", surface: "toolErrorBg", min: BODY_CONTRAST },

	// Status line values.
	{ token: "statusLineModel", surface: "statusLineBg", min: BODY_CONTRAST },
	{ token: "statusLinePath", surface: "statusLineBg", min: BODY_CONTRAST },
	{ token: "statusLineContext", surface: "statusLineBg", min: BODY_CONTRAST },
	{ token: "statusLineSpend", surface: "statusLineBg", min: BODY_CONTRAST },
	{ token: "statusLineCost", surface: "statusLineBg", min: BODY_CONTRAST },
	{ token: "statusLineOutput", surface: "statusLineBg", min: BODY_CONTRAST },
	{ token: "statusLineSubagents", surface: "statusLineBg", min: BODY_CONTRAST },
	{ token: "statusLineGitClean", surface: "statusLineBg", min: BODY_CONTRAST },
	{ token: "statusLineGitDirty", surface: "statusLineBg", min: BODY_CONTRAST },
	{ token: "statusLineStaged", surface: "statusLineBg", min: BODY_CONTRAST },
	{ token: "statusLineDirty", surface: "statusLineBg", min: BODY_CONTRAST },
	{ token: "statusLineUntracked", surface: "statusLineBg", min: BODY_CONTRAST },

	// Secondary text. The brand `accent` is each palette's identity and is not
	// lightness-shifted; dedicated tokens (`statusLineModel`, `mdHeading`, …)
	// carry its readable text roles.
	{ token: "muted", surface: "ground", min: EMPHASIS_CONTRAST },
	{ token: "dim", surface: "ground", min: EMPHASIS_CONTRAST },
	{ token: "muted", surface: "userMessageBg", min: EMPHASIS_CONTRAST },
	{ token: "muted", surface: "statusLineBg", min: EMPHASIS_CONTRAST },
	{ token: "dim", surface: "statusLineBg", min: EMPHASIS_CONTRAST },
];

/** Pair list keyed by token, including pairs that already pass. */
const PAIRS_BY_TOKEN = new Map<ThemeColor, readonly ContrastPair[]>();
for (const pair of THEME_CONTRAST_PAIRS) {
	const list = PAIRS_BY_TOKEN.get(pair.token);
	PAIRS_BY_TOKEN.set(pair.token, list ? [...list, pair] : [pair]);
}

/** Every pair that constrains `token`. */
export function contrastPairsFor(token: ThemeColor): readonly ContrastPair[] {
	return PAIRS_BY_TOKEN.get(token) ?? [];
}

/** Normalized `#rrggbb` for a resolved theme value, or "" when it cannot be parsed. */
function toHex(value: string | number, isLight: boolean): string {
	const resolved = resolveToHex(value, isLight);
	const normalized = Bun.color(resolved, "hex");
	return normalized ?? (resolved.startsWith("#") ? resolved : "");
}

/** The theme is light when its status-line background is. */
export function themeJsonIsLight(json: ThemeJson): boolean {
	const raw = resolveVarRefs(json.colors.statusLineBg as ColorValue, json.vars ?? {});
	const luma = colorLuma(toHex(raw, false));
	return luma !== undefined && luma > 0.5;
}

/** Resolve one color token to `#rrggbb`; empty values use the terminal foreground. */
export function resolveTokenHex(json: ThemeJson, token: ThemeColor, isLight: boolean): string {
	const raw = json.colors[token];
	if (raw === undefined) return "";
	if (raw === "") return toHex(resolveVarRefs(json.terminal?.foreground ?? "", json.vars ?? {}), isLight);
	const resolved = resolveVarRefs(raw, json.vars ?? {});
	return toHex(resolved, isLight);
}

/** Resolve a background surface (`ground` is `terminal.background`). */
export function resolveSurfaceHex(json: ThemeJson, surface: "ground" | ThemeBg, isLight: boolean): string {
	if (surface === "ground") {
		return toHex(resolveVarRefs(json.terminal?.background ?? "", json.vars ?? {}), isLight);
	}
	const raw = json.colors[surface];
	if (raw === undefined || raw === "")
		return toHex(resolveVarRefs(json.terminal?.background ?? "", json.vars ?? {}), isLight);
	return toHex(resolveVarRefs(raw, json.vars ?? {}), isLight);
}

/** WCAG contrast ratio between two `#rrggbb` colors; 0 when either is unparseable. */
export function contrastRatio(foreground: string, background: string): number {
	const a = relativeLuminance(foreground);
	const b = relativeLuminance(background);
	if (a === undefined || b === undefined) return 0;
	return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export interface ContrastViolation {
	readonly token: ThemeColor;
	readonly surface: "ground" | ThemeBg;
	readonly ratio: number;
	readonly min: number;
	readonly foreground: string;
	readonly background: string;
}

/** Every pair in `THEME_CONTRAST_PAIRS` that misses its floor for this theme. */
export function auditThemeContrast(json: ThemeJson): ContrastViolation[] {
	const isLight = themeJsonIsLight(json);
	const violations: ContrastViolation[] = [];
	for (const pair of THEME_CONTRAST_PAIRS) {
		// An empty message token is contrast-adaptive at render time (the better
		// of black/white against the bubble), so that pair cannot fail.
		if (json.colors[pair.token] === "" && pair.surface !== "ground" && pair.surface !== "statusLineBg") {
			continue;
		}
		const foreground = resolveTokenHex(json, pair.token, isLight);
		const background = resolveSurfaceHex(json, pair.surface, isLight);
		if (!foreground || !background) continue;
		const ratio = contrastRatio(foreground, background);
		if (ratio < pair.min) {
			violations.push({ token: pair.token, surface: pair.surface, ratio, min: pair.min, foreground, background });
		}
	}
	return violations;
}
