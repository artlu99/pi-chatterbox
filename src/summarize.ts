// The summarizer that replaces pi-optchat's COMPACT prompt on models that cannot bound their
// thinking. Measured 2026-12-16 on the real root merge with glm-5.3-flash: COMPACT's ~60 rules
// ("avoid omissions", a 512-byte ruler, "take details from the view") cost 25,000–41,000 output
// tokens and 4–9 minutes per merge; this prompt cost ~1,200 tokens and ~11 seconds for a line of
// the same density. So the model is told nothing about length or shape — the host enforces both.
import {
	clampThinkingLevel,
	isRetryableAssistantError,
	type Api,
	type AssistantMessage,
	type Model,
	type ModelThinkingLevel,
	type Models,
} from "@earendil-works/pi-ai";
import { Refused, cachePayload, type Compressor } from "pi-optchat/core";

/** Bytes kept per summary line (pi-optchat keeps whole messages of up to this size). */
export const LINE_BYTES = 512;

/** Marks a line the host cut short: there is more, and `zoom` has it. */
const TRUNCATED = " …";

/**
 * The S3 arm of the prompt matrix (2026-12-16): terse + front-load. No length, no shape — those
 * are enforced by `asLine`. STE100 was measured too and added nothing.
 */
export const SUMMARIZER_PROMPT =
	"You write summaries for an agent's memory. Write a succinct summary of the text you are given. " +
	"Be as terse as possible: telegraphic notes, no filler, no restating, no pleasantries. Every word must carry information. " +
	"Front-load the unique and specific items (names, numbers, paths, decisions, requests, results) before any general overview, " +
	"so that the start of the summary alone is useful.";

/**
 * Text as one line of at most `maxBytes`: newlines become "; ", runs of whitespace collapse,
 * ends are trimmed. What does not fit is cut — whole characters only, between words when it
 * can — and marked, so the start of a front-loaded summary survives as a usable index.
 */
export function asLine(text: string, maxBytes = LINE_BYTES): string {
	const flat = text
		.replace(/\s*\n+\s*/g, "; ")
		.replace(/(^|; )[-*•] /g, "$1") // list markers: no information once everything is one line
		.replace(/\s+/g, " ")
		.trim();
	if (Buffer.byteLength(flat) <= maxBytes) return flat;
	const room = maxBytes - Buffer.byteLength(TRUNCATED);
	let end = 0;
	let bytes = 0;
	for (const character of flat) {
		const size = Buffer.byteLength(character);
		if (bytes + size > room) break;
		bytes += size;
		end += character.length;
	}
	let head = flat.slice(0, end);
	const space = head.lastIndexOf(" ");
	if (space >= room * 0.6) head = head.slice(0, space); // a word boundary, when one is near
	return head.replace(/[\s;,]+$/, "") + TRUNCATED;
}

/** Everything the model is told: the surrounding lines for context, then the text to summarize. */
export function summarizerMessage(input: { context: string; source: string }): string {
	const view = input.context.trim();
	return `${view ? `<chat>\n${view}\n</chat>\n\n` : ""}Summarize the conversation lines below.\n<input>\n${input.source}\n</input>`;
}

/**
 * The thinking level to send: pi-optchat's reference wrapper clamps the same way. A level the
 * model can't take, sent as no level, runs at the server's default — which on Z.ai is thinking
 * on — so ask for the lowest level the model does support.
 */
export function reasoningFor(model: Model<Api>, level: ModelThinkingLevel): Exclude<ModelThinkingLevel, "off"> | undefined {
	const thinking = clampThinkingLevel(model, level);
	return thinking === "off" ? undefined : thinking;
}

export interface SummarizerOptions {
	model: Model<Api>;
	/** pi-ai's `streamSimple`, bound to the app's models. */
	stream: Pick<Models, "streamSimple">;
	/** Sees every reply, for usage logging. */
	onUsage?: (reply: AssistantMessage) => void;
	/** Asks again this many times when the failure is worth asking again (rate limit, overload). Default 2. */
	retries?: number;
	/** How to wait between those; tests substitute a no-op. Default: a real timer. */
	sleep?: (ms: number) => Promise<void>;
	/** Bytes kept per line; longer replies are cut and marked. Default `LINE_BYTES`. */
	lineBytes?: number;
	/**
	 * A backstop against a generation loop, not a budget: 16,384 is six times the largest reply
	 * measured on real merges (325–2,749 output tokens), so it never cuts real work. The old
	 * 32,768 cap did — COMPACT's merges ran to 41,000 — and a cut-off is thrown away whole.
	 */
	maxTokens?: number;
}

function replyText(reply: AssistantMessage): string {
	return reply.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A `Compressor` for pi-optchat's memory: a plain prompt, and the host shapes the line.
 *
 * Failures keep pi-optchat's own semantics. No text at all is a `Refused`: the memory writes the
 * node's start instead and carries on. Anything else is a plain error: the memory leaves the node
 * unbuilt and asks again later (`retryMs`) — so a rate-limit storm delays summaries without ever
 * turning them into degraded lines for good.
 */
export function createSummarizer(options: SummarizerOptions): Compressor {
	const retries = options.retries ?? 2;
	const pause = options.sleep ?? sleep;
	return async (input, signal) => {
		for (let attempt = 0; ; attempt++) {
			signal.throwIfAborted();
			const reply = await options.stream
				.streamSimple(
					options.model,
					{
						systemPrompt: SUMMARIZER_PROMPT,
						messages: [{ role: "user", timestamp: Date.now(), content: [{ type: "text", text: summarizerMessage(input) }] }],
					},
					{
						reasoning: reasoningFor(options.model, "off"),
						signal,
						maxTokens: options.maxTokens ?? 16_384,
						// As the old compactor did: a shared session id is the prompt-cache key, and Anthropic
						// requests get the view's cache marks, so the lines repeated across merges are read
						// from the cache rather than paid for again.
						sessionId: "optchat-summarizer",
						transport: "sse",
						cacheRetention: "short",
						onPayload: (payload) => (options.model.api === "anthropic-messages" ? cachePayload(payload, { end: false }) : payload),
					},
				)
				.result();
			options.onUsage?.(reply);
			if (reply.stopReason === "error" || reply.stopReason === "aborted") {
				if (reply.stopReason === "error" && attempt < retries && isRetryableAssistantError(reply)) {
					await pause(1000 * 2 ** attempt);
					continue;
				}
				throw new Error(reply.errorMessage ?? `Summarizer ${reply.stopReason}`);
			}
			const line = asLine(replyText(reply), options.lineBytes ?? LINE_BYTES);
			if (!line) throw new Refused("Summarizer returned no text."); // the memory keeps the node's start
			return line;
		}
	};
}
