import { describe, expect, it } from "bun:test";
import {
	auditThemeContrast,
	resolveSurfaceHex,
	resolveTokenHex,
	themeJsonIsLight,
} from "@marsai-org/tui/theme/contrast";
import { getBuiltinThemes } from "@marsai-org/tui/theme/loader";
import { validateThemeJson } from "@marsai-org/tui/theme/schema-validation";

const themes = getBuiltinThemes();

describe("builtin theme appearance", () => {
	it("meets the text contrast floor on every surface a token renders on", () => {
		const failures: string[] = [];
		for (const [name, json] of Object.entries(themes)) {
			for (const violation of auditThemeContrast(json)) {
				failures.push(
					`${name}: ${violation.token} on ${violation.surface} = ${violation.ratio.toFixed(2)} < ${violation.min}`,
				);
			}
		}
		expect({ count: failures.length, sample: failures.slice(0, 12) }).toEqual({ count: 0, sample: [] });
	});

	it("declares the optional thinking-max and extension-link tokens explicitly", () => {
		const missing: string[] = [];
		for (const [name, json] of Object.entries(themes)) {
			const colors = json.colors as Record<string, unknown>;
			if (colors.thinkingMax === undefined) missing.push(`${name}.thinkingMax`);
			if (colors.mdExtensionLink === undefined) missing.push(`${name}.mdExtensionLink`);
		}
		expect(missing).toEqual([]);
	});

	it("keeps the highest thinking level distinguishable from xhigh", () => {
		const identical: string[] = [];
		for (const [name, json] of Object.entries(themes)) {
			const isLight = themeJsonIsLight(json);
			if (resolveTokenHex(json, "thinkingMax", isLight) === resolveTokenHex(json, "thinkingXhigh", isLight)) {
				identical.push(name);
			}
		}
		expect(identical).toEqual([]);
	});

	it("aligns exported HTML surfaces with the TUI ground, status line and selection", () => {
		const mismatched: string[] = [];
		for (const [name, json] of Object.entries(themes)) {
			const isLight = themeJsonIsLight(json);
			const expected = {
				pageBg: resolveSurfaceHex(json, "ground", isLight),
				cardBg: resolveSurfaceHex(json, "statusLineBg", isLight),
				infoBg: resolveSurfaceHex(json, "selectedBg", isLight),
			};
			for (const key of ["pageBg", "cardBg", "infoBg"] as const) {
				const actual = json.export?.[key];
				if (typeof actual !== "string" || actual.toLowerCase() !== expected[key].toLowerCase()) {
					mismatched.push(`${name}.export.${key} = ${String(actual)}`);
				}
			}
		}
		expect(mismatched).toEqual([]);
	});

	it("does not carry the retired `link` color token", () => {
		const carriers = Object.entries(themes)
			.filter(([, json]) => Object.hasOwn(json.colors, "link"))
			.map(([name]) => name);
		expect(carriers).toEqual([]);
	});

	it("still validates every theme against the theme schema", () => {
		for (const [name, json] of Object.entries(themes)) {
			expect(() => validateThemeJson(json), name).not.toThrow();
		}
	});
});
