import test from "node:test";
import assert from "node:assert/strict";
import type { Memory } from "pi-optchat/core";
import { waitForMemory } from "../src/readiness.js";

/** A memory as far as the readiness gate reads it. `settle` may hang until aborted, as the real one does. */
function fakeMemory(extra: { pending?: number; ready?: boolean; settle?: (signal?: AbortSignal) => Promise<void>; retryIn?: number; lastError?: string } = {}) {
	const calls: string[] = [];
	const memory = {
		pending: extra.pending ?? 0,
		ready: extra.ready ?? true,
		lastError: extra.lastError,
		settle: async (signal?: AbortSignal) => {
			calls.push("settle");
			await (extra.settle ?? (async () => {}))(signal);
		},
		progress: () => ({ done: 0, total: 0, retryIn: extra.retryIn }),
	};
	return { memory: memory as unknown as Memory, calls };
}

function logger() {
	const lines: string[] = [];
	return { lines, log: (line: string) => void lines.push(line) };
}

test("ready: a caught-up memory passes through at once, silently", async () => {
	const { memory, calls } = fakeMemory({ pending: 0 });
	const log = logger();
	await waitForMemory(memory, { timeoutMs: 1_000, log: log.log });
	assert.deepEqual(calls, ["settle"]); // still settles: pending 0 and a ready view are the same thing
	assert.deepEqual(log.lines, []);
});

test("ready: a backlog is waited on — one line when it starts, one with the duration when it clears", async () => {
	const { memory } = fakeMemory({ pending: 3, settle: async () => void (await new Promise((resolve) => setTimeout(resolve, 20))) });
	const log = logger();
	await waitForMemory(memory, { timeoutMs: 1_000, log: log.log });
	assert.equal(log.lines.length, 2);
	assert.match(log.lines[0]!, /catching up \(3 pending\)/);
	assert.match(log.lines[1]!, /ready in \d+\.\d s/);
});

test("ready: the wait is capped — past the timeout it comes online anyway and says so", { timeout: 2_000 }, async () => {
	const { memory } = fakeMemory({
		pending: 5,
		settle: (signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("Memory wait cancelled.")))),
	});
	const log = logger();
	const started = Date.now();
	await waitForMemory(memory, { timeoutMs: 30, log: log.log });
	assert.ok(Date.now() - started < 500, "it did not wait for the settle to finish");
	assert.match(log.lines.at(-1)!, /still catching up .*5 pending.*coming online anyway/);
});

test("ready: builds that failed come online with placeholders, and the log says why", async () => {
	const { memory } = fakeMemory({ pending: 2, retryIn: 60_000, lastError: "Compactor 0+256: refused" });
	const log = logger();
	await waitForMemory(memory, { timeoutMs: 1_000, log: log.log });
	assert.equal(log.lines.length, 2);
	assert.match(log.lines[0]!, /catching up \(2 pending\)/);
	assert.match(log.lines[1]!, /2 summaries still unbuilt.*refused.*retry/);
});

test("ready: a wait cancelled for any other reason is an error, not silence", async () => {
	const { memory } = fakeMemory({ pending: 1, settle: async () => { throw new Error("Memory wait cancelled."); } });
	await assert.rejects(waitForMemory(memory, { timeoutMs: 60_000, log: () => {} }), /Memory wait cancelled/);
});

test("ready: a due merge with no unbuilt messages is still a wait, announced as merges due", async () => {
	// `pending` counts unbuilt messages only; a merge the view needs is work too.
	const { memory } = fakeMemory({ pending: 0, ready: false, settle: async () => void (await new Promise((resolve) => setTimeout(resolve, 20))) });
	const log = logger();
	await waitForMemory(memory, { timeoutMs: 1_000, log: log.log });
	assert.equal(log.lines.length, 2);
	assert.match(log.lines[0]!, /catching up \(merges due\)/);
	assert.match(log.lines[1]!, /ready in \d+\.\d s/);
});

test("ready: a failed merge is reported as merges, never as zero summaries", async () => {
	const { memory } = fakeMemory({ pending: 0, ready: false, retryIn: 60_000, lastError: "Compactor 0+256: refused" });
	const log = logger();
	await waitForMemory(memory, { timeoutMs: 1_000, log: log.log });
	assert.doesNotMatch(log.lines.at(-1)!, /0 summaries/);
	assert.match(log.lines.at(-1)!, /merges still unbuilt.*refused.*retry/);
});
