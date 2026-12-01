/**
 * Mars Editorial Instrument composer: a hairline architectural top rule with a
 * terracotta leading notch above a filled input surface anchored by a left
 * Mars accent rail (`▎`), paired with a full bottom telemetry status line.
 */
import { theme } from "../../theme/theme";
import { padding, visibleWidth } from "../../utils";
import type { ComposerChromeContext, ComposerRowContext, ComposerStyle } from "./types";

const ACCENT_RAIL = "▎";
const WIDE_NOTCH_MIN_COLS = 60;

function isAsciiChrome(boxVertical: string): boolean {
	return boxVertical === "|" || (typeof theme !== "undefined" && theme.getSymbolPreset() === "ascii");
}

/** Mars signature composer: instrument-deck top rule + filled plate + left accent rail. */
export const marsComposerStyle: ComposerStyle = {
	id: "mars",
	filledSurface: true,
	sideBorders: true,
	verticalChrome: 1,
	statusAttachment: "none",
	bottomBar: "full",
	bottomBarGap: true,
	defaultPromptGutter: undefined,

	defaultPaddingX(): number {
		return 1;
	},

	sideChromeWidth(paddingX: number): number {
		return paddingX + 1;
	},

	renderTop(ctx: ComposerChromeContext): string {
		const width = Math.max(0, ctx.width);
		if (width === 0) return "";
		const ascii = isAsciiChrome(ctx.box.vertical);
		const h = ctx.box.horizontal;
		if (width >= WIDE_NOTCH_MIN_COLS) {
			const badge = ascii ? "-- * mars " : "━━ ◉ mars ";
			const badgeWidth = visibleWidth(badge);
			const rest = Math.max(0, width - badgeWidth);
			return ctx.accentColor(badge) + (rest > 0 ? ctx.borderColor(h.repeat(rest)) : "");
		}
		const notchChar = ascii ? "-" : "━";
		const notch = Math.min(2, width);
		const rest = width - notch;
		return ctx.accentColor(notchChar.repeat(notch)) + (rest > 0 ? ctx.borderColor(h.repeat(rest)) : "");
	},

	renderRow(ctx: ComposerRowContext): string[] {
		const ascii = isAsciiChrome(ctx.box.vertical);
		const rail = ctx.accentColor(ascii ? "|" : ACCENT_RAIL);
		const leftFill = padding(ctx.paddingX) + ctx.gutter + ctx.text;
		if (ctx.imeSafeCursorTail) return [rail + ctx.surfaceColor(leftFill)];

		const rightFillCells = Math.max(0, ctx.paddingX + 1 - ctx.cursorOverflow);
		if (ctx.scrollbarThumb && rightFillCells > 0) {
			const interior = leftFill + ctx.pad + padding(rightFillCells - 1);
			return [rail + ctx.surfaceColor(interior) + ctx.accentColor(ascii ? "#" : "█")];
		}
		return [rail + ctx.surfaceColor(leftFill + ctx.pad + padding(rightFillCells))];
	},

	renderBottom(): undefined {
		return undefined;
	},
};
