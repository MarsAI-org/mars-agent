/**
 * Regression (issue #8096): a configured-but-unreachable auth broker must not
 * crash startup with a raw uncaught `AuthBrokerError` stack trace. Startup auth
 * discovery is wrapped so the failure surfaces as an actionable stderr message
 * and a clean `process.exit(1)`, mirroring the other startup error paths
 * (session resolution, model resolution, export).
 *
 * The broker deliberately replaces the local credential store when configured,
 * so an unreachable broker stays fatal — the fix is the recovery guidance, not
 * a silent fallback to local credentials.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { AuthBrokerError } from "@marsai-org/ai/auth-broker";
import { MissingApiKeyError } from "@marsai-org/ai/error";
import { parseArgs } from "@marsai-org/coding-agent/cli/args";
import { clearOmpExtensionCliRoots } from "@marsai-org/coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@marsai-org/coding-agent/main";
import {
	describeAuthBrokerStartupError,
	discoverAuthStorage,
} from "@marsai-org/coding-agent/session/auth-broker-config";
import { setInteractiveHost, TempDir } from "@marsai-org/utils";

class ProcessExitSignal extends Error {
	constructor(readonly code: number) {
		super(`process.exit(${code})`);
		this.name = "ProcessExitSignal";
	}
}

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => {
	clearOmpExtensionCliRoots();
});

describe("describeAuthBrokerStartupError", () => {
	it("turns a broker connection failure into recovery guidance", async () => {
		const message = await describeAuthBrokerStartupError(
			new AuthBrokerError("Auth broker request failed after 2 attempt(s)"),
		);
		expect(message).not.toBeNull();
		expect(message).toContain("Auth broker request failed after 2 attempt(s)");
		// Both recovery routes the reporter asked for: start it, or disable it.
		expect(message).toContain("mars auth-broker serve");
		expect(message).toContain("mars config reset auth.broker.url");
		expect(message).toContain("MARS_AUTH_BROKER_URL");
	});

	it("names the configured broker URL when it can be resolved", async () => {
		const prevUrl = process.env.MARS_AUTH_BROKER_URL;
		const prevToken = process.env.MARS_AUTH_BROKER_TOKEN;
		process.env.MARS_AUTH_BROKER_URL = "http://127.0.0.1:8765";
		process.env.MARS_AUTH_BROKER_TOKEN = "test-token";
		try {
			const message = await describeAuthBrokerStartupError(new AuthBrokerError("connection refused"));
			expect(message).toContain("http://127.0.0.1:8765");
		} finally {
			if (prevUrl === undefined) delete process.env.MARS_AUTH_BROKER_URL;
			else process.env.MARS_AUTH_BROKER_URL = prevUrl;
			if (prevToken === undefined) delete process.env.MARS_AUTH_BROKER_TOKEN;
			else process.env.MARS_AUTH_BROKER_TOKEN = prevToken;
		}
	});

	it("passes through a missing-token message unchanged", async () => {
		const err = new MissingApiKeyError(undefined, "MARS_AUTH_BROKER_URL is set but no bearer token is available.");
		expect(await describeAuthBrokerStartupError(err)).toBe(err.message);
	});

	it("returns null for unrelated errors so the caller rethrows them", async () => {
		expect(await describeAuthBrokerStartupError(new Error("boom"))).toBeNull();
		expect(await describeAuthBrokerStartupError(new TypeError("nope"))).toBeNull();
	});
});

describe("runRootCommand — unreachable auth broker at startup", () => {
	it("exits 1 with an actionable message instead of an uncaught AuthBrokerError", async () => {
		const previous = setInteractiveHost(false);
		const parsed = parseArgs([]);
		parsed.noExtensions = true;
		// An interactive launch needs a terminal on stdin; without one it exits 2.
		const originalIsTTY = process.stdin.isTTY;
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

		const exitCodes: number[] = [];
		let stderr = "";
		vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			exitCodes.push(code ?? 0);
			throw new ProcessExitSignal(code ?? 0);
		}) as typeof process.exit);
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
			stderr += String(chunk);
			return true;
		});

		let thrown: unknown;
		try {
			await runRootCommand(parsed, [], {
				discoverAuthStorage: async () => {
					throw new AuthBrokerError("Auth broker request failed after 2 attempt(s)");
				},
			});
		} catch (err) {
			thrown = err;
		} finally {
			vi.restoreAllMocks();
			Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
			setInteractiveHost(previous);
		}

		expect(thrown).toBeInstanceOf(ProcessExitSignal);
		expect(exitCodes).toEqual([1]);
		expect(stderr).toContain("Auth broker request failed after 2 attempt(s)");
		expect(stderr).toContain("mars auth-broker serve");
	}, 15_000);
});

describe("discoverAuthStorage with a broker that is down", () => {
	// A restarting broker answers 503; a later answer the retry cannot fix (401) ends startup.
	it.each([
		{ interactive: true, requests: 1, notice: false },
		{ interactive: false, requests: 2, notice: true },
	])(
		"retries only outside interactive omp (interactive: $interactive)",
		async ({ interactive, requests, notice }) => {
			let served = 0;
			using server = Bun.serve({
				port: 0,
				fetch: () => new Response("unavailable", { status: ++served === 1 ? 503 : 401 }),
			});
			using agentDir = TempDir.createSync("@omp-broker-down-");
			const env = {
				MARS_AUTH_BROKER_URL: process.env.MARS_AUTH_BROKER_URL,
				MARS_AUTH_BROKER_TOKEN: process.env.MARS_AUTH_BROKER_TOKEN,
				MARS_AUTH_BROKER_SNAPSHOT_TTL_MS: process.env.MARS_AUTH_BROKER_SNAPSHOT_TTL_MS,
			};
			process.env.MARS_AUTH_BROKER_URL = server.url.toString();
			process.env.MARS_AUTH_BROKER_TOKEN = "test-token";
			process.env.MARS_AUTH_BROKER_SNAPSHOT_TTL_MS = "0";
			const previous = setInteractiveHost(interactive);
			let stderr = "";
			vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
				stderr += String(chunk);
				return true;
			});
			try {
				await expect(discoverAuthStorage(agentDir.path())).rejects.toBeInstanceOf(AuthBrokerError);
			} finally {
				vi.restoreAllMocks();
				setInteractiveHost(previous);
				for (const [key, value] of Object.entries(env)) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
			}
			expect(served).toBe(requests);
			expect(stderr.includes("Waiting for auth broker")).toBe(notice);
		},
		15_000,
	);
});
