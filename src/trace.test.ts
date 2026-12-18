import { test } from "node:test";
import assert from "node:assert/strict";
import { liveReplies, THINKING_TAIL, Trace, tail } from "./trace.js";
import type { LiveReply, Transport } from "./transport/types.js";

/** A commit of `pi.live` as the handler sees it: the response being generated, and the round's tool calls. */
const live = (blocks?: unknown[], tools?: Array<{ name: string; status: string }>) => ({ ...(blocks ? { generation: { attempt: 1, message: { content: blocks } } } : {}), ...(tools ? { tools } : {}) });
const thinking = (text: string) => ({ type: "thinking", thinking: text });

test("trace: shows the thinking as it grows, and nothing until there is some", () => {
	const trace = new Trace();
	assert.equal(trace.update(undefined), undefined, "nothing runs");
	assert.equal(trace.update(live([])), undefined, "a response with no thinking yet");
	assert.equal(trace.update(live([{ type: "text", text: "the answer" }])), undefined, "an answer written without thinking shows nothing");
	assert.equal(trace.update(live([thinking("First, ")])), "First, ");
	assert.equal(trace.update(live([thinking("First, ")])), undefined, "unchanged: nothing new to write");
	assert.equal(trace.update(live([thinking("First, the plan. ")])), "First, the plan. ");
	assert.equal(trace.update(live([thinking("First, the plan. Then the steps.")], [{ name: "bash", status: "pending" }])), "Running bash…\n\nFirst, the plan. Then the steps.", "a tool at work is named above the thinking");
	assert.equal(trace.update(live([thinking("First, the plan. Then the steps.")], [{ name: "bash", status: "pending" }])), undefined, "unchanged while the tool runs: nothing is written again");
	assert.equal(trace.update(live([{ type: "toolCall", name: "bash" }], [{ name: "bash", status: "done" }])), "First, the plan. Then the steps.", "the tool finished: its line goes, the thinking stays");
	assert.equal(trace.update(undefined), undefined, "and then nothing new");
});

test("trace: a new round's thinking replaces the last, and finished tools are no longer named", () => {
	const trace = new Trace();
	trace.update(live([thinking("A long first round of thinking that is now over.")], [{ name: "bash", status: "running" }]));
	assert.equal(trace.update(live([{ type: "text", text: "Checking." }, { type: "toolCall", name: "bash" }])), "A long first round of thinking that is now over.", "the answer's first words are not the trace; the thinking is still shown");
	assert.equal(trace.update(live([{ type: "toolCall", name: "bash" }], [{ name: "bash", status: "done" }])), undefined, "a finished tool changes nothing");
	assert.equal(trace.update(live([thinking("Second round.")])), "Second round.", "the next round thinks afresh");
});

test("tail: keeps the end of a text, whole characters, cut at a line where the cut leaves one", () => {
	assert.equal(tail("short"), "short");
	const lines = Array.from({ length: 400 }, (_, i) => `line ${i} of the reasoning`).join("\n");
	const kept = tail(lines);
	assert.ok(kept.length <= THINKING_TAIL);
	assert.ok(kept.startsWith("line "), "the cut dropped the partial first line");
	assert.ok(lines.endsWith(kept), "and kept the end exactly");
	assert.equal(tail("a".repeat(THINKING_TAIL + 10)), "a".repeat(THINKING_TAIL), "no line to cut at: the last `limit` characters");
	// A cut may open on the low half of a surrogate pair (an odd limit does); that half is dropped, never shown broken.
	const emoji = "😀";
	assert.equal(tail(emoji.repeat(1600), 1501), emoji.repeat(750), "whole characters only");
});

test("liveReplies: opens a live message where the reply will land — the chat asked in, quoting the message, and each other channel's mirror, without one", async () => {
	const asked: Array<[string, string, string | undefined]> = []; // channel, chat, the message it quotes
	const live = (): LiveReply => ({ show() {}, settled() {}, drop() {} });
	const apron = {
		name: "apron",
		mirrorChatId: "general",
		liveReply: async (chatId: string, replyTo?: string) => (asked.push(["apron", chatId, replyTo]), live()),
	} as unknown as Transport;
	const discord = { name: "discord", mirrorChatId: "chan-1" } as unknown as Transport; // nothing in it can hold a live message
	const cli = { name: "cli" } as unknown as Transport;
	const broken = {
		name: "broken",
		mirrorChatId: "nowhere",
		liveReply: async () => {
			throw new Error("no live text today");
		},
	} as unknown as Transport;
	const message = (chatId: string, messageId: string) => ({ chatId, messageId, text: "hello" });

	// Asked on Discord: Apron mirrors the reply, so Apron shows the run — in its mirror room, quoting nothing.
	assert.equal((await liveReplies([discord, apron, broken], discord, message("chan-1", "m1"))).length, 1, "one live message; a channel that cannot open one is left out, and never fatal");
	assert.deepEqual(asked, [["apron", "general", undefined]]);
	// Asked on Apron: its own room, quoting the message. Discord is not asked, having nothing to hold one.
	asked.length = 0;
	await liveReplies([discord, apron], apron, message("general", "m2"));
	assert.deepEqual(asked, [["apron", "general", "m2"]]);
	// A channel that mirrors nothing gets no live message for another channel's message.
	asked.length = 0;
	await liveReplies([cli, apron], cli, message("dm", "m3"));
	assert.deepEqual(asked, [["apron", "general", undefined]]);
});
