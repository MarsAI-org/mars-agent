import type { UsageLimit, UsageReport } from "@marsai-org/ai";
import { sanitizeText } from "@marsai-org/utils";
import type { OAuthAccountIdentity } from "../../session/auth-storage";
import { collapseSharedUsageReports, summarizeUsageResetCredits } from "@marsai-org/tui/overlays/usage-display";
import type { SessionUsageSnapshot, SwarmUsageSnapshot } from "@marsai-org/tui/overlays/usage-dashboard";
import type { AgentSession } from "../../session/agent-session";
import { getActiveSwarmSession } from "../../swarm";
import type { SlashCommandRuntime } from "../types";
import { formatCodexUsageReportLabel, reportMatchesActiveAccount } from "./active-oauth-account";
import { formatCoarseDuration, formatProviderName, renderAsciiBar } from "@marsai-org/tui/chrome/format";

function formatWindowSuffix(label: string, windowLabel: string | undefined): string {
	if (!windowLabel) return "";
	const normalizedLabel = label.toLowerCase();
	const normalizedWindow = windowLabel.toLowerCase();
	if (normalizedWindow === "quota window" || normalizedLabel.includes(normalizedWindow)) return "";
	return ` — ${windowLabel}`;
}

function formatUsageAmount(limit: UsageLimit): string {
	const amount = limit.amount;
	const used = amount.used ?? (amount.usedFraction !== undefined ? amount.usedFraction * 100 : undefined);
	const remainingFraction =
		amount.remainingFraction ??
		(amount.usedFraction !== undefined ? Math.max(0, 1 - amount.usedFraction) : undefined);
	const unit = amount.unit === "percent" ? "%" : ` ${amount.unit}`;
	const usedText = used === undefined ? "unknown used" : `${used.toFixed(2)}${unit} used`;
	const remainingText = remainingFraction === undefined ? "" : ` (${(remainingFraction * 100).toFixed(1)}% left)`;
	return `${usedText}${remainingText}`;
}

function formatUsageReportAccount(
	report: UsageReport,
	peers: readonly UsageReport[],
	limit: UsageLimit,
	index: number,
): string {
	const codex = report.provider === "openai-codex";
	const metaOrgName = report.metadata?.orgName;
	const metaOrgId = report.metadata?.orgId;
	const org = typeof metaOrgName === "string" && metaOrgName ? metaOrgName : metaOrgId;
	const label = (identity: string, includeOrg: boolean): string => {
		if (codex) return formatCodexUsageReportLabel(report, peers, identity);
		return includeOrg && typeof org === "string" && org && org !== identity ? `${identity} (${org})` : identity;
	};
	const email = report.metadata?.email;
	if (typeof email === "string" && email) return label(email, true);
	// Empty metadata must not hide a valid scoped identity.
	const metaAccountId = report.metadata?.accountId;
	const accountId = typeof metaAccountId === "string" && metaAccountId ? metaAccountId : limit.scope.accountId;
	if (typeof accountId === "string" && accountId) return label(accountId, true);
	const metaProjectId = report.metadata?.projectId;
	const projectId = typeof metaProjectId === "string" && metaProjectId ? metaProjectId : limit.scope.projectId;
	return label(typeof projectId === "string" && projectId ? projectId : `account ${index + 1}`, false);
}

function renderUsageReports(
	reports: UsageReport[],
	nowMs: number,
	resolveActiveAccount?: (provider: string) => OAuthAccountIdentity | undefined,
	usageModelSelectors: readonly string[] = [],
): string {
	const displayReports = collapseSharedUsageReports(reports);
	const latestFetchedAt = Math.max(...displayReports.map(report => report.fetchedAt ?? 0));
	const lines = [`Usage${latestFetchedAt ? ` (${formatCoarseDuration(nowMs - latestFetchedAt)} ago)` : ""}`];
	const grouped = new Map<string, UsageReport[]>();
	for (const report of displayReports) {
		const providerReports = grouped.get(report.provider) ?? [];
		providerReports.push(report);
		grouped.set(report.provider, providerReports);
	}

	for (const [provider, providerReports] of [...grouped.entries()].sort(([left], [right]) =>
		left.localeCompare(right),
	)) {
		lines.push("", formatProviderName(provider));
		const reportingModels = usageModelSelectors.filter(selector => selector.startsWith(`${provider}/`));
		if (reportingModels.length > 0) {
			lines.push("  Models with usage data");
			for (const selector of reportingModels) lines.push(`    ${sanitizeText(selector)}`);
		}
		const activeAccount = resolveActiveAccount?.(provider);
		// Provider-wide disclaimers render once per provider, not per limit.
		const providerNotes = [...new Set(providerReports.flatMap(report => report.notes ?? []))];
		for (const note of providerNotes)
			lines.push(`  ${sanitizeText(note.replace(/[\r\n]+/g, " ").replace(/\t/g, "  "))}`);
		for (const report of providerReports) {
			const inUse = reportMatchesActiveAccount(report, activeAccount);
			const resets = summarizeUsageResetCredits(report.resetCredits, nowMs);
			if (resets && resets.bankedCount > 0) {
				const resetIdentity =
					typeof report.metadata?.email === "string"
						? report.metadata.email
						: typeof report.metadata?.accountId === "string"
							? report.metadata.accountId
							: "account";
				let resetLabel: string;
				if (report.provider === "openai-codex") {
					resetLabel = formatCodexUsageReportLabel(report, providerReports, resetIdentity);
				} else {
					const orgName = report.metadata?.orgName;
					const orgId = report.metadata?.orgId;
					const org =
						typeof orgName === "string" && orgName ? orgName : typeof orgId === "string" ? orgId : undefined;
					const raw = org && org !== resetIdentity ? `${resetIdentity} (${org})` : resetIdentity;
					resetLabel = sanitizeText(raw.replace(/[\r\n\t]+/g, " "));
				}
				const availability =
					resets.redeemableCount === resets.bankedCount ? "available" : `${resets.redeemableCount} usable now`;
				lines.push(
					`- ${resetLabel}: ${resets.bankedCount} saved rate-limit reset${resets.bankedCount === 1 ? "" : "s"} — ${availability} — /usage reset to spend`,
				);
				if (resets.soonestExpiry) {
					const expiryMs = Date.parse(resets.soonestExpiry);
					const remaining = expiryMs - nowMs;
					if (remaining > 0) {
						lines.push(
							`  soonest expires in ${formatCoarseDuration(remaining)} (${resets.soonestExpiry.slice(0, 10)})`,
						);
					} else {
						lines.push(`  expired (${resets.soonestExpiry.slice(0, 10)})`);
					}
				}
				if (resets.redeemableCount === 0 && resets.unavailableReason) {
					const reason = sanitizeText(resets.unavailableReason.replace(/[\r\n\t]+/g, " "));
					lines.push(`  unavailable: ${reason}`);
				}
			}
			if (report.limits.length === 0) {
				const email = typeof report.metadata?.email === "string" ? report.metadata.email : "account";
				const label =
					report.provider === "openai-codex" ? formatCodexUsageReportLabel(report, providerReports, email) : email;
				lines.push(`- ${label}: no limits reported`);
				continue;
			}
			for (let index = 0; index < report.limits.length; index++) {
				const limit = report.limits[index]!;
				const window = limit.window?.label ?? limit.scope.windowId;
				// Skip the tier suffix when the label already names it (e.g. Anthropic's
				// "Claude 7 Day (Fable)" with scope.tier "fable") — mirrors limitTitle in usage-cli.
				const tier =
					limit.scope.tier && !limit.label.toLowerCase().includes(limit.scope.tier.toLowerCase())
						? ` (${limit.scope.tier})`
						: "";
				lines.push(`- ${limit.label}${tier}${formatWindowSuffix(limit.label, window)}`);
				lines.push(
					`  ${formatUsageReportAccount(report, providerReports, limit, index)}: ${formatUsageAmount(limit)}${inUse ? "  ← in use by this session" : ""}`,
				);
				lines.push(`  ${renderAsciiBar(limit.amount.usedFraction)}`);
				if (limit.window?.resetsAt && limit.window.resetsAt > nowMs) {
					lines.push(
						`  ${limit.window.resetLabel ?? "resets"} in ${formatCoarseDuration(limit.window.resetsAt - nowMs)}`,
					);
				}
				if (limit.notes && limit.notes.length > 0)
					lines.push(
						`  ${limit.notes.map(n => sanitizeText(n.replace(/[\r\n]+/g, " ").replace(/\t/g, "  "))).join(" • ")}`,
					);
			}
		}
	}
	return ["```", ...lines, "```"].join("\n");
}

function formatTokenShort(count: number): string {
	if (!Number.isFinite(count) || count <= 0) return "0";
	if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
	if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
	return String(Math.round(count));
}

function formatCostShort(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(2)}`;
}

/**
 * Extract a defensive current-session usage snapshot from an `AgentSession`
 * (or partial mock session in tests).
 */
export function buildSessionUsageSnapshot(
	session: Pick<AgentSession, "model" | "sessionManager"> &
		Partial<Pick<AgentSession, "getSessionStats" | "getContextUsage">>,
): SessionUsageSnapshot {
	const stats = typeof session.getSessionStats === "function" ? session.getSessionStats() : undefined;
	const fallbackStats = !stats && session.sessionManager ? session.sessionManager.getUsageStatistics() : undefined;
	const contextUsage = typeof session.getContextUsage === "function" ? session.getContextUsage() : undefined;

	return {
		model: session.model?.id,
		provider: session.model?.provider,
		contextTokens: contextUsage?.tokens ?? undefined,
		contextWindow: contextUsage?.contextWindow ?? session.model?.contextWindow ?? undefined,
		contextPercent: contextUsage?.percent ?? undefined,
		inputTokens: stats?.tokens.input ?? fallbackStats?.input ?? 0,
		outputTokens: stats?.tokens.output ?? fallbackStats?.output ?? 0,
		cacheReadTokens: stats?.tokens.cacheRead ?? fallbackStats?.cacheRead ?? 0,
		cacheWriteTokens: stats?.tokens.cacheWrite ?? fallbackStats?.cacheWrite ?? 0,
		totalTokens: stats?.tokens.total ?? fallbackStats?.totalTokens ?? 0,
		cost: stats?.cost ?? fallbackStats?.cost ?? 0,
		userMessages: stats?.userMessages ?? 0,
		assistantMessages: stats?.assistantMessages ?? 0,
		toolCalls: stats?.toolCalls ?? 0,
		premiumRequests: stats?.premiumRequests ?? fallbackStats?.premiumRequests ?? 0,
	};
}

/** Render a concise, terminal-safe plain-text Session Usage (and optional Swarm Usage) summary for `/usage session` and ACP output. */
export function formatSessionUsageText(snapshot: SessionUsageSnapshot, swarmUsage?: SwarmUsageSnapshot | null): string {
	const modelText =
		snapshot.provider && snapshot.model
			? `${snapshot.provider}/${snapshot.model}`
			: (snapshot.model ?? snapshot.provider ?? "No active model");
	const lines: string[] = [`Session Usage · ${sanitizeText(modelText)}`];

	if (
		snapshot.contextWindow !== undefined &&
		snapshot.contextWindow > 0 &&
		snapshot.contextTokens !== undefined &&
		snapshot.contextPercent !== undefined
	) {
		const fraction = Math.max(0, Math.min(1, snapshot.contextPercent / 100));
		lines.push(
			`  Context: ${renderAsciiBar(fraction)} ${Math.round(snapshot.contextPercent)}% (${formatTokenShort(snapshot.contextTokens)} / ${formatTokenShort(snapshot.contextWindow)})`,
		);
	}

	const cacheText =
		snapshot.cacheReadTokens > 0 || snapshot.cacheWriteTokens > 0
			? ` · cache R ${formatTokenShort(snapshot.cacheReadTokens)} / W ${formatTokenShort(snapshot.cacheWriteTokens)}`
			: "";
	lines.push(
		`  Tokens:  in ${formatTokenShort(snapshot.inputTokens)} · out ${formatTokenShort(snapshot.outputTokens)}${cacheText} · total ${formatTokenShort(snapshot.totalTokens)}`,
	);

	const turns = Math.max(snapshot.userMessages, snapshot.assistantMessages);
	const premium =
		snapshot.premiumRequests && snapshot.premiumRequests > 0 ? ` · ${snapshot.premiumRequests} premium` : "";
	lines.push(
		`  Session: cost ${formatCostShort(snapshot.cost)} · ${turns} turn${turns === 1 ? "" : "s"} · ${snapshot.toolCalls} tool${snapshot.toolCalls === 1 ? "" : "s"}${premium}`,
	);

	if (swarmUsage && swarmUsage.workerCount > 0) {
		const swarmTitle = sanitizeText(swarmUsage.title || "Swarm");
		const swarmCacheText =
			swarmUsage.totalCacheReadTokens > 0 || swarmUsage.totalCacheWriteTokens > 0
				? ` · cache R ${formatTokenShort(swarmUsage.totalCacheReadTokens)} / W ${formatTokenShort(swarmUsage.totalCacheWriteTokens)}`
				: "";
		const combinedCost = snapshot.cost + swarmUsage.totalCost;
		lines.push("");
		lines.push(`Swarm Usage · ${swarmTitle} (${swarmUsage.activeWorkers}/${swarmUsage.workerCount} active)`);
		lines.push(
			`  Tokens:  in ${formatTokenShort(swarmUsage.totalInputTokens)} · out ${formatTokenShort(swarmUsage.totalOutputTokens)}${swarmCacheText} · total ${formatTokenShort(swarmUsage.totalTokens)}`,
		);
		lines.push(
			`  Swarm:   cost ${formatCostShort(swarmUsage.totalCost)} · ${swarmUsage.totalTurns} turn${swarmUsage.totalTurns === 1 ? "" : "s"} · ${swarmUsage.totalToolCalls} tool${swarmUsage.totalToolCalls === 1 ? "" : "s"} · combined ${formatCostShort(combinedCost)}`,
		);
		for (const worker of swarmUsage.workers) {
			const modelSuffix = worker.model ? ` (${sanitizeText(worker.model)})` : "";
			lines.push(
				`  - ${sanitizeText(worker.name)} [${worker.state}]${modelSuffix} · ${formatTokenShort(worker.totalTokens)} tok · ${formatCostShort(worker.cost)}`,
			);
		}
	}

	return lines.join("\n");
}

/**
 * Build the `/usage` ACP-mode text. Always includes the current-session usage
 * summary (and active swarm usage when present), followed by provider-reported
 * quota limits when available.
 */
export async function buildUsageReportText(
	runtime: SlashCommandRuntime,
	options?: { swarmUsage?: SwarmUsageSnapshot | null },
): Promise<string> {
	const swarmUsage =
		options?.swarmUsage !== undefined
			? options.swarmUsage
			: (getActiveSwarmSession()?.getSwarmUsageSummary() ?? null);
	const sessionBlock = formatSessionUsageText(buildSessionUsageSnapshot(runtime.session), swarmUsage);
	const provider = runtime.session as SlashCommandRuntime["session"] & {
		fetchUsageReports?: () => Promise<UsageReport[] | null>;
		getUsageReportingModelSelectors?: (reports: readonly UsageReport[]) => string[];
	};
	if (provider.fetchUsageReports) {
		const reports = await provider.fetchUsageReports();
		if (reports && reports.length > 0) {
			const currentProvider = runtime.session.model?.provider;
			const activeAccount = currentProvider
				? runtime.session.modelRegistry.authStorage.oauth.identity(currentProvider, runtime.session.sessionId)
				: undefined;
			const usageModelSelectors = provider.getUsageReportingModelSelectors?.(reports) ?? [];
			const quotaBlock = renderUsageReports(
				reports,
				Date.now(),
				providerId => (providerId === currentProvider ? activeAccount : undefined),
				usageModelSelectors,
			);
			return `${sessionBlock}\n\n${quotaBlock}`;
		}
	}

	return `${sessionBlock}\n\nProvider Quotas: none configured (API-key / local billing).`;
}
