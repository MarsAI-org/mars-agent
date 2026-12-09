/**
 * Background OAuth refresh loop for the auth-broker server.
 *
 * Iterates active OAuth credentials at `refreshIntervalMs` cadence, refreshing
 * any whose `expires - Date.now() < refreshSkewMs`. Refresh single-flight
 * lives in {@link AuthStorage} so manual and background refreshes share the
 * same upstream attempt.
 * Definitively-failed credentials (invalid_grant / bare 401, not a network
 * blip) are torn down inside {@link AuthStorage.oauth.refresh} via a
 * compare-and-set disable — only when no peer/login rotated the row first — so
 * the next snapshot pull surfaces a clean delete on the client.
 */
import { logger } from "@marsai-org/utils";
import type { AuthStorage } from "../auth-storage";
import { isDefinitiveOAuthFailure } from "../error/auth-classify";
import { DEFAULT_REFRESH_INTERVAL_MS, DEFAULT_REFRESH_SKEW_MS } from "./types";

export interface AuthBrokerRefresherOptions {
	storage: AuthStorage;
	/** Refresh credentials expiring within this window. Default 5 min. */
	refreshSkewMs?: number;
	/** Loop cadence. Default 60s. */
	refreshIntervalMs?: number;
	/** Override clock (tests). */
	now?: () => number;
}

export interface AuthBrokerRefresherSchedule {
	enabled: boolean;
	intervalMs: number;
	skewMs: number;
	nextSweepAt: number;
}

export class AuthBrokerRefresher {
	readonly #storage: AuthStorage;
	readonly #refreshSkewMs: number;
	readonly #refreshIntervalMs: number;
	readonly #now: () => number;
	#timer: NodeJS.Timeout | undefined;
	#running = false;
	/** The sweep `start()`/the interval fired and no caller awaits; {@link drain} joins it. */
	#inflight: Promise<void> | undefined;
	#nextSweepAt: number;
	constructor(opts: AuthBrokerRefresherOptions) {
		this.#storage = opts.storage;
		this.#refreshSkewMs = opts.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
		this.#refreshIntervalMs = opts.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
		this.#now = opts.now ?? Date.now;
		this.#nextSweepAt = this.#now();
	}

	start(): void {
		if (this.#timer !== undefined) return;
		// Refresh sweep is best-effort; kick once immediately so freshly-booted
		// brokers don't hand out near-expired tokens for the first interval.
		this.#nextSweepAt = this.#now();
		this.#startSweep();
		this.#timer = setInterval(() => {
			this.#startSweep();
		}, this.#refreshIntervalMs);
	}

	/** Start one sweep and remember it for {@link drain}; a sweep already running is reused. */
	#startSweep(): void {
		if (this.#inflight) return;
		const run = this.tick();
		this.#inflight = run;
		void run.finally(() => {
			if (this.#inflight === run) this.#inflight = undefined;
		});
	}

	stop(): void {
		if (this.#timer !== undefined) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
	}

	/**
	 * Stop the timer and wait for the sweep in flight, if any. A shutdown must
	 * call this before closing the credential store: a refresh whose provider
	 * response lands during shutdown still writes the rotated token, and closing
	 * the store first would drop that write and leave a spent refresh token.
	 */
	async drain(): Promise<void> {
		this.stop();
		while (this.#inflight) await this.#inflight;
	}

	getSchedule(): AuthBrokerRefresherSchedule {
		return {
			enabled: true,
			intervalMs: this.#refreshIntervalMs,
			skewMs: this.#refreshSkewMs,
			nextSweepAt: this.#nextSweepAt,
		};
	}

	/**
	 * Run one sweep. Exposed for tests.
	 *
	 * Never rejects: callers fire it unawaited from a timer, so a failed sweep
	 * (e.g. an unreadable credential store) is logged and retried next interval.
	 */
	async tick(): Promise<void> {
		if (this.#running) return;
		this.#running = true;
		this.#nextSweepAt = this.#now();
		try {
			await this.#storage.credentials.reload();
			const snapshot = this.#storage.credentials.snapshot();
			const now = this.#now();
			const deadline = now + this.#refreshSkewMs;
			const targets: number[] = [];
			for (const entry of snapshot.credentials) {
				if (entry.credential.type !== "oauth") continue;
				const expires = entry.credential.expires;
				if (typeof expires !== "number" || !Number.isFinite(expires)) continue;
				if (expires > deadline) continue;
				targets.push(entry.id);
			}
			await Promise.all(targets.map(id => this.#refreshOne(id)));
		} catch (error) {
			logger.warn("auth-broker refresh sweep failed", { error: String(error) });
		} finally {
			this.#running = false;
			this.#nextSweepAt = this.#now() + this.#refreshIntervalMs;
		}
	}

	async #refreshOne(id: number): Promise<void> {
		try {
			await this.#storage.oauth.refresh(id);
		} catch (error) {
			const errorMsg = String(error);
			if (isDefinitiveOAuthFailure(error)) {
				// AuthStorage.oauth.refresh already CAS-disabled the row
				// (unless a peer/login rotated it first, in which case the live
				// credential is intentionally kept). Nothing to do here but record it.
				logger.warn("auth-broker refresh failed definitively", { id, error: errorMsg });
				return;
			}
			// A peer may have rotated or removed the row while this refresh ran, so
			// judge the lapse by the row as stored now, not as the sweep read it.
			const expires = await this.#activeExpiry(id).catch(() => undefined);
			if (expires !== undefined && expires <= this.#now() + this.#refreshIntervalMs) {
				// The next sweep comes after the access token lapses, so requests
				// served with this login fail from then until a refresh succeeds.
				logger.warn("auth-broker refresh failed (transient); access token expires before the next retry", {
					id,
					expiresAt: new Date(expires).toISOString(),
					error: errorMsg,
				});
			} else {
				logger.debug("auth-broker refresh failed (transient)", { id, error: errorMsg });
			}
		}
	}

	/** Access-token expiry of active OAuth row `id` as stored now; `undefined` once the row is inactive. */
	async #activeExpiry(id: number): Promise<number | undefined> {
		await this.#storage.credentials.reload();
		const credential = this.#storage.credentials.snapshot().credentials.find(entry => entry.id === id)?.credential;
		return credential?.type === "oauth" && Number.isFinite(credential.expires) ? credential.expires : undefined;
	}
}
