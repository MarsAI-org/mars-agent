import { describe, expect, it } from "bun:test";
import type { ColorValue } from "@marsai-org/tui/theme/schema";
import { getBuiltinThemes } from "@marsai-org/tui/theme/loader";
import { validateThemeJson } from "@marsai-org/tui/theme/schema-validation";

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const MARS_THEMES = ["dark", "light", "mars-obsidian", "mars-alabaster"] as const;

function isColorValue(value: unknown): value is ColorValue {
	return typeof value === "number" || typeof value === "string";
}

describe("builtin theme schema", () => {
	const builtins = getBuiltinThemes();

	it("validates every built-in theme, including the four Mars themes, against theme-schema.json", () => {
		for (const name of MARS_THEMES) {
			expect(builtins[name], `${name} built-in theme`).toBeDefined();
		}
		for (const [name, json] of Object.entries(builtins)) {
			expect(() => validateThemeJson(json), name).not.toThrow();
			expect(json.name, name).toBe(name);
		}
	});

	it("resolves every color token to a hex value, a 256-color index or a declared var", () => {
		for (const [name, json] of Object.entries(builtins)) {
			const vars = json.vars ?? {};
			for (const [token, value] of Object.entries(json.colors)) {
				if (value === "") continue;
				if (!isColorValue(value)) throw new Error(`${name}.colors.${token} is not a color value`);
				const resolvable = typeof value === "number" || HEX_COLOR.test(value) || value in vars;
				expect(resolvable, `${name}.colors.${token} = ${value}`).toBe(true);
			}
		}
	});

	it("keeps vars, the terminal map and export surfaces in hex", () => {
		for (const [name, json] of Object.entries(builtins)) {
			const vars = json.vars ?? {};
			for (const [key, value] of Object.entries(vars)) {
				if (!isColorValue(value)) throw new Error(`${name}.vars.${key} is not a color value`);
				const resolvable = typeof value === "number" || HEX_COLOR.test(value);
				expect(resolvable, `${name}.vars.${key} = ${value}`).toBe(true);
			}

			const terminal = json.terminal;
			if (!terminal) throw new Error(`${name} has no terminal block`);
			const ansi = terminal.ansi ?? [];
			expect(ansi, `${name}.terminal.ansi`).toHaveLength(16);
			for (const [index, value] of ansi.entries()) {
				if (!isColorValue(value)) throw new Error(`${name}.terminal.ansi[${index}] is not a color value`);
				const resolvable = typeof value === "number" || HEX_COLOR.test(value) || value in vars;
				expect(resolvable, `${name}.terminal.ansi[${index}] = ${value}`).toBe(true);
			}
			for (const key of ["background", "foreground"] as const) {
				const value = terminal[key];
				if (!isColorValue(value)) throw new Error(`${name}.terminal.${key} is not a color value`);
				const resolvable = typeof value === "number" || HEX_COLOR.test(value) || value in vars;
				expect(resolvable, `${name}.terminal.${key} = ${value}`).toBe(true);
			}

			const exportBlock = json.export;
			if (!exportBlock) throw new Error(`${name} has no export block`);
			for (const key of ["pageBg", "cardBg", "infoBg"] as const) {
				const value = exportBlock[key];
				if (!isColorValue(value)) throw new Error(`${name}.export.${key} is not a color value`);
				const resolvable = typeof value === "number" || HEX_COLOR.test(value) || value in vars;
				expect(resolvable, `${name}.export.${key} = ${value}`).toBe(true);
			}
		}
	});
});
