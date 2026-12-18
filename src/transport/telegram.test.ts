import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InboundMessage } from "./types.js";
import { TELEGRAM_MAX_LENGTH, TelegramTransport, classify, stripBotMention, type TelegramMessage, type TelegramUpdate } from "./telegram.js";

const OWNER = "700000002";
const STRANGER = "700000003";
const BOT = "700000001";
const GROUP = "-1001234567890";
/** A private chat's id is the user's own id. */
const DM = OWNER;

const baseAllow = { botId: BOT, botUsername: "juno-e2e", userIds: new Set([OWNER]), chatIds: new Set<string>() };

function dm(text: string, from = OWNER, extra: Partial<TelegramMessage> = {}): TelegramMessage {
	return { message_id: 50, from: { id: Number(from), username: from === OWNER ? "owner" : undefined, first_name: "Owner" }, chat: { id: Number(from), type: "private" }, text, ...extra };
}

function groupMessage(text: string, extra: Partial<TelegramMessage> = {}): TelegramMessage {
	return { message_id: 51, from: { id: Number(OWNER), first_name: "Owner" }, chat: { id: Number(GROUP), type: "supergroup" }, text, ...extra };
}

/** An `@username` mention entity at `offset` (its length in UTF-16 units, as Telegram counts). */
const mention = (offset: number, username = "juno-e2e") => ({ type: "mention", offset, length: username.length + 1 });

/** What a verdict hands over, or why it refused. */
const handed = <K extends keyof InboundMessage>(verdict: ReturnType<typeof classify>, field: K) => (verdict.ok ? verdict.message[field] : `refused: ${verdict.reason}`);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, fn: () => boolean, ms = 3_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!fn()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(5);
	}
}

// ───────── the decision ─────────

test("classify: a DM from an allowed user is for the agent, as written", () => {
	assert.deepEqual(classify(dm("status?"), baseAllow), {
		ok: true,
		message: { chatId: DM, messageId: "50", userId: OWNER, username: "@owner", text: "status?" },
	});
	assert.equal(classify(dm("status?", STRANGER), baseAllow).ok, false, "a stranger's DM is not");
	assert.equal(classify(dm("status?", OWNER, { from: { id: Number(OWNER), is_bot: true } }), baseAllow).ok, false, "nor another bot's");
});

test("classify: in a group without a chat list, only an @mention or a reply to the bot is for the agent — and the mention is stripped", () => {
	assert.deepEqual(classify(groupMessage("anyone know?"), baseAllow), { ok: false, reason: "not addressed" });
	assert.equal(classify(groupMessage("@juno-e2e status?", { entities: [mention(0)] }), baseAllow).ok, true);
	assert.equal(handed(classify(groupMessage("@juno-e2e status?", { entities: [mention(0)] }), baseAllow), "text"), "status?");
	assert.equal(handed(classify(groupMessage("hey @JUNO-E2E, status?", { entities: [mention(4)] }), baseAllow), "text"), "hey , status?", "whoever else is named stays");
	assert.equal(classify(groupMessage("and now?", { reply_to_message: { from: { id: Number(BOT) } } }), baseAllow).ok, true, "a reply to the bot's own message addresses it");
	assert.deepEqual(classify(groupMessage("@juno-e2e", { entities: [mention(0)] }), baseAllow), { ok: false, reason: "empty" }, "a bare mention is not a request");
});

test("classify: a chat list makes the agent live in those chats — no mention needed, the rest is ignored", () => {
	const allow = { ...baseAllow, chatIds: new Set([GROUP]) };
	assert.equal(classify(groupMessage("status?"), allow).ok, true);
	assert.deepEqual(classify(groupMessage("@juno-e2e status?", { entities: [mention(0)], chat: { id: -100999, type: "supergroup" } }), allow), { ok: false, reason: "chat not allowed" });
	assert.equal(classify(dm("status?"), allow).ok, true, "a DM is always served");
	assert.deepEqual(classify(groupMessage("status?", { from: { id: Number(STRANGER), first_name: "Stranger" } }), allow), { ok: false, reason: "user not allowed" });
});

test("classify: refuses what is not a person's text, and a stranger's is refused by name", () => {
	assert.deepEqual(classify({ update_id: 1 } as TelegramMessage, baseAllow), { ok: false, reason: "not a text message" });
	assert.deepEqual(classify(dm("status?"), baseAllow), { ok: true, message: { chatId: DM, messageId: "50", userId: OWNER, username: "@owner", text: "status?" } });
	assert.deepEqual(classify(groupMessage("@juno-e2e status?", { entities: [mention(0)], from: { id: Number(STRANGER), first_name: "Stranger" } }), baseAllow), {
		ok: false,
		reason: "user not allowed",
	});
});

test("classify: a forum topic's thread rides in the chat id, so the reply lands in the topic", () => {
	assert.equal(handed(classify(groupMessage("status?", { is_topic_message: true, message_thread_id: 77 }), { ...baseAllow, chatIds: new Set([GROUP]) }), "chatId"), `${GROUP}:77`);
	assert.equal(stripBotMention("@juno-e2e status?", [mention(0)], "juno-e2e"), "status?");
	assert.equal(stripBotMention("@other status?", [mention(0)], "juno-e2e"), "@other status?", "another bot's mention is not ours");
	assert.equal(stripBotMention("no entities", undefined, "juno-e2e"), "no entities");
});

// ───────── the transport, against a fake Bot API ─────────

/** A minimal silent 16-bit mono PCM WAV of `seconds` at 24 kHz, as the TTS service would return. */
function wavOf(seconds: number): Uint8Array {
	const data = Math.round(48_000 * seconds);
	const b = Buffer.alloc(44 + data);
	b.write("RIFF", 0);
	b.writeUInt32LE(36 + data, 4);
	b.write("WAVE", 8);
	b.write("fmt ", 12);
	b.writeUInt32LE(16, 16);
	b.writeUInt16LE(1, 20);
	b.writeUInt16LE(1, 22);
	b.writeUInt32LE(24_000, 24);
	b.writeUInt32LE(48_000, 28);
	b.writeUInt16LE(2, 32);
	b.writeUInt16LE(16, 34);
	b.write("data", 36);
	b.writeUInt32LE(data, 40);
	return new Uint8Array(b);
}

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

interface Call {
	method: string;
	/** The full address: the token is in it, and must never be in an error. */
	url: string;
	params: Record<string, unknown>;
	file?: { name: string; type: string; bytes: Buffer };
}

/**
 * Enough of the Bot API for the transport, over an injected `fetch`: the token in the address, JSON
 * or multipart bodies, the 24-hour update store with long polling and `offset` as Telegram defines it
 * (an update is confirmed by the next call with a higher offset; -1 returns only the newest), and the
 * answers a real server gives a bad token (401), a second poller (409) and a rate limit (429).
 */
function fakeTelegram(options: { denyToken?: boolean; conflict?: boolean; rateLimit?: number; privacyMode?: boolean; refuseSend?: string } = {}) {
	const calls: Call[] = [];
	let pending: TelegramUpdate[] = [];
	let next = 1;
	let nextMessage = 500;
	let rateLimited = false;
	const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	const fetcher: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		init?.signal?.throwIfAborted(); // as the real fetch does: a stopped transport's calls reject
		const match = /\/bot([^/]+)\/(\w+)$/.exec(url.pathname);
		if (!match) return reply(404, { ok: false, error_code: 404, description: "Not Found" });
		const method = match[2]!;
		if (options.denyToken) return reply(401, { ok: false, error_code: 401, description: "Unauthorized" });
		let params: Record<string, unknown> = {};
		let file: Call["file"];
		const body = init?.body;
		if (body instanceof FormData) {
			for (const [key, value] of body.entries()) {
				if (value instanceof File) file = { name: value.name, type: value.type, bytes: Buffer.from(await value.arrayBuffer()) };
				else params[key] = value;
			}
		} else if (typeof body === "string") params = JSON.parse(body) as typeof params;
		else for (const [key, value] of url.searchParams) params[key] = value;
		calls.push({ method, url: url.toString(), params, ...(file ? { file } : {}) });
		if (method === "getMe") return reply(200, { ok: true, result: { id: Number(BOT), is_bot: true, username: "juno-e2e", first_name: "Juno", can_read_all_group_messages: !options.privacyMode } });
		if (method === "getUpdates") {
			if (options.conflict) return reply(409, { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" });
			const offset = Number(params.offset ?? 0);
			if (offset === -1) {
				const newest = pending.at(-1);
				pending = newest ? [newest] : [];
				return reply(200, { ok: true, result: newest ? [newest] : [] });
			}
			if (offset > 0) pending = pending.filter((update) => update.update_id >= offset);
			// Long polling: what is held answers at once; nothing held waits for it, about as long as asked.
			const deadline = Date.now() + Math.min(1, Math.max(0, Number(params.timeout ?? 0))) * 1_000;
			while (!pending.length && Date.now() < deadline) await sleep(5);
			init?.signal?.throwIfAborted();
			return reply(200, { ok: true, result: [...pending] });
		}
		if (options.rateLimit !== undefined && method === "sendMessage" && !rateLimited) {
			rateLimited = true;
			return reply(429, { ok: false, error_code: 429, description: "Too Many Requests: retry after 0 seconds", parameters: { retry_after: options.rateLimit } });
		}
		if (options.refuseSend && method === options.refuseSend) return reply(400, { ok: false, error_code: 400, description: "Bad Request: CHAT_WRITE_FORBIDDEN" });
		// What the real server insists on.
		if (params.chat_id === undefined || String(params.chat_id) === "") return reply(400, { ok: false, error_code: 400, description: "Bad Request: chat_id is empty" });
		if (method === "sendMessage" && (typeof params.text !== "string" || !params.text.trim())) return reply(400, { ok: false, error_code: 400, description: "Bad Request: message text is empty" });
		if (method === "sendMessage" && String(params.text).length > TELEGRAM_MAX_LENGTH) return reply(400, { ok: false, error_code: 400, description: "Bad Request: message is too long" });
		if (method === "sendChatAction" && typeof params.action !== "string") return reply(400, { ok: false, error_code: 400, description: "Bad Request: action parameter is required" });
		if (method === "sendVoice" && (!file || file.type !== "audio/ogg")) return reply(400, { ok: false, error_code: 400, description: "Bad Request: voice must be an OGG file encoded with OPUS" });
		const message = { message_id: ++nextMessage, chat: { id: Number(params.chat_id) }, ...(typeof params.text === "string" ? { text: params.text } : {}) };
		if (method === "sendMessage" || method === "sendVoice") return reply(200, { ok: true, result: message });
		if (method === "sendChatAction") return reply(200, { ok: true, result: true });
		return reply(404, { ok: false, error_code: 404, description: `Bad Request: method ${method} not found` });
	};
	const push = (message: TelegramMessage): void => void (pending = [...pending, { update_id: next++, message }]);
	return {
		calls,
		push,
		fetcher,
		of: (method: string) => calls.filter((call) => call.method === method),
		held: () => pending.length,
	};
}

function harness(
	extra: { server?: ReturnType<typeof fakeTelegram>; typingIntervalMs?: number; chatIds?: string[]; turn?: (msg: InboundMessage) => Promise<void> } = {},
) {
	const server = extra.server ?? fakeTelegram();
	const received: InboundMessage[] = [];
	const transport = new TelegramTransport({
		token: "secret-token",
		allowedUserIds: [OWNER],
		chatIds: extra.chatIds,
		fetch: server.fetcher,
		typingIntervalMs: extra.typingIntervalMs ?? 0,
		pollSeconds: 1,
		retryMs: () => 5,
	});
	// As index.ts's handler does: the turn ends when the handler is done.
	const start = () =>
		transport.start(async (msg) => {
			received.push(msg);
			await extra.turn?.(msg);
			transport.endTyping(msg.chatId);
		});
	return { server, received, transport, start };
}

/** Start the bot, run `block`, and stop it after: a failed assertion must not leave the poll running. */
async function running(h: ReturnType<typeof harness>, block: () => Promise<void>): Promise<void> {
	try {
		await h.start();
		await block();
	} finally {
		await h.transport.stop();
	}
}

test("transport: signs in with the token, answers what is still pending — each once — and polls on from there; no call's address leaks", async () => {
	const h = harness();
	h.server.push(dm("sent while the bot was down"));
	h.server.push(dm("and this one too"));
	await running(h, async () => {
		assert.deepEqual(
			h.server.calls.slice(0, 2).map((c) => [c.method, c.params.offset]),
			[
				["getMe", undefined],
				["getUpdates", undefined], // the boot probe carries no offset, so it confirms nothing
			],
		);
		assert.equal(h.server.calls[0]!.url, "https://api.telegram.org/botsecret-token/getMe", "the token is in the address, as Telegram wants it");
		await until("both pending messages", () => h.received.length === 2);
		assert.deepEqual(h.received.map((m) => m.text), ["sent while the bot was down", "and this one too"]);

		h.server.push(dm("hello there"));
		await until("the message", () => h.received.length === 3);
		assert.equal(h.received[2]!.text, "hello there");
		// The next poll confirms everything taken in: its offset is one past the last update.
		await until("the confirming poll", () => Number(h.server.of("getUpdates").at(-1)!.params.offset ?? 0) > 0);
		const poll = h.server.of("getUpdates").at(-1)!;
		assert.equal(Number(poll.params.offset), 4, `offset ${poll.params.offset}`);
		assert.equal(h.server.held(), 0, "nothing stays in Telegram's store once its turn is over");
		assert.deepEqual(JSON.parse(String(poll.params.allowed_updates)), ["message"]);
	});
});

test("transport: an update is confirmed only once its turn is over — nothing is confirmed while the handler runs", async () => {
	let release: () => void = () => {};
	const h = harness({ turn: () => new Promise<void>((resolve) => (release = resolve)) });
	await running(h, async () => {
		h.server.push(dm("slow one"));
		await until("the handler", () => h.received.length === 1);
		await sleep(120); // a start that confirmed early would have polled again with the offset by now
		assert.equal(h.server.of("getUpdates").some((call) => Number(call.params.offset ?? 0) > 0), false, "no poll carries an offset while the turn runs");
		release();
		await until("the confirming poll", () => h.server.of("getUpdates").some((call) => Number(call.params.offset ?? 0) > 0));
		assert.equal(Number(h.server.of("getUpdates").at(-1)!.params.offset), 2, "one past the update taken");
		assert.equal(h.server.held(), 0);
	});
});

test("transport: an allowed DM reaches the handler, and the reply comes back to the same chat as plain text — quoting the message only when it answers one", async () => {
	const h = harness();
	await running(h, async () => {
		h.server.push(dm("status?"));
		await until("the message", () => h.received.length === 1);
		await h.transport.send(h.received[0]!.chatId, "**plain** words");
		await h.transport.deliver(h.received[0]!.chatId, { text: "ack", replyTo: h.received[0]!.messageId });
	});
	assert.deepEqual(
		h.server.of("sendMessage").map((c) => c.params),
		[
			{ chat_id: DM, text: "**plain** words", link_preview_options: { is_disabled: true } },
			{ chat_id: DM, text: "ack", link_preview_options: { is_disabled: true }, reply_parameters: { message_id: 50, allow_sending_without_reply: true } },
		],
	);
	for (const call of h.server.of("sendMessage")) assert.equal("parse_mode" in call.params, false, "no parse mode: the text goes as written");
});

test("transport: a long reply arrives as several messages under Telegram's limit, in order, the first quoting the message", async () => {
	const h = harness();
	const text = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}: ${"lorem ipsum dolor sit amet ".repeat(9)}`).join("\n\n");
	await running(h, () => h.transport.send(DM, text, { replyTo: "50" }));
	const sent = h.server.of("sendMessage");
	assert.ok(sent.length >= 3);
	for (const part of sent) assert.ok(String(part.params.text).length <= TELEGRAM_MAX_LENGTH);
	assert.equal(sent.map((c) => c.params.text).join(" ").replace(/\s+/g, " ").trim(), text.replace(/\s+/g, " ").trim(), "only the whitespace at the cuts is dropped");
	assert.ok(sent[0]!.params.reply_parameters, "the first part quotes");
	assert.ok(sent.slice(1).every((c) => !("reply_parameters" in c.params)), "the others do not");
});

test("transport: a reply with audio is a voice note — OGG/Opus, with its duration, quoting the message — and no text beside it; without ffmpeg it goes out as text", async () => {
	const h = harness();
	const remove = fakeFfmpeg("cat > /dev/null\nprintf OggS-fake-voice");
	try {
		await running(h, () => h.transport.deliver(DM, { text: "spoken words", audio: { data: wavOf(2), mimeType: "audio/wav", name: "reply.wav" }, replyTo: "50" }));
	} finally {
		remove();
	}
	assert.equal(h.server.of("sendMessage").length, 0, "voice-first: no text duplicate");
	assert.deepEqual(
		h.server.of("sendVoice").map((c) => ({ params: c.params, file: c.file && { ...c.file, bytes: c.file.bytes.toString() } })),
		[
			{
				params: { chat_id: DM, duration: "2", reply_parameters: JSON.stringify({ message_id: 50, allow_sending_without_reply: true }) },
				file: { name: "voice-message.ogg", type: "audio/ogg", bytes: "OggS-fake-voice" },
			},
		],
	);
	// Without a working conversion the text stands in, as on Discord.
	const again = harness();
	const errors: string[] = [];
	const saved = console.error;
	console.error = (message: string) => errors.push(String(message));
	const broken = fakeFfmpeg("cat > /dev/null\nexit 3");
	try {
		await running(again, () => again.transport.deliver(DM, { text: "spoken words", audio: { data: wavOf(1), mimeType: "audio/wav", name: "reply.wav" } }));
	} finally {
		broken();
		console.error = saved;
	}
	assert.deepEqual(again.server.of("sendMessage").map((c) => c.params.text), ["spoken words"]);
	assert.match(errors[0]!, /voice message not sent/);
});

test("transport: typing shows from the message's arrival, is sent again while the turn runs, and stops with it", async () => {
	const h = harness({ typingIntervalMs: 5, turn: async () => void (await sleep(60)) });
	await running(h, async () => {
		h.server.push(dm("status?"));
		await until("the message", () => h.received.length === 1);
		await sleep(120); // the 60 ms turn is over by now
		const during = h.server.of("sendChatAction").length;
		assert.ok(during >= 3, `sent again while the turn ran (${during})`);
		await sleep(40);
		assert.equal(h.server.of("sendChatAction").length, during, "nothing is sent once the turn ended");
		assert.ok(h.server.of("sendChatAction").every((c) => c.params.action === "typing" && c.params.chat_id === DM));
	});
});

test("transport: a stranger's message is ignored — no turn, no reply, no typing, a line in the log", async () => {
	const h = harness({ typingIntervalMs: 5, turn: (msg) => h.transport.send(msg.chatId, "ack") });
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		await running(h, async () => {
			h.server.push(dm("let me in", STRANGER));
			await until("the update to be taken", () => h.server.of("getUpdates").some((c) => Number(c.params.offset) === 2));
			assert.equal(h.received.length, 0);
			assert.equal(h.server.of("sendMessage").length, 0);
			assert.equal(h.server.of("sendChatAction").length, 0);
		});
	} finally {
		console.warn = saved;
	}
	assert.match(warnings[0]!, /ignored 700000003 in 700000003: not in TELEGRAM_ALLOWED_USER_IDS/);
});

test("transport: a refused token fails the start in plain words, and so does a second poller — neither names the address", async () => {
	const refused = harness({ server: fakeTelegram({ denyToken: true }) });
	await assert.rejects(refused.start(), (error: Error) => {
		assert.match(error.message, /Telegram rejected TELEGRAM_BOT_TOKEN\. Make a new one with @BotFather/);
		assert.doesNotMatch(error.message, /secret-token/);
		return true;
	});
	const busy = harness({ server: fakeTelegram({ conflict: true }) });
	await assert.rejects(busy.start(), (error: Error) => {
		assert.match(error.message, /Telegram refused getUpdates: another program is already polling this bot/);
		assert.doesNotMatch(error.message, /secret-token/);
		return true;
	});
});

test("transport: a rate limit is waited out and the same request sent again; a refused send rejects", async () => {
	const h = harness({ server: fakeTelegram({ rateLimit: 0 }) });
	await running(h, () => h.transport.send(DM, "once, after the wait"));
	assert.deepEqual(h.server.of("sendMessage").map((c) => c.params.text), ["once, after the wait", "once, after the wait"]);
	const refusing = harness({ server: fakeTelegram({ refuseSend: "sendMessage" }) });
	await running(refusing, () =>
		assert.rejects(refusing.transport.send(DM, "no"), /Telegram refused sendMessage \(Bad Request: CHAT_WRITE_FORBIDDEN\)/),
	);
});

test("transport: a token refused after sign-in ends the input, as a dead token does on Apron", async () => {
	const state = { denyToken: false };
	const h = harness({ server: fakeTelegram(state) });
	let ended = 0;
	try {
		await h.transport.start(async () => {}, () => ended++);
		state.denyToken = true; // the token was reset with @BotFather while the bot ran
		h.server.push(dm("hello"));
		await until("the refused poll to end the input", () => ended === 1);
	} finally {
		await h.transport.stop();
	}
});

test("transport: stop() ends the poll, and nothing is delivered or sent after it", async () => {
	const h = harness();
	await running(h, () => Promise.resolve());
	h.server.push(dm("too late"));
	await sleep(60);
	assert.equal(h.received.length, 0);
	await assert.rejects(h.transport.send(DM, "no"), /stopped/);
});


test("transport: refuses to exist without a token or without an allowlist; fromEnv reads the TELEGRAM_* variables", () => {
	assert.throws(() => new TelegramTransport({ token: " ", allowedUserIds: [OWNER] }), /TELEGRAM_BOT_TOKEN is not set/);
	assert.throws(() => new TelegramTransport({ token: "t", allowedUserIds: [] }), /TELEGRAM_ALLOWED_USER_IDS is empty/);
	const saved = { ...process.env };
	try {
		Object.assign(process.env, { TELEGRAM_BOT_TOKEN: " env-token ", TELEGRAM_ALLOWED_USER_IDS: `${OWNER}, ${STRANGER}`, TELEGRAM_CHAT_IDS: `${GROUP}\t-100888`, TELEGRAM_API_BASE: "http://127.0.0.1:9/" });
		const fromEnv = TelegramTransport.fromEnv();
		assert.equal(fromEnv.name, "telegram");
		assert.equal(fromEnv.voice, true);
		assert.equal(fromEnv.mirrorChatId, GROUP, "the first listed chat is where other channels' replies are posted");
		delete process.env.TELEGRAM_CHAT_IDS;
		assert.equal(TelegramTransport.fromEnv().mirrorChatId, undefined, "nothing to mirror to in DM mode");
	} finally {
		process.env = saved;
	}
});
