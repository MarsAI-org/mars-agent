import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModelComboFromSelectors, saveCombo } from "../../src/combos";
import { BUILTIN_SLASH_COMMANDS, buildTuiBuiltinSlashCommands } from "../../src/slash-commands/builtin-registry";
import type { TuiSlashCommandRuntime } from "../../src/slash-commands/types";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mars-slash-ac-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Mars slash-command autocomplete completions", () => {
	test("/combo completes subcommands, inline hint, and async saved combo names (prefix + substring)", async () => {
		const cwd = await makeTempDir();
		await saveCombo(
			{ cwd },
			buildModelComboFromSelectors("deep-coding", ["anthropic/claude-opus-4-6", "openai/gpt-5.2"]),
			"project",
		);
		await saveCombo({ cwd }, buildModelComboFromSelectors("fast-draft", ["anthropic/claude-sonnet-4-6"]), "project");

		const runtime = {
			ctx: {
				sessionManager: { getCwd: () => cwd },
				settings: {},
				session: { modelRegistry: {}, effectiveServiceTier: () => undefined },
			},
		} as unknown as TuiSlashCommandRuntime;
		const combo = buildTuiBuiltinSlashCommands(runtime).find(c => c.name === "combo");
		expect(combo).toBeDefined();

		// Optional subcommand: empty prefix shows inline hint and returns null so Enter submits bare `/combo`
		expect(combo?.getInlineHint?.("")).toContain("new|list|show|use|edit|retries|test|save|create|rename|delete");
		expect(await combo?.getArgumentCompletions?.("")).toBeNull();

		// Partial subcommand + leading whitespace resilience
		const subMatches = await combo?.getArgumentCompletions?.("  ne");
		expect(subMatches?.map(item => item.label)).toEqual(["new"]);

		// Async saved combo name completions after `use `, `edit `, and `retries ` (prefix + substring)
		const allCombos = await combo?.getArgumentCompletions?.("use ");
		expect(allCombos?.map(item => item.label)).toContain("deep-coding");
		expect(allCombos?.map(item => item.label)).toContain("fast-draft");

		const editCombos = await combo?.getArgumentCompletions?.("edit ");
		expect(editCombos?.map(item => item.label)).toContain("deep-coding");
		expect(editCombos?.map(item => item.label)).toContain("fast-draft");

		const retryPresets = await combo?.getArgumentCompletions?.("retries deep-coding u");
		expect(retryPresets?.map(item => item.label)).toEqual(["unlimited"]);

		const subMatch = await combo?.getArgumentCompletions?.("use coding");
		expect(subMatch?.map(item => item.label)).toEqual(["deep-coding"]);
		expect(subMatch?.[0]?.value).toBe("use deep-coding ");
	});

	test("/theme completes subcommands and ranks prefix + substring theme names (obsidian -> mars-obsidian)", async () => {
		const themeCmd = BUILTIN_SLASH_COMMANDS.find(c => c.name === "theme");
		expect(themeCmd).toBeDefined();

		const subs = await themeCmd?.getArgumentCompletions?.("  s");
		expect(subs?.map(item => item.label)).toEqual(["set"]);

		const obsidian = await themeCmd?.getArgumentCompletions?.("set obsidian");
		expect(obsidian?.map(item => item.label)).toContain("mars-obsidian");
	});

	test("/usage, /swarm, and /help expose accurate subcommand and alias completions", async () => {
		const usageCmd = BUILTIN_SLASH_COMMANDS.find(c => c.name === "usage");
		expect(usageCmd?.getInlineHint?.("")).toContain("show|session|refresh|reset");
		expect((await usageCmd?.getArgumentCompletions?.("se"))?.map(i => i.label)).toEqual(["session"]);

		const swarmCmd = BUILTIN_SLASH_COMMANDS.find(c => c.name === "swarm");
		const swarmSubs = (await swarmCmd?.getArgumentCompletions?.(""))?.map(i => i.label) ?? [];
		expect(swarmSubs).toContain("board");
		expect(swarmSubs).toContain("status");
		expect(swarmSubs).toContain("on");
		expect(swarmSubs).toContain("off");

		const helpCmd = BUILTIN_SLASH_COMMANDS.find(c => c.name === "help");
		const byAlias = await helpCmd?.getArgumentCompletions?.("rewind");
		expect(byAlias?.map(i => i.label)).toContain("branch");
	});
});
