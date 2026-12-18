import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Socket } from "./socket.js";
import { SLACK_MAX_LENGTH, SlackTransport, classify, type SlackEvent } from "./slack.js";
import type { InboundMessage } from "./types.js";

const OWNER = "U000000002";
const STRANGER = "U000000003";
const BOT = "U000000001";
const DM = "D000000010";
const CHANNEL = "C000000020";

const baseAllow = { me: BOT, userIds: new Set([OWNER]), channelIds: new Set<string>() };

function dm(text: string, from = OWNER): SlackEvent {
	return { type: "message", channel_type: "im", user: from, channel: DM, text, ts: "1700000000.000100" };
}

function channelMessage(text: string, extra: Partial<SlackEvent> = {}): SlackEvent {
	return { type: "message", channel_type: "channel", user: OWNER, channel: CHANNEL, text, ts: "1700000000.000200", ...extra };
}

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
	assert.deepEqual(classify(dm("status?"), baseAllow), { ok: true, message: { chatId: DM, messageId: "1700000000.000100", userId: OWNER, text: "status?" } });
	assert.deepEqual(classify(dm("let me in", STRANGER), baseAllow), { ok: false, reason: "user not allowed" });
	assert.deepEqual(classify({ ...dm("my own post"), user: BOT }, baseAllow), { ok: false, reason: "own message" }, "what the bot itself posted comes back as an event");
});

test("classify: in a channel without a channel list, only an @mention is for the agent — and the mention is stripped", () => {
	assert.deepEqual(classify(channelMessage("anyone know?"), baseAllow), { ok: false, reason: "not addressed" });
	assert.equal(handed(classify(channelMessage(`<@${BOT}> status?`), baseAllow), "text"), "status?");
	assert.equal(handed(classify(channelMessage(`<@${BOT}> status?`, { type: "app_mention" }), baseAllow), "text"), "status?");
	assert.equal(classify(channelMessage(`<@${BOT}>`, { type: "app_mention" }), baseAllow).ok, false, "a bare mention is not a request");
});

test("classify: a channel list makes the agent live in those channels — no mention needed, the rest is ignored", () => {
	const allow = { ...baseAllow, channelIds: new Set([CHANNEL]) };
	assert.equal(classify(channelMessage("status?"), allow).ok, true);
	assert.deepEqual(classify(channelMessage("status?", { channel: "C000000099" }), allow), { ok: false, reason: "channel not allowed" });
	assert.deepEqual(classify(channelMessage("status?", { user: STRANGER }), allow), { ok: false, reason: "user not allowed" });
	assert.equal(classify(dm("status?"), allow).ok, true, "a DM is always served");
});

test("classify: nothing an app posts, no edit, no join and no other event is a message — a thread broadcast is", () => {
	assert.deepEqual(classify({ type: "url_verification" }, baseAllow), { ok: false, reason: "not a message" });
	assert.deepEqual(classify(channelMessage("an app said this", { bot_id: "B000000009" }), baseAllow), { ok: false, reason: "not a new message" });
	assert.deepEqual(classify(channelMessage("edited", { subtype: "message_changed" }), baseAllow), { ok: false, reason: "not a new message" });
	assert.deepEqual(classify(channelMessage("joined", { subtype: "channel_join" }), { ...baseAllow, channelIds: new Set([CHANNEL]) }), { ok: false, reason: "not a new message" });
	assert.equal(classify(channelMessage("also in the channel", { subtype: "thread_broadcast", thread_ts: "1700000000.000001" }), { ...baseAllow, channelIds: new Set([CHANNEL]) }).ok, true);
	assert.deepEqual(classify({ type: "message", user: OWNER, channel: CHANNEL, text: "no ts" }, baseAllow), { ok: false, reason: "incomplete" });
});

test("classify: a thread's own ts rides in the chat id, so the reply lands in the thread — a thread's first message stays in the channel", () => {
	assert.equal(handed(classify(channelMessage("in a thread", { thread_ts: "1700000000.000001" }), { ...baseAllow, channelIds: new Set([CHANNEL]) }), "chatId"), `${CHANNEL}:1700000000.000001`);
	assert.equal(handed(classify(channelMessage("starts a thread", { thread_ts: "1700000000.000200" }), { ...baseAllow, channelIds: new Set([CHANNEL]) }), "chatId"), CHANNEL);
	assert.equal(handed(classify(channelMessage("top-level"), { ...baseAllow, channelIds: new Set([CHANNEL]) }), "chatId"), CHANNEL);
});

// ───────── the transport, against a fake Slack ─────────

/** The transport's end of the Socket Mode connection: what it sends is recorded; the test pushes frames in. */
class FakeSocket implements Socket {
	readonly sent: Array<Record<string, unknown>> = [];
	closed = false;
	private readonly listeners = new Map<string, Array<(data: string) => void>>();
	send(data: string) {
		this.sent.push(JSON.parse(data) as (typeof this.sent)[number]);
	}
	close() {
		this.closed = true;
		this.emit("close", "");
	}
	on(event: string, listener: (data: string) => void) {
		this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
	}
	emit(event: string, data: string) {
		for (const listener of this.listeners.get(event) ?? []) listener(data);
	}
	receive(frame: unknown) {
		this.emit("message", JSON.stringify(frame));
	}
}

interface Call {
	method: string;
	token: string;
	contentType: string | null;
	params: Record<string, unknown>;
}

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

/**
 * Enough of Slack for the transport: the Web API over an injected `fetch` — a bot token for everything
 * but `apps.connections.open`, which takes the app-level token; most refusals as an HTTP 200 with
 * `ok: false`, a rate limit as a 429 with `Retry-After`; the file host, taking the bytes without a
 * token — and Socket Mode over injected sockets, each greeted with `hello`, carrying Events API frames
 * in envelopes that the transport acknowledges.
 */
function fakeSlack(
	options: { denyBot?: boolean; denyApp?: boolean; missingScope?: boolean; refuseBlocks?: boolean; rateLimit?: number; refuseUpload?: boolean; noHello?: boolean; flakyBlocks?: boolean } = {},
) {
	const sockets: FakeSocket[] = [];
	const calls: Call[] = [];
	const posted: Array<Record<string, unknown>> = [];
	const uploads: Array<{ url: string; type: string | null; bytes: Buffer }> = [];
	let files = 0;
	let stamps = 0;
	let envelopes = 0;
	let rateLimited = false;
	let droppedBlocks = 0;
	const reply = (status: number, data: unknown, headers: Record<string, string> = {}) =>
		new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
	const fetcher: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const headers = new Headers(init?.headers);
		// The file host: the upload address is signed for the one file and needs no token.
		if (url.hostname === "files.slack.com") {
			uploads.push({ url: url.toString(), type: headers.get("content-type"), bytes: Buffer.from(init?.body as Uint8Array) });
			return options.refuseUpload ? new Response("no", { status: 403 }) : new Response("OK", { status: 200 });
		}
		const method = url.pathname.replace(/^.*\/api\//, "");
		const token = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
		let params: Record<string, unknown> = {};
		const body = init?.body;
		if (body instanceof URLSearchParams) params = Object.fromEntries(body);
		else if (typeof body === "string") params = JSON.parse(body) as typeof params;
		calls.push({ method, token, contentType: headers.get("content-type"), params });
		if (method === "auth.test") {
			if (options.denyBot || !token.startsWith("xoxb-")) return reply(200, { ok: false, error: "invalid_auth" });
			return reply(200, { ok: true, url: "https://e2e.slack.com/", team: "E2E", user: "juno-e2e", user_id: BOT });
		}
		if (method === "apps.connections.open") {
			if (options.denyApp || !token.startsWith("xapp-")) return reply(200, { ok: false, error: "invalid_auth" });
			if (options.missingScope) return reply(200, { ok: false, error: "missing_scope", needed: "connections:write" });
			return reply(200, { ok: true, url: "wss://slack.fake/socket-mode/abc", team_id: "T000000001" });
		}
		if (options.rateLimit !== undefined && method === "chat.postMessage" && !rateLimited) {
			rateLimited = true;
			return reply(429, { ok: false, error: "ratelimited" }, { "retry-after": String(options.rateLimit) });
		}
		// What the real API insists on.
		if (method === "chat.postMessage") {
			if (params.channel === undefined || params.channel === "") return reply(200, { ok: false, error: "channel_not_found" });
			if (options.flakyBlocks && params.blocks !== undefined && droppedBlocks++ === 0) throw new Error("connection lost"); // the network ate it
			if (options.refuseBlocks && params.blocks !== undefined) return reply(200, { ok: false, error: "invalid_blocks" });
			posted.push(params);
			const stamp = `1700000000.${String(++stamps).padStart(6, "0")}`;
			return reply(200, { ok: true, channel: params.channel, ts: stamp, message: { ts: stamp, text: params.text ?? "" } });
		}
		if (method === "files.getUploadURLExternal") {
			if (typeof params.filename !== "string" || !/^\d+$/.test(String(params.length))) return reply(200, { ok: false, error: "invalid_arguments" });
			const id = `F${String(++files).padStart(6, "0")}`;
			return reply(200, { ok: true, upload_url: `https://files.slack.com/upload/${id}`, file_id: id });
		}
		if (method === "files.completeUploadExternal") {
			const list = JSON.parse(String(params.files)) as Array<{ id: string }>;
			if (!list.length) return reply(200, { ok: false, error: "invalid_arguments" });
			return reply(200, { ok: true, files: list.map((file) => ({ id: file.id })) });
		}
		return reply(404, { ok: false, error: "unknown_method" });
	};
	const socket = (): FakeSocket => {
		const s = new FakeSocket();
		sockets.push(s);
		if (!options.noHello) setTimeout(() => s.receive({ type: "hello", connection_info: { app_id: "A1", team_id: "T1", user_id: BOT } }), 0); // the greeting arrives after the transport listens
		return s;
	};
	/** An Events API frame on the newest socket, as Slack sends one. Returns its envelope id. */
	const event = (event: SlackEvent): string => {
		const envelope = `ev-${++envelopes}`;
		sockets.at(-1)!.receive({ type: "events_api", envelope_id: envelope, payload: { type: "event_callback", event } });
		return envelope;
	};
	const disconnect = (reason: string): void => void sockets.at(-1)!.receive({ type: "disconnect", reason });
	const acked = (): string[] => sockets.flatMap((s) => s.sent.filter((f) => f.envelope_id !== undefined).map((f) => f.envelope_id as string));
	return { sockets, calls, posted, uploads, fetcher, socket, event, disconnect, acked, of: (method: string) => calls.filter((c) => c.method === method) };
}

function harness(
	extra: { server?: ReturnType<typeof fakeSlack>; channelIds?: string[]; helloMs?: number; turn?: (msg: InboundMessage) => Promise<void> } = {},
) {
	const server = extra.server ?? fakeSlack();
	const received: InboundMessage[] = [];
	const transport = new SlackTransport({
		botToken: "xoxb-secret-bot",
		appToken: "xapp-secret-app",
		allowedUserIds: [OWNER],
		channelIds: extra.channelIds,
		apiBase: "https://slack.com/api",
		socket: server.socket,
		fetch: server.fetcher,
		helloMs: extra.helloMs ?? 500,
		retryMs: () => 5,
	});
	const start = () =>
		transport.start(async (msg) => {
			received.push(msg);
			await extra.turn?.(msg);
		});
	return { server, received, transport, start };
}

/** Start the bot, run `block`, and stop it after: a failed assertion must not leave a reconnect running. */
async function running(h: ReturnType<typeof harness>, block: () => Promise<void>): Promise<void> {
	try {
		await h.start();
		await block();
	} finally {
		await h.transport.stop();
	}
}

test("transport: checks the bot token, opens the socket over the app token and waits for Slack's hello", async () => {
	const h = harness();
	await running(h, async () => {
		assert.deepEqual(
			h.server.calls.map((c) => [c.method, c.token]),
			[
				["auth.test", "xoxb-secret-bot"],
				["apps.connections.open", "xapp-secret-app"],
			],
		);
		assert.equal(h.server.sockets.length, 1);
	});
	const silent = harness({ server: fakeSlack({ noHello: true }), helloMs: 50 });
	await assert.rejects(silent.start(), /Slack's socket sent no hello in time/);
	await silent.transport.stop();
	assert.equal(silent.server.sockets[0]!.closed, true, "the ungreeted socket is closed");
});

test("transport: an allowed DM reaches the handler, the reply posts to the same channel as a markdown block with the text beside it, and the event is acknowledged", async () => {
	const h = harness();
	let envelope = "";
	await running(h, async () => {
		envelope = h.server.event(dm("status?"));
		await until("the message", () => h.received.length === 1);
		await h.transport.send(h.received[0]!.chatId, "**bold** words");
		assert.deepEqual(h.server.acked(), [envelope]);
	});
	assert.deepEqual(h.server.posted, [{ channel: DM, text: "**bold** words", unfurl_links: false, blocks: [{ type: "markdown", text: "**bold** words" }] }]);
	const post = h.server.of("chat.postMessage")[0]!;
	assert.equal(post.token, "xoxb-secret-bot");
	assert.equal(post.contentType, "application/json; charset=utf-8");
});

test("transport: a reply lands where the question was asked — in its thread, or in the channel — and the first listed channel mirrors other channels' replies", async () => {
	const h = harness({ channelIds: [CHANNEL, "C000000021"] });
	assert.equal(h.transport.mirrorChatId, CHANNEL);
	await running(h, async () => {
		h.server.event(channelMessage("in a thread", { thread_ts: "1700000000.000001" }));
		h.server.event(channelMessage("top-level", { ts: "1700000000.000201" }));
		await until("both messages", () => h.received.length === 2);
		assert.deepEqual(
			h.received.map((m) => m.chatId),
			[`${CHANNEL}:1700000000.000001`, CHANNEL],
		);
		await h.transport.send(h.received[0]!.chatId, "in the thread");
		await h.transport.send(h.received[1]!.chatId, "in the channel");
	});
	assert.deepEqual(
		h.server.posted.map((p) => [p.channel, p.thread_ts]),
		[
			[CHANNEL, "1700000000.000001"],
			[CHANNEL, undefined],
		],
	);
});

test("transport: a long reply is split under the markdown block's limit, in order", async () => {
	const h = harness();
	const text = Array.from({ length: 180 }, (_, i) => `Paragraph ${i + 1}: ${"lorem ipsum dolor sit amet ".repeat(9)}`).join("\n\n");
	await running(h, () => h.transport.send(DM, text));
	const posted = h.server.posted;
	assert.ok(posted.length >= 2);
	for (const part of posted) assert.ok(String(part.text).length <= SLACK_MAX_LENGTH);
	assert.equal(posted.map((p) => p.text).join(" ").replace(/\s+/g, " ").trim(), text.replace(/\s+/g, " ").trim(), "only the whitespace at the cuts is dropped");
	assert.deepEqual(
		posted.map((p) => (p.blocks as Array<{ type: string; text: string }>)[0]),
		posted.map((p) => ({ type: "markdown", text: p.text })),
		"each part's block carries what its text does",
	);
});

test("transport: a reply with audio is an MP3 file in Slack's three steps, shared at completion with no text beside it; a refused upload sends the text instead", async () => {
	const h = harness();
	const remove = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	const errors: string[] = [];
	const saved = console.error;
	try {
		await running(h, () => h.transport.deliver(DM, { text: "spoken words", audio: { data: wavOf(1), mimeType: "audio/wav", name: "reply.wav" } }));
	} finally {
		remove();
	}
	// Completion is the sharing: the file goes to its channel with nothing beside it, and no message is posted.
	assert.deepEqual(
		h.server.calls.map((c) => [c.method, c.params, c.contentType]),
		[
			["auth.test", {}, "application/json; charset=utf-8"],
			["apps.connections.open", {}, "application/json; charset=utf-8"],
			["files.getUploadURLExternal", { filename: "reply.mp3", length: "7" }, "application/x-www-form-urlencoded"],
			["files.completeUploadExternal", { files: '[{"id":"F000001","title":"Voice reply"}]', channel_id: DM }, "application/x-www-form-urlencoded"],
		],
	);
	assert.deepEqual(h.server.posted, [], "no chat.postMessage at all: a files-only post is refused no_text by the real API");
	assert.deepEqual(h.server.uploads, [{ url: "https://files.slack.com/upload/F000001", type: "audio/mpeg", bytes: Buffer.from("MP3DATA") }]);

	// A file host that refuses the bytes: the text stands in, as on Apron.
	const refusing = harness({ server: fakeSlack({ refuseUpload: true }) });
	console.error = (message: string) => errors.push(String(message));
	const again = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		await running(refusing, () => refusing.transport.deliver(DM, { text: "spoken words", audio: { data: wavOf(1), mimeType: "audio/wav", name: "reply.wav" } }));
	} finally {
		again();
		console.error = saved;
	}
	assert.equal(refusing.server.posted[0]!.text, "spoken words");
	assert.match(errors[0]!, /the audio reply was not sent \(Slack's file host answered HTTP 403\)/);
});

test("transport: an @mention arrives twice — as message and as app_mention — and is handed over once", async () => {
	const h = harness();
	await running(h, async () => {
		h.server.event(channelMessage(`<@${BOT}> once`, { ts: "1700000000.000300" }));
		h.server.event(channelMessage(`<@${BOT}> once`, { type: "app_mention", ts: "1700000000.000300" }));
		await until("the one turn", () => h.received.length === 1);
		await sleep(30);
		assert.equal(h.received.length, 1, "the same channel and ts is one message, wherever Slack names it from");
	});
});

test("transport: a workspace that refuses the markdown block gets plain text — for that reply, and from then on", async () => {
	const h = harness({ server: fakeSlack({ refuseBlocks: true }) });
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		await running(h, async () => {
			await h.transport.send(DM, "one");
			await h.transport.send(DM, "two");
		});
	} finally {
		console.warn = saved;
	}
	// Every post Slack was asked for, the refused one included.
	assert.deepEqual(
		h.server.of("chat.postMessage").map((c) => c.params.blocks !== undefined),
		[true, false, false],
	);
	assert.deepEqual(
		h.server.of("chat.postMessage").slice(1).map((c) => c.params.text),
		["one", "two"],
	);
	assert.match(warnings[0]!, /a markdown block was refused/);
});

test("transport: a stranger's event, the bot's own message, an edit and a join are nothing to the agent — and each is still acknowledged", async () => {
	const h = harness({ channelIds: [CHANNEL] });
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		await running(h, async () => {
			const ids = [
				h.server.event(dm("let me in", STRANGER)),
				h.server.event(dm("my own", BOT)),
				h.server.event(channelMessage("edited", { subtype: "message_changed" })),
				h.server.event(channelMessage("joined", { subtype: "channel_join" })),
			];
			await until("the acks", () => h.server.acked().length === ids.length);
			assert.equal(h.received.length, 0);
		});
	} finally {
		console.warn = saved;
	}
	assert.match(warnings[0]!, /ignored U000000003 in D000000010: not in SLACK_ALLOWED_USER_IDS/);
});

test("transport: refused tokens fail the start in plain words — the bot's, the app's, a missing scope — and none of them names a token", async () => {
	const cases: Array<[ReturnType<typeof fakeSlack>, RegExp]> = [
		[fakeSlack({ denyBot: true }), /Slack rejected SLACK_BOT_TOKEN\. Reinstall the app/],
		[fakeSlack({ denyApp: true }), /Slack rejected SLACK_APP_TOKEN\. Make an app-level token .*connections:write/],
		[fakeSlack({ missingScope: true }), /needs a scope the token lacks \(connections:write\)\. Scopes are changed/],
	];
	for (const [server, words] of cases) {
		const h = harness({ server });
		try {
			await assert.rejects(h.start(), (error: Error) => {
				assert.match(error.message, words);
				assert.doesNotMatch(error.message, /secret/);
				return true;
			});
		} finally {
			await h.transport.stop();
		}
	}
});

test("transport: a rate limit is waited out and the same request sent again", async () => {
	const h = harness({ server: fakeSlack({ rateLimit: 0 }) });
	await running(h, () => h.transport.send(DM, "once, after the wait"));
	assert.deepEqual(
		h.server.of("chat.postMessage").map((c) => c.params.text),
		["once, after the wait", "once, after the wait"],
	);
});

test("transport: when Slack says disconnect, the next socket is greeted before the old one closes — nothing falls in the gap", async () => {
	const h = harness();
	await running(h, async () => {
		h.server.disconnect("refresh");
		await until("the new socket", () => h.server.sockets.length === 2 && h.server.sockets[1]!.sent.length === 0 && h.server.of("apps.connections.open").length === 2);
		await sleep(20);
		assert.equal(h.server.sockets[0]!.closed, true, "the old socket closes once its replacement is greeted");
		assert.equal(h.server.sockets[1]!.closed, false);
		h.server.event(dm("after the switch"));
		await until("the message on the new socket", () => h.received.length === 1);
	});
});

test("transport: a markdown post the network eats does not turn the block off — the next reply tries it again", async () => {
	const h = harness({ server: fakeSlack({ flakyBlocks: true }) });
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		await running(h, async () => {
			await h.transport.send(DM, "one");
			await h.transport.send(DM, "two");
		});
	} finally {
		console.warn = saved;
	}
	assert.deepEqual(
		h.server.of("chat.postMessage").map((c) => c.params.blocks !== undefined),
		[true, false, true],
		"the first block is retried as plain text, the next reply tries the block again",
	);
	assert.match(warnings[0]!, /the markdown block did not go out this once/);
});

test("transport: a disconnect whose old socket closes before the replacement opens loses nothing — one new socket, no reconnect storm", async () => {
	const h = harness();
	await running(h, async () => {
		h.server.disconnect("refresh");
		h.server.sockets[0]!.close(); // the close beats apps.connections.open's answer, as Slack sends it
		await until("the replacement", () => h.server.sockets.length === 2 && h.server.of("apps.connections.open").length === 2);
		await sleep(30);
		assert.equal(h.server.sockets.length, 2, "the stale close opened nothing extra");
		assert.equal(h.server.sockets[1]!.closed, false, "the replacement stays up");
		h.server.event(dm("after the race"));
		await until("the message on the replacement", () => h.received.length === 1);
	});
});

test("transport: a socket that drops is reopened with backoff — and an app token refused then ends the input, as a dead token does on Apron", async () => {
	const options = { denyApp: false };
	const h = harness({ server: fakeSlack(options) });
	let ended = 0;
	try {
		await h.transport.start(async () => {}, () => ended++);
		h.server.sockets[0]!.close(); // the connection dropped
		await until("the reopened socket", () => h.server.sockets.length === 2 && h.server.of("apps.connections.open").length === 2);
		options.denyApp = true; // the app-level token was revoked meanwhile
		h.server.sockets[1]!.close();
		await until("the refused reconnect to end the input", () => ended === 1);
		await sleep(30);
		assert.equal(h.server.sockets.length, 2, "nothing is reopened after a refused credential");
	} finally {
		await h.transport.stop();
	}
});

test("transport: a ping is answered with a pong; stop() closes the socket and nothing is delivered after it", async () => {
	const h = harness();
	await running(h, () => Promise.resolve());
	h.server.event(dm("too late"));
	await sleep(20);
	assert.equal(h.received.length, 0);
	assert.equal(h.server.sockets[0]!.closed, true);

	const pinged = harness();
	await running(pinged, async () => {
		pinged.server.sockets[0]!.receive({ type: "ping" });
		await until("the pong", () => pinged.server.sockets[0]!.sent.some((f) => f.type === "pong"));
	});
});

test("transport: refuses to exist without its tokens, with ones that look swapped, or without an allowlist; fromEnv reads the SLACK_* variables", () => {
	const ok = { botToken: "xoxb-b", appToken: "xapp-a", allowedUserIds: [OWNER] };
	assert.throws(() => new SlackTransport({ ...ok, botToken: " " }), /SLACK_BOT_TOKEN is not set/);
	assert.throws(() => new SlackTransport({ ...ok, appToken: " " }), /SLACK_APP_TOKEN is not set/);
	assert.throws(() => new SlackTransport({ ...ok, botToken: "xapp-a", appToken: "xoxb-b" }), /SLACK_BOT_TOKEN does not look like a bot token/);
	assert.throws(() => new SlackTransport({ ...ok, allowedUserIds: [] }), /SLACK_ALLOWED_USER_IDS is empty/);
	const saved = { ...process.env };
	try {
		Object.assign(process.env, { SLACK_BOT_TOKEN: " xoxb-env ", SLACK_APP_TOKEN: "xapp-env", SLACK_ALLOWED_USER_IDS: `${OWNER}, ${STRANGER}`, SLACK_CHANNEL_IDS: `${CHANNEL}\nC000000021`, SLACK_API_BASE: "http://127.0.0.1:9/api/" });
		const fromEnv = SlackTransport.fromEnv();
		assert.equal(fromEnv.name, "slack");
		assert.equal(fromEnv.voice, true);
		assert.equal(fromEnv.mirrorChatId, CHANNEL, "the first listed channel is where other channels' replies are posted");
		delete process.env.SLACK_CHANNEL_IDS;
		assert.equal(SlackTransport.fromEnv().mirrorChatId, undefined, "nothing to mirror to without a channel list");
	} finally {
		process.env = saved;
	}
});
