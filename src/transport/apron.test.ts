import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApronTransport, classify, classifyReaction, type Allow, type ApronMessage, type ApronReactions, type ApronSocket } from "./apron.js";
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
/** A `reactions` broadcast (§4.7): `who`'s complete set on `messageId`. */
function react(who: string, messageId: string, emojis: string[]): ApronReactions {
	return { log_id: String(++clock), message_id: messageId, room_id: "general", reactions: [{ from: { user_id: who, name: who.toUpperCase() }, emojis }] };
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

test("classifyReaction: an allowed user's emoji on the agent's own message is for the agent, saying what was reacted to", () => {
	const record = react(OWNER, "501", ["👍️", "🎉", "👍️"]); // as the server stores them: fully qualified
	const verdict = classifyReaction(record, allow, "The capital of France is **Paris**.\nIt has been so since 508.");
	assert.deepEqual(verdict, {
		ok: true,
		message: {
			chatId: "general",
			messageId: `r${record.log_id}`, // the change's own id, never a message's — and no position: a reaction is nothing to replay
			userId: OWNER,
			username: "OWNER-1",
			text: '(OWNER-1 reacted 👍 🎉 to your message: "The capital of France is **Paris**. It has been so since 508.")',
		},
	});
	// A long message is quoted to one shortened line: its first 160 characters.
	const long = classifyReaction(react(OWNER, "501", ["👍"]), allow, "first line\n" + "word ".repeat(100));
	assert.ok(long.ok);
	assert.equal(long.message.text, `(OWNER-1 reacted 👍 to your message: "first line ${"word ".repeat(29)}word…")`);
	// Audio whose words were not written down: the message is the agent's, what it said is not known.
	const unheard = classifyReaction(react(OWNER, "501", ["👍"]), allow, "");
	assert.ok(unheard.ok);
	assert.equal(unheard.message.text, "(OWNER-1 reacted 👍 to an earlier message of yours)");
	// A user with no display name goes by its id.
	const nameless = classifyReaction({ ...record, reactions: [{ from: { user_id: OWNER }, emojis: ["👍"] }] }, allow, "");
	assert.ok(nameless.ok && nameless.message.username === OWNER && nameless.message.text.startsWith(`(${OWNER} reacted 👍 `));
});

test("classifyReaction: refuses a stranger, another room, the agent's own reaction, a removal, someone else's message and an incomplete record", () => {
	assert.deepEqual(classifyReaction(react(STRANGER, "501", ["👍"]), allow, ""), { ok: false, reason: "user not allowed" });
	assert.deepEqual(classifyReaction({ ...react(OWNER, "501", ["👍"]), room_id: "random" }, allow, ""), { ok: false, reason: "room not allowed" });
	assert.deepEqual(classifyReaction(react(ME, "501", ["👍"]), allow, ""), { ok: false, reason: "own reaction" });
	assert.deepEqual(classifyReaction(react(OWNER, "501", ["👍"]), allow, undefined), { ok: false, reason: "not the agent's message" });
	assert.deepEqual(classifyReaction(react(OWNER, "501", []), allow, ""), { ok: false, reason: "taken away" }, "taking emoji away is not an event");
	// Without a log id there is no durable id for the turn.
	assert.equal(classifyReaction({ ...react(OWNER, "501", ["👍"]), log_id: undefined }, allow, "").ok, false);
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

/** A message the fake server made, as its state moves on — the real one answers a repeat of a post from this. */
interface FakePost {
	messageId: string;
	room_id: string;
	text?: string;
	/** An upload embed, while it is still waiting to be written. */
	writeUrl?: string;
	/** The write landed: the embed is part of the message for good. */
	written?: boolean;
	deleted?: boolean;
}

/**
 * Enough of apron-go for the transport: every connection is one FakeSocket, greeted like the real
 * server. Its posts behave as the real server's did on 2026-12-17: a request id is remembered with
 * its params — a repeat of the same request is answered with the message it already made (the same
 * write URL while an upload is pending, no `embeds` once the message is settled), and the same id
 * with other params is refused.
 */
function fakeApron(
	options: { denied?: boolean; history?: ApronMessage[]; latestLogId?: number; historyLogId?: number; refuseUpload?: boolean; noEdit?: boolean; noUploads?: boolean; expireUpload?: boolean; ping?: number } = {},
) {
	const sockets: FakeSocket[] = [];
	const uploads: Array<{ url: string; contentType: string | undefined; bytes: string }> = [];
	const made = new Map<string, FakePost>(); // by message id
	const handled = new Map<string, { fingerprint: string; messageId: string }>(); // by request id
	let ids = 0;
	/** What `history` shows for a message: its current state. */
	const snapshot = (post: FakePost): ApronMessage => ({
		message_id: post.messageId,
		log_id: post.messageId,
		room_id: post.room_id,
		from: { user_id: ME, name: "Juno" },
		body: { ...(post.text !== undefined ? { text: post.text } : {}), ...(post.written ? { embeds: [{ url: `http://apron.fake/files/${post.messageId}` }] } : {}) },
		...(post.deleted ? { deleted: true } : {}),
	});
	const socket = (): FakeSocket => {
		const s = new FakeSocket();
		sockets.push(s);
		const capabilities = ["activity", "history", "rooms", ...(options.noUploads ? [] : ["embed:upload"])];
		setTimeout(() => s.receive({ method: "server", params: { apron: 11, auth: ["token"], capabilities, title: "Fake", ping: options.ping } }), 0); // the greeting arrives after the transport listens
		s.outgoing = (data) => {
			const frame = JSON.parse(data) as { id: string; method: string; params?: Record<string, unknown> };
			const reply = (result: unknown) => s.receive({ id: frame.id, result });
			const params = frame.params ?? {};
			if (frame.method === "auth") {
				if (options.denied) s.receive({ id: frame.id, error: { code: -32001, message: "Session expired; sign in again" } });
				else reply({ you: { user_id: ME, name: "Juno" } });
			} else if (frame.method === "room_join") reply({});
			else if (frame.method === "history") {
				if (params.room_id !== undefined && params.after === undefined) {
					// A read of a room's newest records, as the transport does to learn a message's state.
					const posted = [...made.values()].filter((p) => p.room_id === params.room_id).map(snapshot);
					return reply({ messages: [...(options.history ?? []).filter((m) => m.room_id === params.room_id), ...posted], more: false });
				}
				const after = Number(params.after ?? 0);
				const messages = (options.history ?? []).filter((m) => Number(m.log_id) >= after); // `after` is inclusive, as on the real server
				const newest = Math.max(options.latestLogId ?? 0, ...messages.map((m) => Number(m.log_id))); // the log's own newest position, whatever was asked for
				reply({ messages, last_log_id: messages.at(-1)?.log_id, latest_log_id: String(newest), history_log_id: String(options.historyLogId ?? 0), more: false });
			} else if (frame.method === "message") {
				if (params.message_id !== undefined) {
					// A save or a delete of a message the transport already made.
					const post = made.get(String(params.message_id))!;
					if (!params.deleted && options.noEdit) return s.receive({ id: frame.id, error: { code: -32601, message: "Unsupported method" } });
					if (params.deleted) post.deleted = true;
					else Object.assign(post, { text: (params.body as { text?: string } | undefined)?.text, writeUrl: undefined, written: false });
					return reply({ message_id: params.message_id });
				}
				const fingerprint = JSON.stringify(params);
				const earlier = handled.get(frame.id);
				if (earlier) {
					if (earlier.fingerprint !== fingerprint) {
						return s.receive({ id: frame.id, error: { code: -32602, message: `Request id "${frame.id}" was already used for another operation` } });
					}
					const post = made.get(earlier.messageId)!;
					const pending = post.writeUrl && !post.written && post.text === undefined && !post.deleted;
					return reply({ message_id: post.messageId, ...(pending ? { embeds: [{ kind: "upload", write_url: post.writeUrl }] } : {}) });
				}
				const body = params.body as { text?: string; embeds?: Array<{ kind: string }> } | undefined;
				const post: FakePost = { messageId: String(500 + ++ids), room_id: String(params.room_id), text: body?.text };
				if (body?.embeds?.[0]?.kind === "upload") post.writeUrl = `http://apron.fake/write/${ids}`;
				made.set(post.messageId, post);
				handled.set(frame.id, { fingerprint, messageId: post.messageId });
				reply({ message_id: post.messageId, ...(post.writeUrl ? { embeds: [{ embed_id: `embed_${ids}`, kind: "upload", write_url: post.writeUrl }] } : {}) });
			}
		};
		return s;
	};
	const fetcher: typeof fetch = async (input, init) => {
		const post = [...made.values()].find((p) => p.writeUrl === String(input))!;
		uploads.push({ url: String(input), contentType: new Headers(init?.headers).get("content-type") ?? undefined, bytes: new TextDecoder().decode(init?.body as Uint8Array) });
		if (options.refuseUpload) return new Response("past its limit", { status: 413 });
		if (options.expireUpload && !post.written) {
			post.writeUrl = undefined; // the server gave the write up: the message stays, empty
			throw new Error("connection lost");
		}
		post.written = true;
		return new Response(JSON.stringify({ url: `http://apron.fake/files/${post.messageId}` }), { status: 201 });
	};
	return { sockets, uploads, made, socket, fetcher };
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

/** Any WAV: the fake ffmpeg below does not read it. */
const wav = () => ({ data: new Uint8Array([82, 73, 70, 70]), mimeType: "audio/wav", name: "reply.wav" });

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

test("transport: a reaction to a reply this process posted reaches the agent saying what was reacted to — a stranger's, a removal or one on anyone else's message does not", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const theirs = post(OWNER, "the owner's own message");
		const h = harness({ server: fakeApron({ history: [theirs] }) });
		await h.start();
		const socket = h.server.sockets[0]!;
		await h.transport.deliver("general", { text: "I'm Juno.", audio: wav(), key: "a487" }); // the room carries audio only
		const thumb = react(OWNER, "501", ["👍️"]); // the fake's first post
		socket.receive({ method: "reactions", params: thumb });
		assert.deepEqual(h.received, [{ chatId: "general", messageId: `r${thumb.log_id}`, userId: OWNER, username: "OWNER-1", text: '(OWNER-1 reacted 👍 to your message: "I\'m Juno.")' }]);
		assert.equal(Object.hasOwn(h.received[0]!, "position"), false, "a reaction is nothing to replay");

		await h.transport.send("general", "**Paris.**");
		socket.receive({ method: "message", params: { ...post(ME, "**Paris.**"), message_id: "502", log_id: "502" } }); // the server echoes the agent's own post
		socket.receive({ method: "reactions", params: react(OWNER, "502", ["🎉"]) });
		assert.equal(h.received[1]!.text, '(OWNER-1 reacted 🎉 to your message: "**Paris.**")', "a text reply is known from its echo");

		socket.receive({ method: "reactions", params: react(STRANGER, "501", ["👍️"]) });
		socket.receive({ method: "reactions", params: react(OWNER, "501", []) });
		socket.receive({ method: "reactions", params: react(OWNER, theirs.message_id!, ["👍️"]) });
		socket.receive({ method: "reactions", params: react(OWNER, "999", ["👍️"]) }); // no such message
		await sleep(20);
		assert.equal(h.received.length, 2, "a stranger's reaction, a removal, and a reaction on anyone else's message are not for the agent");

		await h.transport.send("general", "glad it helped", { key: "a9", replyTo: h.received[0]!.messageId });
		assert.equal(socket.requests("message").at(-1)!.params?.reply_to, undefined, "a reaction is not a message, so the reply quotes nothing");
		await h.transport.stop();
	} finally {
		undo();
	}
});

test("transport: a reaction to a reply posted before this start is recognised from the room's records — as the agent's, with words it no longer has", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const theirs = post(OWNER, "the owner's own message");
		const server = fakeApron({ history: [theirs] });
		const before = harness({ server });
		await before.start();
		await before.transport.deliver("general", { text: "I'm Juno.", audio: wav(), key: "a487" });
		const mine = "501"; // the fake's first post
		await before.transport.stop();

		const h = harness({ server }); // a new process: it posted nothing, so the room is asked
		await h.start();
		const socket = h.server.sockets.at(-1)!; // the server is shared, so this is the new process's connection
		socket.receive({ method: "reactions", params: react(OWNER, mine, ["👍️"]) });
		await sleep(20);
		assert.deepEqual(h.received.map((m) => m.text), ["(OWNER-1 reacted 👍 to an earlier message of yours)"]);
		assert.deepEqual(socket.requests("history").map((r) => r.params), [{ room_id: "general", limit: 200 }]);
		socket.receive({ method: "reactions", params: react(OWNER, theirs.message_id!, ["👍️"]) });
		await sleep(20);
		assert.equal(h.received.length, 1, "the room's records say it is someone else's message");
		await h.transport.stop();
	} finally {
		undo();
	}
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

test("transport: a reply with audio is one message — an upload embed, then the audio by PUT as audio/mpeg — under a request id made from the reply's key", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const h = harness();
		await h.start();
		await h.transport.deliver("general", { text: "the answer", audio: wav(), key: "a487", replyTo: "1797550178580" });
		const posts = h.server.sockets[0]!.requests("message");
		assert.equal(posts.length, 1, "one message: the audio, and no transcript beside it");
		assert.equal(posts[0]!.id, "audio-a487");
		assert.deepEqual(posts[0]!.params, { room_id: "general", reply_to: { message_id: "1797550178580" }, body: { embeds: [{ kind: "upload", title: "reply.mp3" }] } });
		assert.deepEqual(h.server.uploads, [{ url: "http://apron.fake/write/1", contentType: "audio/mpeg", bytes: "MP3DATA" }]);
		await h.transport.stop();
	} finally {
		undo();
	}
});

test("transport: a redelivered reply posts once — the server answers a repeat from the message it already made", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const reply = { text: "the answer", audio: wav(), key: "a487" };
		// Settled on the first attempt: the repeat has nothing to upload and nothing to save.
		const h = harness();
		await h.start();
		await h.transport.deliver("general", reply);
		await h.transport.deliver("general", reply);
		assert.equal(h.server.uploads.length, 1);
		assert.equal(h.server.sockets[0]!.requests("message").length, 2, "the repeat was sent and answered; no message was posted again");
		assert.equal(h.server.made.size, 1);
		await h.transport.stop();

		// The first attempt died before the write: the repeat gets the same write URL and finishes the job.
		const died = fakeApron();
		let firstAttempt = true;
		const dyingFetcher: typeof fetch = async (input, init) => {
			if (firstAttempt) {
				firstAttempt = false;
				throw new Error("connection lost");
			}
			return died.fetcher(input, init);
		};
		const h2 = harness({ server: { ...died, fetcher: dyingFetcher } });
		await h2.start();
		await assert.rejects(h2.transport.deliver("general", reply), /connection lost/);
		await h2.transport.deliver("general", reply);
		assert.equal(died.uploads.length, 1, "one upload, on the second try");
		assert.equal(died.made.size, 1, "and still one message");
		await h2.transport.stop();

		// The first attempt's upload never landed (its write URL expired): the repeat finds the message empty and settles it with the text.
		const expired = fakeApron({ expireUpload: true });
		const h3 = harness({ server: expired });
		await h3.start();
		await assert.rejects(h3.transport.deliver("general", reply), /connection lost/);
		await h3.transport.deliver("general", reply);
		assert.deepEqual(
			h3.server.sockets[0]!.requests("message").map((r) => [r.id, r.params?.message_id, (r.params?.body as { text?: string } | undefined)?.text]),
			[
				["audio-a487", undefined, undefined],
				["audio-a487", undefined, undefined],
				["text-a487", "501", "the answer"],
			],
			"no third post: the empty message became the text",
		);
		assert.equal(expired.uploads.length, 1);
		assert.equal(expired.made.size, 1);
		await h3.transport.stop();
	} finally {
		undo();
	}
});

test("transport: a refused upload keeps the reply as text, saved onto the same message", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const h = harness({ server: fakeApron({ refuseUpload: true }) });
		await h.start();
		await h.transport.deliver("general", { text: "the answer", audio: wav(), key: "a487", replyTo: "1797550178580" });
		const requests = h.server.sockets[0]!.requests("message");
		assert.equal(requests.length, 2, "the post, then one save: no second message, no tombstone");
		assert.deepEqual(requests[1]!.params, { message_id: "501", room_id: "general", reply_to: { message_id: "1797550178580" }, body: { text: "the answer", format: "markdown" } });
		await h.transport.stop();
	} finally {
		undo();
	}
});

test("transport: a server that cannot edit gets the text as its own message first, and only then is the empty post removed", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const h = harness({ server: fakeApron({ refuseUpload: true, noEdit: true }) });
		await h.start();
		await h.transport.deliver("general", { text: "the answer", audio: wav(), key: "a487" });
		// Never the other way round: a crash between the two must leave a stray empty message, not a lost reply.
		assert.deepEqual(h.server.sockets[0]!.requests("message").map((r) => r.id), ["audio-a487", "text-a487", "a487", "drop-a487"]);
		await h.transport.stop();
	} finally {
		undo();
	}
});

test("transport: a write whose answer was lost is not paid for with a second shape — the room is asked first", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const reply = { text: "the answer", audio: wav(), key: "a487" };
		const lost = fakeApron();
		// The server keeps the audio, and its answer never arrives.
		const losingFetcher: typeof fetch = async (input, init) => {
			await lost.fetcher(input, init);
			throw new Error("connection lost");
		};
		const h = harness({ server: { ...lost, fetcher: losingFetcher } });
		await h.start();
		await h.transport.deliver("general", reply);
		assert.equal(lost.uploads.length, 1);
		assert.equal(lost.sockets[0]!.requests("message").length, 1, "the post alone: no text was sent beside the audio");
		assert.equal(lost.sockets[0]!.requests("history").length, 1, "it asked the room instead");
		await h.transport.stop();
	} finally {
		undo();
	}
});

test("transport: a redelivered reply whose empty post was removed on purpose is left alone", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const reply = { text: "the answer", audio: wav(), key: "a487" };
		const h = harness({ server: fakeApron({ refuseUpload: true, noEdit: true }) });
		await h.start();
		await h.transport.deliver("general", reply); // the text went out, then the empty post was removed
		await h.transport.deliver("general", reply); // as after a crash before the cursor moved
		assert.deepEqual(
			h.server.sockets[0]!.requests("message").map((r) => r.id),
			["audio-a487", "text-a487", "a487", "drop-a487", "audio-a487"],
			"the repeat was answered and posted nothing, saved nothing",
		);
		assert.equal([...h.server.made.values()].filter((p) => p.text !== undefined).length, 1, "the text exists once");
		await h.transport.stop();
	} finally {
		undo();
	}
});

test("transport: a server without `embed:upload` is offered no uploads, and a voice reply goes out as text", async () => {
	const h = harness({ server: fakeApron({ noUploads: true }) });
	await h.start();
	assert.equal(h.transport.voice, false);
	await h.transport.deliver("general", { text: "the answer", audio: wav(), key: "a487" });
	assert.deepEqual(h.server.sockets[0]!.requests("message")[0]!.params, { room_id: "general", body: { text: "the answer", format: "markdown" } });
	assert.equal(h.server.uploads.length, 0);
	await h.transport.stop();
});

test("transport: a reply quotes the one message of this channel it answers — never a folded batch, and nothing when it answers none", async () => {
	const h = harness();
	await h.start();
	await h.transport.send("general", "one", { key: "a1", replyTo: "1797550178580" });
	await h.transport.send("general", "two", { key: "a2", replyTo: "101..103" });
	await h.transport.send("general", "three");
	const sends = h.server.sockets[0]!.requests("message");
	assert.deepEqual(
		sends.slice(0, 2).map((r) => [r.id, r.params?.reply_to]),
		[
			["a1", { message_id: "1797550178580" }],
			["a2", undefined],
		],
	);
	assert.equal(sends[2]!.params?.reply_to, undefined);
	assert.match(sends[2]!.id ?? "", /^[0-9a-f-]{36}$/, "no key: a random id, one per operation");
	await h.transport.stop();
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
