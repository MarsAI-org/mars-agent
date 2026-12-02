import { describe, expect, test } from "bun:test";
import { CommandPaletteComponent, type CommandPaletteItem } from "../src/apps/command-palette";
import { KEYBINDINGS } from "../src/app-keybindings";
import { initTheme } from "../src/theme/index";
import { stripTerminalSequences, visibleWidth } from "../src/utils";

initTheme();

const SAMPLE_ITEMS: CommandPaletteItem[] = [
	{
		id: "slash:doctor",
		label: "/doctor",
		category: "Diagnostics",
		description: "Run environment and runtime health checks",
		keywords: ["health", "diagnostics"],
	},
	{
		id: "slash:theme",
		label: "/theme",
		category: "Appearance",
		description: "Switch or preview a terminal theme",
		keywords: ["colors", "dark", "light"],
	},
	{
		id: "slash:diff",
		label: "/diff",
		category: "Git",
		description: "Inspect working-tree diff summary",
		shortcut: "Alt+G",
	},
	{
		id: "skill:review",
		label: "/skill:review",
		category: "Skill",
		description: "Run structured code review",
	},
];

describe("CommandPaletteComponent", () => {
	test("registers app.command.palette keybinding as alt+k", () => {
		expect(KEYBINDINGS["app.command.palette"].defaultKeys).toBe("alt+k");
	});

	test("filters items by query across label, category, description, and keywords and selects on Enter", () => {
		const selected: CommandPaletteItem[] = [];
		const palette = new CommandPaletteComponent(SAMPLE_ITEMS, {
			onSelect: item => selected.push(item),
			onCancel: () => {},
		});

		for (const ch of "health") palette.handleInput(ch);
		expect(palette.query).toBe("health");
		expect(palette.filteredItems.map(i => i.id)).toEqual(["slash:doctor"]);

		palette.handleInput("\r");
		expect(selected.map(i => i.id)).toEqual(["slash:doctor"]);
	});

	test("navigates selection with down/up, clears query with ctrl+u, and cancels on Escape", () => {
		let cancelled = false;
		const palette = new CommandPaletteComponent(SAMPLE_ITEMS, {
			onSelect: () => {},
			onCancel: () => {
				cancelled = true;
			},
		});

		expect(palette.selectedItem?.id).toBe("slash:doctor");
		palette.handleInput("\x1b[B"); // Down
		expect(palette.selectedItem?.id).toBe("slash:theme");
		palette.handleInput("\x1b[A"); // Up
		expect(palette.selectedItem?.id).toBe("slash:doctor");

		palette.handleInput("z");
		palette.handleInput("z");
		palette.handleInput("z");
		expect(palette.filteredItems).toHaveLength(0);

		palette.handleInput("\x15"); // Ctrl+U
		expect(palette.query).toBe("");
		expect(palette.filteredItems).toHaveLength(SAMPLE_ITEMS.length);

		palette.handleInput("\x1b"); // Escape
		expect(cancelled).toBe(true);
	});

	test("renders sanitized lines bounded to requested width and replaces tabs", () => {
		const palette = new CommandPaletteComponent(
			[
				{
					id: "tabbed",
					label: "/tabbed",
					category: "Session",
					description: "desc\twith\ttabs\tand a very long suffix that must truncate cleanly",
					shortcut: "Alt+K",
				},
			],
			{ onSelect: () => {}, onCancel: () => {} },
		);

		const lines = palette.render(64);
		expect(lines.length).toBeGreaterThan(4);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(64);
			expect(stripTerminalSequences(line)).not.toContain("\t");
		}
		expect(lines.map(stripTerminalSequences).join("\n")).toContain("/tabbed");
		expect(lines.map(stripTerminalSequences).join("\n")).toContain("Command Palette");
		expect(lines.map(stripTerminalSequences).join("\n")).toContain("▎");
	});
});
