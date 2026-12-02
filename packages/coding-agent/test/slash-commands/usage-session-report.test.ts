import { describe, expect, test } from "bun:test";
import type { UsageReport } from "@marsai-org/ai";
import {
	buildSessionUsageSnapshot,
	buildUsageReportText,
	formatSessionUsageText,
} from "../../src/slash-commands/helpers/usage-report";
import type { SlashCommandRuntime } from "../../src/slash-commands/types";

describe("Mars /usage session report helpers", () => {
	test("buildSessionUsageSnapshot and formatSessionUsageText include model, context bar, tokens, cost, and turns", () => {
		const snapshot = buildSessionUsageSnapshot({
			model: { id: "claude-sonnet-4-6", provider: "anthropic", contextWindow: 200_000 } as never,
			sessionManager: {
				getUsageStatistics: () => ({
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					orchestrationInput: 0,
					orchestrationOutput: 0,
					orchestrationCacheRead: 0,
					premiumRequests: 0,
					cost: 0,
				}),
			} as never,
			getSessionStats: () => ({
				sessionFile: undefined,
				sessionId: "sess-1",
				userMessages: 4,
				assistantMessages: 4,
				toolCalls: 9,
				toolResults: 9,
				totalMessages: 17,
				tokens: {
					input: 15_200,
					output: 2_800,
					reasoning: 0,
					cacheRead: 42_000,
					cacheWrite: 3_000,
					total: 63_000,
				},
				premiumRequests: 1,
				cost: 0.085,
			}),
			getContextUsage: () => ({
				tokens: 60_000,
				contextWindow: 200_000,
				percent: 30,
			}),
		});

		const text = formatSessionUsageText(snapshot);
		expect(text).toContain("Session Usage · anthropic/claude-sonnet-4-6");
		expect(text).toContain("30% (60.0k / 200.0k)");
		expect(text).toContain("in 15.2k · out 2.8k · cache R 42.0k / W 3.0k · total 63.0k");
		expect(text).toContain("cost $0.09 · 4 turns · 9 tools · 1 premium");
	});

	test("buildUsageReportText always includes Session Usage even when no provider quotas are configured", async () => {
		const runtime = {
			session: {
				model: { id: "gpt-5", provider: "openai", contextWindow: 128_000 },
				sessionId: "sess-2",
				sessionManager: {
					getUsageStatistics: () => ({
						input: 500,
						output: 200,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 700,
						orchestrationInput: 0,
						orchestrationOutput: 0,
						orchestrationCacheRead: 0,
						premiumRequests: 0,
						cost: 0.0025,
					}),
				},
				fetchUsageReports: async () => [] as UsageReport[],
			},
		} as unknown as SlashCommandRuntime;

		const output = await buildUsageReportText(runtime);
		expect(output).toContain("Session Usage · openai/gpt-5");
		expect(output).toContain("in 500 · out 200 · total 700");
		expect(output).toContain("cost $0.0025");
		expect(output).toContain("Provider Quotas: none configured");
	});

	test("formatSessionUsageText and buildUsageReportText include Swarm Usage breakdown and combined cost when active", async () => {
		const sessionSnapshot = {
			model: "claude-sonnet-4-6",
			provider: "anthropic",
			inputTokens: 10_000,
			outputTokens: 2_000,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 12_000,
			cost: 0.15,
			userMessages: 2,
			assistantMessages: 2,
			toolCalls: 3,
		};
		const swarmUsage = {
			title: "Mars Modernization",
			workerCount: 2,
			activeWorkers: 1,
			totalInputTokens: 25_000,
			totalOutputTokens: 5_000,
			totalCacheReadTokens: 8_000,
			totalCacheWriteTokens: 1_000,
			totalTokens: 39_000,
			totalCost: 0.45,
			totalTurns: 6,
			totalToolCalls: 11,
			workers: [
				{
					name: "ui-designer",
					state: "working",
					model: "anthropic/claude-opus-4-6",
					totalTokens: 24_000,
					cost: 0.3,
					turns: 4,
				},
				{
					name: "verifier",
					state: "killed",
					model: "openai/gpt-5.2",
					totalTokens: 15_000,
					cost: 0.15,
					turns: 2,
				},
			],
		};

		const text = formatSessionUsageText(sessionSnapshot, swarmUsage);
		expect(text).toContain("Swarm Usage · Mars Modernization (1/2 active)");
		expect(text).toContain("in 25.0k · out 5.0k · cache R 8.0k / W 1.0k · total 39.0k");
		expect(text).toContain("cost $0.45 · 6 turns · 11 tools · combined $0.60");
		expect(text).toContain("ui-designer [working] (anthropic/claude-opus-4-6) · 24.0k tok · $0.30");
		expect(text).toContain("verifier [killed] (openai/gpt-5.2) · 15.0k tok · $0.15");

		const runtime = {
			session: {
				model: { id: "claude-sonnet-4-6", provider: "anthropic", contextWindow: 200_000 },
				sessionId: "sess-3",
				sessionManager: {
					getUsageStatistics: () => ({
						input: 10_000,
						output: 2_000,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 12_000,
						orchestrationInput: 0,
						orchestrationOutput: 0,
						orchestrationCacheRead: 0,
						premiumRequests: 0,
						cost: 0.15,
					}),
				},
				fetchUsageReports: async () => [] as UsageReport[],
			},
		} as unknown as SlashCommandRuntime;

		const report = await buildUsageReportText(runtime, { swarmUsage });
		expect(report).toContain("Swarm Usage · Mars Modernization (1/2 active)");
		expect(report).toContain("combined $0.60");
	});
});
