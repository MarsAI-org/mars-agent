import { describe, expect, test } from "bun:test";
import { CATCHUP_FRAMES, STREAMING_REVEAL_FRAME_MS } from "../../src/modes/controllers/streaming-reveal";
import { cfgTuiMaxFps } from "../../src/modes/settings";

describe("Mars smooth rendering defaults", () => {
	test("defaults tui.maxFps to 60 fps and exposes 60 fps in UI options", () => {
		expect(cfgTuiMaxFps.default).toBe(60);
		const options = cfgTuiMaxFps.ui?.options;
		expect(Array.isArray(options) && options.some(option => option.value === "60")).toBe(true);
	});

	test("paces streaming reveal at 60 fps with tight catch-up frames", () => {
		expect(STREAMING_REVEAL_FRAME_MS).toBeCloseTo(1000 / 60, 5);
		expect(CATCHUP_FRAMES).toBe(6);
	});
});
