import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@marsai-org/agent-core";
import { buildModel } from "@marsai-org/catalog/build";
import { visibleWidth } from "@marsai-org/tui";
import type { TUI } from "../src/index";
import {
	ModelHubComponent,
	type ModelHubCallbacks,
	type ModelHubRegistry,
	type ModelHubSource,
} from "../src/overlays/model-hub";
import { ModelPickerComponent, type ModelPickerRegistry } from "../src/overlays/model-picker";
import type { ModelSelectorComboOption } from "../src/overlays/model-selector";
import { ThinkingSelectorComponent } from "../src/overlays/thinking-selector";
import { initTheme, setSymbolPreset, setTheme } from "../src/theme";

const tuiStub = { requestRender: () => {}, terminal: { rows: 30 } } as unknown as TUI;

const sonnet = buildModel({
	id: "claude-sonnet",
	name: "claude-sonnet",
	api: "openai-completions",
	provider: "anthropic",
	baseUrl: "https://example.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 1024,
});

const SAMPLE_COMBOS: readonly ModelSelectorComboOption[] = [
	{
		name: "fast-build",
		description: "Fast coding stack with automatic fallback",
		summary: "claude-sonnet → +2",
		source: "project",
	},
	{
		name: "deep-arch",
		description: "High-reasoning architecture stack",
		summary: "claude-opus → +1",
		source: "global",
	},
];

const source: ModelHubSource = {
	revision: 0,
	disabledProviders: [],
	fallbackChains: {},
	modelRoleStorage: "global",
	cycleOrder: [],
	getProjectModelRole: () => undefined,
	getGlobalModelRole: () => undefined,
	getModelRoleSource: () => "default",
	defaultThinkingLevel: "high",
	modelProviderOrder: [],
	knownRoleIds: ["default"],
	mruOrder: [],
	modelPerf: new Map(),
	getModelRole: () => undefined,
	getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
	defaultRoleChain: () => [],
	resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
};

const hubRegistryStub: ModelHubRegistry = {
	getError: () => undefined,
	getAvailable: () => [sonnet],
	getAll: () => [sonnet],
	authStorage: { keys: { source: () => undefined } },
	getDiscoverableProviders: () => [],
	getProviderDiscoveryState: () => undefined,
	find: () => undefined,
	refresh: async () => {},
	refreshProvider: async () => {},
};

const pickerRegistryStub: ModelPickerRegistry = {
	getError: () => undefined,
	getAvailable: () => [sonnet],
	getAll: () => [sonnet],
	refreshIfStale: async () => false,
};

describe("ModelHubComponent & ModelPickerComponent saved combos integration", () => {
	beforeAll(async () => {
		await initTheme(false);
	});

	afterEach(async () => {
		await setTheme("dark");
		await setSymbolPreset("unicode");
	});

	it("shows a Combos sidebar entry in ModelHubComponent (/model) and activates a combo with arrows + Enter", () => {
		const activated: string[] = [];
		let cancelled = false;
		const callbacks: ModelHubCallbacks = {
			onAssign: () => {},
			onUnassign: () => {},
			onSelectCombo: name => {
				activated.push(name);
			},
			onCancel: () => {
				cancelled = true;
			},
		};
		const hub = new ModelHubComponent(tuiStub, source, hubRegistryStub, [{ model: sonnet }], callbacks, {
			combos: SAMPLE_COMBOS,
		});

		// Initially on "All models"; Left focuses sidebar, Up moves to "Combos"
		hub.handleInput("\x1b[D"); // left -> focus sidebar
		hub.handleInput("\x1b[A"); // up -> Combos (fixed order: Roles, Combos, All models)

		const lines = hub.render(100);
		const plain = Bun.stripANSI(lines.join("\n"));
		expect(plain).toContain("Combos");
		expect(plain).toContain("fast-build");
		expect(plain).toContain("deep-arch");
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(100);

		// Right focuses combo list, Down selects second combo (deep-arch), Enter activates
		hub.handleInput("\x1b[C");
		hub.handleInput("\x1b[B");
		hub.handleInput("\r");

		expect(activated).toEqual(["deep-arch"]);
		expect(cancelled).toBe(true);
	});

	it("surfaces saved combos in ModelPickerComponent (Alt+P) and calls onSelectCombo on Enter", () => {
		const activated: string[] = [];
		const pickedModels: string[] = [];
		const picker = new ModelPickerComponent(
			tuiStub,
			source,
			pickerRegistryStub,
			[{ model: sonnet }],
			{
				onPick: (_model, selector) => pickedModels.push(selector),
				onSelectCombo: name => {
					activated.push(name);
				},
				onCancel: () => {},
			},
			{ combos: SAMPLE_COMBOS },
		);

		const lines = picker.render(100);
		const plain = Bun.stripANSI(lines.join("\n"));
		expect(plain).toContain("fast-build");
		expect(plain).toContain("deep-arch");
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(100);

		// First row is fast-build; pressing Enter activates it via onSelectCombo (not onPick)
		picker.handleInput("\r");
		expect(activated).toEqual(["fast-build"]);
		expect(pickedModels).toEqual([]);
	});

	it("renders Mars Editorial Instrument chrome across /model, Alt+P, and /thinking with zero overflow at 60/80/120 cols in obsidian, alabaster, and ascii", async () => {
		const hub = new ModelHubComponent(
			tuiStub,
			source,
			hubRegistryStub,
			[{ model: sonnet }],
			{ onAssign: () => {}, onUnassign: () => {}, onSelectCombo: () => {}, onCancel: () => {} },
			{ combos: SAMPLE_COMBOS, currentSelector: "anthropic/claude-sonnet" },
		);
		const picker = new ModelPickerComponent(
			tuiStub,
			source,
			pickerRegistryStub,
			[{ model: sonnet }],
			{ onPick: () => {}, onSelectCombo: () => {}, onCancel: () => {} },
			{ combos: SAMPLE_COMBOS, currentSelector: "anthropic/claude-sonnet" },
		);

		for (const [themeName, preset] of [
			["mars-obsidian", "unicode"],
			["mars-alabaster", "unicode"],
			["mars-obsidian", "ascii"],
		] as const) {
			await setTheme(themeName);
			await setSymbolPreset(preset);
			const thinking = new ThinkingSelectorComponent(
				ThinkingLevel.High,
				[ThinkingLevel.Off, ThinkingLevel.Low, ThinkingLevel.Medium, ThinkingLevel.High],
				() => {},
				() => {},
			);
			for (const width of [60, 80, 120]) {
				const hubLines = hub.render(width);
				const hubPlain = Bun.stripANSI(hubLines.join("\n"));
				expect(hubPlain).toContain("Model Hub");
				for (const line of hubLines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);

				const pickerLines = picker.render(width);
				const pickerPlain = Bun.stripANSI(pickerLines.join("\n"));
				expect(pickerPlain).toContain("Model Picker");
				for (const line of pickerLines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);

				const thinkingLines = thinking.render(width);
				const thinkingPlain = Bun.stripANSI(thinkingLines.join("\n"));
				expect(thinkingPlain).toContain("Thinking");
				for (const line of thinkingLines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
	});
});
