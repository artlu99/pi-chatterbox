import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatIdOf, Forwarder, messageIdOf, type DeliveryInput } from "./forward.js";
import type { PocketTts } from "./tts.js";
import type { Transport, VoiceAudio } from "./transport/types.js";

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

function fakeTransport(options: { failSend?: boolean; name?: string; mirrorChatId?: string } = {}) {
	const sent: Array<{ kind: "text" | "voice"; chatId: string; text?: string; name?: string }> = [];
	const transport: Transport = {
		name: options.name ?? "discord",
		context: "",
		mirrorChatId: options.mirrorChatId,
		voice: true,
		send: async (chatId, text) => {
			if (options.failSend) throw new Error("transport down");
			sent.push({ kind: "text", chatId, text });
		},
		deliver: async (chatId, reply) => {
			if (options.failSend) throw new Error("transport down");
			// A channel's own ladder, in short: its voice when there is audio, else the text.
			if (reply.audio) sent.push({ kind: "voice", chatId, name: reply.audio.name });
			else sent.push({ kind: "text", chatId, text: reply.text });
		},
		stop: async () => {},
		start: async () => {},
	};
	return { transport, sent };
}

const audio: VoiceAudio = { data: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", name: "reply.wav" };

/** A TTS stub whose generation always succeeds — voice-first delivery for the tests that expect a bubble. */
const tts = { speak: async () => audio } as unknown as PocketTts;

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

test("sweep: delivers owed answers voice-first, in order, and persists the cursor", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const cursorFile = seed(dir);
	const { transport, sent } = fakeTransport();
	const inputs: DeliveryInput[] = [
		{ id: 3, requestId: "discord:55:9", status: "done", answerId: 100 },
		{ id: 4, requestId: "discord:55:10", status: "done", answerId: 101 },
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
				{ id: 3, requestId: "discord:55:9", status: "done", answerId: 100 },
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
			{ id: 1, requestId: "discord:55:9", status: "done", answerId: 100 },
			{ id: 2, requestId: "discord:55:10", status: "done", answerId: 101 },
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
			inputsSince: journal([{ id: 5, requestId: "cli:cli:1", status: "done", answerId: 9 }]),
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
		{ id: 3, requestId: "discord:55:9", status: "done", answerId: 100 },
		{ id: 4, requestId: "discord:55:10", status: "placed" },
		{ id: 5, requestId: "discord:55:11", status: "done", answerId: 102 },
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
	inputs[1] = { id: 4, requestId: "discord:55:10", status: "done", answerId: 101 };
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
			{ id: 1, requestId: "discord:55:9", status: "done", answerId: 100 },
			{ id: 2, requestId: "discord:55:10", status: "done", answerId: 101 },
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
		{ id: 7, requestId: "discord:55:1", status: "done", answerId: 1 },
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
	inputs[2] = { id: 9, requestId: "discord:55:3", status: "done", answerId: 3 };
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
	const inputs: DeliveryInput[] = [{ id: 1, requestId: "discord:55:9", status: "done", answerId: 100 }];
	const forwarder = await Forwarder.open({
		inputsSince: async (since) => inputs.filter((i) => i.id > since),
		entryText: async (id) => {
			// The second answer settles while the first is being delivered — exactly the window a
			// handler-triggered sweep call can land in when it joins an in-flight pass.
			inputs.push({ id: 2, requestId: "discord:55:10", status: "done", answerId: 101 });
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
			const input: DeliveryInput = { id: 1, requestId: "discord:55:9", status: "done", answerId: 100 };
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

test("sweep: every channel gets the reply — the origin in its own chat, each mirror in the chat it mirrors to", async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const discord = fakeTransport();
	const apron = fakeTransport({ name: "apron", mirrorChatId: "general" });
	// Asked on Discord: the reply goes back to that chat, and to Apron's mirror room.
	await Forwarder.open({
		inputsSince: journal([{ id: 1, requestId: "discord:55:9", status: "done", answerId: 100 }]),
		entryText: async () => "the answer",
		transports: [discord.transport, apron.transport],
		cursorFile: seed(dir),
	}).then((f) => f.sweep());
	assert.deepEqual(discord.sent.map((s) => [s.kind, s.chatId, s.text]), [["text", "55", "the answer"]]);
	assert.deepEqual(apron.sent.map((s) => [s.kind, s.chatId, s.text]), [["text", "general", "the answer"]]);
	// Asked on Apron: back to that room. This Discord mirrors nowhere (no configured channel), so it gets nothing.
	await Forwarder.open({
		inputsSince: journal([{ id: 2, requestId: "apron:general:7", status: "done", answerId: 101 }]),
		entryText: async (id) => `answer-${id}`,
		transports: [discord.transport, apron.transport],
		cursorFile: seed(dir, 1),
	}).then((f) => f.sweep());
	assert.equal(discord.sent.length, 1, "no channel to mirror to: nothing sent");
	assert.deepEqual(apron.sent.at(-1), { kind: "text", chatId: "general", text: "answer-101" });
});

test("sweep: a failing mirror is logged and let go; a failing origin still stops the sweep for a retry", async () => {
	const errors: string[] = [];
	const saved = console.error;
	console.error = (message: string) => errors.push(String(message));
	try {
		const dir = mkdtempSync(join(tmpdir(), "forward-"));
		// Apron is down: Discord still gets its reply, and the cursor moves on (the mirror is not retried).
		const discord = fakeTransport();
		const apron = fakeTransport({ name: "apron", mirrorChatId: "general", failSend: true });
		await Forwarder.open({
			inputsSince: journal([{ id: 1, requestId: "discord:55:9", status: "done", answerId: 100 }]),
			entryText: async () => "the answer",
			transports: [discord.transport, apron.transport],
			cursorFile: seed(dir),
		}).then((f) => f.sweep());
		assert.deepEqual(discord.sent.map((s) => s.text), ["the answer"]);
		assert.match(errors[0]!, /not mirrored to "apron": transport down/);
		assert.equal(JSON.parse(readFileSync(join(dir, "delivery-cursor.json"), "utf8")).lastDelivered, 1);
		// Discord is down for an Apron-origin reply: a healthy mirror must not mask the origin's failure.
		errors.length = 0;
		await Forwarder.open({
			inputsSince: journal([{ id: 2, requestId: "apron:general:7", status: "done", answerId: 101 }]),
			entryText: async () => "the answer",
			transports: [discord.transport, fakeTransport({ name: "apron", failSend: true }).transport],
			cursorFile: seed(dir, 1),
		}).then((f) => f.sweep());
		assert.match(errors[0]!, /submission 2 failed to deliver \(1\/5\), retrying on the next sweep/);
		assert.equal(JSON.parse(readFileSync(join(dir, "delivery-cursor.json"), "utf8")).lastDelivered, 1, "still owed, still retried");
	} finally {
		console.error = saved;
	}
});

test("sweep: the voice is synthesized once and sent on every channel in parallel, not one after the other", { timeout: 5_000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "forward-"));
	const discord = fakeTransport();
	const apron = fakeTransport({ name: "apron", mirrorChatId: "general" });
	// Each channel reports in and then waits: neither may finish before the other has started, or
	// the test would hang — which is exactly what a serial send would do.
	const bothStarted = Promise.withResolvers<void>();
	let arrivals = 0;
	for (const { transport } of [discord, apron]) {
		const settle = transport.deliver.bind(transport);
		transport.deliver = async (chatId, reply) => {
			if (++arrivals === 2) bothStarted.resolve();
			await bothStarted.promise;
			await settle(chatId, reply);
		};
	}
	let syntheses = 0;
	const counting = { speak: async (text: string) => (syntheses++, tts.speak(text)) } as unknown as PocketTts;
	await Forwarder.open({
		inputsSince: journal([{ id: 1, requestId: "discord:55:9", status: "done", answerId: 100 }]),
		entryText: async () => "the answer",
		transports: [discord.transport, apron.transport],
		tts: counting,
		cursorFile: seed(dir),
	}).then((f) => f.sweep());
	assert.equal(syntheses, 1, "one synthesis for both channels");
	assert.deepEqual(discord.sent, [{ kind: "voice", chatId: "55", name: "reply.wav" }]);
	assert.deepEqual(apron.sent, [{ kind: "voice", chatId: "general", name: "reply.wav" }]);
});
