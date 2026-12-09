import { centerLine, visibleWidth } from "../../utils";
import { padToWidth } from "../../render/utils";
import { APP_NAME, VERSION } from "@marsai-org/utils";
import { gradientEscape, gradientLogo, lockupNode, MARS_LOGO, type ShineConfig } from "../../prompt/welcome";
import { theme } from "../../theme/theme";
import { formatKeyHint } from "../../app-keybindings";
import { col, kbd, keyed, node, row, span, text } from "../../native/describe";
import type { NativeNode } from "../../native/node";

export const SETUP_SPLASH_MS = 2600;
export const SETUP_TICK_MS = 33;

/**
 * Brand mark at 2x: expand each half-block glyph semantically into two solid
 * full-block rows and double horizontally so edges, eyes, and feet stay crisp
 * instead of forming striped half-block artifacts.
 */
const LARGE_LOGO = MARS_LOGO.flatMap(line => {
	let top = "";
	let bottom = "";
	for (const char of line) {
		if (char === "█") {
			top += "██";
			bottom += "██";
		} else if (char === "▀") {
			top += "██";
			bottom += "  ";
		} else if (char === "▄") {
			top += "  ";
			bottom += "██";
		} else {
			top += "  ";
			bottom += "  ";
		}
	}
	return [top, bottom];
});
const LOGO_WIDTH = Math.max(...LARGE_LOGO.map(line => visibleWidth(line)));
const LOGO_HEIGHT = LARGE_LOGO.length;
const RESET = "\x1b[0m";

/** Full scene needs comfortable room; below this we drop to a centered mark. */
const MIN_SCENE_WIDTH = 56;
const MIN_SCENE_HEIGHT = 22;

/** Skip affordance; built at render time so it follows the live symbol preset. */
function skipHint(): string {
	return `press ${formatKeyHint("enter")} to skip`;
}

function starAt(x: number, y: number, frame: number): string {
	const hash = (x * 73856093) ^ (y * 19349663) ^ (frame * 83492791);
	const bucket = Math.abs(hash) % 97;
	const ascii = theme.getSymbolPreset() === "ascii";
	if (bucket === 0) return theme.fg("accent", ascii ? "*" : "✦");
	if (bucket === 1) return theme.fg("muted", ascii ? "." : "·");
	return " ";
}

export function renderStarfield(width: number, height: number, frame: number): string[] {
	const lines: string[] = [];
	for (let y = 0; y < height; y++) {
		let line = "";
		for (let x = 0; x < width; x++) {
			line += starAt(x, y, frame >> 3);
		}
		lines.push(line);
	}
	return lines;
}

/** Continuous diagonal gradient position (bottom-left → top-right) across the whole screen. */
function screenGradientT(x: number, y: number, width: number, height: number, phase: number): number {
	const span = Math.max(1, width + height - 1);
	const base = (x + (height - 1 - y)) / span;
	return (((base + phase) % 1) + 1) % 1;
}

/** Twinkling sparkle for the upper "sky". Returns a styled glyph, or null for empty space. */
function skyGlyph(x: number, y: number, frame: number): string | null {
	const hash = (x * 73856093) ^ (y * 19349663) ^ (frame * 83492791);
	const bucket = Math.abs(hash) % 150;
	const ascii = theme.getSymbolPreset() === "ascii";
	if (bucket === 0) return theme.fg("accent", ascii ? "*" : "✦");
	if (bucket === 1) return theme.fg("border", ascii ? "+" : "✧");
	if (bucket === 2) return theme.fg("border", ascii ? "." : "·");
	return null;
}

/** Static value-jitter in [0,1) that softens the water's threshold banding. */
function waterJitter(x: number, y: number): number {
	let h = Math.imul(x, 374761393) + Math.imul(y, 668265263);
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	h ^= h >>> 16;
	return (h >>> 0) / 4294967296;
}

/**
 * Time-invariant terms of the Mars orbital horizon for one screen size:
 * concentric planetary contour arcs and dust-ridge ripples radiate downward
 * from beneath the brand mark, fading smoothly toward the edges and bottom.
 */
interface HorizonField {
	readonly width: number;
	readonly height: number;
	readonly horizonTop: number;
	/** Per cell (row-major from `horizonTop`): elliptic orbital radius. */
	readonly orbit: Float64Array;
	/** Per cell: gentle Martian ridge wave. */
	readonly ridge: Float64Array;
	/** Per cell: `(waterJitter(x, y) - 0.5) * 0.05`. */
	readonly jitter: Float64Array;
	/** Per column: horizontal edge falloff. */
	readonly edge: Float64Array;
	/** Per horizon row: downward fade. */
	readonly fade: Float64Array;
}

let horizonField: HorizonField | undefined;

function getHorizonField(width: number, height: number, cx: number, horizonTop: number): HorizonField {
	const cached = horizonField;
	if (cached && cached.width === width && cached.height === height && cached.horizonTop === horizonTop) return cached;
	const horizonHeight = Math.max(1, height - horizonTop);
	const rows = Math.max(0, height - horizonTop);
	const orbit = new Float64Array(rows * width);
	const ridge = new Float64Array(rows * width);
	const jitter = new Float64Array(rows * width);
	const edge = new Float64Array(width);
	const fade = new Float64Array(rows);
	for (let x = 0; x < width; x++) edge[x] = Math.max(0, 1 - Math.abs(x - cx) / (width * 0.52)) ** 0.75;
	for (let row = 0; row < rows; row++) {
		const y = horizonTop + row;
		const dy = y - horizonTop;
		fade[row] = Math.max(0, 1 - (dy / horizonHeight) * 0.62);
		for (let x = 0; x < width; x++) {
			const i = row * width + x;
			const dx = (x - cx) / 2.6;
			const ellipY = dy * 1.45;
			orbit[i] = Math.sqrt(dx * dx + ellipY * ellipY) * 0.62;
			ridge[i] = x * 0.14 + dy * 0.35;
			jitter[i] = (waterJitter(x, y) - 0.5) * 0.05;
		}
	}
	horizonField = { width, height, horizonTop, orbit, ridge, jitter, edge, fade };
	return horizonField;
}

/** Mars orbital contour glyph for a field intensity; undefined below the floor. */
function horizonChar(amp: number, ascii: boolean): string | undefined {
	if (ascii) {
		if (amp > 0.68) return "=";
		if (amp > 0.52) return "-";
		if (amp > 0.34) return ".";
		return undefined;
	}
	if (amp > 0.68) return "━";
	if (amp > 0.54) return "─";
	if (amp > 0.38) return "╌";
	if (amp > 0.25) return "·";
	return undefined;
}

/** Reused cell grid; resized when the screen changes. */
let splashCells: string[][] = [];

function resetCells(width: number, height: number): string[][] {
	if (splashCells.length !== height || splashCells[0]?.length !== width) {
		// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
		splashCells = Array.from({ length: height }, () => new Array<string>(width).fill(" "));
	} else {
		for (const row of splashCells) row.fill(" ");
	}
	return splashCells;
}

/** Per-frame gradient escapes, one per screen diagonal (the gradient only varies along it). */
let diagonalEscapes: (string | undefined)[] = [];

/**
 * Animated Mars setup splash: the pixel-art Mars mark rendered with the live
 * terracotta diagonal gradient + shine sweep, rising above an animated Mars
 * orbital contour horizon under a faint twinkling starfield.
 */
export function renderSetupSplash(width: number, height: number, elapsedMs: number): string[] {
	const w = Math.max(1, width);
	const h = Math.max(1, height);
	const progress = Math.max(0, Math.min(1, elapsedMs / SETUP_SPLASH_MS));
	const phase = progress * 1.8;
	const shine: ShineConfig = { pos: (progress * 2.5) % 1, strength: Math.max(0, 1 - progress * 0.35) };

	if (w < MIN_SCENE_WIDTH || h < MIN_SCENE_HEIGHT) return renderCompactSplash(w, h, phase, shine);

	const frame = Math.floor(elapsedMs / SETUP_TICK_MS);
	const cx = Math.floor(w / 2);
	const surfaceTime = frame * 0.13;

	const cells = resetCells(w, h);
	const put = (x: number, y: number, glyph: string): void => {
		if (y >= 0 && y < h && x >= 0 && x < w) cells[y][x] = glyph;
	};
	// Every cell on a diagonal shares one gradient position, so resolve each
	// escape once per frame instead of once per cell.
	const diagonals = w + h - 1;
	if (diagonalEscapes.length !== diagonals) diagonalEscapes = Array.from({ length: diagonals });
	else diagonalEscapes.fill(undefined);
	const escapes = diagonalEscapes;
	const gradient = (x: number, y: number): string => {
		const d = x + (h - 1 - y);
		let escape = escapes[d];
		if (escape === undefined) {
			escape = gradientEscape(screenGradientT(x, y, w, h, phase), shine);
			escapes[d] = escape;
		}
		return escape;
	};

	const hx = Math.floor((w - LOGO_WIDTH) / 2);
	const hy = Math.max(2, Math.floor(h * 0.16));
	const horizonTop = hy + LOGO_HEIGHT;
	const ascii = theme.getSymbolPreset() === "ascii";

	// 1. Mars orbital contour horizon (shares the screen-wide terracotta gradient with the mark)
	const field = getHorizonField(w, h, cx, horizonTop);
	const tRidge = surfaceTime * 0.65;
	for (let y = horizonTop; y < h; y++) {
		const row = y - horizonTop;
		const fade = field.fade[row];
		for (let x = 0; x < w; x++) {
			const i = row * w + x;
			const contour = 0.72 * Math.sin(field.orbit[i] - surfaceTime) + 0.28 * Math.sin(field.ridge[i] - tRidge);
			const level = 0.5 + 0.5 * contour;
			const char = horizonChar(level * field.edge[x] * fade + field.jitter[i], ascii);
			if (char) cells[y][x] = gradient(x, y) + char + RESET;
		}
	}
	// 2. twinkling starfield in the sky above the horizon
	for (let y = 0; y < horizonTop - 1; y++) {
		for (let x = 0; x < w; x++) {
			const star = skyGlyph(x, y, frame >> 3);
			if (star) put(x, y, star);
		}
	}
	// 3. hero — the brand mark with the live gradient + shine sweep
	LARGE_LOGO.forEach((line, row) => {
		let col = 0;
		for (const ch of line) {
			const x = hx + col;
			const y = hy + row;
			if (ch !== " " && y >= 0 && y < h && x >= 0 && x < w) cells[y][x] = gradient(x, y) + ch + RESET;
			col++;
		}
	});
	// 4. skip hint on a cleared strip at the bottom so it stays legible over the water
	const hint = skipHint();
	const hintWidth = visibleWidth(hint);
	const hintStart = Math.floor((w - hintWidth) / 2);
	const hintRow = h - 1;
	for (let x = hintStart - 1; x <= hintStart + hintWidth; x++) put(x, hintRow, " ");
	let col = hintStart;
	for (const ch of hint) put(col++, hintRow, ch === " " ? " " : theme.fg("dim", ch));

	return cells.map(row => row.join(""));
}

let splashNode: NativeNode | undefined;

/**
 * Native splash: mars's lockup as the welcome draws it (the builtin mark
 * drawing on beside the wordmark and version), centered, and a quiet Enter
 * hint pinned to the bottom. The water and starfield are cell paintings with
 * no semantic counterpart. A click anywhere sends `skip`.
 */
export function describeSetupSplash(): NativeNode {
	splashNode ??= col(
		[
			node("spacer", { grow: 1 }, undefined, "top"),
			lockupNode(VERSION),
			node("spacer", { grow: 1 }, undefined, "bottom"),
			keyed(
				row([text([span("Press", "muted")]), kbd("enter"), text([span("to begin", "muted")])], {
					align: "center",
					gap: "xs",
					role: "omp.setup.hint",
				}),
				"hint",
			),
		],
		{ align: "center", grow: 1, role: "omp.setup.splash", actions: { click: "skip" } },
	);
	return splashNode;
}

/** Centered fallback for windows too small to hold the full scene. */
function renderCompactSplash(width: number, height: number, phase: number, shine: ShineConfig): string[] {
	const art = height >= 14 ? LARGE_LOGO : MARS_LOGO;
	const content = [...gradientLogo(art, phase, shine), "", theme.bold(APP_NAME)];
	const start = Math.max(0, Math.floor((height - content.length) / 2));
	const lines: string[] = [];
	for (let y = 0; y < height; y++) {
		const item = content[y - start];
		lines.push(width > 0 ? padToWidth(item !== undefined ? centerLine(item, width) : "", width) : "");
	}
	if (height > 2)
		lines[height - 2] = width > 0 ? padToWidth(centerLine(theme.fg("dim", skipHint()), width), width) : "";
	return lines;
}
