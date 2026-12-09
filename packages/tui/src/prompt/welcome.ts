import { adjustHsv, hexToRgb, mixHex, rgbToHex } from "@marsai-org/utils";
import { APP_NAME } from "@marsai-org/utils/dirs";
import type { TspSpan } from "@marsai-org/wire";
import { formatDoubleTap, formatKeyHint, formatKeyHints, type KeyName } from "../app-keybindings";
import { editorKey } from "../chrome/keybinding-hints";
import { getKeybindings, type Keybinding } from "../keybindings";
import { card, col, keyed, node, row, span, text } from "../native/describe";
import type { DescribeContext, NativeChild, NativeNode } from "../native/node";
import { compactText, plainText } from "../native/spans";
import { isNativeRendering } from "../native/state";
import { renderProgressBar } from "../components/progress-bar";
import { isHyperlinkEnabled, urlHyperlink, urlLinkSpan } from "../render/hyperlink";
import { TERMINAL } from "../terminal-capabilities";
import { getThemeEpoch, theme } from "../theme/theme";
import type { Component } from "../tui";
import { padding, replaceTabs, visibleWidth, wrapTextWithAnsi } from "../utils";
import tipsText from "./tips.txt" with { type: "text" };

/** Leading marker for a tip that pitches Tern: shown only while no TSP surface
 *  is live, since a live one means the user is already in Tern. */
const NO_TERN_TIP_MARKER = /^\[NO-TERN\]\s*/;

/** tips.txt lines embedded at build time; blanks dropped. Key placeholders
 *  (see {@link expandTipKeys}) stay raw until render time. */
const TIP_LINES: readonly string[] = tipsText
	.split("\n")
	.map(line => line.trim())
	.filter(line => line.length > 0);

/** Tips for the classic renderer: every tip, {@link NO_TERN_TIP_MARKER} stripped. */
const TIPS: readonly string[] = TIP_LINES.map(line => line.replace(NO_TERN_TIP_MARKER, ""));

/** Tips for a live TSP surface: those marked {@link NO_TERN_TIP_MARKER} dropped. */
const TSP_TIPS: readonly string[] = TIP_LINES.filter(line => !NO_TERN_TIP_MARKER.test(line));

/** Trailing marker that flags a tip as a "what's new" callout. Stripped before
 *  wrapping (with any preceding whitespace) and replaced by {@link NEW_TAG_TEXT}
 *  painted as a shimmering rainbow. Non-global so `.test` stays stateless. */
const NEW_TIP_MARKER = /\s*\[NEW\]\s*$/;

/** Visible text rendered in place of {@link NEW_TIP_MARKER}. */
const NEW_TAG_TEXT = "NEW!";

/** Milliseconds for one full hue rotation of the rainbow "NEW!" tag. */
const NEW_GLOW_PERIOD_MS = 1500;

/** Selection weight for "[NEW]" tips; ordinary tips weigh 1, so a freshly added
 *  affordance surfaces this many times as often. */
const NEW_TIP_WEIGHT = 4;

/** Pick a tip from `tips`, biased toward "[NEW]" tips by {@link NEW_TIP_WEIGHT};
 *  `r` is a uniform sample in [0, 1). Returns "" when `tips` is empty.
 *  Exported for tests. */
export function pickWeightedTip(tips: readonly string[], r: number): string {
	if (tips.length === 0) return "";
	const weights = tips.map(tip => (NEW_TIP_MARKER.test(tip) ? NEW_TIP_WEIGHT : 1));
	const total = weights.reduce((sum, weight) => sum + weight, 0);
	let acc = r * total;
	for (let i = 0; i < tips.length; i++) {
		acc -= weights[i] ?? 1;
		if (acc < 0) return tips[i] ?? "";
	}
	return tips[tips.length - 1] ?? "";
}

type ColorEncoding = "ansi-16m" | "ansi-256";

/** Paint each glyph of {@link NEW_TAG_TEXT} on a moving HSL rainbow. `phase`
 *  rotates the hue offset cyclically; successive renders with increasing phase
 *  shimmer, while a fixed phase yields a still rainbow. */
function renderNewTag(phase: number, encoding: ColorEncoding): string {
	const bold = "\x1b[1m";
	const reset = "\x1b[0m";
	const wrapped = ((phase % 1) + 1) % 1;
	const chars = [...NEW_TAG_TEXT];
	let out = bold;
	let prev = "";
	for (let i = 0; i < chars.length; i++) {
		const wave = 0.5 + 0.5 * Math.sin(((i / chars.length + wrapped) % 1) * Math.PI * 2);
		const hue = Math.round(12 + wave * 20);
		const lightness = Math.round((theme.isLight ? 40 : 58) + wave * (theme.isLight ? 12 : 20));
		const color = Bun.color(`hsl(${hue}, 88%, ${lightness}%)`, encoding) ?? "";
		if (color !== prev) {
			out += color;
			prev = color;
		}
		out += chars[i];
	}
	return out + reset;
}

/** Key placeholders in tips.txt: `{key:shift+tab}`, `{keys:up,down}`, `{tap:left}`, `{action:tui.editor.undo}`. */
const TIP_KEY_PLACEHOLDER = /\{(key|keys|tap|action):([^}]+)\}/g;

const MODIFIER_NAMES: Record<string, true | undefined> = {
	ctrl: true,
	shift: true,
	alt: true,
	super: true,
};

/** A `+`-joined chord whose leading parts are modifiers (`ctrl+o`, `shift`, `left`). */
function isKeyName(key: string): key is KeyName {
	const parts = key.split("+");
	return parts.every((part, i) => part.length > 0 && (i === parts.length - 1 || MODIFIER_NAMES[part] === true));
}

function isKeybinding(action: string): action is Keybinding {
	return action in getKeybindings().getResolvedBindings();
}

/** Expand tip key placeholders through the key formatter; malformed ones stay verbatim. */
function expandTipKeys(tip: string): string {
	return tip.replace(TIP_KEY_PLACEHOLDER, (placeholder, kind: string, value: string) => {
		if (kind === "action") return isKeybinding(value) ? editorKey(value) : placeholder;
		const keys = value.split(",");
		if (!keys.every(isKeyName)) return placeholder;
		if (kind === "keys") return formatKeyHints(keys);
		const [key] = keys;
		if (key === undefined) return placeholder;
		return kind === "tap" ? formatDoubleTap(key) : formatKeyHint(key);
	});
}

/** Markdown-style links in tips.txt: `[Tern](https://scl.so/tern)` shows the label, linked to the URL. */
const TIP_LINK = /\[([^\]]+)\]\(([^\s)]+)\)/g;

/** Tip links as underlined OSC 8 labels, or `label (url)` where the terminal cannot link. */
function linkTipText(tip: string): string {
	const linkable = isHyperlinkEnabled();
	return tip.replace(TIP_LINK, (_link, label: string, url: string) =>
		linkable ? urlHyperlink(url, theme.underline(label)) : `${label} (${url})`,
	);
}

/** The tip as native text: escapes dropped, links as `href` spans. */
function tipSpans(tip: string): TspSpan[] {
	const spans: TspSpan[] = [];
	let cursor = 0;
	for (const match of tip.matchAll(TIP_LINK)) {
		const [link, label, url] = match;
		if (match.index > cursor) spans.push(span(plainText(tip.slice(cursor, match.index))));
		spans.push(urlLinkSpan(url, label));
		cursor = match.index + link.length;
	}
	if (cursor < tip.length) spans.push(span(plainText(tip.slice(cursor))));
	return spans;
}

/**
 * The welcome tip as lines of at most `width` columns: `Tip:` and the body
 * wrapped together, with no indent, so the banner can center each line.
 * `[]` when `width` leaves no room for a useful line.
 */
export function renderWelcomeTip(tip: string, width: number, phase = 0): string[] {
	const label = "Tip: ";
	if (width - visibleWidth(label) < 8) return [];

	const isNew = NEW_TIP_MARKER.test(tip);
	const body = linkTipText(expandTipKeys(isNew ? tip.replace(NEW_TIP_MARKER, "") : tip));

	// Trailing spaces left by the wrap would count toward the width the banner centers.
	const wrapped = wrapTextWithAnsi(replaceTabs(`${label}${body}`), width).map(line => line.trimEnd());
	if (wrapped.length === 0) return [];

	// Pull both colors from the active theme so the line stays readable on light
	// themes and harmonizes with the Mars brand accent.
	const styledLabel = theme.fg("accent", label);
	const lines = wrapped.map((line, index) =>
		theme.italic(
			index === 0 && line.startsWith(label)
				? `${styledLabel}${theme.fg("muted", line.slice(label.length))}`
				: theme.fg("muted", line),
		),
	);

	if (isNew) {
		// Append the rainbow tag to the final line when it fits; otherwise give it
		// a line of its own so the styled glyphs never overflow the width.
		const encoding: ColorEncoding = TERMINAL.trueColor ? "ansi-16m" : "ansi-256";
		const tag = renderNewTag(phase, encoding);
		const tagWidth = 1 + visibleWidth(NEW_TAG_TEXT); // 1 = space separator
		const lastLine = lines[lines.length - 1];
		if (lastLine !== undefined && visibleWidth(lastLine) + tagWidth <= width) {
			lines[lines.length - 1] = `${lastLine} ${tag}`;
		} else {
			lines.push(tag);
		}
	}

	return lines;
}

/**
 * Background self-update activity shown after the welcome banner's version
 * label: `updating` while a newer `version` downloads (`fraction` once bytes
 * are counted) or installs, `ready` once the next launch starts it, `failed`
 * when the attempt stopped.
 */
export type VersionUpdate =
	| { phase: "updating"; version: string; fraction?: number }
	| { phase: "ready"; version: string }
	| { phase: "failed"; version: string };

/**
 * The session's welcome banner. In a terminal: the Mars terracotta gradient
 * logo beside the `MARS` wordmark with the version under it (the logo alone
 * when the lockup does not fit), any {@link VersionUpdate} after the version,
 * and a framed tip + quick-action hint row (dropped below {@link TIP_MIN_COLUMNS}).
 */
export class WelcomeComponent implements Component {
	#versionUpdate: VersionUpdate | null = null;
	#animStart: number | null = null;
	#animTimer: Timer | null = null;
	#requestRender: (() => void) | null = null;
	// Tip randomness is latched once so the tip is stable across renders, while
	// the pool re-reads the live TSP state so an optimistic Tern start falls back
	// to the classic renderer when `hello` never confirms.
	#tipRoll: number | undefined;
	// Render cache: the welcome box is the first transcript-area component, so
	// returning a stable array reference keeps the whole frame prefix stable.
	// Bypassed while the intro animation runs (every frame differs) or on theme switches.
	#cachedWidth = -1;
	#cachedThemeEpoch = -1;
	#cachedLines: string[] | undefined;
	#native: { tip: string | undefined; node: NativeNode } | undefined;

	constructor(private version: string) {}
	get tip(): string | undefined {
		this.#tipRoll ??= Math.random();
		return pickWeightedTip(isNativeRendering() ? TSP_TIPS : TIPS, this.#tipRoll) || undefined;
	}

	invalidate(): void {
		this.#cachedWidth = -1;
		this.#cachedThemeEpoch = -1;
		this.#cachedLines = undefined;
		this.#native = undefined;
	}

	dispose(): void {
		this.#stopAnimation();
	}

	/**
	 * A `card` (`omp.welcome`) mirroring the terminal banner: the lockup
	 * (`omp.welcome.lockup`: the terminal's builtin `mars` mark, which it animates,
	 * beside the wordmark with the version under it) and the tip of the session.
	 * Roles carry the look (gradient logo, type scale); a "[NEW]" tip
	 * carries a terminal-clocked shimmering tag.
	 */
	describe(_cx: DescribeContext): NativeNode {
		const tip = this.tip;
		if (this.#native && this.#native.tip === tip) return this.#native.node;
		const body: NativeChild[] = [lockupNode(this.version, this.#versionUpdate)];
		if (tip) {
			const isNew = NEW_TIP_MARKER.test(tip);
			const tipText = compactText(tipSpans(expandTipKeys(isNew ? tip.replace(NEW_TIP_MARKER, "") : tip)));
			const tipRow: NativeChild[] = [
				node("icon", { name: "lightbulb", role: "omp.welcome.tip-icon" }),
				text(tipText, { wrap: "word", role: "omp.welcome.tip-text" }),
			];
			if (isNew) tipRow.push(node("shimmer", { text: "New", role: "omp.welcome.new" }));
			body.push(node("row", { gap: "sm", align: "start", role: "omp.welcome.tip" }, tipRow, "tip"));
		}
		// No head row or chevron: the card is the hero; the version sits under the wordmark.
		const described = card({ role: "omp.welcome" }, body);
		this.#native = { tip, node: described };
		return described;
	}

	/** The intro keeps the welcome block mutable; settling lets it retire to history. */
	isTranscriptBlockFinalized(): boolean {
		return this.#animTimer == null;
	}

	/**
	 * Play a one-shot intro that sweeps the gradient through every phase
	 * before settling on the resting frame. Safe to call multiple times —
	 * subsequent calls reset and replay.
	 */
	playIntro(requestRender: () => void): void {
		this.#stopAnimation();
		// The intro is a repaint-only gradient sweep; a TSP terminal shows the
		// settled card right away.
		if (isNativeRendering()) {
			requestRender();
			return;
		}
		this.#requestRender = requestRender;
		this.#animStart = performance.now();
		this.#requestRender();
		this.#animTimer = setInterval(() => {
			const elapsed = performance.now() - (this.#animStart ?? 0);
			const requestRender = this.#requestRender;
			if (elapsed >= INTRO_MS) {
				this.#stopAnimation();
			}
			// Stopping clears the callback, but the settled frame must still paint
			// so an oversized startup header can retire into native scrollback.
			requestRender?.();
		}, INTRO_TICK_MS);
	}

	#stopAnimation(): void {
		if (this.#animTimer != null) {
			clearInterval(this.#animTimer);
			this.#animTimer = null;
		}
		this.#animStart = null;
		this.#requestRender = null;
		// The settled (resting) frame differs from the last intro frame.
		this.invalidate();
	}

	/**
	 * Redirect a running intro's render callback to a new target when a host
	 * remounts this component mid-animation.
	 * Returns true while the intro is still animating; false = no-op (settled).
	 */
	retargetIntro(requestRender: () => void): boolean {
		if (this.#animTimer == null) return false;
		this.#requestRender = requestRender;
		return true;
	}

	/** Stop the intro immediately and settle on the resting frame. Safe when idle. */
	stopIntro(): void {
		this.#stopAnimation();
	}

	/** Update the version embedded in the welcome border title. */
	setVersion(version: string): void {
		this.version = version;
		this.invalidate();
	}

	/** Show (or with `null`, clear) background self-update activity after the version label. */
	setVersionUpdate(update: VersionUpdate | null): void {
		this.#versionUpdate = update;
		this.invalidate();
	}

	render(termWidth: number): readonly string[] {
		const animating = this.#animStart != null;
		const themeEpoch = getThemeEpoch();
		if (!animating && this.#cachedLines && this.#cachedWidth === termWidth && this.#cachedThemeEpoch === themeEpoch) {
			return this.#cachedLines;
		}
		const lines = this.#renderLines(termWidth);
		if (animating) {
			this.#cachedLines = undefined;
			this.#cachedWidth = -1;
			this.#cachedThemeEpoch = -1;
		} else {
			this.#cachedLines = lines;
			this.#cachedWidth = termWidth;
			this.#cachedThemeEpoch = themeEpoch;
		}
		return lines;
	}

	#renderLines(termWidth: number): string[] {
		// Content keeps a column clear on each side; everything centers in the full width.
		const room = termWidth - 2;
		if (room < 4) return [];
		const logo = this.#currentLogoFrame();
		const version = theme.fg("dim", `v${this.version}`);
		const lockupWidth = LOGO_WIDTH + LOCKUP_GAP + Math.max(WORDMARK_WIDTH, visibleWidth(version));
		const hasLockup = room >= lockupWidth;
		const art = hasLockup ? lockup(logo, version) : room >= LOGO_WIDTH ? logo : [];
		// Centered without the update indicator, which then trails the version: the
		// lockup stays put as the indicator appears, grows, and changes form.
		const lines = centerBlock(art, termWidth);
		if (hasLockup && this.#versionUpdate) appendVersionUpdate(lines, this.#versionUpdate, termWidth);
		const tip = termWidth >= TIP_MIN_COLUMNS ? this.#renderTip(room) : [];
		if (tip.length > 0) {
			const ruleWidth = Math.min(room, Math.max(lockupWidth, Math.min(TIP_MEASURE, 48)));
			const rule = theme.fg("borderMuted", theme.boxRound.horizontal.repeat(ruleWidth));
			const shortcuts = renderWelcomeShortcuts(room);
			lines.push(
				"",
				...centerBlock([rule], termWidth),
				...tip.flatMap(line => centerBlock([line], termWidth)),
				...(shortcuts ? centerBlock([shortcuts], termWidth) : []),
			);
		}
		return lines;
	}

	/**
	 * The tip of the session wrapped to {@link TIP_MEASURE} columns (fewer when
	 * `room` is narrower); `[]` when there is none or no room for it.
	 */
	#renderTip(room: number): string[] {
		const tip = this.tip;
		if (!tip) return [];
		// A trailing "[NEW]" marker paints an animated rainbow "NEW!" tag. Derive
		// its hue phase from wall-clock time so it shimmers across the welcome
		// intro's re-render frames, then settles into a still rainbow once the
		// banner caches its resting frame. Non-"[NEW]" tips ignore the phase entirely.
		const phase = NEW_TIP_MARKER.test(tip) ? performance.now() / NEW_GLOW_PERIOD_MS : 0;
		return renderWelcomeTip(tip, Math.min(room, TIP_MEASURE), phase);
	}

	/** Pick the logo frame for the current intro phase, or the resting frame. */
	#currentLogoFrame(): readonly string[] {
		if (this.#animStart == null) return getRestFrame();
		const elapsed = performance.now() - this.#animStart;
		if (elapsed >= INTRO_MS) return getRestFrame();
		return introLogoFrame(elapsed / INTRO_MS);
	}
}

/**
 * mars's native lockup (`omp.welcome.lockup`, keyed `lockup`): the terminal's
 * builtin `mars` mark, which it draws on, beside the `mars` wordmark with
 * `v<version>` under it. The welcome card and the setup splash show it.
 */
export function lockupNode(version: string, update: VersionUpdate | null = null): NativeNode {
	// Brand lines are short and fixed; never wrap or truncate them.
	const art = (spans: readonly TspSpan[], role: string): NativeNode =>
		keyed(text(spans, { wrap: "none", role }), role);
	return keyed(
		row(
			[
				node("image", { builtin: "mars", alt: APP_NAME, w: 128, role: "omp.welcome.logo" }, undefined, "logo"),
				keyed(
					col(
						[
							art([span(APP_NAME, "strong")], "omp.welcome.wordmark"),
							art(
								[span(`v${version}`, "dim mono"), ...(update ? versionUpdateSpans(update) : [])],
								"omp.welcome.version",
							),
						],
						{ role: "omp.welcome.mark" },
					),
					"mark",
				),
			],
			{ align: "center", gap: "md", role: "omp.welcome.lockup" },
		),
		"lockup",
	);
}

/**
 * Block-grid Mars mark shared by the welcome and setup surfaces: the pixel-art
 * mark from `assets/mars-logo.svg` — the round body, two eyes, and the legs —
 * reduced to a 12×12 half-block grid.
 */
export const MARS_LOGO = [
	"  ▄██████▄  ",
	" ██████████ ",
	"███▀████▀███",
	"▀██████████▀",
	" ▀████████▀ ",
	"  ▄█▀▀▀▀█▄  ",
];

/**
 * Five-row form of {@link MARS_LOGO} for short terminals, where the extra row
 * would push a menu item out of the frame. Symmetric 10-column silhouette with
 * two eyes and two feet, sampled from a 10×10 grid.
 */
export const MARS_LOGO_COMPACT = ["  ▄████▄  ", "▄████████▄", "██▀████▀██", " ▀██████▀ ", "  ▄█▀▀█▄  "];

/** Columns of {@link MARS_LOGO}. */
const LOGO_WIDTH = Math.max(...MARS_LOGO.map(row => row.length));

/**
 * The `MARS` wordmark in half-blocks, set beside {@link MARS_LOGO} from its
 * second row: each letter spans 3 columns with 1-column gaps and the version
 * sits directly beneath.
 */
const WORDMARK = ["█▄█ ▄▀▄ █▀▄ ▄▀▀", "█ █ █▀█ █▀▄ ▀▀▄", "▀ ▀ ▀ ▀ ▀ ▀ ▀▀ "];

/** Columns of {@link WORDMARK}. */
const WORDMARK_WIDTH = Math.max(...WORDMARK.map(row => row.length));

/** Columns between the logo and the wordmark. */
const LOCKUP_GAP = 4;

/** Lockup row holding the version: below the wordmark, which starts on the logo's second row. */
const VERSION_ROW = WORDMARK.length + 1;

/** Cells of the download bar in a {@link VersionUpdate} indicator. */
const UPDATE_BAR_WIDTH = 10;

/** Widest a welcome tip wraps, so a long one stays a centered paragraph. */
const TIP_MEASURE = 72;

/** Narrowest terminal that still shows the tip; below it the banner is the logo alone. */
const TIP_MIN_COLUMNS = 50;

/** Subtle editorial subtitle rendered between the Mars lockup and hairline rule. */
export function renderWelcomeSubtitle(room: number): string | undefined {
	const ascii = theme.getSymbolPreset() === "ascii";
	const dot = ascii ? " | " : " · ";
	const full = `${theme.fg("muted", "MARS")}${theme.fg("dim", `${dot}TERMINAL INSTRUMENT`)}`;
	if (visibleWidth(full) <= room) return full;
	const compact = theme.fg("dim", "TERMINAL INSTRUMENT");
	return visibleWidth(compact) <= room ? compact : undefined;
}

/**
 * Calm muted shortcut hints rendered beneath the welcome tip on terminals >=
 * {@link TIP_MIN_COLUMNS}. Gracefully compacts on narrower widths and returns
 * `undefined` when nothing fits cleanly.
 */
export function renderWelcomeShortcuts(room: number): string | undefined {
	const ascii = theme.getSymbolPreset() === "ascii";
	const sep = theme.fg("dim", ascii ? " | " : " · ");
	const item = (key: string, label?: string): string =>
		label ? `${theme.fg("muted", key)} ${theme.fg("dim", label)}` : theme.fg("muted", key);
	const full = [
		item(formatKeyHint("alt+k"), "palette"),
		item(formatKeyHint("alt+s"), "swarm"),
		item("/usage", "usage"),
		item("/theme", "themes"),
	].join(sep);
	if (visibleWidth(full) <= room) return full;
	const medium = [item(formatKeyHint("alt+k"), "palette"), item(formatKeyHint("alt+s"), "swarm"), item("/theme")].join(
		sep,
	);
	if (visibleWidth(medium) <= room) return medium;
	const compact = [item(formatKeyHint("alt+k"), "palette"), item("/theme")].join(sep);
	if (visibleWidth(compact) <= room) return compact;
	return undefined;
}

/** Download percent, floored so 100% means every byte arrived. */
function updatePercent(fraction: number): string {
	return `${Math.floor(Math.min(1, Math.max(0, fraction)) * 100)}%`;
}

/** Theme tone of a {@link VersionUpdate}: accent while running, success when ready, warning when failed. */
function updateTone(update: VersionUpdate): "accent" | "success" | "warning" {
	return update.phase === "ready" ? "success" : update.phase === "failed" ? "warning" : "accent";
}

/**
 * Terminal forms of a {@link VersionUpdate} indicator, widest first: `→ v<new>`
 * with a progress bar and percent while downloading (`updating…` before bytes
 * are counted), `✔ next launch` once ready, `⚠ update failed` when stopped;
 * then the arrow and version with the bare percent.
 */
function versionUpdateLabels(update: VersionUpdate): string[] {
	const head = theme.fg(updateTone(update), `→ v${update.version}`);
	let detail: string;
	let compact = head;
	if (update.phase === "updating") {
		if (update.fraction === undefined) {
			detail = theme.fg("muted", "updating…");
		} else {
			const percent = theme.fg("accent", updatePercent(update.fraction));
			const bar = renderProgressBar(update.fraction, UPDATE_BAR_WIDTH, {
				style: {
					filled: theme.progress.filled,
					empty: theme.progress.empty,
					styleFilled: cells => theme.fg("accent", cells),
					styleEmpty: cells => theme.fg("dim", cells),
				},
			});
			detail = `${bar} ${percent}`;
			compact = `${head} ${percent}`;
		}
	} else if (update.phase === "ready") {
		detail = theme.fg("success", `${theme.status.success} next launch`);
	} else {
		detail = theme.fg("warning", `${theme.status.warning} update failed`);
	}
	return [`${head} ${detail}`, compact];
}

/**
 * Append the widest {@link versionUpdateLabels} form that fits after the
 * lockup's version label in `lines`, keeping the right margin column clear;
 * nothing when none fits.
 */
function appendVersionUpdate(lines: string[], update: VersionUpdate, termWidth: number): void {
	const base = lines[VERSION_ROW];
	if (base === undefined) return;
	const room = termWidth - 2 - visibleWidth(base);
	const label = versionUpdateLabels(update).find(form => visibleWidth(form) <= room);
	if (label) lines[VERSION_ROW] = `${base} ${label}`;
}

/** Native spans of a {@link VersionUpdate} indicator, following the version label. */
function versionUpdateSpans(update: VersionUpdate): TspSpan[] {
	const tone = updateTone(update);
	const head = span(` → v${update.version}`, `${tone} mono`);
	if (update.phase === "ready") return [head, span(" next launch", tone)];
	if (update.phase === "failed") return [head, span(" update failed", tone)];
	if (update.fraction === undefined) return [head, span(" updating…", "muted")];
	return [head, span(` ${updatePercent(update.fraction)}`, `${tone} mono`)];
}

/** Logo frame `logo` with the wordmark beside it and `version` (styled) under the wordmark. */
function lockup(logo: readonly string[], version: string): string[] {
	const beside = ["", ...WORDMARK.map(row => theme.bold(theme.fg("text", row))), version];
	return logo.map((row, index) => `${row}${padding(LOCKUP_GAP)}${beside[index] ?? ""}`);
}

/**
 * `lines` indented as one block whose widest line is centered in `width`
 * columns; pass a single line to center it on its own.
 */
function centerBlock(lines: readonly string[], width: number): string[] {
	const widest = lines.reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
	const indent = padding(Math.max(0, Math.floor((width - widest) / 2)));
	return lines.map(line => indent + line);
}

/** Mars terracotta accent used when the theme provides no usable accent. */
const FALLBACK_ACCENT = "#d64a27";

/** 256-color fallbacks when a derived stop cannot be mapped to the palette. */
const DARK_GRADIENT_RAMP_256 = [166, 202, 208, 209, 215, 216, 223];
const LIGHT_GRADIENT_RAMP_256 = [88, 124, 130, 166, 167, 202, 208];

type GradientStop = readonly [number, number, number];

interface GradientPalette {
	/** `light|dark:<accent>`; a theme switch to another accent rebuilds the ramp. */
	key: string;
	stops: readonly GradientStop[];
	ramp: readonly number[];
}

let gradientPalette: GradientPalette | undefined;

/** Five-stop ramp derived from `accent`: deep shadow, mid tone, accent, glow, flare. */
function buildGradientStops(accent: string, isLight: boolean): readonly GradientStop[] {
	// Shade by value so the hue stays saturated; tint toward white so the flare stays bright.
	const shade = (v: number) => adjustHsv(accent, { v });
	const tint = (t: number) => mixHex(accent, "#ffffff", t);
	// Light grounds need deeper stops to stay legible; dark grounds can flare further.
	const hexes = isLight
		? [shade(0.55), shade(0.78), accent, tint(0.18), tint(0.36)]
		: [shade(0.55), shade(0.78), accent, tint(0.25), tint(0.5)];
	return hexes.map(hex => {
		const { r, g, b } = hexToRgb(hex);
		return [r, g, b] as const;
	});
}

/** Map a stop to its nearest 256-color palette index; `undefined` when it cannot be parsed. */
function stopToPaletteIndex(stop: GradientStop): number | undefined {
	const hex = rgbToHex({ r: stop[0], g: stop[1], b: stop[2] });
	const escape = Bun.color(hex, "ansi-256");
	const match = escape ? /\x1b\[38;5;(\d+)m/.exec(escape) : null;
	return match ? Number(match[1]) : undefined;
}

/**
 * The gradient palette for the active theme. The welcome lockup and setup splash
 * adopt the theme's accent, so the Mars mark matches Terminal Native's amber,
 * Obsidian's ember, and any custom theme instead of a fixed terracotta ramp.
 */
function activeGradientPalette(isLight: boolean): GradientPalette {
	const accent = typeof theme !== "undefined" && theme ? theme.getColorHex("accent") : FALLBACK_ACCENT;
	const key = `${isLight ? "light" : "dark"}:${accent}`;
	if (gradientPalette?.key === key) return gradientPalette;
	const stops = buildGradientStops(accent || FALLBACK_ACCENT, isLight);
	const fallbackRamp = isLight ? LIGHT_GRADIENT_RAMP_256 : DARK_GRADIENT_RAMP_256;
	const ramp = stops.map((stop, index) => stopToPaletteIndex(stop) ?? fallbackRamp[index] ?? fallbackRamp.at(-1) ?? 0);
	gradientPalette = { key, stops, ramp };
	return gradientPalette;
}

/** Half-width of the shine highlight band, expressed in gradient-t units. */
const SHINE_HALF_WIDTH = 0.18;

export interface ShineConfig {
	/** Overall opacity of the shine overlay, in [0, 1]. */
	strength: number;
	/** Center of the shine band along the diagonal, in [0, 1]. */
	pos: number;
}

/**
 * Resolve the gradient SGR foreground escape for a normalized position `t`
 * (0..1) along the diagonal, compositing the optional sliding shine highlight.
 * Shared by {@link gradientLogo} and the setup splash so both stay
 * color-identical (truecolor when available, 256-color ramp otherwise) and
 * adopt the active theme's accent on both dark and light grounds.
 */
export function gradientEscape(t: number, shine?: ShineConfig): string {
	const shineStrength = shine && shine.strength > 0 ? shine.strength : 0;
	const shinePos = shine ? shine.pos : 0;
	const isLight = typeof theme !== "undefined" && theme.isLight;
	const palette = activeGradientPalette(isLight);
	if (TERMINAL.trueColor) {
		const stops = palette.stops;
		const seg = t * (stops.length - 1);
		const i = Math.min(stops.length - 2, Math.floor(seg));
		const f = seg - i;
		const a = stops[i];
		const b = stops[i + 1];
		let r = a[0] + (b[0] - a[0]) * f;
		let g = a[1] + (b[1] - a[1]) * f;
		let bl = a[2] + (b[2] - a[2]) * f;
		if (shineStrength > 0) {
			const dist = Math.abs(t - shinePos);
			const intensity = Math.max(0, 1 - dist / SHINE_HALF_WIDTH) * shineStrength;
			if (intensity > 0) {
				const target = isLight ? 255 : 255;
				r += (target - r) * intensity * (isLight ? 0.55 : 1);
				g += (target - g) * intensity * (isLight ? 0.55 : 1);
				bl += (target - bl) * intensity * (isLight ? 0.55 : 1);
			}
		}
		return `\x1b[38;2;${Math.round(r)};${Math.round(g)};${Math.round(bl)}m`;
	}
	const ramp = palette.ramp;
	let idx = Math.min(ramp.length - 1, Math.max(0, Math.floor(t * (ramp.length - 1) + 0.5)));
	if (shineStrength > 0) {
		const dist = Math.abs(t - shinePos);
		const intensity = Math.max(0, 1 - dist / SHINE_HALF_WIDTH) * shineStrength;
		// Promote to the brightest ramp slot when the shine band peaks here.
		if (intensity > 0.5) idx = ramp.length - 1;
	}
	return `\x1b[38;5;${ramp[idx]}m`;
}

/**
 * Apply a multi-stop diagonal gradient (top-left → bottom-right) plus an
 * optional sliding shine band across multi-line art. `phase` (0..1) shifts the
 * gradient along the diagonal, wrapping at 1. When `shine` is provided, a soft
 * white highlight is composited on top, centered at `shine.pos`.
 */
export function gradientLogo(lines: readonly string[], phase = 0, shine?: ShineConfig): string[] {
	const reset = "\x1b[0m";
	const rows = lines.length;
	const cols = Math.max(...lines.map(l => l.length));
	const xSpan = Math.max(1, cols - 1);
	const ySpan = Math.max(1, rows - 1);
	const normalizedPhase = ((phase % 1) + 1) % 1;
	return lines.map((line, y) => {
		let result = "";
		for (let x = 0; x < line.length; x++) {
			const char = line[x];
			if (char === " ") {
				result += char;
				continue;
			}
			// SVG's (0,0) → (1,1) gradient projects both normalized axes
			// equally: top-right and bottom-left land on the purple midpoint.
			const base = (x / xSpan + y / ySpan) / 2;
			const t = normalizedPhase === 0 ? base : (base + normalizedPhase) % 1;
			result += gradientEscape(t, shine) + char + reset;
		}
		return result;
	});
}

/** Total length of the intro animation. */
const INTRO_MS = 3000;
/** Render cadence during the intro (~30fps). */
const INTRO_TICK_MS = 33;
/** Number of full gradient rotations the sweep performs before settling. */
const INTRO_SWEEPS = 2.5;
/** Number of times the shine highlight crosses the diagonal across the intro. */
const INTRO_SHINE_TRAVERSALS = 3;

/**
 * Logo frame for a normalized intro progress in [0, 1).
 *
 * Ease-out cubic so the spin decelerates into the resting state. The gradient
 * sweeps backward through INTRO_SWEEPS full rotations (`eased == 1` → phase =
 * 0 = resting frame) while the shine traverses the diagonal at a steady pace,
 * decoupled from the gradient phase so the two layers parallax; its strength
 * fades with the same ease-out curve so the highlight is gone by the resting
 * frame.
 */
function introLogoFrame(progress: number): string[] {
	const eased = 1 - (1 - progress) ** 3;
	const phase = ((((1 - eased) * INTRO_SWEEPS) % 1) + 1) % 1;
	const shinePos = (((progress * INTRO_SHINE_TRAVERSALS) % 1) + 1) % 1;
	const shineStrength = (1 - eased) ** 1.5;
	return gradientLogo(MARS_LOGO, phase, {
		strength: shineStrength,
		pos: shinePos,
	});
}

/** Resting Mars gradient frame, cached per light/dark mode, theme accent, and terminal color depth. */
let restFrameCache: { key: string; frame: string[] } | undefined;

function getRestFrame(): readonly string[] {
	const isLight = typeof theme !== "undefined" && theme.isLight;
	const accent = typeof theme !== "undefined" && theme ? theme.getColorHex("accent") : FALLBACK_ACCENT;
	const key = `${isLight ? "light" : "dark"}:${accent}:${TERMINAL.trueColor ? "tc" : "256"}`;
	if (restFrameCache?.key !== key) {
		restFrameCache = { key, frame: gradientLogo(MARS_LOGO, 0) };
	}
	return restFrameCache.frame;
}
