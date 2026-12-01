import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@marsai-org/ai";
import { buildModelComboFromSelectors, type ResolvedCombo, saveCombo } from "../../src/combos";
import { Settings } from "../../src/config/settings";
import { SelectorController } from "../../src/modes/controllers/selector-controller";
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

afterEach(async () => {
	while (tempDirs.length > 0) {
		await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function createRuntime(cwd: string, outputs: string[]): SlashCommandRuntime {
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

	test("/combo new and /combo add open ComboLauncher in create mode in TUI and emit guidance in ACP", async () => {
		const cwd = await makeTempDir();
		const outputs: string[] = [];
		const runtime = createRuntime(cwd, outputs);

		await comboSpec.handle?.({ name: "combo", args: "new", text: "/combo new" }, runtime);
		expect(outputs[0]).toContain("/combo create");

		const launcherCalls: Array<{ initialMode?: "list" | "create" } | undefined> = [];
		const tuiRuntime = {
			ctx: {
				editor: { setText: () => {} },
				settings: Settings.isolated({}),
				sessionManager: { getCwd: () => cwd },
				showStatus: () => {},
				showComboLauncher: (options?: { initialMode?: "list" | "create" }) => {
					launcherCalls.push(options);
				},
			},
		} as unknown as Parameters<NonNullable<typeof comboSpec.handleTui>>[1];

		await comboSpec.handleTui?.({ name: "combo", args: "new", text: "/combo new" }, tuiRuntime);
		await comboSpec.handleTui?.({ name: "combo", args: "add", text: "/combo add" }, tuiRuntime);
		await comboSpec.handleTui?.({ name: "combo", args: "", text: "/combo" }, tuiRuntime);

		expect(launcherCalls).toEqual([{ initialMode: "create" }, { initialMode: "create" }, { initialMode: "list" }]);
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
			statusLine: { invalidate: invalidateStatusLine },
			ui: { requestRender },
			showStatus,
			showError,
			updateEditorBorderColor: vi.fn(),
		} as unknown as InteractiveModeContext;

		const controller = new SelectorController(ctx);
		const switchSpy = vi.spyOn(controller, "switchSessionModel").mockImplementation(async () => {});

		await controller.activateCombo({ combo: targetCombo, source: "project" });
		expect(switchSpy).toHaveBeenCalledWith(opusModel, undefined);
		expect(invalidateStatusLine).toHaveBeenCalled();
		expect(requestRender).toHaveBeenCalled();
		expect(showError).not.toHaveBeenCalled();
		expect(showStatus).toHaveBeenCalledWith(
			expect.stringContaining('Activated model combo "opus-main" -> anthropic/claude-opus-4-6'),
		);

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
});
