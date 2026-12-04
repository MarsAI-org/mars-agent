import { describe, expect, it } from "bun:test";
import type { ColorValue, ThemeJson } from "@marsai-org/tui/theme/schema";
import { createTheme, getBuiltinThemes } from "@marsai-org/tui/theme/loader";

function channel(value: number): number {
	const normalized = value / 255;
	return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
	const [r, g, b] = [1, 3, 5].map(offset => channel(Number.parseInt(hex.slice(offset, offset + 2), 16)));
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(foreground: string, background: string): number {
	const lighter = Math.max(luminance(foreground), luminance(background));
	const darker = Math.min(luminance(foreground), luminance(background));
	return (lighter + 0.05) / (darker + 0.05);
}

function builtin(name: string): ThemeJson {
	const json = getBuiltinThemes()[name];
	if (!json) throw new Error(`${name} built-in theme is unavailable`);
	return json;
}

function themeVars(json: ThemeJson): Record<string, ColorValue> {
	if (!json.vars) throw new Error(`${json.name} has no vars`);
	return json.vars;
}

function themeTerminal(json: ThemeJson): NonNullable<ThemeJson["terminal"]> {
	if (!json.terminal) throw new Error(`${json.name} has no terminal block`);
	return json.terminal;
}

function hex(value: ColorValue | undefined, label: string): string {
	if (typeof value !== "string") throw new Error(`${label} is not a hex color`);
	return value;
}

describe("Terminal Native default theme", () => {
	const darkJson = builtin("dark");
	const dark = createTheme(darkJson, { mode: "truecolor" });

	it("resolves the accent through its declared var onto the terminal ground", () => {
		const vars = themeVars(darkJson);
		expect(dark.getColorHex("accent")).toBe(hex(vars[darkJson.colors.accent], "colors.accent"));
		expect(themeTerminal(darkJson).background).toBe(vars.ground);
	});

	it("paints the statusline and message surfaces from the same ground family", () => {
		const vars = themeVars(darkJson);
		const exportBlock = darkJson.export;
		if (!exportBlock) throw new Error("dark theme has no export block");

		expect(vars[darkJson.colors.statusLineBg]).toBe(vars.surface);
		expect(exportBlock.pageBg).toBe(vars.ground);
		expect(exportBlock.cardBg).toBe(vars.surface);
	});

	it("clears the 4.5:1 floor for body text, accent text, muted statusline text and comments", () => {
		const vars = themeVars(darkJson);
		const ground = hex(vars.ground, "vars.ground");
		const surface = hex(vars.surface, "vars.surface");

		expect(contrast(hex(themeTerminal(darkJson).foreground, "terminal.foreground"), ground)).toBeGreaterThanOrEqual(
			4.5,
		);
		expect(contrast(hex(vars.marsEmber, "vars.marsEmber"), ground)).toBeGreaterThanOrEqual(4.5);
		expect(contrast(hex(vars.mutedStone, "vars.mutedStone"), surface)).toBeGreaterThanOrEqual(4.5);
		expect(contrast(hex(vars.dimStone, "vars.dimStone"), surface)).toBeGreaterThanOrEqual(4.5);
		expect(contrast(dark.getColorHex("syntaxComment"), surface)).toBeGreaterThanOrEqual(4.5);
		expect(contrast(dark.getColorHex("syntaxComment"), ground)).toBeGreaterThanOrEqual(4.5);
	});

	it("separates the Terminal Native dark theme from Mars Obsidian", () => {
		const obsidian = createTheme(builtin("mars-obsidian"), { mode: "truecolor" });
		expect(obsidian.getColorHex("accent")).not.toBe(dark.getColorHex("accent"));
	});
});
