import { describe, expect, it } from "bun:test";
import { ModelRegistry } from "@marsai-org/coding-agent/config/model-registry";
import { Settings } from "@marsai-org/coding-agent/config/settings";
import { AuthStorage } from "@marsai-org/coding-agent/session/auth-storage";
import { SwarmBoard } from "@marsai-org/coding-agent/swarm/board";
import { SwarmSessionRuntime, type SwarmWorkerHandle } from "@marsai-org/coding-agent/swarm/runtime";
import { SwarmTaskTracker } from "@marsai-org/coding-agent/swarm/tasks";
import { createReadBoardTool } from "@marsai-org/coding-agent/swarm/tools";

async function createRuntime(
	workerFactory: () => Promise<SwarmWorkerHandle>,
	now: () => number,
	stallTimeoutMs = 0,
): Promise<SwarmSessionRuntime> {
	const settings = Settings.isolated({});
	const authStorage = await AuthStorage.create(":memory:");
	const modelRegistry = new ModelRegistry(authStorage);
	return new SwarmSessionRuntime({
		swarmId: "swarm-race-test",
		cwd: "/tmp",
		settings,
		authStorage,
		modelRegistry,
		persistBoard: false,
		stallTimeoutMs,
		now,
		workerFactory,
	});
}

async function waitForWaiting(runtime: SwarmSessionRuntime, name: string): Promise<void> {
	for (let i = 0; i < 50; i++) {
		if (runtime.snapshot().members.find(member => member.name === name)?.state === "waiting") return;
		await Bun.sleep(1);
	}
	throw new Error(`worker "${name}" never returned to waiting`);
}

describe("SwarmSessionRuntime wakeup and turn safety", () => {
	it("does not stop a healthy worker when wakeups are spread across windows", async () => {
		let now = 1_000;
		const runtime = await createRuntime(
			async () => ({
				prompt: async () => {
					await Bun.sleep(0);
				},
				abort: async () => {},
				dispose: async () => {},
			}),
			() => now,
		);
		try {
			await runtime.addWorkers({ name: "alpha", brief: "start" });
			await waitForWaiting(runtime, "alpha");

			for (let i = 0; i < 30; i++) {
				runtime.board.post("coordinator", `@alpha first window ${i}`);
				await waitForWaiting(runtime, "alpha");
			}
			now += 61_000;
			for (let i = 0; i < 30; i++) {
				runtime.board.post("coordinator", `@alpha second window ${i}`);
				await waitForWaiting(runtime, "alpha");
			}

			expect(runtime.snapshot().members.find(member => member.name === "alpha")?.state).not.toBe("stopped");
		} finally {
			await runtime.dispose();
		}
	});

	it("revive never runs two prompts concurrently on one worker", async () => {
		let now = 1_000;
		const gate = Promise.withResolvers<void>();
		let activePrompts = 0;
		let maxConcurrent = 0;
		const runtime = await createRuntime(
			async () => ({
				prompt: async () => {
					activePrompts += 1;
					maxConcurrent = Math.max(maxConcurrent, activePrompts);
					try {
						await gate.promise;
					} finally {
						activePrompts -= 1;
					}
				},
				abort: async () => {
					gate.resolve();
				},
				dispose: async () => {},
			}),
			() => now,
			30_000,
		);
		try {
			await runtime.addWorkers({ name: "alpha", brief: "do work" });
			await Bun.sleep(5);

			now += 31_000;
			expect(runtime.checkStalls()).toEqual(["alpha"]);

			await runtime.reviveWorker("alpha", "please continue");
			await Bun.sleep(10);

			expect(maxConcurrent).toBe(1);
		} finally {
			await runtime.dispose();
		}
	});
});

describe("swarm board cursor and task ids", () => {
	it("read_board advances the seen cursor only for a forward since-read", async () => {
		const board = new SwarmBoard({ swarmId: "cursor-test", persist: false });
		board.post("coordinator", "one");
		board.post("coordinator", "two @w");
		board.post("coordinator", "three");

		let seen = 0;
		const runtime = {
			board,
			markMemberSeenSeq: (_name: string, seq: number) => {
				seen = seq;
			},
		} as unknown as SwarmSessionRuntime;
		const tool = createReadBoardTool(runtime, "w");

		await tool.execute("seqs", { seqs: [3] } as never);
		expect(seen).toBe(0);

		await tool.execute("limit", { limit: 1 } as never);
		expect(seen).toBe(0);

		await tool.execute("since", { since: 1 } as never);
		expect(seen).toBe(3);
	});

	it("auto-generated task ids skip explicitly claimed ids", () => {
		const tracker = new SwarmTaskTracker(() => 1_000);
		tracker.create({ id: "t1", title: "explicit" });
		expect(tracker.create({ title: "auto one" }).id).toBe("t2");
		expect(tracker.create({ title: "auto two" }).id).toBe("t3");
	});
});
