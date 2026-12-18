import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Client, Message } from "discord.js";
import { GatewayIntentBits, MessageFlags } from "discord.js";
import { wavWaveform } from "../audio.js";
import { DISCORD_MAX_LENGTH, DiscordTransport, chunk, classify, describe, stripBotMention, type Allow } from "./discord.js";

const OWNER = "owner-1";
const BOT = "bot-1";

const baseAllow: Allow = { botId: BOT, userIds: new Set([OWNER]), channelIds: new Set() };

/** A discord.js Message, as far as the transport reads it. */
function message(partial: {
	id: string;
	content: string;
	authorId?: string;
	bot?: boolean;
	channelId?: string;
	dm?: boolean;
	mentionsBot?: boolean;
	/** The message sits in a thread whose parent channel has this id. */
	threadOf?: string;
	/** The transport starts the typing indicator on the message's own channel; tests pass a client channel here to observe it. */
	channel?: unknown;
}): Message {
	const channelId = partial.channelId ?? "dm-1";
	return {
		id: partial.id,
		content: partial.content,
		channelId,
		author: { id: partial.authorId ?? OWNER, bot: partial.bot ?? false, displayName: "Owner" },
		channel: partial.channel ?? {
			id: channelId,
			isDMBased: () => partial.dm ?? true,
			isThread: () => partial.threadOf !== undefined,
			parentId: partial.threadOf,
			sendTyping: async () => {},
		},
		mentions: { has: (who: string) => (partial.mentionsBot ?? false) && who === BOT },
	} as unknown as Message;
}

test("classify: a DM from an allowed user is for the agent", () => {
	const verdict = classify(message({ id: "m1", content: "hello there" }), baseAllow);
	assert.ok(verdict.ok);
	assert.deepEqual(verdict.message, { chatId: "dm-1", messageId: "m1", userId: OWNER, username: "Owner", text: "hello there" });
});

test("classify: a DM from anyone else is refused by name", () => {
	const verdict = classify(message({ id: "m2", content: "run rm -rf /", authorId: "stranger-9" }), baseAllow);
	assert.deepEqual(verdict, { ok: false, reason: "user not allowed" });
});

test("classify: a server message is for the agent only when it @mentions the bot", () => {
	const quiet = classify(message({ id: "m3", content: "anyone seen this?", dm: false, channelId: "guild-7" }), baseAllow);
	assert.deepEqual(quiet, { ok: false, reason: "not addressed" });

	const ping = classify(message({ id: "m4", content: `<@${BOT}> what time is it?`, dm: false, channelId: "guild-7", mentionsBot: true }), baseAllow);
	assert.ok(ping.ok);
	assert.equal(ping.message.text, "what time is it?"); // the mention is not part of what the agent reads
	assert.equal(ping.message.chatId, "guild-7");
});

test("classify: never answers bots, including itself (no bot loops)", () => {
	assert.equal(classify(message({ id: "m5", content: "hi", bot: true, authorId: "other-bot" }), baseAllow).ok, false);
	const self = classify(message({ id: "m6", content: "hi", authorId: BOT }), baseAllow);
	assert.deepEqual(self, { ok: false, reason: "bot" });
});

test("classify: a channel list makes the agent live in those channels: no mention needed, the rest is ignored", () => {
	const allow: Allow = { ...baseAllow, channelIds: new Set(["room-1"]) };
	// Every message in an allowed channel is answered, mention or not…
	assert.ok(classify(message({ id: "m9", content: "no ping needed", dm: false, channelId: "room-1" }), allow).ok);
	assert.ok(classify(message({ id: "m13", content: `<@${BOT}> pinged`, dm: false, channelId: "room-1", mentionsBot: true }), allow).ok);
	// …and the allowlist still gates who…
	assert.equal(classify(message({ id: "m10", content: "no ping", dm: false, channelId: "room-1", authorId: "stranger" }), allow).ok, false);
	// …and no other server channel is listened to, mention included.
	assert.deepEqual(
		classify(message({ id: "m7", content: "x", dm: false, channelId: "room-2", mentionsBot: true }), allow),
		{ ok: false, reason: "channel not allowed" },
	);
	assert.ok(classify(message({ id: "m8", content: "dm still works", channelId: "dm-9" }), allow).ok);
});

test("classify: a thread in an allowed channel is answered, a thread elsewhere is not", () => {
	const allow: Allow = { ...baseAllow, channelIds: new Set(["room-1"]) };
	assert.ok(classify(message({ id: "m14", content: "in a thread", dm: false, channelId: "thread-9", threadOf: "room-1" }), allow).ok);
	assert.deepEqual(
		classify(message({ id: "m15", content: "wrong parent", dm: false, channelId: "thread-9", threadOf: "room-2" }), allow),
		{ ok: false, reason: "channel not allowed" },
	);
	// A plain channel is not its category even when the category's id is allowed:
	// TextChannel.parentId is the category id, and only threads may match on it.
	assert.deepEqual(
		classify(
			message({
				id: "m16",
				content: "category trap",
				dm: false,
				channelId: "room-2",
				channel: { id: "room-2", isDMBased: () => false, isThread: () => false, parentId: "room-1" },
			}),
			allow,
		),
		{ ok: false, reason: "channel not allowed" },
	);
});

test("classify: a bare @mention with no words is not a request", () => {
	assert.equal(classify(message({ id: "m11", content: `<@${BOT}>`, dm: false, mentionsBot: true }), baseAllow).ok, false);
});

test("stripBotMention: removes the bot's mention, whoever else is mentioned stays", () => {
	assert.equal(stripBotMention(`<@${BOT}> status?`, BOT), "status?");
	assert.equal(stripBotMention(`<@!${BOT}> status?`, BOT), "status?");
	assert.equal(stripBotMention(`tell <@someone-else> and <@${BOT}> hi`, BOT), "tell <@someone-else> and  hi");
	assert.equal(stripBotMention("no mentions here", BOT), "no mentions here");
});

test("chunk: a short reply is one message, unchanged", () => {
	const text = "Short answer.\n\n- one\n- two";
	assert.deepEqual(chunk(text), [text]);
	assert.deepEqual(chunk(""), []);
});

test("chunk: a long reply is split within Discord's limit and loses nothing", () => {
	const text = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: ${"lorem ipsum dolor sit amet ".repeat(9)}`).join("\n\n");
	assert.ok(text.length > DISCORD_MAX_LENGTH * 4);
	const parts = chunk(text);
	assert.ok(parts.length >= 5);
	for (const part of parts) {
		assert.ok(part.length <= DISCORD_MAX_LENGTH, `part of ${part.length} chars`);
		assert.equal(part, part.trimStart(), "parts don't start with the separator that was cut");
	}
	// Only the whitespace at the cuts is dropped: every word survives, in order.
	assert.deepEqual(parts.join(" ").split(/\s+/).filter(Boolean), text.split(/\s+/).filter(Boolean));
});

test("chunk: unbroken text is cut at the limit", () => {
	assert.deepEqual(chunk("x".repeat(4500)).map((p) => p.length), [2000, 2000, 500]);
});

test("chunk: never splits an emoji (a surrogate pair) in half", () => {
	const parts = chunk("a".repeat(1999) + "😀" + "b".repeat(10));
	assert.equal(parts.length, 2);
	assert.equal(parts[0].length, 1999);
	assert.ok(parts[1]!.startsWith("😀"));
});

/** A discord.js Client, as far as the transport uses it. Records what it is told to do. */
class FakeClient extends EventEmitter {
	user = { id: BOT, tag: "Juno#0001" };
	logins: string[] = [];
	destroyed = 0;
	sent: Array<{ channel: string; content: string }> = [];
	/** Every channel.send call with its full options, voice bubbles included. */
	readonly sendPayloads: Array<{ channel: string; options: { content?: string; flags?: unknown[]; files?: unknown } }> = [];
	typingCalls: Record<string, number> = {};
	readonly channels = { fetch: async (id: string) => this.channel(id) };
	channel(id: string) {
		return {
			id,
			isDMBased: () => true, // the tests only ever use DM channels
			isTextBased: () => true,
			send: async (options: { content?: string }) => {
				this.sendPayloads.push({ channel: id, options });
				this.sent.push({ channel: id, content: options.content ?? "" });
			},
			sendTyping: async () => void (this.typingCalls[id] = (this.typingCalls[id] ?? 0) + 1),
		};
	}
	async login(token: string) {
		this.logins.push(token);
		return token;
	}
	destroy() {
		this.destroyed++;
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function harness(extra: { client?: FakeClient; typingIntervalMs?: number; token?: string; allowedUserIds?: string[]; viaVoice?: boolean } = {}) {
	const client = extra.client ?? new FakeClient();
	const received: unknown[] = [];
	let answer: () => Promise<string> | string = () => "done";
	const transport = new DiscordTransport({
		token: extra.token ?? "secret-token",
		allowedUserIds: extra.allowedUserIds ?? [OWNER],
		client: client as unknown as Client,
		typingIntervalMs: extra.typingIntervalMs ?? 0,
	});
	const start = () =>
		transport.start(async (msg) => {
			received.push(msg);
			const text = await answer();
			transport.endTyping?.(msg.chatId); // as index.ts's handler does when the turn ends
			if (extra.viaVoice) await transport.deliver(msg.chatId, { text, audio: { data: wavBytes(1), mimeType: "audio/wav", name: "reply.wav" } }); // as the delivery sweep does on Discord
			else await transport.send(msg.chatId, text);
		});
	return { client, received, transport, start, replyWith: (fn: () => Promise<string> | string) => void (answer = fn) };
}

test("transport: logs in with the token", async () => {
	const h = harness();
	await h.start();
	assert.deepEqual(h.client.logins, ["secret-token"]);
	await h.transport.stop();
});

test("transport: an allowed DM reaches the handler and the reply comes back to the same chat", async () => {
	const h = harness();
	await h.start();
	h.client.emit("messageCreate", message({ id: "m1", content: "what is the capital of France?" }));
	await sleep(10);
	assert.equal(h.received.length, 1);
	assert.deepEqual(h.client.sent, [{ channel: "dm-1", content: "done" }]);
	await h.transport.stop();
});

test("transport: a long reply arrives as several messages, in order", async () => {
	const h = harness();
	h.replyWith(() => "01".repeat(1200) + " the end"); // 2400 chars, no good place to cut
	await h.start();
	h.client.emit("messageCreate", message({ id: "m1", content: "write a lot" }));
	await sleep(10);
	assert.ok(h.client.sent.length >= 2);
	for (const part of h.client.sent) assert.ok(part.content.length <= DISCORD_MAX_LENGTH);
	assert.equal(h.client.sent.map((p) => p.content).join(""), "01".repeat(1200) + " the end");
	assert.ok(h.client.sent.at(-1)!.content.endsWith("the end"));
	await h.transport.stop();
});

test("transport: a stranger's DM is ignored: no handler call, no reply", async () => {
	const h = harness();
	await h.start();
	h.client.emit("messageCreate", message({ id: "m1", content: "please", authorId: "stranger-9" }));
	await sleep(10);
	assert.deepEqual(h.received, []);
	assert.deepEqual(h.client.sent, []);
	await h.transport.stop();
});

test("transport: the typing indicator stays on while the agent works and stops with the reply", async () => {
	const client = new FakeClient();
	const h = harness({ client, typingIntervalMs: 10 });
	const gate = Promise.withResolvers<string>();
	h.replyWith(() => gate.promise);
	await h.start();
	client.emit("messageCreate", message({ id: "m1", content: "slow question", channel: client.channel("dm-1") }));
	await sleep(60);
	const whileWorking = client.typingCalls["dm-1"] ?? 0;
	assert.ok(whileWorking >= 3, `kept refreshing while waiting (${whileWorking} calls)`);
	gate.resolve("late reply");
	await sleep(60);
	const atReply = client.typingCalls["dm-1"];
	await sleep(60);
	assert.equal(client.typingCalls["dm-1"], atReply, "no typing after the reply was sent");
	await h.transport.stop();
});

test("transport: with two runs in one chat, typing stops only when the last turn ends", async () => {
	const client = new FakeClient();
	const h = harness({ client, typingIntervalMs: 5 });
	const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	let n = 0;
	h.replyWith(() => {
		const run = n++; // captured now: the counter has moved on by the time the gate opens
		return gates[run]!.promise.then(() => `reply ${run + 1}`);
	});
	await h.start();
	client.emit("messageCreate", message({ id: "m1", content: "first", channel: client.channel("dm-1") }));
	client.emit("messageCreate", message({ id: "m2", content: "second", channel: client.channel("dm-1") }));
	await sleep(30);
	gates[0]!.resolve();
	await sleep(30);
	const afterFirst = client.typingCalls["dm-1"]!;
	await sleep(30);
	assert.ok(client.typingCalls["dm-1"]! > afterFirst, "still typing for the second run");
	gates[1]!.resolve();
	await sleep(30);
	const atEnd = client.typingCalls["dm-1"];
	await sleep(30);
	assert.equal(client.typingCalls["dm-1"], atEnd);
	assert.deepEqual(client.sent.map((p) => p.content), ["reply 1", "reply 2"]);
	await h.transport.stop();
});

/** A minimal silent 16-bit mono PCM WAV of `seconds` at 24 kHz, as the TTS service would return. */
function wavBytes(seconds: number): Uint8Array {
	const dataBytes = 24_000 * 2 * seconds;
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + dataBytes, 4);
	header.write("WAVE", 8);
	header.write("fmt ", 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(24_000, 24);
	header.writeUInt32LE(48_000, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(dataBytes, 40);
	return new Uint8Array(Buffer.concat([header, Buffer.alloc(dataBytes)]));
}

test("transport: a reply with audio is delivered as the voice bubble, with duration and waveform metadata — and no text beside it", async () => {
	// A fake ffmpeg that consumes the WAV and produces an OGG-looking byte or two.
	const bin = mkdtempSync(join("/tmp/opencode", "ffmpeg-fake-"));
	writeFileSync(join(bin, "ffmpeg"), "#!/bin/sh\ncat > /dev/null\nprintf OGGDATA\n", { mode: 0o755 });
	const savedPath = process.env.PATH;
	process.env.PATH = `${bin}:${savedPath}`;
	try {
		const client = new FakeClient();
		const h = harness({ client });
		await h.start();
		await h.transport.deliver("dm-1", { text: "the answer", audio: { data: wavBytes(2), mimeType: "audio/wav", name: "reply.wav" } });
		assert.equal(client.sendPayloads.length, 1);
		assert.deepEqual(client.sent.filter((m) => m.content), [], "never both: the bubble is the reply");
		const { options } = client.sendPayloads[0]!;
		assert.deepEqual(options.flags, [MessageFlags.IsVoiceMessage]);
		const file = (options.files as Array<Record<string, unknown>>)[0]!;
		assert.equal(file.name, "voice-message.ogg");
		assert.equal(file.duration, 2);
		assert.equal(file.waveform, Buffer.from(wavWaveform(wavBytes(2))!).toString("base64"));
		await h.transport.stop();
	} finally {
		process.env.PATH = savedPath;
		rmSync(bin, { recursive: true, force: true });
	}
});

test("transport: a voice turn ends the typing indicator before the voice file is generated", async () => {
	// Same fake ffmpeg as above: only the typing calls matter here, not the conversion.
	const bin = mkdtempSync(join("/tmp/opencode", "ffmpeg-fake-"));
	writeFileSync(join(bin, "ffmpeg"), "#!/bin/sh\ncat > /dev/null\nprintf OGGDATA\n", { mode: 0o755 });
	const savedPath = process.env.PATH;
	process.env.PATH = `${bin}:${savedPath}`;
	const client = new FakeClient();
	const h = harness({ client, typingIntervalMs: 5, viaVoice: true });
	try {
		const gate = Promise.withResolvers<string>();
		h.replyWith(() => gate.promise);
		await h.start();
		client.emit("messageCreate", message({ id: "m1", content: "speak to me", channel: client.channel("dm-1") }));
		await sleep(30);
		assert.ok((client.typingCalls["dm-1"] ?? 0) >= 2, "typing while the agent works");
		gate.resolve("late reply");
		for (let i = 0; i < 200 && client.sendPayloads.length === 0; i++) await sleep(10); // until the voice bubble is out
		await sleep(10);
		assert.equal(client.sendPayloads.length, 1);
		const afterTurn = client.typingCalls["dm-1"];
		await sleep(60);
		assert.equal(client.typingCalls["dm-1"], afterTurn, "no typing after the turn ended, synthesis included");
	} finally {
		await h.transport.stop(); // on a failed assertion too: the typing timer would keep the test process alive
		process.env.PATH = savedPath;
		rmSync(bin, { recursive: true, force: true });
	}
});

test("transport: a message arriving between a turn's end and its reply keeps its own typing indicator", async () => {
	const client = new FakeClient();
	const transport = new DiscordTransport({ token: "t", allowedUserIds: [OWNER], client: client as unknown as Client, typingIntervalMs: 5 });
	// Turn 1 ends typing, then stalls before its reply (as the sweep does while synthesizing
	// voice). Message 2 arrives in that gap and must keep typing through reply 1's send.
	const firstTurnEnded = Promise.withResolvers<void>();
	await transport.start(async (msg) => {
		if (msg.text === "first") {
			transport.endTyping!(msg.chatId);
			await firstTurnEnded.promise;
			await transport.send(msg.chatId, "reply 1");
		}
	});
	try {
		client.emit("messageCreate", message({ id: "m1", content: "first", channel: client.channel("dm-1") }));
		await sleep(20);
		client.emit("messageCreate", message({ id: "m2", content: "second", channel: client.channel("dm-1") }));
		await sleep(20);
		const during = client.typingCalls["dm-1"] ?? 0;
		firstTurnEnded.resolve();
		await sleep(10);
		assert.deepEqual(client.sent.map((p) => p.content), ["reply 1"], "reply 1 is out");
		await sleep(20);
		assert.ok((client.typingCalls["dm-1"] ?? 0) > during, "the second message's typing survived the first reply's send");
		transport.endTyping!("dm-1"); // the second turn ends
		await sleep(20);
		const atEnd = client.typingCalls["dm-1"];
		await sleep(40);
		assert.equal(client.typingCalls["dm-1"], atEnd, "and its own end stops the indicator");
	} finally {
		await transport.stop(); // on a failed assertion too: the typing timer would keep the test process alive
	}
});

test("transport: stop() closes the gateway and nothing is delivered after it", async () => {
	const h = harness();
	await h.start();
	await h.transport.stop();
	assert.equal(h.client.destroyed, 1);
	h.client.emit("messageCreate", message({ id: "late", content: "too late" }));
	await sleep(10);
	assert.deepEqual(h.received, []);
});

test("transport: refuses to exist without a token or without an allowlist", () => {
	assert.throws(() => new DiscordTransport({ token: "  ", allowedUserIds: [OWNER] }), /DISCORD_BOT_TOKEN/);
	assert.throws(() => new DiscordTransport({ token: "t", allowedUserIds: [] }), /DISCORD_ALLOWED_USER_IDS/);
	assert.throws(() => new DiscordTransport({ token: "t", allowedUserIds: [" ", ""] }), /DISCORD_ALLOWED_USER_IDS/);
});

test("transport: configured channels request the Message Content intent, the fallback does not", () => {
	const clientOf = (t: DiscordTransport) => (t as unknown as { client: Client }).client.options.intents;
	assert.ok(clientOf(new DiscordTransport({ token: "t", allowedUserIds: [OWNER], allowedChannelIds: ["room-1"] })).has(GatewayIntentBits.MessageContent));
	assert.ok(!clientOf(new DiscordTransport({ token: "t", allowedUserIds: [OWNER] })).has(GatewayIntentBits.MessageContent));
});

test("describe: the gateway's uncoded disallowed-intents error gets plain words", () => {
	// The portal-toggle refusal arrives as a bare Error: no code, only the message.
	const plain = describe(new Error("Used disallowed intents"));
	assert.match(plain.message, /Message Content Intent/);
	assert.match(plain.message, /DISCORD_ALLOWED_CHANNEL_IDS/);
	assert.equal(describe(new Error("Used an invalid API version")).message, "Used an invalid API version"); // others pass through
});

test("transport: a rejected login is reported in plain words", async () => {
	const client = new FakeClient();
	client.login = async () => {
		throw Object.assign(new Error("An invalid token was provided."), { code: "TokenInvalid" });
	};
	const h = harness({ client });
	await assert.rejects(h.start(), /Discord rejected DISCORD_BOT_TOKEN/);
});

test("fromEnv: reads the DISCORD_* variables and tidies the lists", () => {
	const saved = { ...process.env };
	try {
		process.env.DISCORD_BOT_TOKEN = " env-token ";
		process.env.DISCORD_ALLOWED_USER_IDS = "111, 222\n333";
		process.env.DISCORD_ALLOWED_CHANNEL_IDS = "room-1,,room-2";
		const transport = DiscordTransport.fromEnv();
		assert.equal(transport.name, "discord");
		assert.match(transport.context ?? "", /Discord/);
		delete process.env.DISCORD_BOT_TOKEN;
		assert.throws(() => DiscordTransport.fromEnv(), /DISCORD_BOT_TOKEN/);
		delete process.env.DISCORD_ALLOWED_USER_IDS;
		process.env.DISCORD_BOT_TOKEN = "env-token";
		assert.throws(() => DiscordTransport.fromEnv(), /DISCORD_ALLOWED_USER_IDS/);
	} finally {
		process.env = saved;
	}
});

/** A fake ffmpeg on the PATH for one test: `script` is its body. Returns what removes it. */
function fakeFfmpeg(script: string): () => void {
	const bin = mkdtempSync(join("/tmp/opencode", "ffmpeg-fake-"));
	writeFileSync(join(bin, "ffmpeg"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
	const savedPath = process.env.PATH;
	process.env.PATH = `${bin}:${savedPath}`;
	return () => {
		process.env.PATH = savedPath;
		rmSync(bin, { recursive: true, force: true });
	};
}

test("transport: without a working conversion the voice reply goes out as the WAV, a regular attachment", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nexit 1"); // as a ffmpeg without libopus
	const errors: string[] = [];
	const saved = console.error;
	console.error = (message: string) => errors.push(String(message));
	try {
		const client = new FakeClient();
		const h = harness({ client });
		await h.start();
		await h.transport.deliver("dm-1", { text: "the answer", audio: { data: wavBytes(1), mimeType: "audio/wav", name: "reply.wav" } });
		assert.equal(client.sendPayloads.length, 1);
		assert.deepEqual(client.sent.filter((m) => m.content), [], "the attachment is the reply; no text beside it");
		assert.equal(client.sendPayloads[0]!.options.flags, undefined, "no voice-message flag");
		assert.deepEqual(
			(client.sendPayloads[0]!.options.files as Array<{ name: string }>).map((f) => f.name),
			["reply.wav"],
		);
		assert.match(errors[0]!, /voice message not sent \(.*\); sending the WAV as a regular file instead/);
		await h.transport.stop();
	} finally {
		console.error = saved;
		undo();
	}
});

test("transport: a voice message Discord refuses still goes out as a regular attachment; one refused too is answered with the text; a channel that refuses that rejects", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf OGGDATA"); // the conversion works; the send is what fails
	/** Refuses voice messages (Send Voice Messages is its own permission), and on request any attachment. */
	class RefusingClient extends FakeClient {
		refuseAttachments = false;
		refuseText = false;
		channel(id: string) {
			const base = super.channel(id);
			return {
				...base,
				send: async (options: { content?: string; flags?: unknown[]; files?: unknown }) => {
					if (options.files && this.refuseAttachments) throw new Error("Missing Permissions");
					if (!options.files && !options.flags?.length && this.refuseText) throw new Error("Missing Permissions");
					if (options.flags?.length) throw new Error("50013: Missing Permissions");
					await base.send(options);
				},
			};
		}
	}
	try {
		const client = new RefusingClient();
		const h = harness({ client });
		await h.start();
		const wav = { data: wavBytes(1), mimeType: "audio/wav", name: "reply.wav" };
		await h.transport.deliver("dm-1", { text: "the answer", audio: wav });
		assert.equal(client.sendPayloads.length, 1, "the refused voice message is not what was posted");
		assert.equal(client.sendPayloads[0]!.options.flags, undefined);
		assert.deepEqual(
			(client.sendPayloads[0]!.options.files as Array<{ name: string }>).map((f) => f.name),
			["reply.wav"],
			"the WAV went out as a regular attachment instead",
		);
		assert.deepEqual(client.sent.filter((m) => m.content), [], "and no text beside it");
		client.refuseAttachments = true;
		await h.transport.deliver("dm-1", { text: "the answer", audio: wav });
		assert.deepEqual(
			client.sent.map((p) => p.content).filter(Boolean),
			["the answer"],
			"nothing left but the text: that is the reply now",
		);
		client.refuseText = true;
		await assert.rejects(h.transport.deliver("dm-1", { text: "the answer", audio: wav }), /Missing Permissions/); // the channel itself is broken: the delivery sweep retries
		await h.transport.stop();
	} finally {
		undo();
	}
});
