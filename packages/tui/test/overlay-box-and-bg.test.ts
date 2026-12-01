import { beforeAll, describe, expect, it } from "bun:test";
import { bottomBorder, divider, row, topBorder } from "@marsai-org/tui/chrome/overlay-box";
import { initTheme, theme } from "@marsai-org/tui/theme";
import { applyBackgroundToLine, visibleWidth } from "@marsai-org/tui";

describe("overlay-box narrow-width guards", () => {
	beforeAll(async () => {
		await initTheme(false);
	});

	it("never exceeds requested width for narrow widths 0..4", () => {
		for (const width of [0, 1, 2, 3, 4]) {
			expect(visibleWidth(topBorder(width, "Title"))).toBeLessThanOrEqual(width);
			expect(visibleWidth(topBorder(width, ""))).toBeLessThanOrEqual(width);
			expect(visibleWidth(divider(width))).toBeLessThanOrEqual(width);
			expect(visibleWidth(bottomBorder(width))).toBeLessThanOrEqual(width);
			expect(visibleWidth(row("hello", width))).toBeLessThanOrEqual(width);
		}
	});
});

describe("SGR background preservation across resets", () => {
	beforeAll(async () => {
		await initTheme(false);
	});

	it("re-opens background after bare ESC[m and ESC[0m in applyBackgroundToLine and theme.bgFill", () => {
		const bgAnsi = theme.getBgAnsi("userMessageBg");
		const bgFn = (text: string) => theme.bg("userMessageBg", text);

		const withBareReset = applyBackgroundToLine("foo\x1b[mbar", 12, bgFn);
		expect(withBareReset).toContain(`\x1b[m${bgAnsi}`);

		const withZeroReset = applyBackgroundToLine("foo\x1b[0mbar", 12, bgFn);
		expect(withZeroReset).toContain(`\x1b[0m${bgAnsi}`);

		const filled = theme.bgFill("userMessageBg", "a\x1b[mb\x1b[0mc");
		expect(filled).toContain(`\x1b[m${bgAnsi}`);
		expect(filled).toContain(`\x1b[0m${bgAnsi}`);
	});
});
