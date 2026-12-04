import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Model } from "@marsai-org/ai";
import { buildModel } from "@marsai-org/catalog/build";
import { Settings } from "@marsai-org/coding-agent/config/settings";
import {
	isTransientModelUnavailableError,
	TurnRecovery,
	type TurnRecoveryHost,
} from "@marsai-org/coding-agent/session/turn-recovery";

function makeModel(provider: string, id: string): Model {
	return buildModel({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: `https://${provider}.example.test`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

function makeError(model: Model, errorStatus: number, errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorStatus,
		errorMessage,
		timestamp: Date.now(),
	};
}

type Harness = {
	recovery: TurnRecovery;
	events: Array<{ type: string; [key: string]: unknown }>;
	modelHistory: string[];
	suppressed: Map<string, number>;
	activeModel: () => Model;
};

type HarnessOptions = {
	settings: Settings;
	catalog: Model[];
	start: Model;
	initialRetryFallback?: {
		role: string;
		originalSelector: string;
		originalThinkingLevel: undefined;
		pinned?: boolean;
	};
	apiKey?: (model: Model) => string | undefined;
};

function makeHarness(options: HarnessOptions): Harness {
	let activeModel = options.start;
	const suppressed = new Map<string, number>();
	const events: Array<{ type: string; [key: string]: unknown }> = [];
	const modelHistory: string[] = [];

	const mockRegistry = {
		find: (provider: string, id: string) => options.catalog.find(m => m.provider === provider && m.id === id),
		getAll: () => options.catalog,
		getAvailable: () => options.catalog,
		getApiKey: async (model: Model) => (options.apiKey ?? (() => "test-key"))(model),
		isSelectorSuppressed: (selector: string) => (suppressed.get(selector) ?? 0) > Date.now(),
		suppressSelector: (selector: string, untilMs: number) => {
			suppressed.set(selector, untilMs);
		},
		clearSuppressedSelectors: () => {
			suppressed.clear();
		},
		clearSuppressedSelector: (selector: string) => {
			suppressed.delete(selector);
		},
	};

	const host = {
		settings: options.settings,
		modelRegistry: mockRegistry,
		configWarnings: [],
		agent: {
			state: {
				messages: [] as AssistantMessage[],
				systemPrompt: ["test"],
				tools: [],
			},
			replaceMessages: () => {},
			appendMessage: () => {},
		},
		sessionManager: {
			getSessionId: () => "unlimited-cycle-test",
			appendModelChange: () => {},
			appendCustomMessageEntry: () => {},
			getLastModelChangeRole: () => "default",
			getBranchView: () => [],
		},
		model: () => activeModel,
		thinkingLevel: () => undefined,
		configuredThinkingLevel: () => undefined,
		thinkingLevelCeiling: () => undefined,
		setThinkingLevel: () => {},
		setModelWithProviderSessionReset: async (next: Model) => {
			activeModel = next;
			modelHistory.push(`${next.provider}/${next.id}`);
		},
		resolveActiveEditMode: () => "replace",
		syncAfterModelChange: async () => {},
		resetCurrentResponsesProviderSession: () => {},
		contextFitsModel: () => true,
		promptGeneration: () => 1,
		promptSequence: () => 1,
		isDisposed: () => false,
		abortInProgress: () => false,
		isCompacting: () => false,
		textOutputCommitted: () => false,
		sessionId: () => "unlimited-cycle-test",
		emitSessionEvent: async (event: { type: string; [key: string]: unknown }) => {
			events.push(event);
		},
		scheduleAgentContinue: () => {},
		waitForSessionMessagePersistence: async () => {},
		appendSessionMessage: () => {},
		persistedAssistantEntryId: () => undefined,
		sessionMessageAlreadyPersisted: () => false,
		maybeAutoRedeemReset: async () => ({ restored: false }),
	} as unknown as TurnRecoveryHost;

	const recovery = new TurnRecovery(host, { initialRetryFallback: options.initialRetryFallback });
	return { recovery, events, modelHistory, suppressed, activeModel: () => activeModel };
}

const RUSSIAN_400 =
	"400 Модель minimax-m3.1-flash сейчас недоступна. Открой список моделей и выбери другую. (type=invalid_request_error param=invalid_request)";

describe("Unlimited retry fallback chain cycling and 400 model-unavailable classification", () => {
	test("classifies momentary model-unavailable errors and rejects permanent or unrelated ones", () => {
		expect(isTransientModelUnavailableError({ errorStatus: 400, errorMessage: RUSSIAN_400 })).toBe(true);
		expect(
			isTransientModelUnavailableError({
				errorStatus: 400,
				errorMessage: "400 Model claude-opus-4-6 is currently unavailable. Please choose another model.",
			}),
		).toBe(true);
		expect(
			isTransientModelUnavailableError({
				errorStatus: 429,
				errorMessage: "429 Model claude-opus-4-6 is temporarily unavailable",
			}),
		).toBe(true);
		expect(
			isTransientModelUnavailableError({
				errorStatus: 400,
				errorMessage: "400 model_not_available: upstream pool empty",
			}),
		).toBe(true);
		// No temporal qualifier: a permanent condition, not a momentary outage.
		expect(
			isTransientModelUnavailableError({
				errorStatus: 400,
				errorMessage: "400 Model claude-opus-4-6 is unavailable in your region",
			}),
		).toBe(false);
		// A retired model answers 404, which retrying cannot fix.
		expect(
			isTransientModelUnavailableError({
				errorStatus: 404,
				errorMessage: "404 Model claude-opus-4-6 is currently unavailable",
			}),
		).toBe(false);
		expect(
			isTransientModelUnavailableError({
				errorStatus: 400,
				errorMessage: "400 invalid_request_error: temperature must be between 0 and 2",
			}),
		).toBe(false);
		expect(isTransientModelUnavailableError({ errorStatus: 400 })).toBe(false);
	});

	test("cycles a 4-model fallback chain indefinitely on 400 Модель ... недоступна when retry.maxRetries = -1", async () => {
		const m1 = makeModel("proxy", "model-1");
		const m2 = makeModel("proxy", "model-2");
		const m3 = makeModel("proxy", "model-3");
		const m4 = makeModel("proxy", "minimax-m3.1-flash");
		const settings = Settings.isolated({
			modelRoles: { default: "proxy/model-1" },
			retry: {
				enabled: true,
				maxRetries: -1,
				baseDelayMs: 1,
				maxDelayMs: 5,
				modelFallback: true,
				fallbackOn: "any",
				fallbackChains: {
					default: ["proxy/model-2", "proxy/model-3"],
					"proxy/model-3": ["proxy/minimax-m3.1-flash"],
				},
			},
		});
		const harness = makeHarness({ settings, catalog: [m1, m2, m3, m4], start: m1 });

		// Walk all 4 models in pass 1, then wrap back to primary (m1) on attempt 4, then walk to m2 on attempt 5
		const results: boolean[] = [];
		for (let i = 0; i < 4; i++) {
			results.push(
				await harness.recovery.handleRetryableError(makeError(harness.activeModel(), 400, RUSSIAN_400), {
					hardErrorFallback: true,
				}),
			);
		}

		// The cycle to the primary must also drop the cooldown of the hop that just
		// failed (reached through `proxy/model-3`'s own chain), or the next pass
		// skips it and burns an extra request before the following cycle clears it.
		expect(results).toEqual([true, true, true, true]);
		expect(harness.modelHistory).toEqual([
			"proxy/model-2",
			"proxy/model-3",
			"proxy/minimax-m3.1-flash",
			"proxy/model-1",
		]);
		expect(harness.suppressed.has("proxy/minimax-m3.1-flash")).toBe(false);

		results.push(
			await harness.recovery.handleRetryableError(makeError(harness.activeModel(), 400, RUSSIAN_400), {
				hardErrorFallback: true,
			}),
		);

		expect(results).toEqual([true, true, true, true, true]);
		expect(harness.modelHistory).toEqual([
			"proxy/model-2",
			"proxy/model-3",
			"proxy/minimax-m3.1-flash",
			"proxy/model-1",
			"proxy/model-2",
		]);

		const retryStarts = harness.events.filter(e => e.type === "auto_retry_start");
		expect(retryStarts).toHaveLength(5);
		expect(retryStarts[3]?.maxAttempts).toBe(-1);
		// Wrap-around to primary must sleep with backoff (not 0ms spin), capped at maxDelayMs (5ms)
		expect(Number(retryStarts[3]?.delayMs)).toBeGreaterThan(0);
		expect(Number(retryStarts[3]?.delayMs)).toBeLessThanOrEqual(5);
		// Within-pass failover hops stay immediate (0ms)
		expect(retryStarts[0]?.delayMs).toBe(0);
		expect(retryStarts[4]?.delayMs).toBe(0);
	});

	test("does not cycle back to a pinned fallback primary", async () => {
		const m1 = makeModel("proxy", "model-1");
		const m2 = makeModel("proxy", "model-2");
		const settings = Settings.isolated({
			modelRoles: { default: "proxy/model-1" },
			retry: {
				enabled: true,
				maxRetries: -1,
				baseDelayMs: 1,
				maxDelayMs: 5,
				modelFallback: true,
				fallbackOn: "any",
				fallbackChains: { default: ["proxy/model-2"] },
			},
		});
		const harness = makeHarness({
			settings,
			catalog: [m1, m2],
			start: m2,
			initialRetryFallback: {
				role: "default",
				originalSelector: "proxy/model-1",
				originalThinkingLevel: undefined,
				pinned: true,
			},
		});

		const retried = await harness.recovery.handleRetryableError(makeError(m2, 400, RUSSIAN_400), {
			hardErrorFallback: true,
		});

		expect(retried).toBe(true);
		expect(harness.modelHistory).toEqual([]);
	});

	test("does not cycle when the primary has no usable credential and keeps its cooldown", async () => {
		const m1 = makeModel("proxy", "model-1");
		const m2 = makeModel("proxy", "model-2");
		const settings = Settings.isolated({
			modelRoles: { default: "proxy/model-1" },
			retry: {
				enabled: true,
				maxRetries: -1,
				baseDelayMs: 1,
				maxDelayMs: 5,
				modelFallback: true,
				fallbackOn: "any",
				fallbackChains: { default: ["proxy/model-2"] },
			},
		});
		const harness = makeHarness({
			settings,
			catalog: [m1, m2],
			start: m2,
			initialRetryFallback: {
				role: "default",
				originalSelector: "proxy/model-1",
				originalThinkingLevel: undefined,
			},
			apiKey: model => (model.id === "model-1" ? undefined : "test-key"),
		});

		const retried = await harness.recovery.handleRetryableError(makeError(m2, 400, RUSSIAN_400), {
			hardErrorFallback: true,
		});

		expect(retried).toBe(true);
		expect(harness.modelHistory).toEqual([]);
		// The rejected cycle must not wipe the cooldown recorded for the failing hop.
		expect(harness.suppressed.size).toBeGreaterThan(0);
	});

	test("fails fast on a provider wait past the cap even when retries are unlimited", async () => {
		const m1 = makeModel("proxy", "model-1");
		const settings = Settings.isolated({
			modelRoles: { default: "proxy/model-1" },
			retry: {
				enabled: true,
				maxRetries: -1,
				baseDelayMs: 1,
				maxDelayMs: 1_000,
				waitForUsageReset: false,
				modelFallback: false,
			},
		});
		const harness = makeHarness({ settings, catalog: [m1], start: m1 });

		const retried = await harness.recovery.handleRetryableError(
			makeError(m1, 429, "429 rate limit exceeded retry-after-ms=7200000"),
		);

		expect(retried).toBe(false);
		expect(harness.events.some(e => e.type === "auto_retry_start")).toBe(false);
	});

	test("does not walk the fallback chain for model-unavailable errors when fallbackOn = usage-limit", async () => {
		const m1 = makeModel("proxy", "model-1");
		const m2 = makeModel("proxy", "model-2");
		const settings = Settings.isolated({
			modelRoles: { default: "proxy/model-1" },
			retry: {
				enabled: true,
				maxRetries: -1,
				baseDelayMs: 1,
				maxDelayMs: 5,
				modelFallback: true,
				fallbackOn: "usage-limit",
				fallbackChains: { default: ["proxy/model-2"] },
			},
		});
		const harness = makeHarness({ settings, catalog: [m1, m2], start: m1 });

		const retried = await harness.recovery.handleRetryableError(makeError(m1, 400, RUSSIAN_400));

		expect(retried).toBe(true);
		expect(harness.modelHistory).toEqual([]);
	});
});
