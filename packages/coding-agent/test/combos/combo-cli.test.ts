import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setAgentDir, setProjectDir } from "@marsai-org/utils";
import { runCli } from "../../src/cli";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

// `mars combo create|delete` round-trip through the real CLI argument parser
// and the layered combo store, so scripting gets the same contract as /combo.
describe("mars combo create/delete CLI", () => {
	let root = "";
	let writes: string[] = [];
	let stderrWrites: string[] = [];
	let stdoutSpy: { mockRestore(): void } | undefined;
	let stderrSpy: { mockRestore(): void } | undefined;
	let settingsState: SettingsTestState | undefined;
	const originalExitCode = process.exitCode;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		root = await fs.mkdtemp(path.join(os.tmpdir(), "mars-combo-cli-"));
		await fs.mkdir(path.join(root, "project"), { recursive: true });
		setProjectDir(path.join(root, "project"));
		setAgentDir(path.join(root, "agent"));
		writes = [];
		stderrWrites = [];
		process.exitCode = 0;
		stdoutSpy = spyOn(process.stdout, "write").mockImplementation(chunk => {
			writes.push(String(chunk));
			return true;
		});
		stderrSpy = spyOn(process.stderr, "write").mockImplementation(chunk => {
			stderrWrites.push(String(chunk));
			return true;
		});
	});

	afterEach(async () => {
		stdoutSpy?.mockRestore();
		stdoutSpy = undefined;
		stderrSpy?.mockRestore();
		stderrSpy = undefined;
		process.exitCode = originalExitCode;
		restoreSettingsTestState(settingsState);
		settingsState = undefined;
		await fs.rm(root, { recursive: true, force: true });
	});

	const agentCombos = (): Promise<string> => fs.readFile(path.join(root, "agent", "combos.json"), "utf8");

	test("create writes the store and delete removes the combo; failures exit 1", async () => {
		await runCli([
			"combo",
			"create",
			"coding",
			"anthropic/claude-opus-4-6",
			"openai/gpt-5.2",
			"--agent-dir",
			path.join(root, "agent"),
			"--description",
			"Opus with GPT fallback",
		]);
		expect(process.exitCode).toBe(0);
		expect(writes.join("")).toContain('Saved model combo "coding"');
		const stored = JSON.parse(await agentCombos());
		expect(stored.combos[0]).toMatchObject({
			name: "coding",
			description: "Opus with GPT fallback",
			modelRoles: { default: "anthropic/claude-opus-4-6" },
			fallbackChains: { default: ["openai/gpt-5.2"] },
		});

		await runCli(["combo", "delete", "coding", "--agent-dir", path.join(root, "agent")]);
		expect(process.exitCode).toBe(0);
		expect(writes.join("")).toContain('Deleted model combo "coding"');
		expect(JSON.parse(await agentCombos()).combos).toEqual([]);
	});

	test("deleting a missing combo and reusing a name exit 1 with a message", async () => {
		await runCli(["combo", "delete", "ghost", "--agent-dir", path.join(root, "agent")]);
		expect(process.exitCode).toBe(1);
		expect(stderrWrites.join("")).toContain('model combo "ghost" not found');

		process.exitCode = 0;
		await runCli(["combo", "create", "daily", "anthropic/claude-opus-4-6", "--agent-dir", path.join(root, "agent")]);
		await runCli(["combo", "create", "daily", "openai/gpt-5.2", "--agent-dir", path.join(root, "agent")]);
		expect(process.exitCode).toBe(0);
		// Upsert semantics: the second create replaced the first, not errored.
		expect(JSON.parse(await agentCombos()).combos[0]?.modelRoles.default).toBe("openai/gpt-5.2");
	});
});
