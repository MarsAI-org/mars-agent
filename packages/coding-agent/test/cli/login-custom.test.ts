import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@marsai-org/utils";

const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");

/** Run `mars login <spelling>` against a throwaway HOME with a piped (non-TTY) stdin. */
async function runLogin(spelling: string): Promise<string> {
	using dir = TempDir.createSync("@omp-login-custom-");
	const home = dir.join("home");
	fs.mkdirSync(home);
	const proc = Bun.spawn([process.execPath, cliEntry, "login", spelling], {
		cwd: dir.path(),
		env: { ...process.env, HOME: home },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	await proc.exited;
	return stdout + stderr;
}

// `mars login custom` is the non-interactive spelling of the picker's
// "+ Custom Endpoint / Provider..." row. It is not an OAuth provider, so it must
// enter the add-provider flow instead of failing the provider lookup with
// `Unknown OAuth provider 'custom'`. A piped stdin makes that flow stop at its
// terminal check, which is what distinguishes the two routes here.
describe("mars login custom", () => {
	for (const spelling of ["custom", "endpoint", "custom-provider"]) {
		it(`routes \`login ${spelling}\` to the add-provider flow`, async () => {
			const output = await runLogin(spelling);
			expect(output).toContain("needs a terminal for prompts");
			expect(output).not.toContain("Unknown OAuth provider");
		});
	}
});
