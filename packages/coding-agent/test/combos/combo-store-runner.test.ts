import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	applyModelCombo,
	BUILTIN_COMBOS,
	buildModelComboFromSelectors,
	deleteCombo,
	formatComboDetails,
	formatComboDryRun,
	formatComboPreviewLines,
	formatComboSummaryTag,
	getCombo,
	getComboFilePath,
	isValidComboName,
	listCombos,
	listCombosSync,
	type ModelCombo,
	renameCombo,
	saveCombo,
	snapshotCurrentModelCombo,
	validateComboDefinition,
	validateComboFile,
	validateComboFiles,
} from "@marsai-org/coding-agent/combos";
import { cfgModelRoles } from "@marsai-org/coding-agent/config/model-settings";
import { resetSettingsForTest, Settings } from "@marsai-org/coding-agent/config/settings";
import { cfgDefaultThinkingLevel, cfgRetryFallbackChains } from "@marsai-org/coding-agent/session/settings";

afterEach(() => {
	resetSettingsForTest();
	vi.restoreAllMocks();
});

describe("ModelCombo schema validation", () => {
	it("validates combo names and rejects malformed model combo definitions", () => {
		expect(isValidComboName("resilient")).toBe(true);
		expect(isValidComboName("fast_stack-2")).toBe(true);
		expect(isValidComboName("BadName")).toBe(false);
		expect(isValidComboName("")).toBe(false);
		expect(isValidComboName("-leading-dash")).toBe(false);
		expect(BUILTIN_COMBOS).toEqual([]);

		const badModel = validateComboDefinition({
			name: "m1",
			description: "empty roles",
			modelRoles: {},
		});
		expect(badModel.valid).toBe(false);
		if (!badModel.valid) {
			expect(badModel.errors.some(e => e.includes("modelRoles"))).toBe(true);
		}

		const badChains = validateComboDefinition({
			name: "m2",
			description: "bad fallback chain",
			modelRoles: { default: "anthropic/claude-opus-4-6" },
			fallbackChains: { default: [""] },
		});
		expect(badChains.valid).toBe(false);
		if (!badChains.valid) {
			expect(badChains.errors.some(e => e.includes("fallbackChains.default[0]"))).toBe(true);
		}

		const dupFile = validateComboFile({
			version: 1,
			combos: [
				{ name: "dup", description: "first", modelRoles: { default: "a/b" } },
				{ name: "dup", description: "second", modelRoles: { default: "c/d" } },
			],
		});
		expect(dupFile.valid).toBe(false);
		expect(dupFile.errors.some(e => e.includes("duplicate combo name"))).toBe(true);
	});
});

describe("Layered ModelCombo store (project > global)", () => {
	it("resolves precedence, saves/deletes per scope, and handles missing or corrupt files", async () => {
		const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mars-model-combo-store-"));
		const agentDir = path.join(tempRoot, "agent");
		const projectDir = path.join(tempRoot, "project");
		await fs.mkdir(projectDir, { recursive: true });
		const ctx = { cwd: projectDir, agentDir };

		try {
			// Initially empty (no fake built-in combos)
			expect(await listCombos(ctx)).toEqual([]);
			const emptyChecks = await validateComboFiles(ctx);
			expect(emptyChecks.every(r => !r.exists && r.valid && r.count === 0)).toBe(true);

			// Save global combo
			const globalCombo = buildModelComboFromSelectors("daily", [
				"anthropic/claude-opus-4-6",
				"anthropic/claude-sonnet-4-5",
			]);
			await saveCombo(ctx, globalCombo, "global");
			expect((await getCombo(ctx, "daily"))?.source).toBe("global");
			expect((await getCombo(ctx, "daily"))?.combo.modelRoles.default).toBe("anthropic/claude-opus-4-6");

			// Project override beats global
			const projectCombo = buildModelComboFromSelectors("daily", ["openai/gpt-5.2"], "Project GPT setup");
			await saveCombo(ctx, projectCombo, "project");
			const resolved = await getCombo(ctx, "daily");
			expect(resolved?.source).toBe("project");
			expect(resolved?.combo.modelRoles.default).toBe("openai/gpt-5.2");
			expect(resolved?.combo.description).toBe("Project GPT setup");

			// Delete project override -> falls back to global
			const delProj = await deleteCombo(ctx, "daily", "project");
			expect(delProj.deleted).toBe(true);
			expect((await getCombo(ctx, "daily"))?.source).toBe("global");
			expect(listCombosSync(ctx).map(entry => entry.combo.name)).toEqual(["daily"]);

			// Rename combo within global scope + invalid-name guard
			const renamed = await renameCombo(ctx, "daily", "daily-v2", "global");
			expect(renamed?.combo.name).toBe("daily-v2");
			expect(await getCombo(ctx, "daily")).toBeUndefined();
			expect((await getCombo(ctx, "daily-v2"))?.source).toBe("global");
			await expect(renameCombo(ctx, "daily-v2", "Bad Name!", "global")).rejects.toThrow(/Invalid combo name/);
			expect(await renameCombo(ctx, "missing", "other", "global")).toBeNull();

			// Corrupt project file is surfaced by validateComboFiles
			await Bun.write(getComboFilePath(ctx, "project"), "{not-valid-json");
			const checks = await validateComboFiles(ctx);
			const projReport = checks.find(c => c.scope === "project");
			expect(projReport?.exists).toBe(true);
			expect(projReport?.valid).toBe(false);
			expect(projReport?.errors[0]).toContain("Invalid JSON");
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});
});

describe("ModelCombo runner, builder, and formatters", () => {
	it("builds combos from selectors, formats summary tags/previews, and applies/snapshots against Settings", () => {
		const built = buildModelComboFromSelectors("resilient", [
			"anthropic/claude-opus-4-6",
			"anthropic/claude-sonnet-4-5",
			"openai/gpt-5.2",
		]);
		expect(built.modelRoles).toEqual({ default: "anthropic/claude-opus-4-6" });
		expect(built.fallbackChains).toEqual({
			default: ["anthropic/claude-sonnet-4-5", "openai/gpt-5.2"],
		});
		expect(formatComboSummaryTag(built)).toBe("claude-opus-4-6 -> +2 fallbacks");
		expect(() => buildModelComboFromSelectors("Bad!", ["a/b"])).toThrow(/Invalid combo name/);
		expect(() => buildModelComboFromSelectors("empty", [])).toThrow(/primary model selector/);

		const settings = Settings.isolated({});
		const modelCombo: ModelCombo = {
			name: "resilient",
			description: "Opus default with Sonnet fallback chain",
			tags: ["prod"],
			modelRoles: {
				default: "anthropic/claude-opus-4-6",
				smol: "anthropic/claude-haiku-4-5",
			},
			defaultThinkingLevel: "medium",
			fallbackChains: {
				default: ["anthropic/claude-sonnet-4-5", "openai/gpt-5.2"],
			},
		};

		// Dry run does not mutate Settings
		const dry = applyModelCombo(modelCombo, settings, { dryRun: true });
		expect(dry.dryRun).toBe(true);
		expect(dry.summary).toContain("[dry-run]");
		expect(cfgModelRoles.get(settings).default).toBeUndefined();

		// Real apply mutates Settings atomically
		const applied = applyModelCombo(modelCombo, settings);
		expect(applied.dryRun).toBe(false);
		expect(cfgModelRoles.get(settings).default).toBe("anthropic/claude-opus-4-6");
		expect(cfgModelRoles.get(settings).smol).toBe("anthropic/claude-haiku-4-5");
		expect(String(cfgDefaultThinkingLevel.get(settings))).toBe("medium");
		expect(cfgRetryFallbackChains.get(settings).default).toEqual(["anthropic/claude-sonnet-4-5", "openai/gpt-5.2"]);

		// Snapshot reproduces the configured state
		const snapped = snapshotCurrentModelCombo(settings, "my-snapshot");
		expect(snapped.modelRoles).toEqual({
			default: "anthropic/claude-opus-4-6",
			smol: "anthropic/claude-haiku-4-5",
		});
		expect(snapped.defaultThinkingLevel).toBe("medium");
		expect(snapped.fallbackChains).toEqual({
			default: ["anthropic/claude-sonnet-4-5", "openai/gpt-5.2"],
		});

		expect(formatComboPreviewLines(modelCombo).join("\n")).toContain("Thinking: medium");
		expect(formatComboDetails({ combo: modelCombo, source: "global" })).toContain(
			"anthropic/claude-sonnet-4-5 -> openai/gpt-5.2",
		);
		expect(formatComboDryRun(modelCombo)).toContain("Would set defaultThinkingLevel = medium");
	});
});
