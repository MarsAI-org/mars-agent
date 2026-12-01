import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { formatDoctorReport, runDoctor } from "../../src/diagnostics/doctor";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mars-doctor-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("runDoctor", () => {
	test("reports healthy status when runtime, native addon, agent dir, repo, git, and auth are present", async () => {
		const agentDir = await makeTempDir();
		const report = await runDoctor({
			cwd: agentDir,
			agentDir,
			bunVersion: "1.4.4",
			which: bin => (bin === "git" || bin === "rust-analyzer" || bin === "lldb" ? `/usr/bin/${bin}` : null),
			checkRepo: async () => ({ kind: "git", root: agentDir, label: "main" }),
			checkNativeAddon: () => ({ ok: true, detail: "pi_natives loaded (4 core exports verified)" }),
			env: { ANTHROPIC_API_KEY: "test-key" },
			mcpServers: [{ name: "context7", connected: true, transport: "http" }],
		});

		expect(report.ok).toBe(true);
		expect(report.summary.fail).toBe(0);
		expect(report.summary.warn).toBe(0);
		expect(report.checks.find(c => c.id === "native-addon")?.status).toBe("pass");
		expect(report.checks.find(c => c.id === "vcs-repo")?.detail).toContain("git");
		expect(report.checks.find(c => c.id === "mcp-servers")?.status).toBe("pass");

		const formatted = formatDoctorReport(report);
		expect(formatted).toContain("HEALTHY");
		expect(formatted).toContain("rust-analyzer");
	});

	test("marks report unhealthy when git binary is missing and warns on offline HTTP MCP servers and stale native exports", async () => {
		const agentDir = await makeTempDir();
		const report = await runDoctor({
			cwd: agentDir,
			agentDir,
			bunVersion: "1.4.3",
			which: () => null,
			checkRepo: async () => null,
			checkNativeAddon: () => ({
				ok: false,
				missingExports: ["editErrorKinds"],
				detail: "pi_natives missing exports: editErrorKinds",
			}),
			env: {},
			mcpServers: [
				{ name: "github", connected: true, transport: "stdio" },
				{ name: "postgres", connected: false, transport: "http", error: "HTTP 404" },
			],
		});

		expect(report.ok).toBe(false);
		expect(report.summary.fail).toBe(1);
		expect(report.checks.find(c => c.id === "git-binary")?.status).toBe("fail");
		expect(report.checks.find(c => c.id === "bun-runtime")?.status).toBe("warn");
		expect(report.checks.find(c => c.id === "native-addon")?.status).toBe("warn");
		expect(report.checks.find(c => c.id === "native-addon")?.hint).toContain("bun run build:native");
		expect(report.checks.find(c => c.id === "mcp-servers")?.detail).toContain("offline: postgres [http] (HTTP 404)");
		expect(report.checks.find(c => c.id === "mcp-servers")?.hint).toContain("HTTP 404");

		const formatted = formatDoctorReport(report);
		expect(formatted).toContain("ISSUES FOUND");
		expect(formatted).toContain("offline: postgres [http] (HTTP 404)");
	});

	test("handles malformed bunVersion strings safely and fails when native addon throws", async () => {
		const agentDir = await makeTempDir();
		const report = await runDoctor({
			cwd: agentDir,
			agentDir,
			bunVersion: "not-a-semver",
			which: bin => (bin === "git" ? "/usr/bin/git" : null),
			checkRepo: async () => ({ kind: "git", root: agentDir, label: "main" }),
			checkNativeAddon: () => {
				throw new Error("dlopen failed");
			},
			env: { OPENAI_API_KEY: "sk-test" },
		});

		expect(report.ok).toBe(false);
		expect(report.checks.find(c => c.id === "bun-runtime")?.status).toBe("warn");
		expect(report.checks.find(c => c.id === "native-addon")?.status).toBe("fail");
		expect(report.checks.find(c => c.id === "native-addon")?.detail).toBe("dlopen failed");
	});
});
