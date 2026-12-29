import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatIdOf, deliveryInput, Forwarder, messageIdOf, replyKey, type DeliveryInput, type InputRecord } from "../src/forward.js";
import type { PocketTts } from "../src/tts.js";
import type { ReplyTag, Transport, VoiceAudio } from "../src/transport/types.js";

/** A journal stub: fixed submissions, `inputsSince` filters like the real scan would. */
function journal(inputs: DeliveryInput[]) {
	return async (since: number) => inputs.filter((i) => i.id > since);
}

/** Seeds the cursor so `open()` skips its cutover baseline and the given inputs stay owed. */
function seed(dir: string, lastDelivered = 0): string {
	const cursorFile = join(dir, "delivery-cursor.json");
	writeFileSync(cursorFile, `${JSON.stringify({ lastDelivered })}\n`);
	return cursorFile;
}

function fakeTransport(options: { failSend?: boolean; name?: string; textFirstThenVoice?: boolean } = {}) {
	const sent: Array<{ kind: "text" | "voice"; chatId: string; text?: string; name?: string; tag?: ReplyTag }> = [];
	const transport: Transport = {
		name: options.name ?? "discord",
		context: "",
		voice: true,
		textFirstThenVoice: options.textFirstThenVoice,
		send: async (chatId, text, reply) => {
			if (options.failSend) throw new Error("transport down");
			sent.push({ kind: "text", chatId, text, ...(reply?.tag ? { tag: reply.tag } : {}) });
		},
		deliver: async (chatId, reply) => {
			if (options.failSend) throw new Error("transport down");
			// A channel's own ladder, in short: its voice when there is audio, else the text.
			if (reply.audio) sent.push({ kind: "voice", chatId, name: reply.audio.name, ...(reply.tag ? { tag: reply.tag } : {}) });
			else sent.push({ kind: "text", chatId, text: reply.text, ...(reply.tag ? { tag: reply.tag } : {}) });
		},
		stop: async () => {},
		start: async () => {},
	};
	return { transport, sent };
}

const audio: VoiceAudio = { data: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", name: "reply.wav" };

/** A TTS stub whose generation always succeeds — voice-first delivery for the tests that expect a bubble. */
const tts = { speak: async () => audio, wouldSpeak: () => true } as unknown as PocketTts;
/** One whose gate refuses every reply (a link, a list): text goes out, tagged as having no voice. */
const gated = { speak: async () => audio, wouldSpeak: () => false } as unknown as PocketTts;

test("chatIdOf: reads the chat out of the idempotency key, refusing other transports", () => {
	assert.equal(chatIdOf("discord:900000000000000010:42", "discord"), "900000000000000010");
	assert.equal(chatIdOf("apron:general:1797550178580", "apron"), "general");
	assert.equal(chatIdOf("apron:a:b:42", "apron"), "a:b", "a chat id may contain colons");
	assert.equal(messageIdOf("apron:a:b:42"), "42", "and the message id is still the last part");
	assert.equal(chatIdOf("cli:cli:7", "cli"), "cli");
	assert.equal(chatIdOf("discord:123:42", "cli"), undefined);
	assert.equal(chatIdOf(undefined, "discord"), undefined);
	assert.equal(chatIdOf("", "discord"), undefined);
});

test("the journal's states: every input status reaches the sweep as itself, and the reply key is derived once", () => {
	// pi-durable's branded ids, as the storage scan hands them back.
	const record = (r: object) => r as unknown as InputRecord;
	assert.deepEqual(deliveryInput(record({ id: 3, requestId: "discord:55:9", type: "input", status: "queued" })), { id: 3, requestId: "discord:55:9", status: "queued" });
	assert.deepEqual(deliveryInput(record({ id: 3, type: "input", status: "placed", entry: 7 })), { id: 3, requestId: undefined, status: "placed" });
	assert.deepEqual(deliveryInput(record({ id: 3, type: "input", status: "done", entry: 7, answer: 12 })), { id: 3, requestId: undefined, status: "done", answer: 12 });
	assert.deepEqual(
		deliveryInput(record({ id: 3, type: "input", status: "unanswered", entry: 7, reason: "model_error", detail: "401 bad key" })),
		{ id: 3, requestId: undefined, status: "unanswered", reason: "model_error", detail: "401 bad key" },
	);
	// The key the run's end tells its live message is the key the sweep delivers under.
	const unanswered = { status: "unanswered", reason: "model_error" } as const;
	assert.equal(replyKey(3, { status: "done", answer: 12 }), "a12");
	assert.equal(replyKey(3, unanswered), "u3");
});

test("sweep: delivers owed answers voice-first, in order, and persists the cursor", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const cursorFile = seed(dir);
	const { transport, sent } = fakeTransport();
	const inputs: DeliveryInput[] = [
		{ id: 3, requestId: "discord:55:9", status: "done", answer: 100 },
		{ id: 4, requestId: "discord:55:10", status: "done", answer: 101 },
	];
	const forwarder = await Forwarder.open({
		inputsSince: journal(inputs),
		entryText: async (id) => `answer-${id}`,
		transports: [transport],
		tts,
		cursorFile,
	});
	await forwarder.sweep();
	assert.deepEqual(sent, [
		{ kind: "voice", chatId: "55", name: "reply.wav" },
		{ kind: "voice", chatId: "55", name: "reply.wav" },
	]);
	assert.equal(JSON.parse(readFileSync(cursorFile, "utf8")).lastDelivered, 4);
	// A second sweep owes nothing: the cursor is where the journal ends.
	await forwarder.sweep();
	assert.equal(sent.length, 2);
});

/** Opens a forwarder over one journal and sweeps it once; the seeded cursor leaves `inputs` owed. */
async function swept(inputs: DeliveryInput[], options: { tts?: PocketTts; textFirstThenVoice?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const cursorFile = seed(dir);
	const { transport, sent } = fakeTransport({ name: "apron", textFirstThenVoice: options.textFirstThenVoice });
	const forwarder = await Forwarder.open({ inputsSince: journal(inputs), entryText: async (id) => `answer-${id}`, transports: [transport], tts: options.tts, cursorFile });
	await forwarder.sweep();
	return { sent, cursor: JSON.parse(readFileSync(cursorFile, "utf8")).lastDelivered as number };
}

const answer: DeliveryInput = { id: 3, requestId: "apron:general:42", status: "done", answer: 100 };

test("sweep: a textFirstThenVoice channel settles its text at once, tagged with the submission's number, and the voice note follows under the same one", async () => {
	const { sent, cursor } = await swept([answer], { tts, textFirstThenVoice: true });
	assert.deepEqual(sent, [
		{ kind: "text", chatId: "general", text: "answer-100", tag: { seq: 3, part: "text", voice: "pending" } },
		{ kind: "voice", chatId: "general", name: "reply.wav", tag: { seq: 3, part: "voice" } },
	]);
	assert.equal(cursor, 3);
});

test("sweep: a textFirstThenVoice channel keeps its text when the voice fails — the answer is not lost to TTS, and its tag is left pending", async () => {
	const failing = { speak: async () => { throw new Error("tts down"); }, wouldSpeak: () => true } as unknown as PocketTts;
	const { sent, cursor } = await swept([answer], { tts: failing, textFirstThenVoice: true });
	assert.deepEqual(sent, [{ kind: "text", chatId: "general", text: "answer-100", tag: { seq: 3, part: "text", voice: "pending" } }]);
	assert.equal(cursor, 3, "nothing is retried: a synthesis that failed is a voice that will not come");
});

test("sweep: a reply the gate keeps from voice, or voice off altogether, goes out once on a textFirstThenVoice channel, tagged as having no voice", async () => {
	const none = { seq: 3, part: "text", voice: "none" } as ReplyTag;
	const gatedSent = (await swept([answer], { tts: gated, textFirstThenVoice: true })).sent;
	assert.deepEqual(gatedSent, [{ kind: "text", chatId: "general", text: "answer-100", tag: none }], "the gate ran before the text left");
	const voiceOff = (await swept([answer], { textFirstThenVoice: true })).sent;
	assert.deepEqual(voiceOff, [{ kind: "text", chatId: "general", text: "answer-100", tag: none }]);
});

test("sweep: a textFirstThenVoice channel tags a failed turn's notice too — text with no voice, numbered in the same series", async () => {
	const { sent } = await swept([{ id: 2, requestId: "apron:general:41", status: "unanswered", reason: "model_error" }], { tts, textFirstThenVoice: true });
	assert.deepEqual(sent, [{ kind: "text", chatId: "general", text: "run ended without an answer: model_error", tag: { seq: 2, part: "text", voice: "none" } }]);
});

test("sweep: no other channel is handed a tag — its replies go out voice-first, untagged", async () => {
	const { sent } = await swept([answer], { tts });
	assert.deepEqual(sent, [{ kind: "voice", chatId: "general", name: "reply.wav" }]);
});

test("sweep: an unanswered input notifies the chat as text — a string detail rides along, a JSON one is logged only", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const { transport, sent } = fakeTransport();
	const logs: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => logs.push(String(message));
	try {
		const forwarder = await Forwarder.open({
			inputsSince: journal([
				{ id: 2, requestId: "discord:55:1", status: "unanswered", reason: "model_error", detail: { code: 401 } },
				{ id: 3, requestId: "discord:55:2", status: "unanswered", reason: "model_error", detail: "the Venice ledger is empty — fund it with USDC on Base" },
			]),
			entryText: async () => "never",
			transports: [transport],
			cursorFile: seed(dir),
		});
		await forwarder.sweep();
		assert.deepEqual(sent, [
			{ kind: "text", chatId: "55", text: "run ended without an answer: model_error" },
			{ kind: "text", chatId: "55", text: "run ended without an answer: model_error (the Venice ledger is empty — fund it with USDC on Base)" },
		]);
		assert.match(logs[0]!, /submission 2 failed: model_error \{"code":401\}/);
	} finally {
		console.warn = saved;
	}
});

test("sweep: a credential the agent echoed never reaches a chat — cut from the answer before it is spoken, and from a notice", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const token = "discord-token-0123456789abcdef";
	const saved = process.env.DISCORD_BOT_TOKEN;
	process.env.DISCORD_BOT_TOKEN = token;
	try {
		const { transport, sent } = fakeTransport();
		const spoken: string[] = [];
		const hearing = { speak: async (text: string) => (spoken.push(text), audio) } as unknown as PocketTts;
		const forwarder = await Forwarder.open({
			inputsSince: journal([
				{ id: 3, requestId: "discord:55:9", status: "done", answer: 100 },
				{ id: 4, requestId: "discord:55:10", status: "unanswered", reason: "model_error", detail: `bad key ${token}` },
			]),
			entryText: async (id) => `run this: curl -H "Authorization: Bearer ${token}" (answer ${id})`,
			transports: [transport],
			tts: hearing,
			cursorFile: seed(dir),
		});
		await forwarder.sweep();
		assert.deepEqual(spoken, ['run this: curl -H "Authorization: Bearer [redacted]" (answer 100)']);
		assert.deepEqual(sent, [
			{ kind: "voice", chatId: "55", name: "reply.wav" },
			{ kind: "text", chatId: "55", text: "run ended without an answer: model_error (bad key [redacted])" },
		]);
	} finally {
		if (saved === undefined) delete process.env.DISCORD_BOT_TOKEN;
		else process.env.DISCORD_BOT_TOKEN = saved;
	}
});

test("sweep: a permanently failing send is given up on after five sweeps, unblocking the replies behind it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const errors: string[] = [];
	const saved = console.error;
	console.error = (message: string) => errors.push(String(message));
	try {
		// Submission 1's channel was deleted; submission 2's chat is fine.
		let failing = true;
		const delivered: Array<{ chatId: string; text: string }> = [];
		const send: Transport["send"] = async (chatId, text) => {
			if (failing) throw new Error("Unknown Channel");
			delivered.push({ chatId, text });
		};
		const transport: Transport = { name: "discord", context: "", voice: false, start: async () => {}, stop: async () => {}, send, deliver: (chatId, reply) => send(chatId, reply.text) };
		const inputs: DeliveryInput[] = [
			{ id: 1, requestId: "discord:55:9", status: "done", answer: 100 },
			{ id: 2, requestId: "discord:55:10", status: "done", answer: 101 },
		];
		const forwarder = await Forwarder.open({
			inputsSince: journal(inputs),
			entryText: async (id) => `answer-${id}`,
			transports: [transport],
			cursorFile: seed(dir),
		});
		for (let sweep = 0; sweep < 4; sweep++) await forwarder.sweep();
		assert.equal(delivered.length, 0, "still owed, still retrying");
		assert.equal(JSON.parse(readFileSync(join(dir, "delivery-cursor.json"), "utf8")).lastDelivered, 0);
		await forwarder.sweep(); // the fifth failure gives up on submission 1
		assert.ok(errors.some((line) => /giving up on submission 1/.test(line)), errors.join("\n"));
		assert.equal(JSON.parse(readFileSync(join(dir, "delivery-cursor.json"), "utf8")).lastDelivered, 1);
		// The tail is no longer blocked: a healthy sweep delivers what is behind the dead one.
		failing = false;
		await forwarder.sweep();
		assert.deepEqual(delivered, [{ chatId: "55", text: "answer-101" }]);
		assert.equal(JSON.parse(readFileSync(join(dir, "delivery-cursor.json"), "utf8")).lastDelivered, 2);
	} finally {
		console.error = saved;
	}
});

test("sweep: a reply for another transport is marked delivered, never replayed here", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		const { transport, sent } = fakeTransport();
		const cursorFile = seed(dir);
		const forwarder = await Forwarder.open({
			inputsSince: journal([{ id: 5, requestId: "cli:cli:1", status: "done", answer: 9 }]),
			entryText: async () => "old reply",
			transports: [transport],
			cursorFile,
		});
		await forwarder.sweep();
		assert.equal(sent.length, 0);
		assert.match(warnings[0]!, /submission 5 names no chat/);
		assert.equal(JSON.parse(readFileSync(cursorFile, "utf8")).lastDelivered, 5);
	} finally {
		console.warn = saved;
	}
});

test("sweep: stops at the first non-terminal input — its answer, and every later one, is still owed", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const { transport, sent } = fakeTransport();
	const inputs: DeliveryInput[] = [
		{ id: 3, requestId: "discord:55:9", status: "done", answer: 100 },
		{ id: 4, requestId: "discord:55:10", status: "placed" },
		{ id: 5, requestId: "discord:55:11", status: "done", answer: 102 },
	];
	const forwarder = await Forwarder.open({
		inputsSince: journal(inputs),
		entryText: async (id) => `answer-${id}`,
		transports: [transport],
		tts,
		cursorFile: seed(dir),
	});
	await forwarder.sweep();
	assert.equal(sent.length, 1); // only submission 3; 4 is still running, 5 answers later
	// The run settles: the next sweep delivers the tail, in order.
	inputs[1] = { id: 4, requestId: "discord:55:10", status: "done", answer: 101 };
	await forwarder.sweep();
	assert.deepEqual(
		sent.map((s) => (s.kind === "voice" ? s.name : s.text)),
		["reply.wav", "reply.wav", "reply.wav"],
	);
});

test("sweep: a failed send stops the sweep and retries the same reply next time (at-least-once)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const errors: string[] = [];
	const saved = console.error;
	console.error = (message: string) => errors.push(String(message));
	try {
		const { transport, sent } = fakeTransport({ failSend: true });
		const inputs: DeliveryInput[] = [
			{ id: 1, requestId: "discord:55:9", status: "done", answer: 100 },
			{ id: 2, requestId: "discord:55:10", status: "done", answer: 101 },
		];
		const cursorFile = seed(dir);
		const forwarder = await Forwarder.open({
			inputsSince: journal(inputs),
			entryText: async (id) => `answer-${id}`,
			transports: [transport],
			cursorFile,
		});
		await forwarder.sweep();
		assert.equal(sent.length, 0); // nothing delivered, cursor untouched
		assert.match(errors[0]!, /submission 1 failed to deliver \(1\/5\), retrying on the next sweep/);
		// The transport recovers: the same sweep delivers everything, in order.
		const healthy = fakeTransport();
		const forwarder2 = await Forwarder.open({
			inputsSince: journal(inputs),
			entryText: async (id) => `answer-${id}`,
			transports: [healthy.transport],
			cursorFile,
		});
		await forwarder2.sweep();
		assert.equal(healthy.sent.length, 2);
		assert.equal(JSON.parse(readFileSync(cursorFile, "utf8")).lastDelivered, 2);
	} finally {
		console.error = saved;
	}
});

test("open: first boot marks everything already settled delivered — no stale flood", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const { transport, sent } = fakeTransport();
	const inputs: DeliveryInput[] = [
		{ id: 7, requestId: "discord:55:1", status: "done", answer: 1 },
		{ id: 8, requestId: "discord:55:2", status: "unanswered", reason: "x" },
		{ id: 9, requestId: "discord:55:3", status: "queued" }, // non-terminal: still owed, stays pending
	];
	const forwarder = await Forwarder.open({
		inputsSince: journal(inputs),
		entryText: async () => "old",
		transports: [transport],
		tts,
		cursorFile: join(dir, "c.json"),
	});
	assert.equal(JSON.parse(readFileSync(join(dir, "c.json"), "utf8")).lastDelivered, 8);
	assert.equal(sent.length, 0);
	// A later sweep delivers only what settles after the cutover.
	inputs[2] = { id: 9, requestId: "discord:55:3", status: "done", answer: 3 };
	await forwarder.sweep();
	assert.deepEqual(sent, [{ kind: "voice", chatId: "55", name: "reply.wav" }]);
});

test("open: a corrupt cursor file is an error, not a silent re-delivery of everything", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const cursorFile = join(dir, "c.json");
	writeFileSync(cursorFile, "{not json");
	await assert.rejects(
		Forwarder.open({
			inputsSince: journal([]),
			entryText: async () => "",
			transports: [fakeTransport().transport],
			cursorFile,
		}),
		/unreadable/,
	);
});

test("sweep: a pass re-checks the journal, so a reply that settles mid-pass is not delayed a tick", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const { transport, sent } = fakeTransport();
	const inputs: DeliveryInput[] = [{ id: 1, requestId: "discord:55:9", status: "done", answer: 100 }];
	const forwarder = await Forwarder.open({
		inputsSince: async (since) => inputs.filter((i) => i.id > since),
		entryText: async (id) => {
			// The second answer settles while the first is being delivered — exactly the window a
			// handler-triggered sweep call can land in when it joins an in-flight pass.
			inputs.push({ id: 2, requestId: "discord:55:10", status: "done", answer: 101 });
			return `answer-${id}`;
		},
		transports: [transport],
		tts,
		cursorFile: seed(dir),
	});
	await forwarder.sweep();
	assert.deepEqual(sent.map((s) => s.kind), ["voice", "voice"], "both in the one sweep call");
	assert.equal(JSON.parse(readFileSync(join(dir, "delivery-cursor.json"), "utf8")).lastDelivered, 2);
});

test("sweep: concurrent calls share one pass — a reply is never delivered twice", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const { transport, sent } = fakeTransport();
	let calls = 0;
	const forwarder = await Forwarder.open({
		inputsSince: async (since) => {
			calls++;
			await new Promise((resolve) => setTimeout(resolve, 20));
			const input: DeliveryInput = { id: 1, requestId: "discord:55:9", status: "done", answer: 100 };
			return [input].filter((i) => i.id > since);
		},
		entryText: async (id) => `answer-${id}`,
		transports: [transport],
		cursorFile: seed(dir),
	});
	await Promise.all([forwarder.sweep(), forwarder.sweep(), forwarder.sweep()]);
	assert.equal(calls, 2); // the pass scans once, then re-checks once and finds nothing new
	assert.equal(sent.length, 1);
});

test("sweep: a reply goes only to the channel it was asked on — the others get nothing of it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const discord = fakeTransport();
	const apron = fakeTransport({ name: "apron" });
	// Asked on Discord: back to that chat, and nowhere else.
	await Forwarder.open({
		inputsSince: journal([{ id: 1, requestId: "discord:55:9", status: "done", answer: 100 }]),
		entryText: async () => "the answer",
		transports: [discord.transport, apron.transport],
		cursorFile: seed(dir),
	}).then((f) => f.sweep());
	assert.deepEqual(discord.sent.map((s) => [s.kind, s.chatId, s.text]), [["text", "55", "the answer"]]);
	assert.deepEqual(apron.sent, [], "origin-only: Apron sees nothing of a Discord reply");
	// Asked on Apron: back to that room, and nowhere else.
	await Forwarder.open({
		inputsSince: journal([{ id: 2, requestId: "apron:general:7", status: "done", answer: 101 }]),
		entryText: async (id) => `answer-${id}`,
		transports: [discord.transport, apron.transport],
		cursorFile: seed(dir, 1),
	}).then((f) => f.sweep());
	assert.deepEqual(apron.sent.at(-1), { kind: "text", chatId: "general", text: "answer-101" });
	assert.equal(discord.sent.length, 1, "nothing of an Apron reply reaches Discord");
});

test("sweep: a failing origin stops the sweep for a retry", async () => {
	const errors: string[] = [];
	const saved = console.error;
	console.error = (message: string) => errors.push(String(message));
	try {
		const dir = mkdtempSync(join(tmpdir(), "forward-"));
		const apron = fakeTransport({ name: "apron", failSend: true });
		await Forwarder.open({
			inputsSince: journal([{ id: 2, requestId: "apron:general:7", status: "done", answer: 101 }]),
			entryText: async () => "the answer",
			transports: [fakeTransport().transport, apron.transport],
			cursorFile: seed(dir),
		}).then((f) => f.sweep());
		assert.match(errors[0]!, /submission 2 failed to deliver \(1\/5\), retrying on the next sweep/);
		assert.equal(JSON.parse(readFileSync(join(dir, "delivery-cursor.json"), "utf8")).lastDelivered, 0, "still owed, still retried");
	} finally {
		console.error = saved;
	}
});
