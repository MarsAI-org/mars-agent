import { beforeAll, describe, expect, it } from "bun:test";
import { cfgComposerShape, cfgStatusLinePreset } from "../../src/modes/settings";
import { cfgHideThinkingBlock } from "../../src/session/settings";
import { BASH_COLLAPSED_COMMAND_LINES, DEFAULT_TERMINAL_PREVIEW_LINES } from "@marsai-org/tui/render/render-utils";
import { STATUS_LINE_PRESETS } from "@marsai-org/tui/status-line/presets";
import { renderSegment } from "@marsai-org/tui/status-line/segments";
import type { SegmentContext } from "@marsai-org/tui/status-line/types";
import { initTheme } from "@marsai-org/tui/theme";

function makeBaseContext(overrides: Partial<SegmentContext> = {}): SegmentContext {
	return {
		session: {
			state: { model: undefined, thinkingLevel: "off", messages: [] },
			sessionManager: {
				getEntries: () => [],
				getSessionId: () => "test-session",
				getSessionName: () => undefined,
				getUsageStatistics: () => ({
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
					premiumRequests: 0,
				}),
			},
		} as unknown as SegmentContext["session"],
		activeRepo: null,
		git: { branch: null, status: null, pr: null },
		worktree: null,
		usage: null,
		width: 120,
		options: {},
		compactThinkingLevel: false,
		planMode: null,
		prewalk: null,
		loopMode: null,
		goalMode: null,
		vibeMode: null,
		vim: null,
		collab: null,
		stream: null,
		recording: false,
		usageStats: {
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
			tokensPerSecond: null,
		},
		contextPercent: null,
		contextTokens: 0,
		contextWindow: 0,
		autoCompactEnabled: true,
		compactionSpeculation: "idle",
		speculationBlinkOn: false,
		subagentCount: 0,
		subagentTreeCost: 0,
		activeMs: 0,
		turnElapsedMs: null,
		awaitingAnswer: false,
		...overrides,
	};
}

describe("Mars TUI defaults and live swarm statusline pill", () => {
	beforeAll(async () => {
		await initTheme(false);
	});

	it("defaults composer.shape and statusLine.preset to mars with editorial pipe separators", () => {
		expect(cfgComposerShape.default).toBe("mars");
		expect(cfgStatusLinePreset.default).toBe("mars");
		const uiOptions = cfgStatusLinePreset.ui?.options;
		expect(Array.isArray(uiOptions)).toBe(true);
		expect(Array.isArray(uiOptions) && uiOptions.some(opt => opt.value === "mars")).toBe(true);
		expect(STATUS_LINE_PRESETS.mars.separator).toBe("pipe");
		expect(cfgHideThinkingBlock.default).toBe(true);
		expect(DEFAULT_TERMINAL_PREVIEW_LINES).toBe(3);
		expect(BASH_COLLAPSED_COMMAND_LINES).toBe(3);
	});

	it("renders live swarm progress and stalled warnings in the subagents segment", () => {
		const active = renderSegment(
			"subagents",
			makeBaseContext({
				swarmStatus: {
					title: "Modernize",
					activeWorkers: 2,
					totalWorkers: 3,
					stalledWorkers: 0,
					doneTasks: 3,
					totalTasks: 5,
				},
			}),
		);
		expect(active.visible).toBe(true);
		expect(Bun.stripANSI(active.content)).toContain("swarm 3/5");

		const stalled = renderSegment(
			"subagents",
			makeBaseContext({
				swarmStatus: {
					title: "Modernize",
					activeWorkers: 1,
					totalWorkers: 3,
					stalledWorkers: 1,
					doneTasks: 2,
					totalTasks: 5,
				},
			}),
		);
		expect(stalled.visible).toBe(true);
		expect(Bun.stripANSI(stalled.content)).toContain("swarm 2/5 (1 stalled)");
	});
});
