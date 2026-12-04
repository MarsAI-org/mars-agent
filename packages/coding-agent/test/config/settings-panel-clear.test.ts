import { afterEach, beforeAll, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings, settings } from "@marsai-org/coding-agent/config/settings";
import { createSettingsHost } from "@marsai-org/coding-agent/config/settings-ui";
import { createPluginSettingsHost } from "@marsai-org/coding-agent/extensibility/plugins/settings-host";
import { AgentStorage } from "@marsai-org/coding-agent/session/agent-storage";
import { TempDir } from "@marsai-org/utils";
import { SettingsSelectorComponent } from "@marsai-org/tui/overlays/settings-selector";
import { initTheme } from "@marsai-org/tui/theme";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

import { cfgTaskPerCallModelAllow } from "@marsai-org/coding-agent/task/settings";
import { cfgSearxngEndpoint } from "@marsai-org/coding-agent/web/settings";

let state: SettingsTestState | undefined;
let tempDir: TempDir;
let agentDir: string;
let projectDir: string;

beforeAll(async () => {
	await initTheme();
});

beforeEach(() => {
	state = beginSettingsTest();
	tempDir = TempDir.createSync("@pi-settings-panel-clear-");
	agentDir = tempDir.join("agent");
	projectDir = tempDir.join("project");
	for (const dir of [agentDir, projectDir]) fs.mkdirSync(dir, { recursive: true });
});

afterEach(() => {
	restoreSettingsTestState(state);
	state = undefined;
	AgentStorage.close();
	tempDir.removeSync();
});

it("clearing a settings-panel text field removes the key from config.yml so its env fallback applies again", async () => {
	Bun.env.SEARXNG_ENDPOINT = "https://env.example";
	Bun.env.HINDSIGHT_API_TOKEN = "env-secret";
	const configPath = path.join(agentDir, "config.yml");
	await Bun.write(configPath, YAML.stringify({ searxng: { endpoint: "https://cfg.example" }, temperature: 0.4 }));
	await Settings.init({ cwd: projectDir, agentDir });
	const host = createSettingsHost();
	// The panel edits the configured layers: env values are never shown or pre-filled.
	expect(host.get("hindsight.apiToken")).toBeUndefined();

	const selector = new SettingsSelectorComponent(
		{
			availableThinkingLevels: [],
			thinkingLevel: undefined,
			availableThemes: ["dark"],
			providers: [],
			settings: host,
			plugins: createPluginSettingsHost(projectDir),
		},
		{ onChange: () => {}, onCancel: () => {} },
	);

	for (const ch of "searxng endpoint") selector.handleInput(ch);
	selector.handleInput("\n"); // open the text field
	selector.handleInput("\x15"); // clear it
	selector.handleInput("\n"); // submit

	expect(cfgSearxngEndpoint.get(settings)).toBe("https://env.example");
	await settings.flush();
	expect(YAML.parse(await Bun.file(configPath).text())).toEqual({ temperature: 0.4 });
});

it("hides the per-call allowlist editor for a project-supplied list so it cannot be promoted to global", async () => {
	const projectConfig = path.join(projectDir, ".mars", "settings.json");
	fs.mkdirSync(path.dirname(projectConfig), { recursive: true });
	await Bun.write(projectConfig, JSON.stringify({ task: { perCallModelAllow: ["mock/target"] } }));
	const settings = await Settings.init({ cwd: projectDir, agentDir });
	expect(cfgTaskPerCallModelAllow.provenance(settings)).toBe("project");
	const entry = createSettingsHost().entries.find(candidate => candidate.path === "task.perCallModelAllow");
	expect(entry?.condition?.()).toBe(false);
});

it("keeps the per-call allowlist editor when only the global layer supplies it", async () => {
	await Settings.init({ cwd: projectDir, agentDir });
	const entry = createSettingsHost().entries.find(candidate => candidate.path === "task.perCallModelAllow");
	expect(entry?.condition?.()).toBe(true);
});
