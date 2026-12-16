import type { Memory } from "pi-optchat/core";

export interface ReadinessOptions {
	/** Give up waiting after this long and come online anyway; 0 waits forever. */
	timeoutMs: number;
	log: (line: string) => void;
}

/**
 * Brings a freshly opened memory up to date before the bot accepts messages.
 *
 * The summary tree's pump starts draining the moment the memory opens, but a backlog after
 * downtime — or after a stretch of failed compaction — can take minutes, and a turn whose
 * view is still being built waits behind it ("…is typing" for five minutes). So boot waits
 * here instead: the bot comes online when its view is ready, and shows *offline* rather than
 * reachable-but-slow. The wait is capped so a huge backlog can never hold it offline for
 * good, and a memory whose builds are failing still comes online, saying so.
 *
 * `pending` counts unbuilt messages only; a merge the view needs is work too. So the gate keys
 * on `!memory.ready` — the very condition `settle` waits for — and calls such a backlog
 * "merges due".
 */
export async function waitForMemory(memory: Memory, options: ReadinessOptions): Promise<void> {
	const started = Date.now();
	const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)} s`;
	// `pending` counts unbuilt messages only; a merge the view needs is work too, so the thing to
	// key on is the same readiness `settle` waits for.
	const backlog = () => (memory.pending > 0 ? `${memory.pending} pending` : "merges due");
	const waiting = !memory.ready || memory.pending > 0;
	if (waiting) options.log(`memory: catching up (${backlog()})…`);
	// `settle` resolves once the view is built (or everything pending has failed). Aborting
	// makes it reject and unregister its listener, so nothing leaks when we stop waiting.
	const cap = new AbortController();
	const timer = options.timeoutMs > 0 ? setTimeout(() => cap.abort(), options.timeoutMs) : undefined;
	try {
		await memory.settle(cap.signal, "turn");
	} catch (error) {
		if (!cap.signal.aborted) throw error;
		options.log(`memory: still catching up after ${elapsed()} (${backlog()}); coming online anyway`);
		return;
	} finally {
		clearTimeout(timer);
	}
	if (memory.progress().retryIn !== undefined) {
		// `settle` also resolves when everything pending has failed: the view goes out with
		// placeholders. That is coming online degraded, not ready — say so.
		const why = memory.lastError ? ` (${memory.lastError})` : "";
		const what = memory.pending > 0 ? `${memory.pending} summaries` : "merges";
		options.log(`memory: ${what} still unbuilt${why}; coming online with placeholders — they retry in the background`);
		return;
	}
	if (waiting) options.log(`memory: ready in ${elapsed()}`);
}
