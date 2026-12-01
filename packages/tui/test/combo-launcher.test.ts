import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { visibleWidth } from "@marsai-org/tui";
import {
	type ComboCreateDraft,
	ComboLauncherComponent,
	type ComboLauncherItem,
	type ComboModelChoice,
	suggestComboSlug,
} from "@marsai-org/tui/apps/combo-launcher";
import { initTheme, setSymbolPreset, setTheme } from "@marsai-org/tui/theme";

const SAMPLE_ITEMS: readonly ComboLauncherItem[] = [
	{
		name: "fast-build",
		source: "project",
		description: "Fast coding stack with automatic fallback",
		summary: "claude-sonnet-4-6 → +2",
		tags: ["speed", "coding"],
		previewLines: [
			"default: anthropic/claude-sonnet-4-6",
			"smol: google/gemini-2.5-flash",
			"thinking: low",
			"fallbacks: openai/gpt-4o, google/gemini-2.5-pro",
		],
	},
	{
		name: "deep-arch",
		source: "global",
		description: "High-reasoning architecture stack",
		summary: "claude-opus-4-6 → +1",
		tags: ["reasoning"],
		previewLines: ["default: anthropic/claude-opus-4-6", "thinking: high", "fallbacks: openai/o3"],
	},
];

const SAMPLE_MODELS: readonly ComboModelChoice[] = [
	{ selector: "anthropic/claude-sonnet-4-6", label: "Claude Sonnet 4.6", provider: "anthropic", active: true },
	{ selector: "openai/gpt-4o", label: "GPT-4o", provider: "openai" },
	{ selector: "google/gemini-2.5-pro", label: "Gemini 2.5 Pro", provider: "google" },
];

/** Encode an ASCII string into Kitty CSI-u sequences (`\x1b[<code>u`) to verify modern terminal input. */
function toKittyCsiU(text: string): string[] {
	return [...text].map(ch => `\x1b[${ch.codePointAt(0)}u`);
}

describe("ComboLauncherComponent (Model Combos)", () => {
	beforeAll(async () => {
		await initTheme(false);
	});

	afterEach(async () => {
		await setTheme("dark");
		await setSymbolPreset("unicode");
	});

	it("opens creator via selectable '+ New Model Combo' row with Enter (never 'n' hotkey) even when items is empty", () => {
		const launcher = new ComboLauncherComponent({
			items: [],
			availableModels: SAMPLE_MODELS,
			onRun: () => {},
			onCreate: () => null,
			onClose: () => {},
		});
		const lines = launcher.render(100);
		const plain = Bun.stripANSI(lines.join("\n"));
		expect(plain).toContain("MODEL COMBOS");
		expect(plain).toContain("+ New Model Combo");
		expect(plain).toContain("select");
		expect(plain).not.toContain("n new");
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(100);

		// Typing 'n' filters search instead of opening creator
		launcher.handleInput("n");
		expect(launcher.mode).toBe("list");
		expect(launcher.query).toBe("n");

		// Clearing search and pressing Enter on '+ New Model Combo' launches the wizard
		launcher.handleInput("\x7f");
		expect(launcher.isNewRowSelected).toBe(true);
		launcher.handleInput("\r");
		expect(launcher.mode).toBe("create");
		expect(launcher.createStep).toBe(1);
	});

	it("runs the full 3-step creator wizard using arrow keys and Kitty CSI-u text input", () => {
		const drafts: ComboCreateDraft[] = [];
		const launcher = new ComboLauncherComponent({
			items: [],
			availableModels: SAMPLE_MODELS,
			onRun: () => {},
			onCreate: draft => {
				drafts.push(draft);
				return {
					name: draft.name,
					source: draft.scope,
					description: `${draft.primary} with ${draft.fallbacks.length} fallbacks`,
					summary: `${draft.primary} → +${draft.fallbacks.length}`,
					previewLines: [`default: ${draft.primary}`],
				};
			},
			onClose: () => {},
		});

		// Launch wizard via Enter on '+ New Model Combo'
		launcher.handleInput("\r");
		expect(launcher.createStep).toBe(1);
		// Step 1: Enter picks active primary (claude-sonnet-4-6) -> Step 2
		launcher.handleInput("\r");
		expect(launcher.createStep).toBe(2);
		expect(launcher.draftName).toBe(suggestComboSlug("anthropic/claude-sonnet-4-6"));

		// Step 2: Right arrow adds first fallback (gpt-4o), Down + Right adds second (gemini-2.5-pro)
		launcher.handleInput("\x1b[C");
		launcher.handleInput("\x1b[B");
		launcher.handleInput("\x1b[C");
		expect(launcher.draftFallbacks).toEqual(["openai/gpt-4o", "google/gemini-2.5-pro"]);
		// Left arrow removes second, Right adds it back
		launcher.handleInput("\x1b[D");
		expect(launcher.draftFallbacks).toEqual(["openai/gpt-4o"]);
		launcher.handleInput("\x1b[C");
		expect(launcher.draftFallbacks).toEqual(["openai/gpt-4o", "google/gemini-2.5-pro"]);
		// Enter advances to Step 3
		launcher.handleInput("\r");
		expect(launcher.createStep).toBe(3);

		// Step 3: Clear with Ctrl+U and type custom name using Kitty CSI-u (including uppercase + space -> slug)
		launcher.handleInput("\x15");
		for (const seq of toKittyCsiU("My Stack")) launcher.handleInput(seq);
		expect(launcher.draftName).toBe("my-stack");

		// Down moves to Scope field, Right toggles scope to project
		launcher.handleInput("\x1b[B");
		launcher.handleInput("\x1b[C");
		expect(launcher.draftScope).toBe("project");

		// Enter saves
		launcher.handleInput("\r");

		expect(drafts).toEqual([
			{
				name: "my-stack",
				primary: "anthropic/claude-sonnet-4-6",
				fallbacks: ["openai/gpt-4o", "google/gemini-2.5-pro"],
				scope: "project",
			},
		]);
		expect(launcher.mode).toBe("list");
		expect(launcher.selectedItem?.name).toBe("my-stack");
		expect(launcher.statusNotice).toContain("Created combo my-stack");
	});

	it("starts directly in creator mode when initialMode='create' and closes on Esc from Step 1", () => {
		let closed = false;
		const launcher = new ComboLauncherComponent({
			items: SAMPLE_ITEMS,
			availableModels: SAMPLE_MODELS,
			initialMode: "create",
			onRun: () => {},
			onCreate: () => null,
			onClose: () => {
				closed = true;
			},
		});
		expect(launcher.mode).toBe("create");
		expect(launcher.createStep).toBe(1);
		launcher.handleInput("\x1b");
		expect(closed).toBe(true);
	});

	it("uses pure arrow-key action bar (Activate | Rename | Preview | Delete) and search-only typing", () => {
		const runs: Array<{ name: string; dryRun: boolean }> = [];
		const renamed: Array<{ from: string; to: string }> = [];
		const deleted: string[] = [];
		const launcher = new ComboLauncherComponent({
			items: SAMPLE_ITEMS,
			availableModels: SAMPLE_MODELS,
			onRun: (item, opts) => runs.push({ name: item.name, dryRun: opts.dryRun }),
			onCreate: () => null,
			onRename: (item, newName) => {
				renamed.push({ from: item.name, to: newName });
				return { ...item, name: newName };
			},
			onDelete: item => {
				deleted.push(item.name);
				return true;
			},
			onClose: () => {},
		});

		// Starts on first saved combo (fast-build), with Activate selected
		expect(launcher.selectedItem?.name).toBe("fast-build");
		expect(launcher.selectedAction).toBe("activate");

		// Typing 'p', 'd', 'n' ONLY filters search (no single-letter hotkeys)
		launcher.handleInput("p");
		expect(launcher.query).toBe("p");
		expect(runs).toEqual([]);
		launcher.handleInput("\x7f");

		// Right -> Rename, Enter -> opens rename modal
		launcher.handleInput("\x1b[C");
		expect(launcher.selectedAction).toBe("rename");
		launcher.handleInput("\r");
		expect(launcher.mode).toBe("rename");
		// Edit name via Ctrl+U + Kitty CSI-u input, Enter saves
		launcher.handleInput("\x15");
		for (const seq of toKittyCsiU("turbo-build")) launcher.handleInput(seq);
		launcher.handleInput("\r");
		expect(launcher.mode).toBe("list");
		expect(renamed).toEqual([{ from: "fast-build", to: "turbo-build" }]);
		expect(launcher.selectedItem?.name).toBe("turbo-build");

		// Moving Down resets action bar to Activate
		launcher.handleInput("\x1b[C"); // rename
		launcher.handleInput("\x1b[B"); // move to deep-arch
		expect(launcher.selectedItem?.name).toBe("deep-arch");
		expect(launcher.selectedAction).toBe("activate");

		// Right x2 -> Preview, Enter -> dryRun: true
		launcher.handleInput("\x1b[C"); // rename
		launcher.handleInput("\x1b[C"); // preview
		expect(launcher.selectedAction).toBe("preview");
		launcher.handleInput("\r");
		expect(runs).toEqual([{ name: "deep-arch", dryRun: true }]);

		// Right -> Delete, Enter -> deletes deep-arch
		launcher.handleInput("\x1b[C");
		expect(launcher.selectedAction).toBe("delete");
		launcher.handleInput("\r");
		expect(deleted).toEqual(["deep-arch"]);
		expect(launcher.filteredItems.map(i => i.name)).toEqual(["turbo-build"]);
	});

	it("renders list, rename modal, and all 3 wizard steps with zero overflow across 60/80/120 cols and themes/ascii", async () => {
		const launcher = new ComboLauncherComponent({
			items: SAMPLE_ITEMS,
			availableModels: SAMPLE_MODELS,
			onRun: () => {},
			onCreate: () => null,
			onRename: (item, newName) => ({ ...item, name: newName }),
			onDelete: () => true,
			onClose: () => {},
		});

		for (const [themeName, preset] of [
			["mars-obsidian", "unicode"],
			["mars-alabaster", "unicode"],
			["mars-obsidian", "ascii"],
		] as const) {
			await setTheme(themeName);
			await setSymbolPreset(preset);
			for (const width of [60, 80, 120]) {
				const listLines = launcher.render(width);
				for (const line of listLines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}

		// Verify rename modal across widths/themes/ascii
		launcher.handleInput("\x1b[C"); // rename
		launcher.handleInput("\r");
		expect(launcher.mode).toBe("rename");
		for (const [themeName, preset] of [
			["mars-obsidian", "unicode"],
			["mars-alabaster", "unicode"],
			["mars-obsidian", "ascii"],
		] as const) {
			await setTheme(themeName);
			await setSymbolPreset(preset);
			for (const width of [60, 80, 120]) {
				const renameLines = launcher.render(width);
				expect(Bun.stripANSI(renameLines.join("\n"))).toContain("RENAME MODEL COMBO");
				for (const line of renameLines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
		launcher.handleInput("\x1b"); // back to list

		// Move Up to '+ New Model Combo' and launch wizard
		launcher.handleInput("\x1b[A");
		expect(launcher.isNewRowSelected).toBe(true);
		launcher.handleInput("\r");
		for (const step of [1, 2, 3] as const) {
			expect(launcher.createStep).toBe(step);
			for (const [themeName, preset] of [
				["mars-obsidian", "unicode"],
				["mars-alabaster", "unicode"],
				["mars-obsidian", "ascii"],
			] as const) {
				await setTheme(themeName);
				await setSymbolPreset(preset);
				for (const width of [60, 80, 120]) {
					const lines = launcher.render(width);
					expect(Bun.stripANSI(lines.join("\n"))).toContain(`Step ${step}/3`);
					for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				}
			}
			if (step < 3) launcher.handleInput("\r");
		}
	});
});
