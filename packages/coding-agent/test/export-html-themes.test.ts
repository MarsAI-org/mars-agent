import { describe, expect, it } from "bun:test";
import { generateThemeStyles, generateThemeVars, parseExportArgs } from "@marsai-org/coding-agent/export/html";

describe("HTML export themes", () => {
	it("bundles dark, light, and auto-following web themes", async () => {
		const styles = await generateThemeStyles("web");

		expect(styles).toContain(':root, :root[data-theme="dark"] { color-scheme: dark;');
		expect(styles).toContain(':root[data-theme="light"] { color-scheme: light;');
		expect(styles).toContain("@media (prefers-color-scheme: light)");
		expect(styles).toContain("--bg: #0b0e0d;");
		expect(styles).toContain("--bg-raised: #111614;");
		expect(styles).toContain("--bg-overlay: #151b18;");
		expect(styles).toContain("--bg-inset: #080b0a;");
		expect(styles).toContain("--fg: #e8efea;");
		expect(styles).toContain("--fg-muted: #a3afa8;");
		expect(styles).toContain("--fg-faint: #87938c;");
		expect(styles).toContain("--accent: #e8a33d;");
		expect(styles).toContain("--accent-strong: #c4832a;");
		expect(styles).toContain("--accent-muted: rgba(196, 131, 42, 0.18);");
		expect(styles).toContain("--ok: #4cc38a;");
		expect(styles).toContain("--err: #f07272;");
		expect(styles).toContain("--warn: #e3c56b;");
		expect(styles).toContain("--border: #232b27;");
		expect(styles).toContain("--bg: #faf8f5;");
		expect(styles).toContain("--accent: #b43618;");
	});

	it("keeps the default web dark palette near-black with an amber accent", async () => {
		const vars = await generateThemeVars("web");

		const bg = parseHexColor(cssValue(vars, "--bg"));
		const accent = parseHexColor(cssValue(vars, "--accent"));
		expect(Math.max(bg.r, bg.g, bg.b)).toBeLessThanOrEqual(24);
		expect(hueOf(accent)).toBeGreaterThanOrEqual(25);
		expect(hueOf(accent)).toBeLessThanOrEqual(45);
		expect(saturationOf(accent)).toBeGreaterThan(0.5);
	});

	it("bundles independently selected dark and light TUI themes", async () => {
		const [styles, dark, light] = await Promise.all([
			generateThemeStyles("theme", { dark: "titanium", light: "light" }),
			generateThemeVars("theme", "titanium"),
			generateThemeVars("theme", "light"),
		]);

		expect(styles).toContain(`:root, :root[data-theme="dark"] { color-scheme: dark; ${dark} }`);
		expect(styles).toContain(`:root[data-theme="light"] { color-scheme: light; ${light} }`);
	});

	it("parses the optional user-theme flag before or after the output path", () => {
		expect(parseExportArgs("--themes export.html")).toEqual({ outputPath: "export.html", useUserThemes: true });
		expect(parseExportArgs("export.html --themes")).toEqual({ outputPath: "export.html", useUserThemes: true });
		expect(parseExportArgs("")).toEqual({ outputPath: undefined, useUserThemes: false });
		expect(() => parseExportArgs("one.html two.html")).toThrow("Usage: /export [--themes] [path]");
	});
});

interface Rgb {
	r: number;
	g: number;
	b: number;
}

function cssValue(vars: string, name: string): string {
	const match = vars.match(new RegExp(`${name}: ([^;]+);`));
	if (!match) throw new Error(`Missing CSS variable ${name}`);
	return match[1];
}

function parseHexColor(value: string): Rgb {
	const hex = value.slice(1);
	return {
		r: Number.parseInt(hex.slice(0, 2), 16),
		g: Number.parseInt(hex.slice(2, 4), 16),
		b: Number.parseInt(hex.slice(4, 6), 16),
	};
}

function hueOf({ r, g, b }: Rgb): number {
	const max = Math.max(r, g, b);
	const delta = max - Math.min(r, g, b);
	if (delta === 0) return 0;
	const hue = max === r ? ((g - b) / delta + 6) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
	return hue * 60;
}

function saturationOf({ r, g, b }: Rgb): number {
	const max = Math.max(r, g, b);
	return max === 0 ? 0 : (max - Math.min(r, g, b)) / max;
}
