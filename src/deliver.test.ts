import test from "node:test";
import assert from "node:assert/strict";
import { deliverReply, voiceFor } from "./deliver.js";
import type { PocketTts } from "./tts.js";
import type { Transport, VoiceAudio } from "./transport/types.js";

const audio: VoiceAudio = { data: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", name: "reply.wav" };

/** A transport that records what was sent, in order. voiceBehavior: how sendVoice behaves. */
function fakeTransport(voiceBehavior: "ok" | "throws" | "absent" = "ok") {
	const calls: string[] = [];
	const texts: string[] = [];
	const transport: Transport = {
		name: "discord",
		context: "",
		start: async () => {},
		stop: async () => {},
		send: async (_chatId, text) => {
			calls.push("text");
			texts.push(text);
		},
		...(voiceBehavior === "absent"
			? {}
			: {
					sendVoice: async () => {
						if (voiceBehavior === "throws") throw new Error("voice send failed");
						calls.push("voice");
					},
				}),
	};
	return { transport, calls, texts };
}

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

test("deliver: the voice message is the reply — no text bubble next to it", async () => {
	const { transport, calls } = fakeTransport();
	await deliverReply(transport, "chat", "the answer", audio);
	assert.deepEqual(calls, ["voice"]);
});

test("deliver: a failed voice send still gets the text through", async () => {
	const errors: string[] = [];
	const saved = console.error;
	console.error = (message: string) => errors.push(String(message));
	try {
		const { transport, calls } = fakeTransport("throws");
		await deliverReply(transport, "chat", "the answer", audio);
		assert.deepEqual(calls, ["text"]);
		assert.match(errors[0]!, /falling back to text/);
	} finally {
		console.error = saved;
	}
});

test("deliver: without audio, or on a voiceless channel, it is plain text", async () => {
	const noAudio = fakeTransport();
	await deliverReply(noAudio.transport, "chat", "the answer", null);
	assert.deepEqual(noAudio.calls, ["text"]);
	const voiceless = fakeTransport("absent");
	await deliverReply(voiceless.transport, "chat", "the answer", audio);
	assert.deepEqual(voiceless.calls, ["text"]);
});

test("deliver: an answer with no text is named, never delivered as silence", async () => {
	const { transport, calls, texts } = fakeTransport();
	await deliverReply(transport, "chat", "  \n", audio);
	assert.deepEqual(calls, ["text"], "not voiced, not skipped");
	assert.deepEqual(texts, ["(no text reply)"]);
});
