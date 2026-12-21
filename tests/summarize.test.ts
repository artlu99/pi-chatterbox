import test from "node:test";
import assert from "node:assert/strict";
import type { Api, AssistantMessage, Model, Models } from "@earendil-works/pi-ai";
import { Refused } from "pi-optchat/core";
import { asLine, createSummarizer, LINE_BYTES, reasoningFor, summarizerMessage, SUMMARIZER_PROMPT } from "../src/summarize.js";

test("asLine: flattens newlines and collapses whitespace — the model is never told about shape", () => {
	assert.equal(asLine("Weather answered.\n\none\ntwo  three"), "Weather answered.; one; two three");
	assert.equal(asLine("  padded\ttext  "), "padded text");
	assert.equal(asLine(""), "");
});

test("asLine: cuts to the byte budget at a word boundary, never splitting a character", () => {
	const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
	const line = asLine(words); // ~840 bytes
	assert.ok(Buffer.byteLength(line) <= LINE_BYTES, `${Buffer.byteLength(line)} bytes`);
	assert.ok(line.endsWith(" …"), "truncation is marked");
	const kept = line.slice(0, -2);
	assert.ok(words.startsWith(kept), "a prefix of the text, cut between words");
	assert.ok(!kept.endsWith(" "));
	// 2-byte characters, no spaces to cut at: 400 × "é" is 800 bytes
	const wide = asLine("é".repeat(400));
	assert.ok(Buffer.byteLength(wide) <= LINE_BYTES, `${Buffer.byteLength(wide)} bytes`);
	assert.equal(Buffer.from(wide).toString(), wide); // whole characters only
	assert.equal(asLine("short text"), "short text"); // untouched when it fits
});

test("summarizerMessage: view in <chat>, text in <input>, and not one word about length anywhere", () => {
	const text = summarizerMessage({ context: "0+2| weather answered", source: "user: hi\nbot: hello" });
	assert.match(text, /<chat>\n0\+2\| weather answered\n<\/chat>/);
	assert.match(text, /<input>\nuser: hi\nbot: hello\n<\/input>$/);
	const lengthRules = /\d+ ?bytes|at most|no longer than|ruler|one line|word limit/i;
	assert.doesNotMatch(text, lengthRules);
	assert.doesNotMatch(SUMMARIZER_PROMPT, lengthRules);
	assert.match(SUMMARIZER_PROMPT, /terse/i); // S1: the cheap lever
	assert.match(SUMMARIZER_PROMPT, /front-load/i); // S2: unique items first, so a cut is safe
	// An empty view is no view at all.
	assert.ok(!summarizerMessage({ context: "  ", source: "x" }).includes("<chat>"));
});

const gptOssLike = { reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null } } as unknown as Model<Api>;
const zaiFlashLike = { api: "anthropic-messages", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null } } as unknown as Model<Api>;
const claudeLike = { reasoning: true, thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high" } } as unknown as Model<Api>;

test("reasoningFor: asked for off, sends the lowest level the model supports — never no level", () => {
	// pi-optchat's reference wrapper clamps the same way: a level the model can't take, sent as
	// no level, runs at the server's default — which on Z.ai is thinking on.
	assert.equal(reasoningFor(gptOssLike, "off"), "low");
	assert.equal(reasoningFor(zaiFlashLike, "off"), "low");
	assert.equal(reasoningFor(claudeLike, "off"), undefined); // a model that can switch it off, should
	assert.equal(reasoningFor({ reasoning: false } as unknown as Model<Api>, "off"), undefined);
	assert.equal(reasoningFor(gptOssLike, "medium"), "medium"); // a supported level passes through
});

/** A model stream that answers with `replies` in order and records what it was asked. */
function fakeStream(...replies: unknown[]) {
	const queue = [...replies];
	const calls: Array<{ context: { systemPrompt?: string; messages: Array<{ content: Array<{ text: string }> }> }; options: Record<string, unknown> }> = [];
	const stream = {
		streamSimple: (_model: unknown, context: unknown, options?: unknown) => {
			calls.push({ context: context as (typeof calls)[number]["context"], options: options as Record<string, unknown> });
			const next = queue.shift();
			if (next === undefined) throw new Error("fakeStream: no reply queued");
			return { result: async () => next };
		},
	} as unknown as Pick<Models, "streamSimple">;
	return { calls, stream };
}
const ok = (text: string): AssistantMessage => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: {} } }) as unknown as AssistantMessage;
const input = { context: "0+2| earlier", source: "user: hi", part: { l: 0, i: 2 }, images: [], historical: false };
const signal = () => new AbortController().signal;

test("summarizer: returns the model's words as one line, sent with the measured prompt and the clamped level", async () => {
	const { calls, stream } = fakeStream(ok("Weather answered; LLM = zai/glm-5.4.\nRepo: start=tsx watch."));
	const seen: AssistantMessage[] = [];
	const summarize = createSummarizer({ model: zaiFlashLike, stream, onUsage: (reply) => seen.push(reply) });
	const line = await summarize(input, signal());
	assert.equal(line, "Weather answered; LLM = zai/glm-5.4.; Repo: start=tsx watch.");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].context.systemPrompt, SUMMARIZER_PROMPT);
	assert.equal(calls[0].context.messages[0].content[0].text, summarizerMessage(input));
	assert.equal(calls[0].options.reasoning, "low"); // reasoningFor: never "no level"
	assert.equal(seen.length, 1);
});

test("summarizer: a reply with no words is a Refused — the memory keeps the node's start instead", async () => {
	const thoughtOnly = { ...ok(""), content: [{ type: "thinking", thinking: "…", thinkingSignature: "" }], stopReason: "length" } as unknown as AssistantMessage;
	const { stream } = fakeStream(thoughtOnly);
	const summarize = createSummarizer({ model: zaiFlashLike, stream });
	await assert.rejects(summarize(input, signal()), (error: unknown) => error instanceof Refused);
});

const failure = (errorMessage: string): AssistantMessage => ({ role: "assistant", content: [], stopReason: "error", errorMessage, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} } }) as unknown as AssistantMessage;

test("summarizer: a retryable failure is asked again with backoff; a persistent one surfaces for the memory to retry later", async () => {
	const sleeps: number[] = [];
	const flaky = fakeStream(failure("429 rate_limit_error"), ok("second time"));
	const summarize = createSummarizer({ model: zaiFlashLike, stream: flaky.stream, sleep: async (ms) => void sleeps.push(ms) });
	assert.equal(await summarize(input, signal()), "second time");
	assert.equal(flaky.calls.length, 2);
	assert.deepEqual(sleeps, [1000]);
	// Persistent: a plain Error, NOT a Refused — a Refused would write a degraded line for good.
	const stubborn = fakeStream(failure("503 overloaded"), failure("503 overloaded"), failure("503 overloaded"));
	await assert.rejects(createSummarizer({ model: zaiFlashLike, stream: stubborn.stream, sleep: async () => {} })(input, signal()), (error: unknown) => error instanceof Error && !(error instanceof Refused) && /overloaded/.test(error.message));
	assert.equal(stubborn.calls.length, 3); // the try + 2 retries
	const fatal = fakeStream(failure("401 invalid api key"));
	await assert.rejects(createSummarizer({ model: zaiFlashLike, stream: fatal.stream, sleep: async () => {} })(input, signal()), /invalid api key/);
	assert.equal(fatal.calls.length, 1); // not retryable: asking again cannot help
});

test("summarizer: the line budget is the host's to set; an aborted build never calls the model", async () => {
	const long = fakeStream(ok(Array.from({ length: 200 }, (_, i) => `item${i}`).join(" ")));
	const line = await createSummarizer({ model: zaiFlashLike, stream: long.stream, lineBytes: 200 })(input, signal());
	assert.ok(Buffer.byteLength(line) <= 200, `${Buffer.byteLength(line)} bytes`);
	assert.ok(line.endsWith(" …"));
	const { calls, stream } = fakeStream(ok("never asked"));
	const aborted = new AbortController();
	aborted.abort();
	await assert.rejects(createSummarizer({ model: zaiFlashLike, stream })(input, aborted.signal));
	assert.equal(calls.length, 0);
});

test("summarizer: the request is marked for Anthropic prompt caching, as the old compactor's was", async () => {
	const { calls, stream } = fakeStream(ok("line"));
	await createSummarizer({ model: zaiFlashLike, stream })(input, signal());
	const onPayload = calls[0].options.onPayload as ((payload: unknown) => unknown) | undefined;
	assert.equal(typeof onPayload, "function");
	// `cachePayload` marks only a block that is a view, in 4-line pieces — so give it a real one.
	const view = Array.from({ length: 8 }, (_, i) => `${i}+1| line ${i}`).join("\n");
	const text = summarizerMessage({ context: view, source: "the text" });
	const marked = onPayload!({ system: [{ type: "text", text: "s" }], messages: [{ role: "user", content: [{ type: "text", text }] }] }) as {
		messages: Array<{ content: Array<{ text?: string; cache_control?: unknown }> }>;
	};
	const blocks = marked.messages[0].content;
	assert.ok(blocks.some((b) => b.cache_control), "a cache mark on the view");
	assert.ok(blocks.every((b) => !b.text?.includes("</chat>") || b.text?.endsWith("</chat>")), "the view and the task are separate blocks");
	assert.equal(blocks.map((b) => b.text ?? "").join(""), text); // nothing lost in the splitting
	assert.equal(calls[0].options.sessionId, "optchat-summarizer"); // the prompt-cache key
});

test("asLine: list markers carry nothing in a one-line view, so they go", () => {
	// Real glm output starts its items with "- "; flattened naively that reads "; - ".
	assert.equal(asLine("- Weather: answered\n- Model: zai/glm-5.4\n* Repo: pi-chatterbox"), "Weather: answered; Model: zai/glm-5.4; Repo: pi-chatterbox");
});

test("summarizer: a runaway guard sits far above anything the prompt needs — it never cuts real work", async () => {
	// Measured on real merges: 325–2,749 output tokens. COMPACT's 32,768 cap cut legitimate
	// work; this one is a backstop against a generation loop, not a budget.
	const { calls, stream } = fakeStream(ok("line"));
	await createSummarizer({ model: zaiFlashLike, stream })(input, signal());
	const guard = calls[0].options.maxTokens as number | undefined;
	assert.equal(typeof guard, "number");
	assert.ok(guard! >= 8_192, `${guard} is not a guard, it is a budget`);
});
