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
});
