import { beforeAll, describe, expect, it } from "bun:test";
import { ThemeSelectorComponent } from "@marsai-org/tui/overlays/theme-selector";
import { initTheme } from "@marsai-org/tui/theme";
import { getBuiltinThemes, loadThemeJsonSync } from "@marsai-org/tui/theme/loader";

describe("Mars themes and ThemeSelectorComponent", () => {
	beforeAll(async () => {
		await initTheme(false);
	});

	it("exposes mars-obsidian and mars-alabaster as first-class built-in themes", () => {
		const builtins = getBuiltinThemes();
		expect(Object.hasOwn(builtins, "mars-obsidian")).toBe(true);
		expect(Object.hasOwn(builtins, "mars-alabaster")).toBe(true);

		const obsidian = loadThemeJsonSync("mars-obsidian");
		const alabaster = loadThemeJsonSync("mars-alabaster");
		expect(obsidian.name).toBe("mars-obsidian");
		expect(alabaster.name).toBe("mars-alabaster");
		expect(obsidian.colors.accent).toBe("marsEmber");
		expect(alabaster.colors.accent).toBe("marsDeep");
	});

	it("pins Mars themes first and renders dark/light Mars tags in /theme", () => {
		const selector = new ThemeSelectorComponent(
			"mars-obsidian",
			["dark-nord", "light", "mars-alabaster", "dark", "mars-obsidian", "alabaster"],
			() => {},
			() => {},
			() => {},
		);
		const rendered = selector.render(80).map(line => Bun.stripANSI(line));
		const obsidianRow = rendered.findIndex(line => line.includes("mars-obsidian"));
		const alabasterRow = rendered.findIndex(line => line.includes("mars-alabaster"));
		const nordRow = rendered.findIndex(line => line.includes("dark-nord"));

		expect(obsidianRow).toBeGreaterThan(0);
		expect(alabasterRow).toBeGreaterThan(obsidianRow);
		expect(nordRow).toBeGreaterThan(alabasterRow);
		expect(rendered[obsidianRow]).toContain("Mars dark · Obsidian");
		expect(rendered[alabasterRow]).toContain("Mars light · Alabaster");
	});
});
