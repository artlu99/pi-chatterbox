import { wavToMp3 } from "../audio.js";
import { redact } from "../redact.js";
import { chunk } from "../text.js";
import { allowlist, idList } from "./allow.js";
import { openSocket, type Socket } from "./socket.js";
import type { InboundMessage, OutboundReply, Transport } from "./types.js";

/**
 * One `markdown` block carries this many characters at most in a message, and the plain `text` sent
 * beside it 40,000 — so one limit serves both shapes a reply takes.
 */
export const SLACK_MAX_LENGTH = 12_000;
/** How long to wait for Slack's `hello` before a connection counts as failed. */
const HELLO_MS = 10_000;
/** A connection that lived this long starts the reconnect backoff over. */
const LIVED_MS = 30_000;
/** The file methods take form fields; every other Web API method takes JSON. */
const FORM_METHODS = new Set(["files.getUploadURLExternal", "files.completeUploadExternal"]);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** An event's `event`, as far as the transport reads it (the Events API's `message` and `app_mention`). */
export interface SlackEvent {
	type?: string;
	subtype?: string;
	/** On everything an app or the bot user posts. */
	bot_id?: string;
	user?: string;
	channel?: string;
	/** `im` for a direct message. */
	channel_type?: string;
	text?: string;
	ts?: string;
	/** The thread the message sits in; unset for a top-level message. */
	thread_ts?: string;
}

/** Who may talk, and where the agent lives. */
export interface Allow {
	/** The bot user's own Slack id: its own posts come back to it and must never be answered. */
	me: string;
	userIds: ReadonlySet<string>;
	/**
	 * Configured channels: every message in one is answered — mention or not — and no other channel is.
	 * Empty: DMs, and in the channels the app is in only a message that @mentions it.
	 */
	channelIds: ReadonlySet<string>;
}

export type Verdict = { readonly ok: true; readonly message: InboundMessage } | { readonly ok: false; readonly reason: string };

/** Remove the bot's <@id> from a message; everything else stays as written. */
export function stripBotMention(text: string, me: string): string {
	return text
		.split(`<@${me}>`)
		.join("")
		.trim();
}

/**
 * Decide whether an event is for the agent, and shape it if so: a DM always; with channels configured,
 * any message in one of them — and nothing else in a channel; otherwise an @mention (`app_mention`, or
 * a `message` carrying it) in any channel the app is in. Either way, only allowlisted users get
 * through, and nothing an app posts, no edit and no join is a message.
 */
export function classify(event: SlackEvent, allow: Allow): Verdict {
	if (event.type !== "message" && event.type !== "app_mention") return { ok: false, reason: "not a message" };
	if (event.bot_id || (event.subtype !== undefined && event.subtype !== "thread_broadcast" && event.subtype !== "file_share")) {
		return { ok: false, reason: "not a new message" };
	}
	if (!event.user || !event.channel || !event.ts || !event.text) return { ok: false, reason: "incomplete" };
	if (event.user === allow.me) return { ok: false, reason: "own message" };
	const dm = event.channel_type === "im";
	if (!dm && allow.channelIds.size > 0 && !allow.channelIds.has(event.channel)) return { ok: false, reason: "channel not allowed" };
	if (!dm && allow.channelIds.size === 0 && !event.text.includes(`<@${allow.me}>`)) return { ok: false, reason: "not addressed" };
	if (!allow.userIds.has(event.user)) return { ok: false, reason: "user not allowed" };
	const text = stripBotMention(event.text, allow.me);
	if (!text) return { ok: false, reason: "empty" };
	return {
		ok: true,
		message: {
			// A thread's own ts rides in the chat id, so the reply lands where the question was asked.
			chatId: event.thread_ts !== undefined && event.thread_ts !== event.ts ? `${event.channel}:${event.thread_ts}` : event.channel,
			messageId: event.ts, // the durable requestId: an event Slack sends twice is not run twice
			userId: event.user,
			text,
		},
	};
}

/** An error from Slack, with the method it came from and what tells the transport how to treat it. */
export class SlackError extends Error {
	constructor(
		message: string,
		readonly method: string,
		/** `denied`: a token is no good; `scope`: a token lacks a scope. Only a person can fix either. */
		readonly kind?: "denied" | "scope",
	) {
		super(message);
	}
}

/** A failed sign-in in the words a person needs. */
export function describe(error: unknown): Error {
	if (!(error instanceof SlackError)) return error instanceof Error ? error : new Error(String(error));
	if (error.kind === "denied") {
		return new Error(
			error.method === "auth.test"
				? "Slack rejected SLACK_BOT_TOKEN. Reinstall the app to its workspace (api.slack.com/apps → the app → OAuth & Permissions → Reinstall to workspace) and copy the new Bot User OAuth Token into .env."
				: "Slack rejected SLACK_APP_TOKEN. Make an app-level token (api.slack.com/apps → the app → Basic Information → App-Level Tokens) with the connections:write scope and put it in .env.",
			{ cause: error },
		);
	}
	if (error.kind === "scope") {
		return new Error(`${error.message}. Scopes are changed in the app's settings at api.slack.com/apps: the bot token's under OAuth & Permissions, the app-level token's under Basic Information.`, {
			cause: error,
		});
	}
	return error;
}

export interface SlackOptions {
	/** Bot User OAuth Token (`xoxb-…`): posts, uploads, `auth.test`. */
	botToken?: string;
	/** App-Level Token (`xapp-…`) with the connections:write scope: opens the Socket Mode connection. */
	appToken?: string;
	/**
	 * Slack user ids allowed to talk to the agent. Required, and enforced: the agent can run shell
	 * commands on this machine, so whoever can message it can use them.
	 */
	allowedUserIds: readonly string[];
	/**
	 * The channels the agent lives in: every message in one is answered, mention or not. Unset: DMs, and
	 * in channels only an @mention. Channel mode needs `message.channels` subscribed (and `channels:history`).
	 */
	channelIds?: readonly string[];
	/** Base URL of the Web API (default https://slack.com/api). `SLACK_API_BASE`, for the e2e suite's fake. */
	apiBase?: string;
	/** Injected by tests; defaults to Node's built-in WebSocket. */
	socket?: (url: string) => Socket;
	/** Injected by tests; defaults to the global fetch. */
	fetch?: typeof fetch;
	/** How long to wait for Slack's `hello`; the default is 10s. */
	helloMs?: number;
	/** How long to wait before reconnecting after the nth failed connection in a row. Default: 1s doubling to 30s. */
	retryMs?: (attempt: number) => number;
}

interface WebReply<T> {
	ok?: boolean;
	error?: string;
	/** With `missing_scope`: the scope that is needed. */
	needed?: string;
}

interface Frame {
	type?: string;
	envelope_id?: string;
	reason?: string;
	payload?: { event?: SlackEvent };
}

/**
 * Slack (Socket Mode): one WebSocket of JSON frames, opened over the app token — no public address,
 * no dependency — carrying the Events API's messages in, and the Web API, over the bot token, for
 * everything out: a reply posts as one `markdown` block (the model writes Markdown; Slack renders it,
 * with the plain text beside it), and a voice reply as an MP3 file, as on Apron. Slack has no typing
 * indicator for an app, so a channel without `endTyping` is correct here. An event is acknowledged at
 * once: Slack resends what it hears nothing about within three seconds, and the journal knows a
 * message it has already taken. When Slack says `disconnect`, the next socket opens before the old
 * one closes, so no event falls in the gap. The allowlist is the gate.
 */
export class SlackTransport implements Transport {
	readonly name = "slack";
	/** Told to the model each turn, since it shapes how answers should be written. */
	readonly context =
		"Channel: Slack (a team chat app). Replies render Markdown and stay one message of up to 12000 characters, so keep each reply as short as the task allows.";
	/** Slack carries a voice reply as a playable file (it has no voice bubble). */
	readonly voice = true;
	/** With channels configured, a reply to a message from another channel is posted in the first of them. */
	readonly mirrorChatId: string | undefined;

	private readonly botToken: string;
	private readonly appToken: string;
	private readonly base: string;
	private readonly userIds: ReadonlySet<string>;
	private readonly channelIds: ReadonlySet<string>;
	private readonly connectSocket: (url: string) => Socket;
	private readonly fetcher: typeof fetch;
	private readonly helloMs: number;
	private readonly retryMs: (attempt: number) => number;

	private onMessage: ((msg: InboundMessage) => Promise<void>) | null = null;
	private onEnd: (() => void) | null = null;
	private me = "";
	private socket: Socket | null = null;
	/** The sign-in of the connection being opened; null once it was greeted (and throughout a background reconnect). */
	private ready: ReturnType<typeof Promise.withResolvers<void>> | null = null;
	private helloTimer: ReturnType<typeof setTimeout> | undefined;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private openedAt = 0;
	private attempts = 0;
	private stopped = false;
	/** Whether a reply still goes out with its `markdown` block: the first workspace to refuse one turns it off for good. */
	private markdown = true;
	/** Message ids handed over in this process: an @mention arrives twice — as `message` and as `app_mention`, same channel and ts — and is answered once per process. Across restarts the journal dedupes. */
	private readonly handed = new Set<string>();
	/** So two lost sockets cannot open two replacements: only one reconnect runs at a time. */
	private reconnecting = false;

	constructor(options: SlackOptions) {
		this.botToken = options.botToken?.trim() ?? "";
		this.appToken = options.appToken?.trim() ?? "";
		if (!this.botToken) throw new Error("SlackTransport: SLACK_BOT_TOKEN is not set. It is the app's Bot User OAuth Token (api.slack.com/apps → the app → OAuth & Permissions).");
		if (!this.appToken) throw new Error("SlackTransport: SLACK_APP_TOKEN is not set. It is an app-level token with the connections:write scope (api.slack.com/apps → the app → Basic Information → App-Level Tokens).");
		// The two are easy to swap, and Slack would only say "invalid_auth".
		if (!/^xoxb-/.test(this.botToken)) throw new Error("SlackTransport: SLACK_BOT_TOKEN does not look like a bot token: a Bot User OAuth Token starts with xoxb-.");
		if (!/^xapp-/.test(this.appToken)) throw new Error("SlackTransport: SLACK_APP_TOKEN does not look like an app-level token: one starts with xapp-.");
		this.userIds = allowlist(
			options.allowedUserIds,
			"SlackTransport",
			"SLACK_ALLOWED_USER_IDS",
			"Slack user ids",
			"To find yours: in Slack → your name → Profile → ⋯ → Copy member ID (a U… id).",
		);
		const channelIds = idList((options.channelIds ?? []).join(" "));
		this.channelIds = new Set(channelIds);
		this.mirrorChatId = channelIds[0];
		this.base = (options.apiBase?.trim() || "https://slack.com/api").replace(/\/+$/, "");
		this.connectSocket = options.socket ?? openSocket;
		this.fetcher = options.fetch ?? fetch;
		this.helloMs = options.helloMs ?? HELLO_MS;
		this.retryMs = options.retryMs ?? ((attempt) => Math.min(30_000, 1000 * 2 ** (attempt - 1)));
	}

	/** Voice replies are on when `POCKET_TTS_URL` is set (see tts.ts); this reads the rest. */
	static fromEnv(): SlackTransport {
		return new SlackTransport({
			botToken: process.env.SLACK_BOT_TOKEN,
			appToken: process.env.SLACK_APP_TOKEN,
			allowedUserIds: idList(process.env.SLACK_ALLOWED_USER_IDS),
			channelIds: idList(process.env.SLACK_CHANNEL_IDS),
			apiBase: process.env.SLACK_API_BASE?.trim() || undefined,
		});
	}

	/** Check the bot token, open the socket and wait for Slack's greeting. A bad token rejects in plain words. */
	async start(onMessage: (msg: InboundMessage) => Promise<void>, onEnd?: () => void): Promise<void> {
		this.onMessage = onMessage;
		this.onEnd = onEnd ?? null;
		let team: string | undefined;
		let user: string | undefined;
		try {
			const who = await this.call<{ user_id?: string; user?: string; team?: string }>("auth.test");
			this.me = who.user_id ?? "";
			team = who.team;
			user = who.user;
			await this.open();
		} catch (error) {
			throw describe(error);
		}
		console.log(`slack: signed in as ${user ?? this.me} (${this.me})${team ? ` on "${team}"` : ""}`);
		const channels = this.channelIds.size;
		console.log(`slack: answering DMs${channels > 0 ? ` and every message in ${channels} listed channel${channels === 1 ? "" : "s"}, ignoring the rest` : " and @mentions in the channels it is in"}`);
	}

	async send(chatId: string, text: string): Promise<void> {
		const { channel, thread_ts } = this.address(chatId);
		for (const part of chunk(text, SLACK_MAX_LENGTH)) {
			const message = { channel, ...(thread_ts ? { thread_ts } : {}), text: part, unfurl_links: false };
			if (!this.markdown) {
				await this.post(message);
				continue;
			}
			try {
				await this.post({ ...message, blocks: [{ type: "markdown", text: part }] });
			} catch (error) {
				const why = error instanceof Error ? error.message : String(error);
				// The block is built for AI apps and may be gated: Slack's refusal turns it off for good.
				// A timeout ("did not answer") or a server hiccup (an HTTP status) does not.
				if (/\bdid not answer\b|\(HTTP \d+\)/.test(why)) {
					console.warn(`[slack] the markdown block did not go out this once (${why}); the plain text stands`);
				} else {
					this.markdown = false;
					console.warn(`[slack] a markdown block was refused (${why}); replies go out as plain text from now on`);
				}
				await this.post(message);
			}
		}
	}

	/**
	 * Settle a reply in whatever this channel takes first: an MP3 file — the TTS service's WAV by ffmpeg,
	 * which Slack shows with a player — and, without ffmpeg or when the upload is refused, the text.
	 * Nothing here is idempotent (Slack has no request ids), so a reply redelivered after a crash can
	 * appear twice: the delivery sweep's at-least-once, as on Discord.
	 */
	async deliver(chatId: string, reply: OutboundReply): Promise<void> {
		if (!reply.audio) return this.send(chatId, reply.text);
		const why = (error: unknown): string => (error instanceof Error ? error.message : String(error));
		try {
			const mp3 = await wavToMp3(reply.audio.data);
			await this.upload(mp3, "reply.mp3", "Voice reply", this.address(chatId));
		} catch (error) {
			console.error(`[slack] the audio reply was not sent (${why(error)}); sending the text`);
			await this.send(chatId, reply.text);
		}
	}

	async stop(): Promise<void> {
		this.stopped = true;
		clearTimeout(this.reconnectTimer);
		clearTimeout(this.helloTimer);
		this.ready?.reject(new SlackError("Slack transport stopped", "socket"));
		this.ready = null;
		const socket = this.socket;
		this.socket = null; // first, so its "close" event knows it is not a loss
		socket?.close();
	}

	/**
	 * One Socket Mode connection: opened over the app token, ready at Slack's `hello`. Resolves once
	 * greeted; rejects when this attempt fails.
	 */
	private open(): Promise<void> {
		const ready = Promise.withResolvers<void>();
		this.ready = ready;
		void this.call<{ url?: string }>("apps.connections.open", {}, this.appToken).then(
			({ url }) => {
				if (this.stopped) return;
				if (!url) return this.fail(new SlackError("Slack opened no socket", "apps.connections.open"));
				let socket: Socket;
				try {
					socket = this.connectSocket(url);
				} catch (error) {
					return this.fail(error instanceof Error ? error : new SlackError(String(error), "socket"));
				}
				this.socket = socket;
				this.openedAt = Date.now();
				this.helloTimer = setTimeout(() => {
					this.fail(new SlackError("Slack's socket sent no hello in time", "socket"));
					socket.close();
				}, this.helloMs);
				socket.on("message", (data) => this.receive(socket, data));
				socket.on("error", () => {}); // a failed connection follows with "close"
				socket.on("close", () => {
					// Only the current attempt's failure reaches what waits for it; an older socket's close must not.
					if (this.socket === socket) this.fail(new SlackError("Slack's socket closed before its hello", "socket"));
					this.closed(socket);
				});
			},
			(error) => this.fail(error),
		);
		return ready.promise;
	}

	/** The connection being opened failed: the one waiting for it is told. A connection already greeted is not touched. */
	private fail(error: unknown): void {
		const ready = this.ready;
		this.ready = null;
		clearTimeout(this.helloTimer);
		ready?.reject(error instanceof Error ? error : new SlackError(String(error), "socket"));
	}

	private receive(socket: Socket, data: string): void {
		let frame: Frame;
		try {
			frame = JSON.parse(data) as Frame;
		} catch {
			return;
		}
		if (!frame || typeof frame !== "object") return;
		if (frame.type === "hello") {
			// Only the connection being opened counts as greeted; an old one, closing after its replacement, changes nothing.
			if (this.socket === socket && this.ready) {
				this.ready.resolve();
				this.ready = null;
				clearTimeout(this.helloTimer);
				console.log("slack: socket mode connected");
			}
			return;
		}
		if (frame.type === "disconnect") {
			// Slack is about to close this socket and asks for a fresh one, greeted first so no event
			// falls in the gap. Retire it at once: its close can beat the new connection's open, and
			// must not be taken for a loss. An older socket's notice opens no second replacement.
			if (this.socket !== socket) return socket.close();
			this.socket = null;
			console.warn(`[slack] Slack is closing the socket (${frame.reason ?? "no reason given"}); opening a new one`);
			void this.open().then(
				() => socket.close(),
				(error) => {
					if (!this.stopped && this.socket === null && !this.refused(error)) void this.reconnect();
				},
			);
			return;
		}
		if (frame.type === "ping") {
			if (!this.stopped) socket.send(JSON.stringify({ type: "pong" }));
			return;
		}
		if (frame.envelope_id === undefined) return;
		if (frame.type === "events_api") this.take(frame.payload?.event);
		// Within Slack's three seconds, or it sends the event again — which is harmless: the journal knows the message.
		if (!this.stopped && this.socket === socket) socket.send(JSON.stringify({ envelope_id: frame.envelope_id }));
	}

	/** An event, handed to the agent when it is for it (`classify`). */
	private take(event: SlackEvent | undefined): void {
		if (!event || this.stopped || !this.onMessage) return;
		const verdict = classify(event, { me: this.me, userIds: this.userIds, channelIds: this.channelIds });
		if (!verdict.ok) {
			if (verdict.reason === "user not allowed") console.warn(`[slack] ignored ${event.user} in ${event.channel}: not in SLACK_ALLOWED_USER_IDS`);
			return;
		}
		if (this.handed.has(verdict.message.messageId)) return;
		this.handed.add(verdict.message.messageId);
		void this.onMessage(verdict.message).catch((error) => console.error("[slack] handler failed:", error));
	}

	private closed(socket: Socket): void {
		if (this.socket !== socket) return; // stopped, or an old connection closing after its replacement opened
		this.fail(new SlackError("Slack's socket closed before its hello", "socket"));
		this.socket = null;
		if (!this.stopped) void this.reconnect();
	}

	/** Open the next connection after a backoff that starts over for a socket that lived a while. A refused credential ends the input instead. */
	private async reconnect(): Promise<void> {
		if (this.reconnecting) return;
		this.reconnecting = true;
		try {
			while (!this.stopped) {
				const fresh = Date.now() - this.openedAt >= LIVED_MS;
				const delay = this.retryMs((this.attempts = fresh ? 1 : this.attempts + 1));
				console.warn(`[slack] socket lost; reconnecting in ${Math.round(delay / 1000)} s`);
				await sleep(delay);
				if (this.stopped) return;
				try {
					await this.open();
					this.attempts = 0;
					return;
				} catch (error) {
					if (this.refused(error)) return;
				}
			}
		} finally {
			this.reconnecting = false;
		}
	}

	/** A credential was refused: said so in the log, and the input ends — only a person can fix it. Returns whether one was. */
	private refused(error: unknown): boolean {
		if (!(error instanceof SlackError) || (error.kind !== "denied" && error.kind !== "scope")) return false;
		if (!this.stopped) {
			console.error(`[slack] ${describe(error).message}; not reconnecting — fix the credential and restart`);
			const socket = this.socket;
			this.socket = null;
			socket?.close();
			this.onEnd?.();
		}
		return true;
	}

	/** Where a chat id sends to: the channel, and the thread when the id names one (a channel id holds no colon; a `ts` is digits and a dot). */
	private address(chatId: string): { channel: string; thread_ts?: string } {
		const [channel, thread_ts] = chatId.split(":");
		return { channel: channel!, ...(thread_ts ? { thread_ts } : {}) };
	}

	private post(message: Record<string, unknown>): Promise<Record<string, never>> {
		return this.call("chat.postMessage", message);
	}

	/**
	 * A file for Slack, in its three steps: an upload address, the bytes there (the address is signed
	 * for this one file and needs no token), then completion — which is also the sharing, `channel_id`
	 * and the thread putting it in its place with nothing beside it. A post naming a file alone is
	 * refused `no_text` by the real API unless it also carries text (seen live, 2026-12-18).
	 */
	private async upload(bytes: Uint8Array, name: string, title: string, to: { channel: string; thread_ts?: string }): Promise<void> {
		const { upload_url, file_id } = await this.call<{ upload_url?: string; file_id?: string }>("files.getUploadURLExternal", { filename: name, length: bytes.length });
		if (!upload_url || !file_id) throw new SlackError("Slack gave no upload address for the file", "files.getUploadURLExternal");
		let response: Response;
		try {
			response = await this.fetcher(upload_url, { method: "POST", body: Buffer.from(bytes), headers: { "content-type": "audio/mpeg" }, redirect: "error", signal: AbortSignal.timeout(60_000) });
		} catch {
			throw new SlackError("Slack's file host did not answer", "upload");
		}
		if (!response.ok) throw new SlackError(`Slack's file host answered HTTP ${response.status}`, "upload");
		await this.call("files.completeUploadExternal", { files: [{ id: file_id, title }], channel_id: to.channel, ...(to.thread_ts ? { thread_ts: to.thread_ts } : {}) });
	}

	/**
	 * One Web API call: a POST with the token in its Authorization header, the parameters as JSON — or as
	 * form fields for the file methods. Slack answers most refusals as HTTP 200 with `ok: false`. Waits out
	 * a rate limit and sends the same request again.
	 */
	private async call<T = Record<string, never>>(method: string, params: Record<string, unknown> = {}, token = this.botToken): Promise<T> {
		const form = FORM_METHODS.has(method);
		for (;;) {
			let response: Response;
			let data: WebReply<T> = {};
			try {
				response = await this.fetcher(`${this.base}/${method}`, {
					method: "POST",
					headers: { Authorization: `Bearer ${token}`, "content-type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8" },
					body: form ? new URLSearchParams(Object.entries(params).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)])) : JSON.stringify(params),
					redirect: "error",
					signal: AbortSignal.timeout(20_000),
				});
				data = (await response.json().catch(() => ({}))) as WebReply<T>;
			} catch {
				throw new SlackError(`Slack ${method} did not answer`, method);
			}
			const error = data.error ?? (response.ok ? undefined : `HTTP ${response.status}`);
			if (response.status === 429 || error === "ratelimited") {
				const asked = Number(response.headers.get("retry-after"));
				const wait = Number.isFinite(asked) && asked >= 0 ? asked : 1;
				console.warn(`[slack] rate limited on ${method}; retrying in ${wait} s`);
				await sleep(wait * 1000);
				continue;
			}
			if (response.status === 401 || response.status === 403 || error === "invalid_auth" || error === "not_authed") {
				throw new SlackError(`Slack refused the token on ${method} (${error})`, method, "denied");
			}
			if (error === "missing_scope") throw new SlackError(`Slack ${method} needs a scope the token lacks (${redact(data.needed ?? "unnamed")})`, method, "scope");
			if (error !== undefined) throw new SlackError(redact(`Slack refused ${method} (${error})`), method);
			return data as T;
		}
	}
}
