import test from "node:test";
import assert from "node:assert/strict";
import { deliverReply, voiceFor } from "../src/deliver.js";
import type { PocketTts } from "../src/tts.js";
import type { OutboundReply, Transport, VoiceAudio } from "../src/transport/types.js";

const audio: VoiceAudio = { data: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", name: "reply.wav" };
const tts = (result: VoiceAudio | null): PocketTts => ({ speak: async () => result } as unknown as PocketTts);

test("voice: the reply's audio is made once for every channel it goes to", async () => {
	assert.equal(await voiceFor(tts(audio), "the answer"), audio);
	assert.equal(await voiceFor(tts(null), "the answer"), null, "generation came back empty: text");
	assert.equal(await voiceFor(undefined, "the answer"), null, "no service: text");
	// A throwing service is the same as a failed one — logged, never propagated.
	const errors: string[] = [];
	const saved = console.error;
	console.error = (message: string) => errors.push(String(message));
	try {
		const throwing = { speak: async () => { throw new Error("tts exploded"); } } as unknown as PocketTts;
		assert.equal(await voiceFor(throwing, "the answer"), null);
		assert.match(errors[0]!, /falling back to text/);
	} finally {
		console.error = saved;
	}
});

/** A channel that records what it is asked for, in order. settleBehavior: how its `deliver` behaves. */
function fakeChannel(settleBehavior: "ok" | "throws" = "ok") {
	const calls: string[] = [];
	const texts: string[] = [];
	const settled: OutboundReply[] = [];
	const send: Transport["send"] = async (_chatId, text) => {
		calls.push("text");
		texts.push(text);
	};
	const transport: Transport = {
		name: "discord",
		context: "",
		voice: true,
		start: async () => {},
		stop: async () => {},
		send,
		deliver: async (_chatId, reply) => {
			if (settleBehavior === "throws") throw new Error("its voice path broke");
			settled.push(reply);
			calls.push(reply.audio ? "voice" : "text");
		},
	};
	return { transport, calls, texts, settled, send };
}

test("deliver: the channel gets the whole reply — text, audio, identity — and picks its shape", async () => {
	const { transport, calls, settled } = fakeChannel();
	const audioReply: OutboundReply = { text: "the answer", audio, key: "a487", replyTo: "1797550178580" };
	await deliverReply(transport, "chat", audioReply);
	await deliverReply(transport, "chat", { text: "plain" });
	assert.deepEqual(calls, ["voice", "text"]);
	assert.deepEqual(settled, [audioReply, { text: "plain" }]); // passed through untouched: the shape is the channel's to choose
});

test("deliver: when the channel's delivery throws with audio in play, the text still goes out", async () => {
	const errors: string[] = [];
	const saved = console.error;
	console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
	try {
		const { transport, calls, texts } = fakeChannel("throws");
		await deliverReply(transport, "chat", { text: "the answer", audio });
		assert.deepEqual(calls, ["text"], "nothing was dropped for want of a voice path");
		assert.deepEqual(texts, ["the answer"]);
		assert.match(errors[0]!, /falling back to text: .*voice path broke/);
	} finally {
		console.error = saved;
	}
});

test("deliver: with no audio in play a failed delivery is the caller's to retry — nothing is sent twice", async () => {
	const { transport, calls } = fakeChannel("throws");
	await assert.rejects(deliverReply(transport, "chat", { text: "the answer" }), /voice path broke/);
	assert.deepEqual(calls, []);
});

test("deliver: an answer with no text is named, never delivered as silence", async () => {
	const { transport, calls, settled } = fakeChannel();
	await deliverReply(transport, "chat", { text: "  \n" });
	assert.deepEqual(calls, ["text"]);
	assert.deepEqual(settled.map((r) => r.text), ["(no text reply)"]);
});
