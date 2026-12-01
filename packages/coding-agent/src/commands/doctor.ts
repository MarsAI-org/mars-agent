/**
 * Run unified environment and runtime health diagnostics (`mars doctor`).
 */

import { Command, Flags } from "@marsai-org/utils/cli";
import { doctorHelp as commandHelp } from "../cli/command-help";
import { formatDoctorReport, runDoctor } from "../diagnostics/doctor";

export default class Doctor extends Command {
	static description = commandHelp.description;
	static examples = ["mars doctor", "mars doctor --json"];
	static flags = {
		json: Flags.boolean({ description: "Output diagnostics report as JSON" }),
		"agent-dir": Flags.string({ description: "Agent directory to inspect" }),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(Doctor);
		const report = await runDoctor({
			agentDir: flags["agent-dir"],
		});
		if (flags.json) {
			process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		} else {
			process.stdout.write(`${formatDoctorReport(report)}\n`);
		}
		if (!report.ok) {
			process.exitCode = 1;
		}
	}
}
