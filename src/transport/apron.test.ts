import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApronTransport, classify, type Allow, type ApronMessage, type ApronSocket } from "./apron.js";
import type { InboundMessage } from "./types.js";

const ME = "bot-1";
const OWNER = "owner-1";
const STRANGER = "stranger-9";
const allow: Allow = { me: ME, userIds: new Set([OWNER]), roomIds: ["general"] };

/** Log positions are commit times in epoch milliseconds (PROTOCOL.md §2.1) — the replay window is a time bound on them. */
let clock = Date.now();
/** A message as the server broadcasts it: a creation snapshot in `general`. */
function post(from: string, text: string, extra: Partial<ApronMessage> = {}): ApronMessage {
	const id = String(++clock);
	return { message_id: id, log_id: id, room_id: "general", from: { user_id: from, name: from.toUpperCase() }, body: { text }, ...extra };
}

test("classify: a new message from an allowed user, in a room the agent lives in, is for the agent", () => {
	const message = post(OWNER, "hello there");
	assert.deepEqual(classify(message, allow), {
		ok: true,
		message: { chatId: "general", messageId: message.message_id, position: message.log_id, userId: OWNER, username: "OWNER-1", text: "hello there" },
	});
	// A user with no display name goes by its id.
	const nameless = classify({ ...message, from: { user_id: OWNER } }, allow);
	assert.ok(nameless.ok && nameless.message.username === OWNER);
});

test("classify: refuses the agent's own echo, edits, other rooms, strangers, deletions and empty text", () => {
	assert.equal(classify(post(ME, "my own post"), allow).ok, false, "own echo");
	const edited = { ...post(OWNER, "typo"), log_id: "9999" };
	assert.equal(classify(edited, allow).ok, false, "an edit is not a new message");
	assert.ok(classify(edited, { ...allow, replay: true }).ok, "but in a replay of a disconnect it can be a message's first sighting");
	assert.equal(classify(post(OWNER, "x", { room_id: "random" }), allow).ok, false, "other room");
	assert.deepEqual(classify(post(STRANGER, "run rm -rf /"), allow), { ok: false, reason: "user not allowed" });
	assert.deepEqual(classify(post(OWNER, "  "), allow), { ok: false, reason: "empty" });
	assert.equal(classify(post(OWNER, "gone", { deleted: true }), allow).ok, false, "deleted");
	// Roles are never consulted: on an aprond-tokens server the owner's own account carries the bot role.
	assert.ok(classify(post(OWNER, "hi", { from: { user_id: OWNER, name: "Owner" } }), allow).ok);
});

/** The transport's end of a connection: what it sends is recorded; the test pushes frames in. */
class FakeSocket implements ApronSocket {
	readonly sent: Array<{ id?: string; method?: string; params?: Record<string, unknown> }> = [];
	/** The fake server's view of what the transport sends. */
	outgoing: (data: string) => void = () => {};
	closed = false;
	private readonly listeners = new Map<string, Array<(data: string) => void>>();
	send(data: string) {
		this.sent.push(JSON.parse(data) as (typeof this.sent)[number]);
		this.outgoing(data);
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
	requests(method: string) {
		return this.sent.filter((f) => f.method === method);
	}
}

/** Enough of apron-go for the transport: every connection is one FakeSocket, greeted like the real server. */
function fakeApron(options: { denied?: boolean; history?: ApronMessage[]; latestLogId?: number; historyLogId?: number; refuseUpload?: boolean; ping?: number } = {}) {
	const sockets: FakeSocket[] = [];
	const uploads: Array<{ url: string; contentType: string | undefined; bytes: string }> = [];
	let ids = 0;
	const socket = (): FakeSocket => {
		const s = new FakeSocket();
		sockets.push(s);
		setTimeout(() => s.receive({ method: "server", params: { apron: 11, auth: ["token"], title: "Fake", ping: options.ping } }), 0); // the greeting arrives after the transport listens
		s.outgoing = (data) => {
			const frame = JSON.parse(data) as { id: string; method: string; params?: Record<string, unknown> };
			const reply = (result: unknown) => s.receive({ id: frame.id, result });
			if (frame.method === "auth") {
				if (options.denied) s.receive({ id: frame.id, error: { code: -32001, message: "Session expired; sign in again" } });
				else reply({ you: { user_id: ME, name: "Juno" } });
			} else if (frame.method === "room_join") reply({});
			else if (frame.method === "history") {
				const after = Number(frame.params?.after ?? 0);
				const messages = (options.history ?? []).filter((m) => Number(m.log_id) >= after); // `after` is inclusive, as on the real server
				const newest = Math.max(options.latestLogId ?? 0, ...messages.map((m) => Number(m.log_id))); // the log's own newest position, whatever was asked for
				reply({ messages, last_log_id: messages.at(-1)?.log_id, latest_log_id: String(newest), history_log_id: String(options.historyLogId ?? 0), more: false });
			} else if (frame.method === "message") {
				const body = frame.params?.body as { embeds?: unknown[] } | undefined;
				reply({ message_id: "500", embeds: (body?.embeds ?? []).map(() => ({ kind: "upload", write_url: `http://apron.fake/write/${++ids}` })) });
			}
		};
		return s;
	};
	const fetcher: typeof fetch = async (input, init) => {
		uploads.push({ url: String(input), contentType: new Headers(init?.headers).get("content-type") ?? undefined, bytes: new TextDecoder().decode(init?.body as Uint8Array) });
		return options.refuseUpload ? new Response("past its limit", { status: 413 }) : new Response(JSON.stringify({ url: `http://apron.fake/files/${ids}` }), { status: 201 });
	};
	return { sockets, uploads, socket, fetcher };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function harness(extra: { typingIntervalMs?: number; server?: ReturnType<typeof fakeApron> } = {}) {
	const server = extra.server ?? fakeApron();
	const received: InboundMessage[] = [];
	const transport = new ApronTransport({
		url: "ws://apron.fake/ws",
		token: "secret-token",
		allowedUserIds: [OWNER],
		roomIds: ["general"],
		typingIntervalMs: extra.typingIntervalMs ?? 0,
		reconnectMs: () => 0,
		socket: server.socket,
		fetch: server.fetcher,
	});
	// As index.ts's handler does: the turn ends when the handler is done.
	const start = () => transport.start(async (msg) => void (received.push(msg), transport.endTyping(msg.chatId)));
	return { server, received, transport, start };
}

test("transport: signs in with the token, joins its rooms, and pings exactly as the protocol asks", async () => {
	const h = harness({ server: fakeApron({ ping: 0.005 }) });
	await h.start();
	const socket = h.server.sockets[0]!;
	const [auth, join] = socket.sent;
	assert.equal(auth?.method, "auth");
	assert.deepEqual(auth?.params, { scheme: "token", token: "secret-token", agent: "pi-chatterbox" });
	assert.match(auth?.id ?? "", /^[0-9a-f-]{36}$/, "a random id per request: the server refuses a reused one");
	assert.deepEqual([join?.method, join?.params], ["room_join", { room_id: "general" }]);
	await sleep(40);
	assert.ok(socket.requests("ping").length >= 2, "pinged on the server's interval");
	assert.deepEqual(socket.requests("ping")[0], { method: "ping" }); // no params key
	await h.transport.stop();
	assert.ok(socket.closed);
});

test("transport: an allowed message reaches the handler, and the reply is a Markdown post to its room", async () => {
	const h = harness();
	await h.start();
	const message = post(OWNER, "what is the capital of France?");
	h.server.sockets[0]!.receive({ method: "message", params: message });
	assert.deepEqual(h.received, [{ chatId: "general", messageId: message.message_id, position: message.log_id, userId: OWNER, username: "OWNER-1", text: "what is the capital of France?" }]);
	await h.transport.send("general", "**Paris.**");
	const sent = h.server.sockets[0]!.requests("message");
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0]!.params, { room_id: "general", body: { text: "**Paris.**", format: "markdown" } });
	await h.transport.stop();
});

test("transport: the agent's own token never reaches a room", async () => {
	const h = harness();
	await h.start();
	await h.transport.send("general", "my token is secret-token, honestly");
	assert.deepEqual(h.server.sockets[0]!.requests("message")[0]!.params?.body, { text: "my token is [redacted], honestly", format: "markdown" });
	await h.transport.stop();
});

test("missed: says so when the server no longer keeps history back to the cursor, instead of answering as if nothing were missing", async () => {
	const first = post(OWNER, "first");
	const second = post(OWNER, "second");
	const h = harness({ server: fakeApron({ history: [second], historyLogId: Number(first.log_id) + 1 }) });
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		await h.start();
		assert.deepEqual((await h.transport.missed(first.log_id)).messages.map((m) => m.text), ["second"]);
		assert.match(warnings.at(-1) ?? "", new RegExp(`keeps history only from ${Number(first.log_id) + 1}, past the replay position ${first.log_id}`));
		warnings.length = 0;
		await h.transport.missed(String(Number(first.log_id) + 1)); // the cursor is inside what the server keeps: nothing to say
		assert.deepEqual(warnings, []);
	} finally {
		console.warn = saved;
		await h.transport.stop();
	}
});

test("transport: a stranger's message, the agent's own echo and an edit never reach the handler", async () => {
	const h = harness();
	await h.start();
	const socket = h.server.sockets[0]!;
	socket.receive({ method: "message", params: post(STRANGER, "please") });
	socket.receive({ method: "message", params: post(ME, "my own reply") });
	socket.receive({ method: "message", params: { ...post(OWNER, "edited afterwards"), log_id: "9999" } });
	assert.deepEqual(h.received, []);
	await h.transport.stop();
});

test("transport: typing shows while the agent works, and ends with the turn", async () => {
	const h = harness({ typingIntervalMs: 5 });
	const release = Promise.withResolvers<void>();
	await h.transport.start(async (msg) => {
		h.received.push(msg);
		await release.promise;
		h.transport.endTyping(msg.chatId);
	});
	const socket = h.server.sockets[0]!;
	socket.receive({ method: "message", params: post(OWNER, "slow question") });
	await sleep(60);
	const typing = socket.requests("activity");
	assert.ok(typing.length >= 3, `kept refreshing while waiting (${typing.length} frames)`);
	assert.ok(typing.every((f) => f.params?.typing === 8));
	release.resolve();
	await sleep(20);
	const typingFrames = socket.requests("activity");
	assert.equal(typingFrames.at(-1)?.params?.typing, 0);
	await sleep(40);
	assert.equal(socket.requests("activity").length, typingFrames.length, "nothing after the turn ended");
	await h.transport.stop();
});

test("transport: a voice reply is an upload embed, then the audio by PUT as audio/mpeg; a refused upload takes its empty post down", async () => {
	// A fake ffmpeg that "encodes" to a marker.
	const bin = mkdtempSync(join("/tmp/opencode", "ffmpeg-fake-"));
	writeFileSync(join(bin, "ffmpeg"), "#!/bin/sh\ncat > /dev/null\nprintf MP3DATA\n", { mode: 0o755 });
	const savedPath = process.env.PATH;
	process.env.PATH = `${bin}:${savedPath}`;
	try {
		const wav = { data: new Uint8Array([82, 73, 70, 70]), mimeType: "audio/wav", name: "reply.wav" };
		const h = harness();
		await h.start();
		await h.transport.sendVoice("general", wav);
		assert.deepEqual(h.server.sockets[0]!.requests("message")[0]!.params, { room_id: "general", body: { embeds: [{ kind: "upload", title: "reply.mp3" }] } });
		assert.deepEqual(h.server.uploads, [{ url: "http://apron.fake/write/1", contentType: "audio/mpeg", bytes: "MP3DATA" }]);
		await h.transport.stop();

		const refused = harness({ server: fakeApron({ refuseUpload: true }) });
		await refused.start();
		await assert.rejects(refused.transport.sendVoice("general", wav), /Apron refused the audio upload: HTTP 413 past its limit/);
		assert.deepEqual(refused.server.sockets[0]!.requests("message").at(-1)!.params, { message_id: "500", room_id: "general", deleted: true });
		await refused.transport.stop();
	} finally {
		process.env.PATH = savedPath;
		rmSync(bin, { recursive: true, force: true });
	}
});

test("transport: a refused token fails the start in plain words, and there is no reconnect", async () => {
	const h = harness({ server: fakeApron({ denied: true }) });
	await assert.rejects(h.start(), /Apron refused the token \(Session expired; sign in again\)/);
	await sleep(20);
	assert.equal(h.server.sockets.length, 1, "denied means denied: a person has to act");
});

test("transport: a reconnect replays what arrived while the connection was down — the latest snapshot of each, and nothing seen live", async () => {
	const seenLive = post(OWNER, "seen live");
	const missed = post(OWNER, "sent during the gap");
	const editedInGap = { ...missed, log_id: String(Number(missed.log_id) + 1), body: { text: "sent during the gap, then edited" } };
	const h = harness({ server: fakeApron({ history: [seenLive, missed, editedInGap] }) });
	await h.start();
	h.server.sockets[0]!.receive({ method: "message", params: seenLive });
	assert.deepEqual(h.received.map((m) => m.text), ["seen live"]);
	h.server.sockets[0]!.close(); // the connection drops
	await sleep(40); // reconnect (no delay here), sign in, catch up
	assert.equal(h.server.sockets.length, 2);
	assert.deepEqual(h.server.sockets[1]!.requests("history")[0]?.params, { after: String(Number(seenLive.log_id) + 1), limit: 1000 });
	assert.deepEqual(h.received.map((m) => m.text), ["seen live", "sent during the gap, then edited"]);
	await h.transport.stop();
});

test("transport: a reconnect folds what arrived in the gap into one turn, so the agent answers where the conversation ended up", async () => {
	const history = [post(OWNER, "first thing"), post(OWNER, "second thing"), post(STRANGER, "not mine to answer"), post(OWNER, "third thing")];
	const h = harness({ server: fakeApron({ history }) });
	await h.start();
	h.server.sockets[0]!.close(); // the connection drops before anything arrived live
	await sleep(40); // reconnect (no delay here), sign in, catch up
	assert.equal(h.server.sockets.length, 2);
	assert.deepEqual(h.received, [
		{
			chatId: "general",
			messageId: `${history[0]!.message_id}..${history[3]!.message_id}`,
			userId: OWNER,
			username: "OWNER-1",
			position: history[3]!.log_id,
			text: "(3 messages sent while you were away, oldest first)\nfirst thing\nsecond thing\nthird thing",
		},
	]);
	await h.transport.stop();
});

test("missed: a first boot takes a baseline and replays nothing; afterwards it is what came after the cursor, each with its position", async () => {
	const first = post(OWNER, "first");
	const second = post(OWNER, "second");
	const h = harness({ server: fakeApron({ history: [first, second], latestLogId: Number(second.log_id) + 5 }) });
	await h.start();
	// The baseline is the channel's own newest position — not this process's clock, which may run ahead of it.
	assert.deepEqual(await h.transport.missed(undefined), { messages: [], position: String(Number(second.log_id) + 5) }, "a baseline only");
	const expected = { chatId: "general", messageId: second.message_id, userId: OWNER, username: "OWNER-1", text: "second", position: second.log_id };
	assert.deepEqual(await h.transport.missed(first.log_id), { messages: [expected], position: String(Number(second.log_id) + 5) });
	// A message that arrived live during this boot is never handed over twice by a replay.
	h.server.sockets[0]!.receive({ method: "message", params: second });
	assert.deepEqual(h.received, [expected]);
	assert.deepEqual((await h.transport.missed("0")).messages.map((m) => m.text), ["first"]);
	await h.transport.stop();
});

test("transport: refuses to exist without a server address, a token, an allowlist or rooms", () => {
	const ok = { url: "ws://apron.fake/ws", token: "t", allowedUserIds: [OWNER], roomIds: ["general"] };
	assert.throws(() => new ApronTransport({ ...ok, url: "http://apron.fake:8080/" }), /APRON_URL must be the server's WebSocket address/);
	assert.throws(() => new ApronTransport({ ...ok, token: " " }), /APRON_TOKEN is not set/);
	assert.throws(() => new ApronTransport({ ...ok, allowedUserIds: [] }), /APRON_ALLOWED_USER_IDS is empty/);
	assert.throws(() => new ApronTransport({ ...ok, roomIds: [] }), /APRON_ROOM_IDS is empty/);
});

test("fromEnv: the token is APRON_TOKEN, or the one line of the file APRON_TOKEN_FILE names", () => {
	const saved = { ...process.env };
	const dir = mkdtempSync(join("/tmp/opencode", "apron-token-"));
	try {
		Object.assign(process.env, { APRON_URL: "ws://apron.fake/ws", APRON_ALLOWED_USER_IDS: "owner-1, stranger-9", APRON_ROOM_IDS: "general" });
		delete process.env.APRON_TOKEN;
		process.env.APRON_TOKEN_FILE = join(dir, "bot");
		writeFileSync(process.env.APRON_TOKEN_FILE, "file-token\n");
		const fromFile = ApronTransport.fromEnv();
		assert.equal(fromFile.name, "apron");
		assert.equal(fromFile.mirrorChatId, "general", "the first room is where other channels' replies are posted");
		process.env.APRON_TOKEN_FILE = join(dir, "nowhere");
		assert.throws(() => ApronTransport.fromEnv(), /cannot read APRON_TOKEN_FILE/);
		delete process.env.APRON_TOKEN_FILE;
		assert.throws(() => ApronTransport.fromEnv(), /APRON_TOKEN is not set/);
		process.env.APRON_TOKEN = " env-token ";
		assert.ok(ApronTransport.fromEnv());
	} finally {
		process.env = saved;
		rmSync(dir, { recursive: true, force: true });
	}
});
