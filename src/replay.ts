import { readFile, rename, writeFile } from "node:fs/promises";
import type { InboundMessage } from "./transport/types.js";

/**
 * Answering what arrived while the agent was away, on the channels that can say (Apron's log).
 *
 * The bounds are the point. A restart should cost a turn or two, not drain a queue: only the last
 * quarter-hour is answered at all, at most the ten most recent messages of it, five to a turn — two
 * turns at most. Anything older is stale: the conversation has moved on, and backtracking to it
 * would answer a question nobody is asking any more.
 */
export const REPLAY_WINDOW_MS = 15 * 60_000;
export const REPLAY_MAX_MESSAGES = 10;
export const REPLAY_CHUNK = 5;

/**
 * Fold missed messages into the few turns that will answer them. Per chat, the most recent
 * REPLAY_MAX_MESSAGES survive, REPLAY_CHUNK go into one turn, oldest turn first. One missed message
 * is that message, unchanged: it is admitted under the same request id as if it had arrived live.
 * A folded turn is one input to the model — the texts in order, under a line saying what they are —
 * so it sees where the conversation moved and answers where it ended up.
 */
export function planReplay(missed: readonly InboundMessage[]): InboundMessage[] {
	const byChat = new Map<string, InboundMessage[]>();
	for (const message of missed) byChat.set(message.chatId, [...(byChat.get(message.chatId) ?? []), message]);
	const turns: InboundMessage[] = [];
	for (const messages of byChat.values()) {
		const recent = messages.slice(-REPLAY_MAX_MESSAGES);
		for (let i = 0; i < recent.length; i += REPLAY_CHUNK) {
			const chunk = recent.slice(i, i + REPLAY_CHUNK);
			turns.push(chunk.length === 1 ? chunk[0]! : fold(chunk));
		}
	}
	return turns;
}

/** Several missed messages as one turn: the last one's identity and position, every text in order. */
function fold(chunk: readonly InboundMessage[]): InboundMessage {
	const first = chunk[0]!;
	const last = chunk.at(-1)!;
	// Who said what only matters when more than one person is in the batch.
	const speakers = new Set(chunk.map((m) => m.username ?? m.userId));
	return {
		chatId: last.chatId,
		messageId: `${first.messageId}..${last.messageId}`, // so the turn's request id is stable: a replay of the same messages is the same submission
		userId: last.userId,
		username: last.username,
		position: last.position,
		text: [
			`(${chunk.length} messages sent while you were away, oldest first)`,
			...chunk.map((m) => (speakers.size > 1 ? `${m.username ?? m.userId}: ${m.text}` : m.text)),
		].join("\n"),
	};
}

/**
 * Where a channel with a log got to: the newest position the agent has durably taken in. One file
 * per such channel, in the profile directory, written atomically.
 */
export class ReplayCursor {
	private constructor(
		private readonly file: string,
		private at_: string | undefined,
	) {}

	/** The position to resume from; undefined before the first baseline. */
	get at(): string | undefined {
		return this.at_;
	}

	/**
	 * A missing file is a first boot: nothing is replayed until a baseline is written. An unreadable
	 * one is treated the same, with a warning — unlike the delivery cursor, starting again here loses
	 * no reply, only the messages that were missed.
	 */
	static async open(file: string): Promise<ReplayCursor> {
		let raw: string | undefined;
		try {
			raw = await readFile(file, "utf8");
		} catch {
			// First boot.
		}
		let position: string | undefined;
		if (raw !== undefined) {
			try {
				const parsed = JSON.parse(raw).position;
				position = typeof parsed === "string" && Number.isFinite(Number(parsed)) ? parsed : undefined;
			} catch {
				// Not JSON: a new baseline, like a missing file.
			}
			if (position === undefined) {
				console.warn(`[replay] cursor is unreadable: ${file} — starting a new baseline (nothing older will be replayed)`);
			}
		}
		return new ReplayCursor(file, position);
	}

	/** Move forward only: a turn admitted late must not drag the cursor back past newer messages. */
	async advance(position: string): Promise<void> {
		if (this.at_ !== undefined && Number(position) <= Number(this.at_)) return;
		const tmp = `${this.file}.tmp`;
		await writeFile(tmp, `${JSON.stringify({ position })}\n`);
		await rename(tmp, this.file);
		this.at_ = position;
	}
}
