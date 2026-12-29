import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { wavToMp3 } from "../audio.js";
import { OWN_MESSAGES_KEPT, reactionNote } from "../notes.js";
import { planReplay, REPLAY_WINDOW_MS } from "../replay.js";
import { allowlist, idList } from "./allow.js";
import { openSocket, type Socket } from "./socket.js";
import { Typing } from "./typing.js";
import type { InboundMessage, LiveReply, OutboundReply, Transport } from "./types.js";

/** The piece of a WebSocket the Apron transport uses; tests inject a fake (`src/transport/socket.ts`). */
export type ApronSocket = Socket;

/** The protocol's error codes the transport acts on (PROTOCOL.md §1.1). */
const DENIED = -32001;
const RETRY_AFTER = -32002;
/** How long the server shows the agent typing after one `activity` frame; refreshed while a turn runs. */
const TYPING_SECONDS = 8;
/** How often a live message replaces what it shows: each write is the whole text, after a form feed (PROTOCOL.md §4.8.5). */
const TRACE_INTERVAL_MS = 1_500;
/** What a live message says until the run's first thinking arrives. */
const TRACE_OPENING = "Thinking…\n\n";
const AGENT = "pi-chatterbox";
const utf8 = new TextEncoder();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** What a named request is for: twelve characters of SHA-256 over its method, its params, and anything else that makes it this operation. */
const digest = (method: string, params: unknown, words: string): string => createHash("sha256").update(JSON.stringify([method, params, words])).digest("base64url").slice(0, 12);

/** A `message` notification's params, as far as the transport reads them. */
export interface ApronMessage {
	message_id?: string;
	log_id?: string;
	room_id?: string;
	from?: { user_id: string; name?: string };
	body?: { text?: string; embeds?: Array<{ url?: string }> };
	deleted?: boolean;
}

/** A `reactions` notification's params (§4.7): who set which emoji on one message. */
export interface ApronReactions {
	log_id?: string;
	message_id?: string;
	room_id?: string;
	/** One element per user, each that user's complete set; a live broadcast carries one. */
	reactions?: Array<{ from?: { user_id: string; name?: string }; emojis?: string[] }>;
}

/** Who may talk, and where the agent lives. */
export interface Allow {
	/** The agent's own user_id: its own posts come back to it and must never be answered. */
	me: string;
	userIds: ReadonlySet<string>;
	roomIds: readonly string[];
	/** A replay of what arrived during a disconnect: there a later snapshot can be a message's first sighting, edited in the gap. */
	replay?: boolean;
}

export type Verdict = { readonly ok: true; readonly message: InboundMessage } | { readonly ok: false; readonly reason: string };

/** Decide whether a broadcast is for the agent, and shape it if so: a new message, in a room it lives in, from an allowed user. */
export function classify(message: ApronMessage, allow: Allow): Verdict {
	const from = message.from;
	if (!from || !allow.me || from.user_id === allow.me) return { ok: false, reason: "own message" };
	// The creation snapshot is the new message (`log_id == message_id`); a later one is an edit, a move or a deletion.
	if (!message.message_id || message.deleted || (!allow.replay && message.log_id !== message.message_id)) return { ok: false, reason: "not a new message" };
	if (!message.room_id || !allow.roomIds.includes(message.room_id)) return { ok: false, reason: "room not allowed" };
	if (!allow.userIds.has(from.user_id)) return { ok: false, reason: "user not allowed" };
	const text = (message.body?.text ?? "").trim();
	if (!text) return { ok: false, reason: "empty" };
	return {
		ok: true,
		message: {
			chatId: message.room_id,
			messageId: message.message_id, // the durable requestId: a replayed message is not run twice
			position: message.log_id,
			userId: from.user_id,
			username: from.name || from.user_id,
			text,
		},
	};
}

/**
 * Decide whether a reaction broadcast is for the agent, and shape it if so: an allowed user, in a room
 * it lives in, changing the emoji on a message of the agent's own. `ownText` is that message's text —
 * "" when none was written down (a voice reply), undefined when the message is not the agent's.
 * What comes out is a note (`InboundMessage.note`): told at the agent's next turn, never answered. An
 * emptied set is an empty note, which takes the earlier one back.
 */
export function classifyReaction(record: ApronReactions, allow: Allow, ownText: string | undefined): Verdict {
	const set = record.reactions?.[0];
	const from = set?.from;
	if (!record.message_id || !from) return { ok: false, reason: "incomplete" };
	if (from.user_id === allow.me) return { ok: false, reason: "own reaction" };
	if (!record.room_id || !allow.roomIds.includes(record.room_id)) return { ok: false, reason: "room not allowed" };
	if (!allow.userIds.has(from.user_id)) return { ok: false, reason: "user not allowed" };
	if (ownText === undefined) return { ok: false, reason: "not the agent's message" };
	const emojis = set.emojis ?? [];
	const username = from.name || from.user_id;
	return {
		ok: true,
		message: {
			chatId: record.room_id,
			messageId: `r${record.message_id}`, // what the note is about — the agent's message — so its later changes replace it
			userId: from.user_id,
			username,
			text: emojis.length ? reactionNote(username, emojis, ownText) : "",
			note: true,
		},
	};
}

/** An error reply to a request, as the transport sees it: the server's message, with its code and data attached. */
interface ServerError extends Error {
	code?: number;
	data?: { retry_after?: number };
}

/** A failed sign-in in the words a person needs. */
export function describe(error: unknown): Error {
	if ((error as ServerError | undefined)?.code === DENIED) {
		return new Error(
			`Apron refused the token (${(error as Error).message}). Mint a fresh one on the server and start again: an aprond-tokens server rewrites tokens/<id> at each start, and an id in its revoke list is signed out for good.`,
			{ cause: error },
		);
	}
	return error instanceof Error ? error : new Error(String(error));
}

export interface ApronOptions {
	/** The server's WebSocket address, `ws://` or `wss://` — for a server whose web page is http://HOST:PORT/, ws://HOST:PORT/ws. */
	url?: string;
	/** The account's token (the `token` sign-in scheme): the one line of its token file on the server. */
	token?: string;
	/**
	 * Apron user ids allowed to talk to the agent. Required, and enforced: the agent can run shell
	 * commands on this machine, so whoever can message it can use them.
	 */
	allowedUserIds: readonly string[];
	/**
	 * The rooms the agent lives in: it joins them at sign-in and answers every message in each. The
	 * first is also where replies to messages from another channel are posted. Required.
	 */
	roomIds: readonly string[];
	/** Injected by tests; defaults to Node's built-in WebSocket. */
	socket?: (url: string) => ApronSocket;
	/** Injected by tests; defaults to the global fetch (an audio reply is an HTTP PUT). */
	fetch?: typeof fetch;
	/** How often to refresh the "typing" indicator; 0 turns it off. Default 6s (one frame shows 8s). */
	typingIntervalMs?: number;
	/** How long to wait before reconnecting after the nth failed connection in a row. Default: 1s doubling to 30s. */
	reconnectMs?: (attempt: number) => number;
}

interface AuthResult {
	you?: { user_id?: string; name?: string };
	/** A rotation: the latest token replaces any earlier one. */
	token?: string;
}
interface PostResult {
	message_id: string;
	embeds?: Array<{ kind: string; write_url?: string }>;
}
/** A room's live message: the writer of its live text and, once its run ended, the key of the reply that settles it. */
interface LiveMessage {
	messageId: string;
	reply: LiveReply;
	key?: string;
	abort: AbortController;
	/** Ends the writer's side for good: no write is scheduled or made after this. */
	halt(): void;
}
interface HistoryResult {
	messages?: ApronMessage[];
	last_log_id?: string;
	latest_log_id?: string;
	/** The oldest position the server still keeps, or null when it keeps none (§4.3.3). */
	history_log_id?: string | null;
	more?: boolean;
}

/**
 * Apron (apron.chat): a self-hosted chat server spoken to over one WebSocket, with JSON frames in the
 * shape of JSON-RPC. The agent signs in with a token, joins its rooms, and receives every message
 * posted in them — its own included, which it ignores — and every reaction, of which it takes notice
 * only when an allowed user changes the emoji on a message of its own.
 *
 * What the server expects of a client, and what it gives back (checked against apron-go/11):
 * ping every `server.ping` seconds, or a connection that fell silent is closed; only joined rooms are
 * delivered; request ids are random, because the server keeps each user's latest ones across
 * connections and refuses a reused id that names another operation; a lost connection is recovered
 * with `history` from the last log position seen; `retry_after` means wait, then send the same
 * request again. Roles are never consulted: on an aprond-tokens server the owner's own account
 * carries the bot role too. The allowlist is the gate.
 */
export class ApronTransport implements Transport {
	readonly name = "apron";
	/** Told to the model each turn, since it shapes how answers should be written. */
	readonly context =
		"Channel: Apron (a self-hosted chat app). Replies render Markdown, and a single line break renders as one. No length limit, so a reply stays one message; keep it as short as the task allows.";

	private readonly url: string;
	private token: string | undefined;
	private readonly allowedUserIds: ReadonlySet<string>;
	private readonly roomIds: readonly string[];
	private readonly connectSocket: (url: string) => ApronSocket;
	private readonly fetcher: typeof fetch;
	private readonly typingIntervalMs: number;
	private readonly reconnectMs: (attempt: number) => number;

	private onMessage: ((msg: InboundMessage) => Promise<void>) | null = null;
	private onEnd: (() => void) | null = null;
	private socket: ApronSocket | null = null;
	/** Requests sent and not yet answered, by id; a closed connection rejects them all. */
	private readonly pending = new Map<string, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
	/** The sign-in of the connection being opened; null once it settled (and throughout a background reconnect). */
	private ready: ReturnType<typeof Promise.withResolvers<void>> | null = null;
	private me = "";
	/** Whether this server takes uploads (`embed:upload`). Without them Apron carries no voice. */
	private uploads = true;
	private signedIn = false;
	private everConnected = false;
	private stopped = false;
	private denied = false;
	private attempts = 0;
	private retryAfterMs = 0;
	/** The last log position seen on a live connection: a reconnect pages `history` forward from here. */
	private lastLogId = 0;
	/** Message ids handed over live in this process, so a replay never hands them over twice. */
	private readonly handedOver = new Set<string>();
	/** The agent's own messages by id and their text ("" for audio), so a reaction on one can say what it was put on. */
	private readonly mine = new Map<string, string>();
	/** By a reply's key, the message carrying its text — the one its voice note quotes. Only a text a voice will follow is kept. */
	private readonly texts = new Map<string, string>();
	private pingTimer: ReturnType<typeof setInterval> | undefined;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	/** Each room's typing indicator: on while a turn runs there, sent again every few seconds (src/transport/typing.ts). */
	private readonly typing: Typing;
	/** Each room's live message — the run's trace, which its reply settles. At most one per room: runs are sequential. */
	private readonly live = new Map<string, LiveMessage>();
	/** Whether this server takes live text (`embed:append`, and `edit` to end it with a save): a run can then be shown while it is made. */
	private liveText = true;
	/** Live messages to remove whose removal had no connection to go out on: sent at the next sign-in. */
	private readonly undropped = new Map<string, LiveMessage>();

	constructor(options: ApronOptions) {
		this.url = options.url?.trim() ?? "";
		let protocol: string | undefined;
		try {
			protocol = new URL(this.url).protocol;
		} catch {}
		if (protocol !== "ws:" && protocol !== "wss:") {
			throw new Error(
				`ApronTransport: APRON_URL must be the server's WebSocket address, ws:// or wss:// — for a server whose web page is http://HOST:PORT/ it is ws://HOST:PORT/ws (got ${JSON.stringify(this.url)})`,
			);
		}
		this.token = options.token?.trim() || undefined;
		if (!this.token) {
			throw new Error("ApronTransport: APRON_TOKEN is not set. It is the one line of the bot's token file on the server (tokens/<id>); APRON_TOKEN_FILE can name that file instead.");
		}
		this.allowedUserIds = allowlist(
			options.allowedUserIds,
			"ApronTransport",
			"APRON_ALLOWED_USER_IDS",
			"Apron user ids",
			"Yours is your account's user_id on the server (on an aprond-tokens server: its entry in [tokens] id).",
		);
		this.roomIds = idList(options.roomIds.join(" "));
		if (this.roomIds.length === 0) {
			throw new Error(
				"ApronTransport: APRON_ROOM_IDS is empty. Name the rooms the agent lives in: it answers every message in each, and the first is where replies to messages from another channel are posted.",
			);
		}
		this.connectSocket = options.socket ?? openSocket;
		this.fetcher = options.fetch ?? fetch;
		this.typingIntervalMs = options.typingIntervalMs ?? (TYPING_SECONDS - 2) * 1000;
		this.reconnectMs = options.reconnectMs ?? ((attempt) => Math.min(30_000, 1000 * 2 ** (attempt - 1)));
		this.typing = new Typing(
			this.typingIntervalMs,
			(room_id) => void this.notify("activity", { room_id, typing: TYPING_SECONDS }),
			(room_id) => void this.notify("activity", { room_id, typing: 0 }),
		);
	}

	/**
	 * Voice replies are on when `POCKET_TTS_URL` is set (see tts.ts); this reads the rest. The token
	 * comes from APRON_TOKEN, or from the file APRON_TOKEN_FILE names — the server rewrites that file
	 * at each of its starts, so naming it survives a re-mint.
	 */
	static fromEnv(): ApronTransport {
		const file = process.env.APRON_TOKEN_FILE?.trim();
		let token = process.env.APRON_TOKEN?.trim();
		if (!token && file) {
			try {
				token = readFileSync(file, "utf8").trim();
			} catch (error) {
				throw new Error(`ApronTransport: cannot read APRON_TOKEN_FILE ${file}: ${error instanceof Error ? error.message : error}`);
			}
		}
		return new ApronTransport({
			url: process.env.APRON_URL,
			token,
			allowedUserIds: idList(process.env.APRON_ALLOWED_USER_IDS),
			roomIds: idList(process.env.APRON_ROOM_IDS),
		});
	}

	/** Connect and sign in. Resolves once the rooms are joined; rejects when this attempt fails. */
	async start(onMessage: (msg: InboundMessage) => Promise<void>, onEnd?: () => void): Promise<void> {
		this.onMessage = onMessage;
		this.onEnd = onEnd ?? null;
		await this.open();
	}

	get voice(): boolean {
		return this.uploads;
	}

	/** The reply's text settles the live message at once; the voice note follows as its own message. */
	readonly textFirstThenVoice = true;

	async send(chatId: string, text: string, reply?: Pick<OutboundReply, "key" | "replyTo" | "tag">): Promise<void> {
		const open = this.take(chatId, reply?.key);
		if (open) {
			// The room's live message becomes this text: a run that ended without an answer, or the error of a failed turn.
			if (await this.keepText(chatId, { ...reply, text }, open.messageId)) this.textSettled(reply, open.messageId);
			return;
		}
		const posted = await this.request<PostResult>("message", { ...this.addressing(chatId, reply), body: this.tagged(reply, { text: this.redact(text), format: "markdown" }) }, reply?.key);
		this.textSettled(reply, posted.message_id);
	}

	/**
	 * The body of a tagged reply's message (`OutboundReply.tag`, a textFirstThenVoice channel's):
	 * what a client pairs a reply's text with its voice note by. Apron keeps and rebroadcasts the
	 * members of a body it does not know, so this needs nothing of the server.
	 */
	private tagged(reply: Pick<OutboundReply, "tag"> | undefined, body: Record<string, unknown>): Record<string, unknown> {
		return reply?.tag ? { ...body, pi: reply.tag } : body;
	}

	/** A reply whose voice will follow: the message its text landed on, for the voice note to quote. */
	private textSettled(reply: Pick<OutboundReply, "key" | "tag"> | undefined, messageId: string | undefined): void {
		if (reply?.tag?.part !== "text" || reply.tag.voice !== "pending" || !reply.key || !messageId) return;
		this.texts.set(reply.key, messageId);
		if (this.texts.size > OWN_MESSAGES_KEPT) this.texts.delete(this.texts.keys().next().value!);
	}

	/**
	 * A message that shows the run while it is made and becomes its reply (`LiveReply`). One post
	 * holding live text (§4.8.5), quoting what it answers; when the reply is delivered under the key
	 * `settled` names, `deliver`/`send` save that message instead of posting — a save may leave live
	 * text out and add an upload, whose write URL its result carries (checked on apron-go,
	 * 2026-12-18). The upload is added there, never here: an unused write URL expires in five
	 * minutes, and a run with tools outlasts that. Nothing here may cost the reply: a live message
	 * that cannot take it is deleted, and the reply goes out as any other.
	 *
	 * shortcut: a process killed mid-turn leaves the trace it was showing as an ordinary message,
	 * nothing being left to remove it; sweep the room's log at boot if that ever shows.
	 */
	async liveReply(chatId: string, replyTo?: string): Promise<LiveReply | null> {
		if (!this.liveText) return null;
		const open = this.live.get(chatId);
		if (open) return open.reply; // a message queued behind a running one shows nothing of its own
		const posted = await this.request<PostResult>("message", { ...this.addressing(chatId, { replyTo }), body: { text: TRACE_OPENING, format: "plain", embeds: [{ kind: "append" }] } });
		const writeUrl = posted.embeds?.[0]?.write_url;
		if (!writeUrl) {
			console.warn("[apron] the server took the live message but returned no write URL for its text; the run is not shown live");
			return null;
		}
		return this.writeTrace(chatId, posted.message_id, writeUrl).reply;
	}

	/**
	 * Open the writer of a live message's text. Each write is a form feed and then the whole text to
	 * show, which replaces what readers see, so the server keeps only the last of it and every write
	 * can be redacted whole — the token may be anywhere in a run's thinking.
	 */
	private writeTrace(chatId: string, messageId: string, writeUrl: string): LiveMessage {
		const open: LiveMessage = { messageId, abort: new AbortController(), reply: undefined!, halt: () => {} };
		let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
		let wanted = "";
		let last = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let ended = false; // the server ended the text; the message still takes the reply
		const flush = (): void => {
			clearTimeout(timer);
			timer = undefined;
			last = Date.now();
			if (ended) return;
			try {
				controller!.enqueue(utf8.encode(`\f${this.redact(wanted)}`));
			} catch {
				ended = true;
			}
		};
		const body = new ReadableStream<Uint8Array>({
			start: (stream) => {
				controller = stream;
				stream.enqueue(utf8.encode("\n")); // the write starts with the first byte, and the embed gets the url readers follow
			},
		});
		// Node's fetch takes `duplex: "half"` with a streaming body; the installed RequestInit type has no such field.
		const streaming: RequestInit & { duplex: "half" } = { method: "PUT", headers: { "Content-Type": "text/plain; charset=utf-8" }, body, duplex: "half", signal: open.abort.signal };
		void this.fetcher(writeUrl, streaming).then(
			(response) => {
				ended = true; // the reply's save ended it; anything else is worth a line
				if (!response.ok) console.warn(`[apron] the run's live text was refused (HTTP ${response.status}); its reply goes out as its own message`);
			},
			() => {
				ended = true;
			},
		);
		open.reply = {
			show: (text) => {
				if (ended) return;
				wanted = text;
				const since = Date.now() - last;
				if (since >= TRACE_INTERVAL_MS) flush();
				else timer ??= setTimeout(flush, TRACE_INTERVAL_MS - since);
			},
			settled: (key) => {
				if (this.live.get(chatId) === open) open.key ??= key;
				if (timer) flush(); // the last of the trace stays up until the reply replaces it
			},
			drop: () => {
				if (this.live.get(chatId) !== open) return; // settled already, or being settled
				this.live.delete(chatId);
				void this.abandon(chatId, open, "no reply will settle it");
			},
		};
		open.halt = () => {
			clearTimeout(timer);
			timer = undefined;
			ended = true;
		};
		this.live.set(chatId, open);
		return open;
	}

	/**
	 * The room's live message, when this outgoing text is what settles it, taken out of the room's
	 * slot: the reply delivered under the key its run settled with — or, with no key, the error a
	 * failed turn sends while the slot still waits for one.
	 */
	private take(chatId: string, key?: string): LiveMessage | undefined {
		const open = this.live.get(chatId);
		if (!open || (key ? open.key !== key : open.key !== undefined)) return undefined;
		this.live.delete(chatId);
		open.halt(); // the reply's save ends the text and replaces it: nothing more is written, or waits to be
		return open;
	}

	/** A live message that will not take its reply is deleted, so its trace is never left in the room as text. Best-effort: it never throws. */
	private async abandon(chatId: string, open: LiveMessage, why: string): Promise<void> {
		open.halt();
		console.error(`[apron] the live message is removed (${why}); its reply goes out as its own message`);
		await this.remove(chatId, open);
	}

	/**
	 * Delete a live message. Its writer is cut only once the removal is on the wire, or has nowhere
	 * to go: a writer that disappears makes the server publish what it showed as ordinary text.
	 * Without a connection the removal waits for the next sign-in, and the writer with it.
	 */
	private async remove(chatId: string, open: LiveMessage): Promise<void> {
		if (!this.socket) {
			this.undropped.set(chatId, open);
			return;
		}
		await this.request("message", { message_id: open.messageId, room_id: chatId, deleted: true }).catch(() => {});
		open.abort.abort();
	}

	/**
	 * Voice reply. Apron has no voice bubble: the reply is an upload embed that the client plays with
	 * its own player (the server describes it as `og.audio`). The post returns a one-time write URL,
	 * and the bytes go there by PUT. MP3 rather than Discord's OGG/Opus, which WebKit will not play;
	 * without an MP3 encoder the WAV goes up as it is.
	 */
	/**
	 * Settle a reply as one message. With audio, the message is posted with an `upload` embed and the
	 * bytes go to the write URL the result carries (MP3: Apron has no voice bubble, and MP3 is the one
	 * codec every player takes). A server that refuses them keeps the post, so the text is saved onto
	 * that same message — never an empty bubble, and a second message only if the server cannot edit.
	 *
	 * The post's request id comes from the reply's key, and the server answers a repeat of it with the
	 * message it already made (checked on apron-go/11, 2026-12-17): the same write URL while the audio
	 * is still pending, and no `embeds` once the message is settled. So a reply redelivered after a
	 * crash posts once. A repeat is the same request to the byte, so it carries the same id (`request`).
	 */
	async deliver(chatId: string, reply: OutboundReply): Promise<void> {
		const { text, audio } = reply;
		// A text a voice follows, delivered again, is already out: the sweep retries a reply whose voice
		// note failed, and the text's first settle was a save, which a post would not dedupe against.
		if (reply.tag?.part === "text" && reply.key && this.texts.has(reply.key)) return;
		const open = this.take(chatId, reply.key);
		if (open) {
			// The room's live message becomes the reply: a save that leaves its trace out and carries the voice instead.
			try {
				if (audio && this.uploads) return await this.voiceReply(chatId, reply, open.messageId);
				if (await this.keepText(chatId, reply, open.messageId)) this.textSettled(reply, open.messageId);
				return;
			} catch (error) {
				await this.abandon(chatId, open, `it could not take its reply: ${error instanceof Error ? error.message : error}`);
			}
		}
		if (!audio) return this.send(chatId, text, reply);
		if (!this.uploads) {
			console.warn("[apron] this server takes no uploads; the reply goes out as text");
			return this.send(chatId, text, reply);
		}
		await this.voiceReply(chatId, reply);
	}

	/**
	 * The voice reply: one message carrying only an upload embed — posted here, or already in the
	 * room as `messageId`, the live one, which a save turns into it — then the audio by PUT. A write
	 * the server refuses keeps the text on that message (`keepText`).
	 */
	private async voiceReply(chatId: string, reply: OutboundReply, messageId?: string): Promise<void> {
		const { text, audio, key } = reply;
		// The voice note of a reply whose text is already out (a textFirstThenVoice channel): it quotes
		// that text, and nothing of it falls back to text — the reply is on the record; this is owed audio.
		const note = reply.tag?.part === "voice";
		let bytes = audio!.data;
		let type = audio!.mimeType;
		let name = audio!.name;
		try {
			bytes = await wavToMp3(audio!.data);
			type = "audio/mpeg";
			name = "reply.mp3";
		} catch (error) {
			console.error("[apron] MP3 encoding failed, uploading the WAV as it is:", error instanceof Error ? error.message : error);
		}
		const posted = await this.request<PostResult>(
			"message",
			{
				...(messageId ? { message_id: messageId } : {}),
				...this.addressing(chatId, note && key ? { ...reply, replyTo: this.texts.get(key) ?? reply.replyTo } : reply),
				body: this.tagged(reply, { embeds: [{ kind: "upload", title: name }] }),
			},
			key && `audio-${key}`,
			text,
		);
		this.own(posted.message_id, text); // the room never sees this text, so no echo of the post can tell what was said
		const writeUrl = posted.embeds?.[0]?.write_url;
		if (!writeUrl) {
			if (!key) throw new Error("Apron took the message but returned no upload URL for its audio");
			if (note) {
				// The note is owed its audio and nothing else: either it landed, or the upload is no longer
				// writable and the sweep retries a reply whose voice will not come.
				if (await this.settled(chatId, posted.message_id)) return;
				throw new Error("Apron took the voice note but its upload is no longer writable");
			}
			// A repeat the server already answered. The message is usually settled — the audio landed, or an
			// earlier attempt put the text there. If the upload expired unwritten, settle it now.
			if (!(await this.settled(chatId, posted.message_id))) await this.keepText(chatId, reply, posted.message_id);
			return;
		}
		let response: Response;
		try {
			response = await this.fetcher(writeUrl, { method: "PUT", headers: { "Content-Type": type }, body: Buffer.from(bytes) });
		} catch (error) {
			// The write's answer was lost. The audio may have landed: ask the room before treating this as a
			// failure, or the text would go out beside a voice message that is already there.
			if (await this.settled(chatId, posted.message_id).catch(() => false)) return;
			throw error;
		}
		if (response.ok) return;
		if (note) {
			// Nothing to keep as text: the reply's text is already out. The message stays for the sweep's
			// retry — the server hands the same write URL back while the upload is pending.
			// shortcut: given up after its retries, the empty note stays in the room; remove it when that shows.
			throw new Error(`Apron refused the voice note's audio (HTTP ${response.status} ${(await response.text()).slice(0, 200)})`);
		}
		console.error(`[apron] audio refused (HTTP ${response.status} ${(await response.text()).slice(0, 200)}); keeping the reply as text`);
		await this.keepText(chatId, reply, posted.message_id);
	}

	/**
	 * The audio did not land on `messageId`, so that message becomes the text reply. A server with
	 * `edit` takes a save. One without it gets the text as its own message first, and only then has the
	 * empty post removed — never the other way round, or a crash between the two would lose the reply.
	 */
	private async keepText(chatId: string, reply: OutboundReply, messageId: string): Promise<boolean> {
		const saved = await this.request("message", { message_id: messageId, ...this.addressing(chatId, reply), body: this.tagged(reply, { text: this.redact(reply.text), format: "markdown" }) }, reply.key && `text-${reply.key}`)
			.then(() => true, () => false);
		if (saved) return true;
		await this.send(chatId, reply.text, reply);
		await this.request("message", { message_id: messageId, room_id: chatId, deleted: true }, reply.key && `drop-${reply.key}`).catch(() => {});
		return false;
	}

	/**
	 * Whether a message already carries its settled reply — its audio, its text, or a removal, since the
	 * ladder removes a message only after its text went out — read from the room's newest records. A
	 * message too old to be among them was posted long enough ago to count.
	 */
	private async settled(chatId: string, messageId: string): Promise<boolean> {
		const newest = await this.snapshot(chatId, messageId);
		return !newest || newest.deleted === true || Boolean(newest.body?.embeds?.[0]?.url || newest.body?.text);
	}

	/** A message's newest snapshot among the room's newest records; undefined when it is older than they are. */
	private async snapshot(chatId: string, messageId: string): Promise<ApronMessage | undefined> {
		const page = await this.request<HistoryResult>("history", { room_id: chatId, limit: 200 });
		return (page.messages ?? []).filter((m) => m.message_id === messageId).at(-1); // ascending: the last is the newest
	}

	/** One of the agent's own messages, by id, with what it said ("" for audio). The newest are kept; an older one is read back from the room. */
	private own(messageId: string | undefined, text: string): void {
		if (!messageId) return;
		this.mine.set(messageId, text);
		if (this.mine.size > OWN_MESSAGES_KEPT) this.mine.delete(this.mine.keys().next().value!);
	}

	/**
	 * A reaction broadcast: for the agent when an allowed user changes the emoji on a message of its
	 * own (`classifyReaction`) — a note, so nothing runs here. Which messages are its own is what this
	 * process posted; one posted before the last start is looked up in the room's records.
	 */
	private reacted(record: ApronReactions): void {
		if (this.stopped || !this.onMessage) return;
		const allow = { me: this.me, userIds: this.allowedUserIds, roomIds: this.roomIds };
		const decide = (ownText: string | undefined): void => {
			const verdict = classifyReaction(record, allow, ownText);
			if (verdict.ok) this.handOver(verdict.message);
		};
		const posted = record.message_id ? this.mine.get(record.message_id) : undefined;
		if (posted !== undefined || !record.message_id || !record.room_id) return decide(posted);
		void this.snapshot(record.room_id, record.message_id)
			.then((newest) => decide(newest?.from?.user_id === this.me ? newest.body?.text?.trim() ?? "" : undefined))
			.catch(() => decide(undefined)); // the room cannot be read: nothing is known of this message
	}

	/**
	 * The parts of a post that say where it lands and, when it answers exactly one message of this
	 * channel, what it answers. Apron message ids are the log positions of their creation — digits — so
	 * a folded batch ("first..last"), or a message of another channel, is not quoted.
	 */
	private addressing(chatId: string, reply?: Pick<OutboundReply, "key" | "replyTo" | "tag">): { room_id: string; reply_to?: { message_id: string } } {
		return { room_id: chatId, ...(reply?.replyTo && /^\d+$/.test(reply.replyTo) ? { reply_to: { message_id: reply.replyTo } } : {}) };
	}

	/**
	 * The agent has a shell, and each credential is a file on its disk — this token, and the other
	 * channel's in `.env`. None of them may reach a room, in a reply or in a run's thinking.
	 */
	private redact(text: string): string {
		for (const secret of [this.token, process.env.DISCORD_BOT_TOKEN]) if (secret) text = text.split(secret).join("[redacted]");
		return text;
	}

	/** The inference turn is over: typing stops before delivery work (the voice upload), as on Discord. */
	endTyping(chatId: string): void {
		this.typing.end(chatId);
	}

	async stop(): Promise<void> {
		this.stopped = true;
		clearTimeout(this.reconnectTimer);
		clearInterval(this.pingTimer);
		// A live message still open has no reply coming in this process: removed now, while the socket is up, so its trace is not left as text.
		await Promise.all([...this.live].map(([chatId, open]) => this.abandon(chatId, open, "its run was unfinished at stop")));
		for (const open of this.undropped.values()) open.abort.abort(); // nothing can remove them now; their text ends with this process
		this.typing.endAll(); // one last "typing: 0" while the socket is open
		this.ready?.reject(new Error("Apron transport stopped"));
		this.ready = null;
		const socket = this.socket;
		this.socket = null; // first, so its "close" event knows it is not a loss
		socket?.close();
		this.failPending();
	}

	/** Open a connection and sign in; the returned promise settles with the sign-in. */
	private open(): Promise<void> {
		const ready = Promise.withResolvers<void>();
		this.ready = ready;
		this.signedIn = false;
		let socket: ApronSocket;
		try {
			socket = this.connectSocket(this.url);
		} catch (error) {
			ready.reject(error instanceof Error ? error : new Error(String(error)));
			return ready.promise;
		}
		this.socket = socket;
		socket.on("message", (data) => void this.receive(data));
		socket.on("error", () => {}); // a failed connection follows with "close"
		socket.on("close", () => this.closed(socket));
		return ready.promise;
	}

	private receive(data: string): void {
		let frame: { id?: string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: { retry_after?: number } } };
		try {
			frame = JSON.parse(data);
		} catch {
			return;
		}
		if (!frame || typeof frame !== "object") return;
		if (frame.id !== undefined) {
			const waiter = this.pending.get(frame.id);
			if (waiter) {
				this.pending.delete(frame.id);
				if (frame.error) waiter.reject(Object.assign(new Error(frame.error.message), { code: frame.error.code, data: frame.error.data }));
				else waiter.resolve(frame.result ?? {});
			}
		}
		if (frame.method === "server") void this.greeted(frame.params as { auth?: string[]; title?: string; ping?: number });
		else if (frame.method === "message") this.broadcast(frame.params as ApronMessage);
		else if (frame.method === "reactions") this.reacted(frame.params as ApronReactions);
		else if (frame.error && frame.id === undefined) {
			// Not a reply: the server refusing the connection itself, such as at capacity. It may close after one.
			if (frame.error.data?.retry_after) this.retryAfterMs = frame.error.data.retry_after * 1000;
			console.warn(`[apron] server error: ${frame.error.message}`);
			this.socket?.close();
		}
	}

	private async greeted(server: { auth?: string[]; title?: string; ping?: number; capabilities?: string[] }): Promise<void> {
		clearInterval(this.pingTimer);
		if (this.uploads && !server.capabilities?.includes("embed:upload")) {
			this.uploads = false;
			console.warn('apron: this server does not advertise "embed:upload": it takes no audio, so voice replies go out as text here');
		}
		if (this.liveText && !(server.capabilities?.includes("embed:append") && server.capabilities?.includes("edit"))) {
			this.liveText = false;
			console.warn('apron: this server does not advertise "embed:append" with "edit": a run is not shown live here');
		}
		if (server.ping) {
			this.pingTimer = setInterval(() => this.notify("ping"), server.ping * 1000);
			this.pingTimer.unref();
		}
		if (this.signedIn) return; // the server may greet again on a connection; sign-in runs once
		this.signedIn = true;
		if (!server.auth?.includes("token")) {
			return this.refuse(new Error(`the Apron server at ${this.url} takes no token sign-in (it offers: ${server.auth?.join(", ") || "nothing"})`));
		}
		const reconnecting = this.everConnected;
		try {
			const result = await this.request<AuthResult>("auth", { scheme: "token", token: this.token, agent: AGENT });
			if (result.token) this.token = result.token;
			this.me = result.you?.user_id ?? "";
			this.attempts = 0;
			console.log(`apron: signed in as ${result.you?.name || this.me} (${this.me})${server.title ? ` on "${server.title}"` : ""}${reconnecting ? " — reconnected" : ""}`);
			await this.joinRooms();
			for (const [chatId, waiting] of this.undropped) {
				// A removal that had no connection when it was due.
				this.undropped.delete(chatId);
				await this.remove(chatId, waiting);
			}
			this.everConnected = true;
			this.ready?.resolve();
			this.ready = null;
			if (reconnecting) await this.catchUp().catch((error) => console.error("[apron] could not catch up on what arrived while disconnected:", error instanceof Error ? error.message : error));
		} catch (error) {
			this.refuse(error);
		}
	}

	/** Join the configured rooms: only joined rooms are delivered, and one failed join must not stop the others. */
	private async joinRooms(): Promise<void> {
		const results = await Promise.allSettled(this.roomIds.map((room) => this.request("room_join", { room_id: room })));
		for (const [i, result] of results.entries()) {
			if (result.status === "rejected") console.error(`[apron] could not join room ${this.roomIds[i]}: ${result.reason.message}`);
		}
		console.log(`apron: answering every message in ${this.roomIds.length} room${this.roomIds.length === 1 ? "" : "s"}: ${this.roomIds.join(", ")}`);
	}

	/**
	 * What arrived while the agent was away, for the core to answer in a few bounded turns
	 * (src/replay.ts). `since` is the newest position it took in; undefined is a first boot, which
	 * only takes a baseline: the channel's newest position, so nothing older is ever replayed.
	 * Only the last REPLAY_WINDOW_MS is read — log ids are commit times in
	 * epoch milliseconds, so a time bound is a log bound — and nothing handed over live is repeated.
	 */
	async missed(since: string | undefined): Promise<{ messages: InboundMessage[]; position: string }> {
		const now = Date.now();
		const from = since === undefined ? now : Math.max(Number(since) + 1, now - REPLAY_WINDOW_MS);
		const { messages, position, floor } = await this.collect(from);
		// A server discards old history (§4.3.3). Say so when it no longer reaches back to the cursor,
		// rather than answer as if nothing in between had gone missing.
		if (since !== undefined && floor > Number(since)) console.warn(`[apron] the server keeps history only from ${floor}, past the replay position ${since}: what arrived in between cannot be read`);
		return { messages, position };
	}

	/** A reconnect: the same, from the last position seen on the live connection. */
	private async catchUp(): Promise<void> {
		const { messages } = await this.collect(Math.max(this.lastLogId + 1, Date.now() - REPLAY_WINDOW_MS));
		for (const turn of planReplay(messages)) this.handOver(turn);
	}

	/**
	 * Everything after a log position, as one ascending log over every joined room (§4.3), keeping
	 * each message's latest snapshot. `after` is inclusive, so callers start one past where they mean.
	 */
	private async collect(after: number): Promise<{ messages: InboundMessage[]; position: string; floor: number }> {
		const latest = new Map<string, ApronMessage>();
		let position = 0;
		let floor = 0; // unknown until a page says
		for (;;) {
			const page = await this.request<HistoryResult>("history", { after: String(after), limit: 1000 });
			for (const message of page.messages ?? []) if (message.message_id) latest.set(message.message_id, message);
			// The channel's own positions only — never this process's clock, which may run ahead of the server's.
			for (const message of page.messages ?? []) position = Math.max(position, Number(message.log_id) || 0);
			position = Math.max(position, Number(page.latest_log_id) || 0, Number(page.last_log_id) || 0);
			floor = Number(page.history_log_id) || 0;
			if (!page.more || page.last_log_id === undefined) break;
			after = Number(page.last_log_id) + 1;
		}
		this.lastLogId = Math.max(this.lastLogId, position);
		const messages: InboundMessage[] = [];
		if (this.stopped || !this.onMessage) return { messages, position: String(position), floor };
		for (const message of latest.values()) {
			if (this.handedOver.has(message.message_id!)) continue; // it arrived live while this boot was reading
			const verdict = classify(message, { me: this.me, userIds: this.allowedUserIds, roomIds: this.roomIds, replay: true });
			if (verdict.ok) messages.push(verdict.message);
		}
		return { messages, position: String(position), floor };
	}

	/** A message broadcast live: new messages only, never the agent's own posts — which are remembered, for a reaction on one. */
	private broadcast(message: ApronMessage): void {
		if (!message) return;
		this.lastLogId = Math.max(this.lastLogId, Number(message.log_id) || 0);
		if (message.from?.user_id === this.me && message.message_id) {
			// The agent's own post: a text, or text saved onto an audio one. A snapshot without text leaves what is known.
			const text = message.body?.text?.trim();
			if (text || !this.mine.has(message.message_id)) this.own(message.message_id, text ?? "");
			return;
		}
		if (this.stopped || !this.onMessage) return;
		const verdict = classify(message, { me: this.me, userIds: this.allowedUserIds, roomIds: this.roomIds });
		if (!verdict.ok) {
			if (verdict.reason === "user not allowed") console.warn(`[apron] ignored ${message.from?.user_id} in ${message.room_id}: not in APRON_ALLOWED_USER_IDS`);
			return;
		}
		this.handedOver.add(verdict.message.messageId);
		this.handOver(verdict.message);
	}

	/** One message, or one folded turn of missed ones, to the agent: typing shows until its turn ends. A note is only dropped off: nothing runs, so nothing shows. */
	private handOver(message: InboundMessage): void {
		const { chatId } = message;
		if (!message.note) this.typing.start(chatId);
		void this.onMessage!(message).catch((error) => {
			this.endTyping(chatId); // send() never came
			console.error("[apron] handler failed:", error);
		});
	}

	private closed(socket: ApronSocket): void {
		if (this.socket !== socket) return; // stopped, or an old connection closing after a new one opened
		const ready = this.ready;
		this.ready = null;
		this.socket = null;
		clearInterval(this.pingTimer);
		this.typing.endAll();
		this.failPending();
		ready?.reject(new Error(`could not connect to the Apron server at ${this.url}`));
		if (this.stopped) return;
		if (this.denied) {
			// After `denied` a client does not reconnect: it waits for a person to act. At the first sign-in the start's rejection says so.
			if (this.everConnected) {
				console.error("[apron] the server refused the token; not reconnecting — mint a fresh one and restart");
				this.onEnd?.();
			}
			return;
		}
		const delay = this.retryAfterMs || this.reconnectMs(++this.attempts);
		this.retryAfterMs = 0;
		console.warn(`[apron] connection lost; reconnecting in ${Math.round(delay / 1000)} s`);
		this.reconnectTimer = setTimeout(() => void this.open().catch(() => {}), delay);
	}

	/** Fail the sign-in being opened and close the connection; a refused token also ends reconnecting. */
	private refuse(error: unknown): void {
		if ((error as ServerError | undefined)?.code === DENIED) this.denied = true; // the server's own error: describe() re-words it
		this.ready?.reject(describe(error));
		this.ready = null;
		this.socket?.close();
	}

	private failPending(): void {
		for (const waiter of this.pending.values()) waiter.reject(new Error("Apron connection closed"));
		this.pending.clear();
	}

	/** A notification. `ping` goes out as exactly `{"method":"ping"}`, as the protocol asks. */
	private notify(method: string, params?: unknown): void {
		this.socket?.send(JSON.stringify({ method, ...(params === undefined ? {} : { params }) }));
	}

	private call<T>(method: string, params: unknown, id: string): Promise<T> {
		const socket = this.socket;
		if (!socket) return Promise.reject(new Error("Apron is not connected"));
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve: (result) => resolve(result as T), reject });
			socket.send(JSON.stringify({ method, id, params }));
		});
	}

	/**
	 * A request that waits out a rate limit: the same id, method and params go out again after `retry_after`.
	 *
	 * An id the caller passes names an operation — a reply's key — and is finished with a digest of
	 * what the request is for: its method, its params and `words`. A reply redelivered is the same
	 * request, so it keeps its id and the server answers it from the message it already made. Anything
	 * else under that name is another operation and takes another id, as the protocol requires of a
	 * new one (§1.2): a recreated profile's journal starts its keys again from `a11`, and the server
	 * remembers the old ones by account — across connections, and across its own restarts.
	 *
	 * `words` is the reply's text for a post whose params do not carry it — an audio post, whose
	 * words travel in the upload. Without it two different replies under one key would be one request
	 * to the server, and the second would be answered as already posted and never go out.
	 */
	private async request<T = Record<string, never>>(method: string, params: unknown, id?: string, words = ""): Promise<T> {
		// One id per call, named or random: the server keeps each user's latest ids across connections and refuses a reused one.
		const name = id ? `${id}.${digest(method, params, words)}` : randomUUID();
		for (;;) {
			try {
				return await this.call<T>(method, params, name);
			} catch (error) {
				const retry = (error as ServerError).data?.retry_after;
				if ((error as ServerError).code !== RETRY_AFTER || !retry) throw error;
				console.warn(`[apron] rate limited on ${method}; retrying in ${retry} s`);
				await sleep(retry * 1000);
			}
		}
	}
}
