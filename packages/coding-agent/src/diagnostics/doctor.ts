import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@marsai-org/natives";
import * as vcs from "@marsai-org/natives/vcs";
import { $which, getAgentDir, isEnoent, MIN_BUN_VERSION, VERSION } from "@marsai-org/utils";

export type DoctorCheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheckResult {
	id: string;
	category: "runtime" | "workspace" | "toolchain" | "auth" | "mcp";
	label: string;
	status: DoctorCheckStatus;
	detail: string;
	hint?: string;
}

export interface DoctorReport {
	ok: boolean;
	version: string;
	bunVersion: string;
	platform: string;
	cwd: string;
	agentDir: string;
	checks: DoctorCheckResult[];
	summary: {
		pass: number;
		warn: number;
		fail: number;
	};
}

export interface DoctorMcpServerInfo {
	name: string;
	connected: boolean;
	transport?: "stdio" | "http" | "unknown";
	error?: string;
}

export interface DoctorNativeAddonInfo {
	ok: boolean;
	missingExports?: readonly string[];
	detail: string;
}

export interface DoctorRepoInfo {
	kind: string;
	root: string;
	label?: string | null;
}

export interface DoctorOptions {
	cwd?: string;
	agentDir?: string;
	bunVersion?: string;
	which?: (bin: string) => string | null;
	checkRepo?: (cwd: string) => Promise<DoctorRepoInfo | null>;
	checkNativeAddon?: () => DoctorNativeAddonInfo;
	mcpServers?: readonly DoctorMcpServerInfo[];
	activeModelLabel?: string | null;
	env?: Record<string, string | undefined>;
}

const PROVIDER_ENV_KEYS = [
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"OPENROUTER_API_KEY",
	"XAI_API_KEY",
	"MISTRAL_API_KEY",
	"GROQ_API_KEY",
	"DEEPSEEK_API_KEY",
] as const;

const LSP_BINARIES = ["typescript-language-server", "rust-analyzer", "pyright-langserver", "gopls", "clangd"] as const;

const DAP_BINARIES = ["lldb-dap", "lldb", "dlv", "debugpy"] as const;
const REQUIRED_NATIVE_EXPORTS = ["grep", "glob", "visibleWidth", "editErrorKinds"] as const;

function defaultCheckNativeAddon(): DoctorNativeAddonInfo {
	const record = natives as Record<string, unknown>;
	const missingExports = REQUIRED_NATIVE_EXPORTS.filter(name => typeof record[name] !== "function");
	if (missingExports.length === 0) {
		return {
			ok: true,
			detail: `pi_natives loaded (${REQUIRED_NATIVE_EXPORTS.length} core exports verified)`,
		};
	}
	return {
		ok: false,
		missingExports,
		detail: `pi_natives missing exports: ${missingExports.join(", ")}`,
	};
}

async function defaultCheckRepo(cwd: string): Promise<DoctorRepoInfo | null> {
	const repo = vcs.repo(cwd);
	if (!repo) return null;
	const label = await repo.label().catch(() => null);
	return {
		kind: repo.kind(),
		root: repo.root(),
		label,
	};
}

async function checkAgentDir(agentDir: string): Promise<DoctorCheckResult> {
	try {
		await fs.access(agentDir, fs.constants.R_OK | fs.constants.W_OK);
		return {
			id: "agent-dir",
			category: "runtime",
			label: "Agent directory",
			status: "pass",
			detail: agentDir,
		};
	} catch (err) {
		if (isEnoent(err)) {
			return {
				id: "agent-dir",
				category: "runtime",
				label: "Agent directory",
				status: "warn",
				detail: `${agentDir} (not created yet)`,
				hint: "Will be created automatically on first session or `mars setup`.",
			};
		}
		return {
			id: "agent-dir",
			category: "runtime",
			label: "Agent directory",
			status: "fail",
			detail: `${agentDir} is not readable/writable`,
			hint: "Check directory permissions or override with MARS_CODING_AGENT_DIR.",
		};
	}
}

async function checkAuth(
	agentDir: string,
	env: Record<string, string | undefined>,
	activeModelLabel?: string | null,
): Promise<DoctorCheckResult> {
	if (activeModelLabel) {
		return {
			id: "auth",
			category: "auth",
			label: "Active model / auth",
			status: "pass",
			detail: activeModelLabel,
		};
	}

	const configuredEnvKeys = PROVIDER_ENV_KEYS.filter(key => {
		const value = env[key];
		return typeof value === "string" && value.trim().length > 0;
	});

	let hasCredentialDb = false;
	try {
		await fs.access(path.join(agentDir, "agent.db"), fs.constants.R_OK);
		hasCredentialDb = true;
	} catch (err) {
		if (!isEnoent(err)) {
			return {
				id: "auth",
				category: "auth",
				label: "Credentials",
				status: "warn",
				detail: "Unable to inspect credential store (agent.db)",
				hint: "Run `mars login` or check permissions on agent.db.",
			};
		}
	}

	if (configuredEnvKeys.length > 0 || hasCredentialDb) {
		const parts: string[] = [];
		if (hasCredentialDb) parts.push("agent.db present");
		if (configuredEnvKeys.length > 0) parts.push(`env: ${configuredEnvKeys.join(", ")}`);
		return {
			id: "auth",
			category: "auth",
			label: "Credentials",
			status: "pass",
			detail: parts.join(" · "),
		};
	}

	return {
		id: "auth",
		category: "auth",
		label: "Credentials",
		status: "warn",
		detail: "No provider API keys in env and no agent.db found",
		hint: "Run `/login` or `mars login`, or export a provider API key.",
	};
}

/**
 * Run unified environment, runtime, VCS, toolchain, and session health checks.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const bunVersion = options.bunVersion ?? Bun.version;
	const lookupBin = options.which ?? $which;
	const inspectRepo = options.checkRepo ?? defaultCheckRepo;
	const inspectNativeAddon = options.checkNativeAddon ?? defaultCheckNativeAddon;
	const env = options.env ?? Bun.env;

	const checks: DoctorCheckResult[] = [];

	// 1. Bun runtime floor (Bun.semver.satisfies returns false safely on malformed strings)
	const bunMeetsMin = Bun.semver.satisfies(bunVersion, `>=${MIN_BUN_VERSION}`);
	checks.push({
		id: "bun-runtime",
		category: "runtime",
		label: "Bun runtime",
		status: bunMeetsMin ? "pass" : "warn",
		detail: `v${bunVersion} (minimum v${MIN_BUN_VERSION})`,
		hint: bunMeetsMin ? undefined : "Run `bun upgrade` to match the required runtime floor.",
	});

	// 2. Native addon export health
	try {
		const nativeHealth = inspectNativeAddon();
		const hasMissingExports = (nativeHealth.missingExports?.length ?? 0) > 0;
		checks.push({
			id: "native-addon",
			category: "runtime",
			label: "Native addon (pi_natives)",
			status: nativeHealth.ok ? "pass" : hasMissingExports ? "warn" : "fail",
			detail: nativeHealth.detail,
			hint: nativeHealth.ok ? undefined : "Rebuild native addon with `bun run build:native`.",
		});
	} catch (err) {
		checks.push({
			id: "native-addon",
			category: "runtime",
			label: "Native addon (pi_natives)",
			status: "fail",
			detail: err instanceof Error ? err.message : String(err),
			hint: "Rebuild native addon with `bun run build:native`.",
		});
	}

	// 3. Agent directory
	checks.push(await checkAgentDir(agentDir));

	// 3. VCS / Workspace repository
	try {
		const repo = await inspectRepo(cwd);
		if (repo) {
			const branchInfo = repo.label ? ` (${repo.label})` : "";
			checks.push({
				id: "vcs-repo",
				category: "workspace",
				label: "Workspace VCS",
				status: "pass",
				detail: `${repo.kind} · ${repo.root}${branchInfo}`,
			});
		} else {
			checks.push({
				id: "vcs-repo",
				category: "workspace",
				label: "Workspace VCS",
				status: "warn",
				detail: `Not inside a git or jj repository (${cwd})`,
				hint: "Git worktrees, /diff, and /commit require a repository.",
			});
		}
	} catch (err) {
		checks.push({
			id: "vcs-repo",
			category: "workspace",
			label: "Workspace VCS",
			status: "fail",
			detail: err instanceof Error ? err.message : String(err),
			hint: "Verify native addon and repository health.",
		});
	}

	// 4. Git binary availability
	const gitPath = lookupBin("git");
	checks.push({
		id: "git-binary",
		category: "toolchain",
		label: "Git CLI",
		status: gitPath ? "pass" : "fail",
		detail: gitPath ?? "not found on PATH",
		hint: gitPath ? undefined : "Install git so worktrees, diffs, and commits work.",
	});

	// 5. Language servers & debuggers
	const foundLsps = LSP_BINARIES.filter(bin => lookupBin(bin) !== null);
	checks.push({
		id: "lsp-servers",
		category: "toolchain",
		label: "Language servers (LSP)",
		status: foundLsps.length > 0 ? "pass" : "warn",
		detail: foundLsps.length > 0 ? foundLsps.join(", ") : "none detected on PATH",
		hint:
			foundLsps.length > 0
				? undefined
				: "Install language servers (e.g. typescript-language-server, rust-analyzer, pyright) for live diagnostics.",
	});

	const foundDaps = DAP_BINARIES.filter(bin => lookupBin(bin) !== null);
	checks.push({
		id: "dap-debuggers",
		category: "toolchain",
		label: "Debuggers (DAP)",
		status: foundDaps.length > 0 ? "pass" : "warn",
		detail: foundDaps.length > 0 ? foundDaps.join(", ") : "none detected on PATH",
		hint: foundDaps.length > 0 ? undefined : "Optional: install lldb, dlv, or debugpy for live DAP debugging.",
	});

	// 6. Auth / active model
	checks.push(await checkAuth(agentDir, env, options.activeModelLabel));

	// 7. MCP servers (when running inside an active session)
	if (options.mcpServers && options.mcpServers.length > 0) {
		const connected = options.mcpServers.filter(s => s.connected).length;
		const total = options.mcpServers.length;
		const disconnected = options.mcpServers.filter(s => !s.connected);
		const offlineSummary = disconnected
			.map(s => {
				const parts = [s.name];
				if (s.transport) parts.push(`[${s.transport}]`);
				if (s.error) parts.push(`(${s.error})`);
				return parts.join(" ");
			})
			.join(", ");
		const hasHttpOffline = disconnected.some(s => s.transport === "http");
		checks.push({
			id: "mcp-servers",
			category: "mcp",
			label: "MCP servers",
			status: connected === total ? "pass" : "warn",
			detail: `${connected}/${total} connected${offlineSummary ? ` (offline: ${offlineSummary})` : ""}`,
			hint:
				disconnected.length > 0
					? hasHttpOffline
						? "Run `/mcp reconnect <name>` or `/mcp test <name>` (HTTP 404 session expiry re-initializes on reconnect)."
						: "Run `/mcp reconnect <name>` or `/mcp list` to inspect."
					: undefined,
		});
	}

	const summary = {
		pass: checks.filter(c => c.status === "pass").length,
		warn: checks.filter(c => c.status === "warn").length,
		fail: checks.filter(c => c.status === "fail").length,
	};

	return {
		ok: summary.fail === 0,
		version: VERSION,
		bunVersion,
		platform: `${process.platform}-${process.arch}`,
		cwd,
		agentDir,
		checks,
		summary,
	};
}

const STATUS_ICON: Record<DoctorCheckStatus, string> = {
	pass: "✓",
	warn: "⚠",
	fail: "✗",
};

/** Render a human-readable diagnostics report for CLI and `/doctor` slash output. */
export function formatDoctorReport(report: DoctorReport): string {
	const lines: string[] = [
		`Mars Doctor — v${report.version} (Bun v${report.bunVersion}, ${report.platform})`,
		`Status: ${report.ok ? "HEALTHY" : "ISSUES FOUND"} (${report.summary.pass} pass, ${report.summary.warn} warn, ${report.summary.fail} fail)`,
		"",
	];

	for (const check of report.checks) {
		lines.push(`  ${STATUS_ICON[check.status]} ${check.label}: ${check.detail}`);
		if (check.hint) {
			lines.push(`      → ${check.hint}`);
		}
	}

	return lines.join("\n");
}
