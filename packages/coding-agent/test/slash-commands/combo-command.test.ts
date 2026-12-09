import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@marsai-org/ai";
import { buildModelComboFromSelectors, type ResolvedCombo, saveCombo } from "../../src/combos";
import { getCombo } from "../../src/combos";
import { Settings } from "../../src/config/settings";
import { getAgentDir, setAgentDir } from "@marsai-org/utils";
import { SelectorController } from "../../src/modes/controllers/selector-controller";
import { cfgDefaultThinkingLevel, cfgRetryFallbackChains, cfgRetryMaxRetries } from "../../src/session/settings";
import type { InteractiveModeContext } from "../../src/modes/types";
import {
	BUILTIN_COMBO_SLASH_COMMANDS,
	formatComboListText,
	parseComboUseArgs,
} from "../../src/slash-commands/builtin-combos";
import type { SlashCommandRuntime } from "../../src/slash-commands/types";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mars-combo-cmd-test-"));
	tempDirs.push(dir);
	return dir;
}

const originalAgentDir = getAgentDir();

afterEach(async () => {
	setAgentDir(originalAgentDir);
	while (tempDirs.length > 0) {
		await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function createRuntime(cwd: string, outputs: string[]): SlashCommandRuntime {
	// Global combos follow the agent dir; keep every test's store inside its temp cwd.
	setAgentDir(path.join(cwd, "agent"));
	return {
		cwd,
		settings: Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-6" },
		}),
		output: (text: string) => {
			outputs.push(text);
		},
		refreshCommands: () => {},
		reloadPlugins: async () => {},
	} as unknown as SlashCommandRuntime;
}

describe("Mars /combo model-only slash command", () => {
	const comboSpec = BUILTIN_COMBO_SLASH_COMMANDS[0]!;

	test("parseComboUseArgs handles name and --dry-run cleanly", () => {
		expect(parseComboUseArgs("coding --dry-run")).toEqual({ name: "coding", dryRun: true });
		expect(parseComboUseArgs("fast")).toEqual({ name: "fast", dryRun: false });
		expect("error" in parseComboUseArgs("")).toBe(true);
		expect("error" in parseComboUseArgs("coding extra-arg")).toBe(true);
	});

	test("creates, lists, shows, previews, activates, snapshots, and deletes model combos", async () => {
		const cwd = await makeTempDir();
		const outputs: string[] = [];
		const runtime = createRuntime(cwd, outputs);

		await comboSpec.handle?.(
			{
				name: "combo",
				args: "create coding anthropic/claude-opus-4-6 openai/gpt-5.2 --project",
				text: "/combo create coding anthropic/claude-opus-4-6 openai/gpt-5.2 --project",
			},
			runtime,
		);
		expect(outputs[0]).toContain('Created model combo "coding" (project');

		await comboSpec.handle?.({ name: "combo", args: "list", text: "/combo list" }, runtime);
		expect(outputs[1]).toContain("coding");
		expect(outputs[1]).toContain("[project]");

		await comboSpec.handle?.({ name: "combo", args: "show coding", text: "/combo show coding" }, runtime);
		expect(outputs[2]).toContain("coding");
		expect(outputs[2]).toContain("anthropic/claude-opus-4-6");

		await comboSpec.handle?.(
			{ name: "combo", args: "use coding --dry-run", text: "/combo use coding --dry-run" },
			runtime,
		);
		expect(outputs[3]).toContain("Dry run");
		expect(outputs[3]).toContain("coding");

		await comboSpec.handle?.({ name: "combo", args: "use coding", text: "/combo use coding" }, runtime);
		expect(outputs[4]).toContain('Activated model combo "coding"');

		await comboSpec.handle?.(
			{ name: "combo", args: "save my-snap --project", text: "/combo save my-snap --project" },
			runtime,
		);
		expect(outputs[5]).toContain('Saved model combo "my-snap" (project)');

		await comboSpec.handle?.(
			{
				name: "combo",
				args: "rename coding coding-pro --project",
				text: "/combo rename coding coding-pro --project",
			},
			runtime,
		);
		expect(outputs[6]).toContain('Renamed model combo "coding" -> "coding-pro" (project)');

		await comboSpec.handle?.(
			{ name: "combo", args: "delete coding-pro --project", text: "/combo delete coding-pro --project" },
			runtime,
		);
		expect(outputs[7]).toContain('Deleted model combo "coding-pro" from project store');

		expect(formatComboListText([])).toContain("No model combos saved yet");
	});

	test("exports a combo to a file and imports it back, all-or-nothing, with a dry run", async () => {
		const cwd = await makeTempDir();
		const outputs: string[] = [];
		const runtime = createRuntime(cwd, outputs);
		const file = path.join(cwd, "shared.json");

		await comboSpec.handle?.(
			{
				name: "combo",
				args: "create share-me anthropic/claude-opus-4-6 openai/gpt-5.2 --project",
				text: "/combo create share-me",
			},
			runtime,
		);
		await comboSpec.handle?.(
			{ name: "combo", args: `export share-me ${file} --project`, text: "/combo export share-me" },
			runtime,
		);
		expect(outputs.at(-1)).toContain('Exported model combo "share-me" (project)');
		// Remove the project copy so the global import is observable (project shadows global).
		await comboSpec.handle?.(
			{ name: "combo", args: "delete share-me --project", text: "/combo delete share-me" },
			runtime,
		);
		expect(await getCombo({ cwd }, "share-me")).toBeUndefined();

		// Dry run validates and lists without writing.
		await comboSpec.handle?.({ name: "combo", args: `import ${file} --dry-run`, text: "/combo import dry" }, runtime);
		expect(outputs.at(-1)).toContain("Would import 1 model combo(s) into the global store: share-me");
		expect(await getCombo({ cwd }, "share-me")).toBeUndefined();

		// The imported combo lands in the global store under the same name.
		await comboSpec.handle?.({ name: "combo", args: `import ${file}`, text: "/combo import" }, runtime);
		expect(outputs.at(-1)).toContain("Imported 1 model combo(s) into global store");
		const resolved = await getCombo({ cwd }, "share-me");
		expect(resolved?.source).toBe("global");
		expect(resolved?.combo.modelRoles.default).toBe("anthropic/claude-opus-4-6");

		// A corrupt payload rejects atomically: nothing is written, nothing lost.
		const bad = path.join(cwd, "bad.json");
		await Bun.write(bad, JSON.stringify([{ name: "Bad Name", description: "x", modelRoles: { default: "a/b" } }]));
		await comboSpec.handle?.({ name: "combo", args: `import ${bad}`, text: "/combo import bad" }, runtime);
		expect(outputs.at(-1)).toContain("Import rejected");
		expect((await getCombo({ cwd }, "share-me"))?.source).toBe("global");
	});

	test("supports --retries unlimited on /combo create and /combo retries <name> <n|unlimited|default>", async () => {
		const cwd = await makeTempDir();
		const outputs: string[] = [];
		const runtime = createRuntime(cwd, outputs);

		await comboSpec.handle?.(
			{
				name: "combo",
				args: "create steady anthropic/claude-opus-4-6 openai/gpt-5.2 --retries unlimited --project",
				text: "/combo create steady anthropic/claude-opus-4-6 openai/gpt-5.2 --retries unlimited --project",
			},
			runtime,
		);
		expect(outputs[0]).toContain('Created model combo "steady"');
		expect(outputs[0]).toContain("retries: unlimited");

		await comboSpec.handle?.({ name: "combo", args: "show steady", text: "/combo show steady" }, runtime);
		expect(outputs[1]).toContain("Max Retries: unlimited");

		await comboSpec.handle?.(
			{ name: "combo", args: "retries steady 5 --project", text: "/combo retries steady 5 --project" },
			runtime,
		);
		expect(outputs[2]).toContain('Updated retries for model combo "steady" -> 5 (project)');

		await comboSpec.handle?.(
			{ name: "combo", args: "retries steady default --project", text: "/combo retries steady default --project" },
			runtime,
		);
		expect(outputs[3]).toContain('Updated retries for model combo "steady" -> default (project)');
	});

	test("/combo new and /combo add open ComboLauncher in create mode in TUI and emit guidance in ACP", async () => {
		const cwd = await makeTempDir();
		const outputs: string[] = [];
		const runtime = createRuntime(cwd, outputs);

		await comboSpec.handle?.({ name: "combo", args: "new", text: "/combo new" }, runtime);
		expect(outputs[0]).toContain("/combo create");

		const launcherCalls: Array<{ initialMode?: "list" | "create" | "edit"; initialEditName?: string } | undefined> =
			[];
		const statusMessages: string[] = [];
		const tuiRuntime = {
			ctx: {
				editor: { setText: () => {} },
				settings: Settings.isolated({}),
				sessionManager: { getCwd: () => cwd },
				showStatus: (text: string) => {
					statusMessages.push(text);
				},
				showComboLauncher: (options?: { initialMode?: "list" | "create" | "edit"; initialEditName?: string }) => {
					launcherCalls.push(options);
				},
			},
		} as unknown as Parameters<NonNullable<typeof comboSpec.handleTui>>[1];

		await comboSpec.handleTui?.({ name: "combo", args: "new", text: "/combo new" }, tuiRuntime);
		await comboSpec.handleTui?.({ name: "combo", args: "add", text: "/combo add" }, tuiRuntime);
		await comboSpec.handleTui?.({ name: "combo", args: "", text: "/combo" }, tuiRuntime);

		expect(launcherCalls).toEqual([{ initialMode: "create" }, { initialMode: "create" }, { initialMode: "list" }]);

		// `/combo edit <name>` validates existence, opens launcher in edit mode in TUI, and prints guidance in ACP
		await saveCombo({ cwd }, buildModelComboFromSelectors("dev-stack", ["anthropic/claude-opus-4-6"]), "project");
		await comboSpec.handle?.({ name: "combo", args: "edit dev-stack", text: "/combo edit dev-stack" }, runtime);
		expect(outputs[1]).toContain("/combo create dev-stack");

		await comboSpec.handleTui?.({ name: "combo", args: "edit dev-stack", text: "/combo edit dev-stack" }, tuiRuntime);
		expect(launcherCalls.at(-1)).toEqual({ initialMode: "edit", initialEditName: "dev-stack" });

		await comboSpec.handleTui?.({ name: "combo", args: "edit missing", text: "/combo edit missing" }, tuiRuntime);
		expect(statusMessages.at(-1)).toContain('Model combo "missing" not found');
	});

	test("/combo use in TUI routes through ctx.activateCombo and SelectorController.activateCombo switches the live session model", async () => {
		const cwd = await makeTempDir();
		const targetCombo = buildModelComboFromSelectors("opus-main", ["anthropic/claude-opus-4-6", "openai/gpt-5.2"]);
		await saveCombo({ cwd }, targetCombo, "project");

		const activated: ResolvedCombo[] = [];
		const tuiRuntime = {
			ctx: {
				editor: { setText: () => {} },
				settings: Settings.isolated({}),
				sessionManager: { getCwd: () => cwd },
				showStatus: () => {},
				activateCombo: async (resolved: ResolvedCombo) => {
					activated.push(resolved);
				},
			},
		} as unknown as Parameters<NonNullable<typeof comboSpec.handleTui>>[1];

		await comboSpec.handleTui?.({ name: "combo", args: "use opus-main", text: "/combo use opus-main" }, tuiRuntime);
		expect(activated).toHaveLength(1);
		expect(activated[0]?.combo.name).toBe("opus-main");

		// Verify SelectorController.activateCombo switches the live session model and invalidates statusLine
		const opusModel = {
			id: "claude-opus-4-6",
			name: "Claude Opus 4.6",
			provider: "anthropic",
			contextWindow: 200_000,
		} as unknown as Model;
		const showStatus = vi.fn();
		const showError = vi.fn();
		const invalidateStatusLine = vi.fn();
		const setActiveCombo = vi.fn();
		const requestRender = vi.fn();
		const setModelTemporary = vi.fn(async () => {});
		const settings = Settings.isolated({});
		const mockSession = {
			model: { id: "deepseek-v4.1-flash", provider: "deepseek" },
			modelRegistry: {
				getAvailable: () => [opusModel],
				getAll: () => [opusModel],
			},
			getContextUsage: () => ({ tokens: 1000, contextWindow: 200_000, percent: 0.5 }),
			setModelTemporary,
			setThinkingLevel: vi.fn(),
			thinkingLevel: undefined,
		};
		const ctx = {
			settings,
			session: mockSession,
			viewSession: mockSession,
			sessionManager: { getCwd: () => cwd },
			statusLine: { invalidate: invalidateStatusLine, setActiveCombo },
			ui: { requestRender },
			showStatus,
			showError,
			updateEditorBorderColor: vi.fn(),
		} as unknown as InteractiveModeContext;

		const controller = new SelectorController(ctx);
		const switchSpy = vi.spyOn(controller, "switchSessionModel").mockImplementation(async () => true);

		await controller.activateCombo({ combo: targetCombo, source: "project" });
		expect(switchSpy).toHaveBeenCalledWith(opusModel, undefined);
		expect(setActiveCombo).toHaveBeenCalledWith({
			name: "opus-main",
			primary: "anthropic/claude-opus-4-6",
			serving: "anthropic/claude-opus-4-6",
			isFallback: false,
			fallbackCount: 1,
		});
		expect(invalidateStatusLine).toHaveBeenCalled();
		expect(requestRender).toHaveBeenCalled();
		expect(showError).not.toHaveBeenCalled();
		expect(showStatus).toHaveBeenCalledWith(
			expect.stringContaining('Activated model combo "opus-main" -> anthropic/claude-opus-4-6'),
		);

		// `/combo test` verifies model readiness cleanly
		const testOutputs: string[] = [];
		const testRuntime = {
			cwd,
			settings,
			session: mockSession,
			output: (text: string) => {
				testOutputs.push(text);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		} as unknown as SlashCommandRuntime;
		await comboSpec.handle?.({ name: "combo", args: "test opus-main", text: "/combo test opus-main" }, testRuntime);
		expect(testOutputs[0]).toContain("✓ default: anthropic/claude-opus-4-6");
		expect(testOutputs[0]).toContain("✗ fallback[1]: openai/gpt-5.2");

		// Unresolved model selector must surface an error and not silently keep the old model
		showStatus.mockClear();
		showError.mockClear();
		switchSpy.mockClear();
		const missingCombo = buildModelComboFromSelectors("missing", ["nonexistent/model-x"]);
		await controller.activateCombo({ combo: missingCombo, source: "project" });
		expect(switchSpy).not.toHaveBeenCalled();
		expect(showError).toHaveBeenCalledWith(expect.stringContaining('model "nonexistent/model-x" is not available'));
		expect(showStatus).not.toHaveBeenCalled();
	});

	test("activating a combo is session-scoped and a later model switch drops its fallback settings", async () => {
		const cwd = await makeTempDir();
		const combo = buildModelComboFromSelectors(
			"session-only",
			["anthropic/claude-opus-4-6", "openai/gpt-5.2"],
			undefined,
			"unlimited",
		);
		const opusModel = {
			id: "claude-opus-4-6",
			name: "Claude Opus 4.6",
			provider: "anthropic",
			contextWindow: 200_000,
		} as unknown as Model;
		const otherModel = {
			id: "deepseek-v4.1-flash",
			name: "DeepSeek",
			provider: "deepseek",
			contextWindow: 128_000,
		} as unknown as Model;
		const showStatus = vi.fn();
		const showError = vi.fn();
		const setActiveCombo = vi.fn();
		const settings = Settings.isolated({});
		const mockSession = {
			model: otherModel,
			modelRegistry: { getAvailable: () => [opusModel, otherModel], getAll: () => [opusModel, otherModel] },
			getContextUsage: () => ({ tokens: 1000, contextWindow: 200_000, percent: 0.5 }),
			setModelTemporary: vi.fn(async () => {}),
			setThinkingLevel: vi.fn(),
			thinkingLevel: undefined,
		};
		const ctx = {
			settings,
			session: mockSession,
			viewSession: mockSession,
			sessionManager: { getCwd: () => cwd },
			statusLine: { invalidate: vi.fn(), setActiveCombo },
			ui: { requestRender: vi.fn() },
			keybindings: { getKeys: () => [] },
			showStatus,
			showError,
			updateEditorBorderColor: vi.fn(),
		} as unknown as InteractiveModeContext;

		const controller = new SelectorController(ctx);
		await controller.activateCombo({ combo, source: "project" });

		// The combo's retry profile is live for this session only.
		expect(cfgRetryFallbackChains.get(settings).default).toEqual(["openai/gpt-5.2"]);
		expect(cfgRetryMaxRetries.get(settings)).toBe(-1);
		expect(cfgRetryFallbackChains.provenance(settings)).toBe("runtime");
		expect(showError).not.toHaveBeenCalled();

		// Switching the model by hand leaves the combo: the fallback chain and
		// retry ceiling it installed are gone instead of surviving as defaults.
		await controller.switchSessionModel(otherModel);
		expect(cfgRetryFallbackChains.get(settings)).toEqual({});
		expect(cfgRetryMaxRetries.get(settings)).toBe(10);
		expect(String(cfgDefaultThinkingLevel.get(settings))).toBe("high");
		expect(setActiveCombo).toHaveBeenLastCalledWith(null);
		expect(mockSession.setModelTemporary).toHaveBeenLastCalledWith(otherModel, undefined);
	});
});
