import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { CombinedAutocompleteProvider, Editor, type SlashCommand, visibleWidth } from "@marsai-org/tui";
import { getEditorTheme, initTheme, setSymbolPreset } from "@marsai-org/tui/theme";

function onceAutocompleteUpdate(editor: Editor): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const prev = editor.onAutocompleteUpdate;
	editor.onAutocompleteUpdate = () => {
		prev?.();
		editor.onAutocompleteUpdate = prev;
		resolve();
	};
	return promise;
}

describe("slash command autocomplete UX & Mars dropdown styling", () => {
	beforeAll(async () => {
		await initTheme(false);
	});

	afterEach(async () => {
		await setSymbolPreset("unicode");
	});

	it("ranks exact and prefix matches (/combo, /commit, /compact) above weak fuzzy matches for /co", () => {
		const commands: SlashCommand[] = [
			{ name: "doctor", description: "Check core environment health" },
			{ name: "combo", description: "Manage model combos" },
			{ name: "commit", description: "Commit staged changes" },
			{ name: "compact", description: "Compact session context" },
			{ name: "collab", description: "Collaborate live" },
		];
		const provider = new CombinedAutocompleteProvider(commands, process.cwd());
		const sync = provider.trySyncSlashCompletion("/co");
		expect(sync).not.toBeNull();
		const names = (sync?.items ?? []).map(i => i.value);
		expect(names.slice(0, 4)).toEqual(["combo", "commit", "compact", "collab"]);
		// Description/subsequence hit ("doctor" contains c+o) ranks strictly below prefix matches
		expect(names.indexOf("doctor")).toBeGreaterThan(3);
	});

	it("triggers slash argument completions on Tab after /combo and chains subcommand -> combo name completions", async () => {
		const comboCommand: SlashCommand = {
			name: "combo",
			description: "Manage model combos",
			async getArgumentCompletions(argText: string) {
				if (argText.startsWith("use ")) {
					return [
						{ value: "use fast-build", label: "fast-build", description: "project model combo" },
						{ value: "use deep-arch", label: "deep-arch", description: "global model combo" },
					];
				}
				return [
					{ value: "use ", label: "use", description: "Activate a model combo" },
					{ value: "new", label: "new", description: "Create a model combo" },
				];
			},
		};
		const provider = new CombinedAutocompleteProvider([comboCommand], process.cwd());
		const editor = new Editor(getEditorTheme());
		editor.setAutocompleteProvider(provider);

		// Tab on `/combo ` opens subcommand completions instead of falling through to file completion
		editor.setText("/combo ");
		const firstOpen = onceAutocompleteUpdate(editor);
		editor.handleInput("\t");
		await firstOpen;
		expect(editor.isShowingAutocomplete()).toBe(true);
		const firstRender = Bun.stripANSI(editor.render(80).join("\n"));
		expect(firstRender).toContain("use");
		expect(firstRender).toContain("▎");

		// Tab accepts `use ` and automatically chains into saved combo name completions
		const chainedOpen = onceAutocompleteUpdate(editor);
		editor.handleInput("\t");
		await chainedOpen;
		await Bun.sleep(15);
		expect(editor.getText()).toBe("/combo use ");
		const secondRender = Bun.stripANSI(editor.render(80).join("\n"));
		expect(secondRender).toContain("fast-build");
		for (const line of editor.render(80)) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		}
	});

	it("drops stale async getArgumentCompletions results when AbortSignal aborts before resolution", async () => {
		const deferred = Promise.withResolvers<Array<{ value: string; label: string }>>();
		const slowCmd: SlashCommand = {
			name: "combo",
			description: "Manage model combos",
			getArgumentCompletions: () => deferred.promise,
		};
		const provider = new CombinedAutocompleteProvider([slowCmd], process.cwd());
		const controller = new AbortController();
		const pending = provider.getSuggestions(["/combo "], 0, 7, controller.signal);
		controller.abort();
		deferred.resolve([{ value: "use ", label: "use" }]);
		expect(await pending).toBeNull();
	});
});
