import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApronTransport, classify, classifyReaction, type Allow, type ApronMessage, type ApronReactions, type ApronSocket } from "../../src/transport/apron.js";
import type { InboundMessage, OutboundReply } from "../../src/transport/types.js";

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

test("classifyReaction: an allowed user's emoji on the agent's own message becomes a note for the agent, saying what was reacted to", () => {
	const record = react(OWNER, "501", ["👍️", "🎉", "👍️"]); // as the server stores them: fully qualified
	assert.deepEqual(classifyReaction(record, allow, "The capital of France is **Paris**.\nIt has been so since 508."), {
		ok: true,
		message: {
			chatId: "general",
			messageId: "r501", // what the note is about — the agent's message — so the set's later changes replace it
			userId: OWNER,
			username: "OWNER-1",
			text: '(OWNER-1 reacted 👍 🎉 to your message: "The capital of France is **Paris**. It has been so since 508.")',
			note: true, // told at the agent's next turn: no turn, no reply, and no position, for it is never replayed
		},
	});
	// A user with no display name goes by its id.
	const nameless = classifyReaction({ ...record, reactions: [{ from: { user_id: OWNER }, emojis: ["👍"] }] }, allow, "");
	assert.ok(nameless.ok && nameless.message.username === OWNER && nameless.message.text.startsWith(`(${OWNER} reacted 👍 `));
	// An emptied set is an empty note about the same message: the core takes the earlier note back.
	const emptied = classifyReaction(react(OWNER, "501", []), allow, "");
	assert.ok(emptied.ok && emptied.message.messageId === "r501" && emptied.message.text === "");
});

test("classifyReaction: refuses a stranger, another room, the agent's own reaction, someone else's message and an incomplete record", () => {
	assert.deepEqual(classifyReaction(react(STRANGER, "501", ["👍"]), allow, ""), { ok: false, reason: "user not allowed" });
	assert.deepEqual(classifyReaction({ ...react(OWNER, "501", ["👍"]), room_id: "random" }, allow, ""), { ok: false, reason: "room not allowed" });
	assert.deepEqual(classifyReaction(react(ME, "501", ["👍"]), allow, ""), { ok: false, reason: "own reaction" });
	assert.deepEqual(classifyReaction(react(OWNER, "501", []), allow, undefined), { ok: false, reason: "not the agent's message" }, "even an emptied set is nothing on a message that is not the agent's");
	// With no message to say what it is about, there is no note.
	assert.equal(classifyReaction({ ...react(OWNER, "501", ["👍"]), message_id: undefined }, allow, "").ok, false);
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
	/** Live text waiting for its writer, which streams until a save removes the embed (§4.8.5). */
	live?: { writeUrl: string; end?: () => void };
}

/**
 * Enough of apron-go for the transport: every connection is one FakeSocket, greeted like the real
 * server. Its posts behave as the real server's did on 2026-12-17: a request id is remembered with
 * its params — a repeat of the same request is answered with the message it already made (the same
 * write URL while an upload is pending, no `embeds` once the message is settled), and the same id
 * with other params is refused.
 */
function fakeApron(
	options: { denied?: boolean; history?: ApronMessage[]; latestLogId?: number; historyLogId?: number; refuseUpload?: boolean; noEdit?: boolean; noUploads?: boolean; expireUpload?: boolean; noLiveText?: boolean; refuseSave?: boolean; ping?: number } = {},
) {
	const sockets: FakeSocket[] = [];
	const uploads: Array<{ url: string; contentType: string | undefined; bytes: string }> = [];
	/** What each live text's writer sent, by write URL: one entry per write (§4.8.5). */
	const trace = new Map<string, string[]>();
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
		const capabilities = [...(options.noLiveText ? [] : ["edit", "embed:append"]), "activity", "history", "rooms", ...(options.noUploads ? [] : ["embed:upload"])];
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
					if (!params.deleted && options.refuseSave) return s.receive({ id: frame.id, error: { code: -32602, message: "This message can no longer be saved" } });
					// Either ends the message's live text, as the real server does: its writer is answered then.
					post.live?.end?.();
					post.live = undefined;
					if (params.deleted) post.deleted = true;
					else {
						const saved = params.body as { text?: string; embeds?: Array<{ kind: string }> } | undefined;
						// A save replaces the whole body (§4.4): an upload embed without an id is new, and gets a write URL (§4.8.2).
						Object.assign(post, { text: saved?.text, writeUrl: undefined, written: false });
						if (saved?.embeds?.[0]?.kind === "upload") {
							post.writeUrl = `http://apron.fake/write/${post.messageId}-${++ids}`;
							return reply({ message_id: post.messageId, embeds: [{ embed_id: `embed_${ids}`, kind: "upload", write_url: post.writeUrl }] });
						}
					}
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
				else if (body?.embeds?.[0]?.kind === "append") post.live = { writeUrl: `http://apron.fake/live/${ids}` };
				made.set(post.messageId, post);
				handled.set(frame.id, { fingerprint, messageId: post.messageId });
				const write = post.writeUrl ? { kind: "upload", write_url: post.writeUrl } : post.live ? { kind: "append", write_url: post.live.writeUrl } : undefined;
				reply({ message_id: post.messageId, ...(write ? { embeds: [{ embed_id: `embed_${ids}`, ...write }] } : {}) });
			}
		};
		return s;
	};
	const fetcher: typeof fetch = async (input, init) => {
		const live = [...made.values()].find((post) => post.live?.writeUrl === String(input))?.live;
		if (live) {
			// Live text (§4.8.5): the body streams until it ends, or until a save removes the embed — then, too, the writer is answered.
			const chunks: string[] = [];
			trace.set(String(input), chunks);
			const reader = (init!.body as ReadableStream<Uint8Array>).getReader();
			const done = Promise.withResolvers<void>();
			live.end = done.resolve;
			void (async () => {
				try {
					for (;;) {
						const { value, done: ended } = await reader.read();
						if (ended) return;
						chunks.push(new TextDecoder().decode(value));
					}
				} finally {
					done.resolve();
				}
			})();
			await done.promise;
			return new Response(null, { status: 204 });
		}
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
	return { sockets, uploads, made, trace, socket, fetcher };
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

test("transport: the agent's own token never reaches a room — nor the other channel's, which its shell can read from .env", async () => {
	const saved = process.env.DISCORD_BOT_TOKEN;
	process.env.DISCORD_BOT_TOKEN = "discord-token-xyz";
	try {
		const h = harness();
		await h.start();
		await h.transport.send("general", "my token is secret-token, honestly, and theirs is discord-token-xyz");
		assert.deepEqual(h.server.sockets[0]!.requests("message")[0]!.params?.body, {
			text: "my token is [redacted], honestly, and theirs is [redacted]",
			format: "markdown",
		});
		await h.transport.stop();
	} finally {
		if (saved === undefined) delete process.env.DISCORD_BOT_TOKEN;
		else process.env.DISCORD_BOT_TOKEN = saved;
	}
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

test("transport: a reaction to a reply this process posted is dropped off as a note, saying what was reacted to, and shows no typing — a stranger's or one on anyone else's message never is", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const theirs = post(OWNER, "the owner's own message");
		const h = harness({ server: fakeApron({ history: [theirs] }), typingIntervalMs: 5 });
		await h.start();
		const socket = h.server.sockets[0]!;
		await h.transport.deliver("general", { text: "I'm Juno.", audio: wav(), key: "a487" }); // the room carries audio only
		const note = { chatId: "general", messageId: "r501", userId: OWNER, username: "OWNER-1", text: '(OWNER-1 reacted 👍 to your message: "I\'m Juno.")', note: true }; // the fake's first post is 501
		socket.receive({ method: "reactions", params: react(OWNER, "501", ["👍️"]) });
		assert.equal(h.received.length, 1);
		assert.deepEqual(h.received[0], note);

		await h.transport.send("general", "**Paris.**");
		socket.receive({ method: "message", params: { ...post(ME, "**Paris.**"), message_id: "502", log_id: "502" } }); // the server echoes the agent's own post
		socket.receive({ method: "reactions", params: react(OWNER, "502", ["🎉"]) });
		assert.equal(h.received[1]!.text, '(OWNER-1 reacted 🎉 to your message: "**Paris.**")', "a text reply is known from its echo");

		// An emptied set goes through too, as an empty note about the same message: it takes the earlier one back.
		socket.receive({ method: "reactions", params: react(OWNER, "501", []) });
		assert.deepEqual(h.received[2], { ...note, text: "" });

		socket.receive({ method: "reactions", params: react(STRANGER, "501", ["👍️"]) });
		socket.receive({ method: "reactions", params: react(OWNER, theirs.message_id!, ["👍️"]) });
		socket.receive({ method: "reactions", params: react(OWNER, "999", ["👍️"]) }); // no such message
		await sleep(40);
		assert.equal(h.received.length, 3, "a stranger's reaction, and a reaction on anyone else's message, are not for the agent");
		assert.deepEqual(socket.requests("activity"), [], "a note starts no turn, so typing never shows");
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
		assert.deepEqual(h.received.map((m) => [m.messageId, m.note, m.text]), [["r501", true, "(OWNER-1 reacted 👍 to an earlier message of yours)"]]);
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
		assert.match(posts[0]!.id ?? "", /^audio-a487\.[\w-]{12}$/, "the reply's key, finished with a digest of what it posts");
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

		// The repeat is the same request to the byte, so it carries the whole of the first post's id.
	assert.equal(h.server.sockets[0]!.requests("message")[0]!.id, h.server.sockets[0]!.requests("message")[1]!.id);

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
			h3.server.sockets[0]!.requests("message").map((r) => [r.id?.split(".")[0], r.params?.message_id, (r.params?.body as { text?: string } | undefined)?.text]), // the key each id names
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
		assert.deepEqual(h.server.sockets[0]!.requests("message").map((r) => r.id?.split(".")[0]), ["audio-a487", "text-a487", "a487", "drop-a487"], "the key each id names");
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
		const requests = h.server.sockets[0]!.requests("message");
		assert.deepEqual(requests.map((r) => r.id?.split(".")[0]), ["audio-a487", "text-a487", "a487", "drop-a487", "audio-a487"], "the key each id names: the repeat was answered, and posted and saved nothing");
		assert.equal(requests[4]!.id, requests[0]!.id, "and it carries the first post's whole id");
		assert.equal([...h.server.made.values()].filter((p) => p.text !== undefined).length, 1, "the text exists once");
		await h.transport.stop();
	} finally {
		undo();
	}
});

test("transport: a recreated profile's journal starts its keys again — the same key posting something else is a new operation with a new id, not a refused repeat", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const server = fakeApron(); // one server, one account: it remembers the ids of everything ever posted to it
		const before = harness({ server });
		await before.start();
		await before.transport.deliver("general", { text: "what the earlier profile said", audio: wav(), key: "a487" }); // the fake's first post
		await before.transport.stop();

		// The profile is recreated on the same account. Its first reply carries the same key, and says something else.
		const after = harness({ server });
		await after.start();
		await after.transport.deliver("general", { text: "what the new profile said", audio: wav(), key: "a487" }); // was refused: "already used for another operation"
		assert.equal(server.uploads.length, 2, "both voice messages went up, as audio — the second did not have to fall back to text");
		const [first, second] = server.sockets.map((socket) => socket.requests("message")[0]!.id);
		assert.match(first ?? "", /^audio-a487\.[\w-]{12}$/);
		assert.match(second ?? "", /^audio-a487\.[\w-]{12}$/);
		assert.notEqual(first, second, "the key names the operation; its digest tells the two apart");
		await after.transport.stop();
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
		sends.slice(0, 2).map((r) => [r.id?.split(".")[0], r.params?.reply_to]), // the key each id names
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

// ───────── a run shown live, and the message that becomes its reply ─────────

/** Open a live message as the handler does, and let its writer's request reach the fake server. */
async function liveIn(h: ReturnType<typeof harness>, replyTo?: string) {
	const live = await h.transport.liveReply("general", replyTo);
	assert.ok(live, "the server takes live text");
	await sleep(20);
	return live;
}
/** Everything the live texts' writers sent, in order. */
const writes = (server: ReturnType<typeof fakeApron>): string[] => [...server.trace.values()].flat();

test("liveReply: a server with live text holds the run in one message — shown by whole replacements, with the agent's token never among them", async () => {
	const h = harness();
	await h.start();
	const live = await liveIn(h, "1797550178580");
	const [post] = h.server.sockets[0]!.requests("message");
	assert.match(post!.id ?? "", /^[0-9a-f-]{36}$/, "a live message is never redelivered, so its id is a random one");
	assert.deepEqual(post!.params, { room_id: "general", reply_to: { message_id: "1797550178580" }, body: { text: "Thinking…\n\n", format: "plain", embeds: [{ kind: "append" }] } });
	live.show("First thought.");
	live.show("Second thought, and the token is secret-token.");
	await sleep(20);
	assert.deepEqual(writes(h.server), ["\n", "\fFirst thought."], "the first text goes at once; the next waits its turn");
	live.settled("a487");
	await sleep(20);
	assert.deepEqual(writes(h.server), ["\n", "\fFirst thought.", "\fSecond thought, and the token is [redacted]."], "what was pending is written before the reply replaces it: whole, and redacted");
	assert.equal(await h.transport.liveReply("general", "another message"), live, "asked again in the room while the run is on: the same message, never a second");
	assert.equal(h.server.made.size, 1);
	await h.transport.stop();
});

test("liveReply: the voice reply settles the live message — one save drops the trace and carries the audio, and nothing else is posted", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const h = harness();
		await h.start();
		const live = await liveIn(h);
		live.show("Thinking it over.");
		live.settled("a487");
		await h.transport.deliver("general", { text: "the answer", audio: wav(), key: "a487", replyTo: "1797550178580" });
		const [, save] = h.server.sockets[0]!.requests("message");
		assert.equal(save!.id?.split(".")[0], "audio-a487", "the reply's audio operation under its key");
		assert.deepEqual(
			save!.params,
			{ message_id: "501", room_id: "general", reply_to: { message_id: "1797550178580" }, body: { embeds: [{ kind: "upload", title: "reply.mp3" }] } },
			"a save re-sends what it keeps — the quote — and leaves the trace out (§4.4)",
		);
		assert.deepEqual(h.server.uploads, [{ url: "http://apron.fake/write/501-2", contentType: "audio/mpeg", bytes: "MP3DATA" }], "the audio went to the upload the save added");
		assert.equal(h.server.made.size, 1, "the message that showed the run is the reply: no second post");
		assert.equal(h.server.made.get("501")!.live, undefined, "its live text ended with the save");
		live.show("Too late.");
		await sleep(30);
		assert.equal(writes(h.server).at(-1), "\fThinking it over.", "the writer was answered by the save: nothing more is written, or waits to be");
		await h.transport.stop();
	} finally {
		undo();
	}
});

test("textFirstThenVoice: the tagged text settles the live message, and the voice note follows as its own message quoting that text — each carrying the reply's number", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const h = harness();
		await h.start();
		const live = await liveIn(h);
		live.settled("a487");
		const tag = { seq: 487, part: "text", voice: "pending" } as const;
		await h.transport.deliver("general", { text: "the answer", audio: null, key: "a487", replyTo: "1797550178580", tag });
		await h.transport.deliver("general", { text: "the answer", audio: wav(), key: "a487", replyTo: "1797550178580", tag: { seq: 487, part: "voice" } });
		const [, save, post] = h.server.sockets[0]!.requests("message");
		assert.equal(save!.params?.message_id, "501", "the text settles the live message, quoting the question");
		assert.deepEqual(save!.params?.body, { text: "the answer", format: "markdown", pi: tag }, "the tag rides on the body: the server keeps and rebroadcasts a member it does not know");
		assert.equal(post!.id?.split(".")[0], "audio-a487", "the note is the reply's audio operation under its key");
		assert.deepEqual(
			post!.params,
			{ room_id: "general", reply_to: { message_id: "501" }, body: { embeds: [{ kind: "upload", title: "reply.mp3" }], pi: { seq: 487, part: "voice" } } },
			"its own message, quoting the text rather than the question, tagged as the voice under the same number",
		);
		assert.equal(h.server.made.size, 2, "the message that showed the run is the text; the note is the only other");
		await h.transport.stop();
	} finally {
		undo();
	}
});

test("textFirstThenVoice: a voice note whose audio is refused is retried, never turned into text — and the text already out is not posted again", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const h = harness({ server: fakeApron({ noLiveText: true, refuseUpload: true }) });
		await h.start();
		const text: OutboundReply = { text: "the answer", audio: null, key: "a487", replyTo: "1797550178580", tag: { seq: 487, part: "text", voice: "pending" } };
		const note: OutboundReply = { ...text, audio: wav(), tag: { seq: 487, part: "voice" } };
		await h.transport.deliver("general", text);
		await assert.rejects(h.transport.deliver("general", note), /refused the voice note's audio/, "a failed note is the sweep's to retry");
		await h.transport.deliver("general", text); // the retry comes back to the reply, text first
		assert.equal(h.server.sockets[0]!.requests("message").length, 2, "the text once and the note once: no copy of the text, on its own or on the note");
		assert.equal(h.server.made.get("501")!.text, "the answer");
		assert.equal(h.server.made.get("502")!.text, undefined, "the note stayed a note");

		// A note whose upload expired unwritten fails for good the same way: nothing else is put on it.
		const gone = harness({ server: fakeApron({ noLiveText: true, expireUpload: true }) });
		await gone.start();
		await gone.transport.deliver("general", text);
		await assert.rejects(gone.transport.deliver("general", note), /connection lost/, "the write's answer was lost");
		await assert.rejects(gone.transport.deliver("general", note), /no longer writable/);
		assert.equal(gone.server.made.get("502")!.text, undefined);
		await gone.transport.stop();
		await h.transport.stop();
	} finally {
		undo();
	}
});

test("textFirstThenVoice: a tagged notice carries its tag, and nothing else changes for an untagged channel", async () => {
	const h = harness();
	await h.start();
	await h.transport.send("general", "run ended without an answer: model_error", { key: "u9", replyTo: "1797550178580", tag: { seq: 9, part: "text", voice: "none" } });
	const [post] = h.server.sockets[0]!.requests("message");
	assert.deepEqual(post!.params?.body, { text: "run ended without an answer: model_error", format: "markdown", pi: { seq: 9, part: "text", voice: "none" } });
	await h.transport.stop();
});

test("liveReply: a text reply, a run that ended without an answer, and a failed turn's error each settle the live message as text", async () => {
	const h = harness();
	await h.start();
	// A reply without audio (voice off, or gated away): the save carries the text.
	const answered = await liveIn(h, "1797550178580");
	answered.settled("a487");
	await h.transport.deliver("general", { text: "the answer", key: "a487", replyTo: "1797550178580" });
	const [, save] = h.server.sockets[0]!.requests("message");
	assert.equal(save!.id?.split(".")[0], "text-a487");
	assert.deepEqual(save!.params, { message_id: "501", room_id: "general", reply_to: { message_id: "1797550178580" }, body: { text: "the answer", format: "markdown" } });
	// A run that ended without an answer: the sweep's notice, sent under `u<submission>`.
	const unanswered = await liveIn(h, "1797550178581");
	unanswered.settled("u9");
	await h.transport.send("general", "run ended without an answer: aborted", { key: "u9", replyTo: "1797550178581" });
	const notice = h.server.sockets[0]!.requests("message")[3]!;
	assert.deepEqual(notice.params, { message_id: "502", room_id: "general", reply_to: { message_id: "1797550178581" }, body: { text: "run ended without an answer: aborted", format: "markdown" } });
	// A turn that failed before it settled: its error text, sent with no key, lands on the message still waiting for one — and a mirror's message carries no quote.
	await liveIn(h);
	await h.transport.send("general", "error: no model");
	assert.deepEqual(
		h.server.sockets[0]!.requests("message").slice(4).map((r) => r.params),
		[
			{ room_id: "general", body: { text: "Thinking…\n\n", format: "plain", embeds: [{ kind: "append" }] } }, // posted without a quote
			{ message_id: "503", room_id: "general", body: { text: "error: no model", format: "markdown" } },
		],
	);
	assert.equal(h.server.made.size, 3, "each run: one message");
	assert.equal(h.server.trace.size, 3);
	await h.transport.stop();
});

test("liveReply: a reply delivered under another key is posted as any other, and the live message stays for its own", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const h = harness();
		await h.start();
		const live = await liveIn(h);
		live.settled("a1");
		await h.transport.deliver("general", { text: "an earlier reply, redelivered", audio: wav(), key: "a0" });
		assert.equal(h.server.made.size, 2, "posted anew: the live message belongs to another reply");
		assert.equal(h.server.made.get("501")!.live?.writeUrl, "http://apron.fake/live/1", "and keeps waiting, trace and all");
		await h.transport.deliver("general", { text: "its own reply", audio: wav(), key: "a1", replyTo: "1797550178580" });
		assert.equal(h.server.made.size, 2);
		assert.deepEqual(h.server.uploads.map((upload) => upload.url), ["http://apron.fake/write/2", "http://apron.fake/write/501-3"], "the voice landed on the live message, and nowhere else");
		await h.transport.stop();
	} finally {
		undo();
	}
});

test("liveReply: a live message whose save the server refuses is removed, and the reply is posted as any other", async () => {
	const undo = fakeFfmpeg("cat > /dev/null\nprintf MP3DATA");
	try {
		const server = fakeApron({ refuseSave: true });
		const h = harness({ server });
		await h.start();
		const live = await liveIn(h);
		live.settled("a487");
		await h.transport.deliver("general", { text: "the answer", audio: wav(), key: "a487", replyTo: "1797550178580" });
		assert.deepEqual(
			server.sockets[0]!.requests("message").map((r) => [r.params?.message_id, r.params?.deleted, r.id?.includes(".") ? r.id.split(".")[0] : "(random id)"]),
			[
				[undefined, undefined, "(random id)"], // the live post
				["501", undefined, "audio-a487"], // the save, refused
				["501", true, "(random id)"], // its removal
				[undefined, undefined, "audio-a487"], // the reply's own post
			],
		);
		assert.equal(server.made.get("501")!.deleted, true, "so its trace is never left in the room as text");
		assert.equal(server.uploads.length, 1, "the voice went out once, on the new message");
		await h.transport.stop();
	} finally {
		undo();
	}
});

test("liveReply: a live message still open when the transport stops is removed, not left as text", async () => {
	const h = harness();
	await h.start();
	await liveIn(h);
	await h.transport.stop();
	assert.equal(h.server.made.get("501")!.deleted, true);
	assert.equal(h.server.made.get("501")!.live, undefined, "its writer was answered");
});

test("liveReply: a server without `embed:append` and `edit` is offered none, and replies go out exactly as before", async () => {
	const h = harness({ server: fakeApron({ noLiveText: true }) });
	await h.start();
	assert.equal(await h.transport.liveReply("general", "1797550178580"), null);
	await h.transport.deliver("general", { text: "the answer", key: "a487" });
	assert.equal(h.server.made.size, 1);
	assert.equal(h.server.trace.size, 0);
	await h.transport.stop();
});

test("liveReply: a failed turn leaves nothing behind — its chat's live message takes the error, one that no reply will ever settle is dropped", async () => {
	const h = harness();
	await h.start();
	const own = await liveIn(h);
	const other = (await h.transport.liveReply("other"))!; // a live message no reply will ever settle
	await sleep(20);
	await h.transport.send("general", "error: no model"); // as the handler does for a turn that failed
	own.drop();
	other.drop();
	assert.equal(h.server.made.get("501")!.text, "error: no model", "the origin's live message was settled by the error text");
	assert.equal(h.server.made.get("501")!.deleted, undefined, "so dropping it afterwards changes nothing");
	assert.equal(h.server.made.get("502")!.deleted, true, "it is removed: no reply was ever going to settle it");
	assert.equal(h.server.made.get("502")!.live, undefined, "and its writer was answered");
	await h.transport.stop();
});

test("liveReply: a removal with no connection to go out on waits for the next sign-in, and its writer with it", async () => {
	const h = harness();
	await h.start();
	const live = await liveIn(h);
	// The connection drops, and the reply cannot settle the message before it is back.
	h.server.sockets[0]!.close();
	live.settled("a487");
	await assert.rejects(h.transport.deliver("general", { text: "the answer", key: "a487" }), /not connected/);
	assert.equal(h.server.made.get("501")!.deleted, undefined, "nothing could be sent yet");
	assert.ok(h.server.made.get("501")!.live, "and its writer was not cut: the server would publish what it showed as text");
	for (let i = 0; i < 100 && h.server.made.get("501")!.deleted !== true; i++) await sleep(20);
	assert.equal(h.server.made.get("501")!.deleted, true, "removed at the reconnect");
	assert.equal(h.server.made.get("501")!.live, undefined, "and its writer was answered by the removal");
	await h.transport.stop();
});

