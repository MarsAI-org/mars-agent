import { beforeAll, describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@marsai-org/agent-core";
import { visibleWidth } from "@marsai-org/tui";
import { DEFAULT_MAX_FPS, minFrameIntervalMs } from "@marsai-org/tui/frame-rate";
import { renderComposerShapePreview } from "@marsai-org/tui/overlays/composer-shape-preview";
import { WelcomeComponent } from "@marsai-org/tui/prompt/welcome";
import { createStartupStatusLine } from "@marsai-org/tui/status-line/startup";
import { initTheme } from "@marsai-org/tui/theme";

describe("dynamic terminal resize reflow & 60fps cadence", () => {
	beforeAll(async () => {
		await initTheme(false);
	});

	it("defaults to a smooth 60fps frame ceiling", () => {
		expect(DEFAULT_MAX_FPS).toBe(60);
		expect(minFrameIntervalMs()).toBeCloseTo(1000 / 60, 2);
	});

	it("reflows WelcomeComponent cleanly across 50x20 -> 80x24 -> 140x40 and reuses cached lines at stable widths", () => {
		const welcome = new WelcomeComponent("0.3.4");
		try {
			const widths = [50, 80, 140, 80, 50] as const;
			for (const width of widths) {
				const first = welcome.render(width);
				const second = welcome.render(width);
				expect(second).toBe(first);
				for (const line of first) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				}
			}
		} finally {
			welcome.dispose();
		}
	});

	it("reflows the Mars composer and status line dynamically across narrow (50), medium (80), and wide (140) terminals", () => {
		const statusLine = createStartupStatusLine({
			settings: { preset: "mars" },
			gitEnabled: false,
			autoThinking: false,
			fastMode: false,
			usingSubscription: false,
			autoCompactEnabled: true,
			compactionBoundaries: null,
			model: {
				id: "claude-sonnet-4-6",
				name: "Claude Sonnet",
				provider: "anthropic",
				contextWindow: 200_000,
			} as never,
			thinkingLevel: ThinkingLevel.Medium,
		});
		statusLine.setSwarmStatus({
			title: "Modernize",
			activeWorkers: 2,
			totalWorkers: 3,
			stalledWorkers: 0,
			doneTasks: 3,
			totalTasks: 5,
		});
		try {
			for (const width of [50, 80, 140] as const) {
				const composerLines = renderComposerShapePreview("mars", width);
				expect(composerLines.length).toBeGreaterThanOrEqual(2);
				for (const line of composerLines) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				}
				const topLine = Bun.stripANSI(composerLines[0] ?? "");
				if (width >= 60) expect(topLine).toContain("◉ mars");
				else expect(topLine).not.toContain("◉ mars");

				const bar = statusLine.renderBottomBar(width, "full", "Long Session Title For Resize Testing");
				expect(visibleWidth(bar)).toBeLessThanOrEqual(width);
				const plain = Bun.stripANSI(bar);
				expect(plain).toContain("Sonnet");
				expect(plain).toContain("swarm 3/5");
				if (width === 80) {
					// Medium width drops long session title before critical context telemetry.
					expect(plain).toContain("200K");
					expect(plain).not.toContain("Long Session Title");
				} else if (width === 140) {
					expect(plain).toContain("200K");
					expect(plain).toContain("Long Session Title");
				}
			}
		} finally {
			statusLine.dispose();
		}
	});
});
