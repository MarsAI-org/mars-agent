import { describe, expect, test } from "bun:test";
import {
	BUILTIN_SLASH_COMMAND_DEFS,
	BUILTIN_SLASH_COMMAND_RESERVED_NAMES,
	formatBuiltinSlashCommandHelp,
} from "../../src/slash-commands/builtin-registry";

describe("builtin slash command registry parity", () => {
	test("registers /theme and /commit in both dispatch definitions and /help output", () => {
		expect(BUILTIN_SLASH_COMMAND_RESERVED_NAMES.has("theme")).toBe(true);
		expect(BUILTIN_SLASH_COMMAND_RESERVED_NAMES.has("commit")).toBe(true);

		const fullHelp = formatBuiltinSlashCommandHelp();
		expect(fullHelp).toContain("/theme");
		expect(fullHelp).toContain("/commit");
	});

	test("every registered builtin command (except /help itself) appears in categorized /help output", () => {
		const fullHelp = formatBuiltinSlashCommandHelp();
		const missing: string[] = [];

		for (const cmd of BUILTIN_SLASH_COMMAND_DEFS) {
			if (cmd.name === "help") continue;
			if (!fullHelp.includes(`/${cmd.name}`)) {
				missing.push(cmd.name);
			}
		}

		expect(missing).toEqual([]);
	});

	test("every command listed in categorized /help output is registered for dispatch", () => {
		const fullHelp = formatBuiltinSlashCommandHelp();
		const listed = new Set<string>();
		for (const line of fullHelp.split("\n")) {
			const match = line.match(/^\s+\/([a-z0-9-]+)/);
			if (match?.[1]) listed.add(match[1]);
		}

		const unregistered: string[] = [];
		for (const name of listed) {
			if (!BUILTIN_SLASH_COMMAND_RESERVED_NAMES.has(name)) {
				unregistered.push(name);
			}
		}

		expect(unregistered).toEqual([]);
	});
});
