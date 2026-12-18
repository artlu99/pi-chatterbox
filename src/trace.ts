/**
 * What a run shows while it is made: its thinking. Pi Durable commits the response being generated
 * to `pi.live` as it streams (throttled to every 100 ms), and a conversation watch hands each commit
 * to the handler, which puts the text on every channel that can hold a live message (`LiveReply`).
 * The model is not told any of this.
 */
import type { InboundMessage, LiveReply, Transport } from "./transport/types.js";

/** The part of `pi.live` the trace reads: the response being generated, and the tool calls of the round in progress. */
export interface RunLive {
	generation?: { message?: { content?: unknown } };
	tools?: Array<{ name: string; status: string }>;
}

/**
 * A live message on every channel that can hold one, where this message's reply will land: the chat
 * it was asked in, quoting the message, and each other channel's mirror, without a quote.
 * Best-effort — a channel that cannot show a run answers null, and a failure to open one is logged
 * and left out.
 */
export async function liveReplies(transports: readonly Transport[], origin: Transport, msg: InboundMessage): Promise<LiveReply[]> {
	const targets: Array<[Transport, string, string | undefined]> = [[origin, msg.chatId, msg.messageId]];
	for (const transport of transports) if (transport !== origin && transport.mirrorChatId) targets.push([transport, transport.mirrorChatId, undefined]);
	const lives = await Promise.all(
		targets.map(async ([transport, chatId, replyTo]) => {
			try {
				return (await transport.liveReply?.(chatId, replyTo)) ?? null;
			} catch (error) {
				console.error(`[trace] ${transport.name}: the run will not be shown live here: ${error instanceof Error ? error.message : error}`);
				return null;
			}
		}),
	);
	return lives.filter((live): live is LiveReply => live !== null);
}

/** What a caller wants to know of a run while it is on, and when it settles (`Agent.ask`). */
export interface RunView {
	/** The run's live state (`pi.live`) at each change. */
	live(state: RunLive | undefined): void;
	/** The run settled, and its reply is delivered under this key: the same `OutboundReply.key` the sweep gives it. */
	settled(key: string): void;
}

/**
 * How much thinking is shown: its end, which is where the run's mind is. A run of a few tool rounds
 * thinks tens of thousands of characters (47,689 over three runs on 2026-12-18), far past what a
 * person reads while waiting.
 */
export const THINKING_TAIL = 1_500;

/** The end of a text: whole characters, and cut at a line where the cut leaves one. */
export function tail(text: string, limit = THINKING_TAIL): string {
	if (text.length <= limit) return text;
	let cut = text.slice(text.length - limit);
	const first = cut.charCodeAt(0);
	if (first >= 0xdc00 && first <= 0xdfff) cut = cut.slice(1); // a slice may open on the low half of a surrogate pair
	const line = cut.indexOf("\n");
	return line < 0 ? cut : cut.slice(line + 1);
}

/**
 * The text a run's trace shows, kept from one commit of `pi.live` to the next: the thinking of the
 * round in progress, under a line naming the tools at work when the run is not thinking.
 */
export class Trace {
	private thinking = "";
	private shown: string | undefined;

	/** What to show now, or undefined when it has not changed. */
	update(live: RunLive | undefined): string | undefined {
		const content = live?.generation?.message?.content;
		const blocks = Array.isArray(content) ? (content as Array<{ type?: string; thinking?: unknown }>) : [];
		const thinking = blocks.findLast((block) => block?.type === "thinking")?.thinking;
		// The response being generated is the round's whole thinking so far: a new round's replaces the last.
		if (typeof thinking === "string") this.thinking = thinking;
		const running = [...new Set((live?.tools ?? []).filter((tool) => tool.status !== "done").map((tool) => tool.name))];
		const text = [running.length ? `Running ${running.join(", ")}…` : "", this.thinking ? tail(this.thinking) : ""].filter(Boolean).join("\n\n");
		if (!text || text === this.shown) return undefined;
		return (this.shown = text);
	}
}
