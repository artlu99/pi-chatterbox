import { wavDuration, wavToOpusOgg } from "../audio.js";
import { redact } from "../redact.js";
import { chunk } from "../text.js";
import { allowlist, idList } from "./allow.js";
import { Typing } from "./typing.js";
import type { InboundMessage, OutboundReply, Transport } from "./types.js";

/** Telegram rejects a message longer than this many characters. */
export const TELEGRAM_MAX_LENGTH = 4096;
/** How long Telegram shows one "typing" action for; it is sent again a little before that. */
const TYPING_MS = 5_000;
/** How long one long poll is held open for an update to arrive before the request is made again. */
const POLL_SECONDS = 25;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** An update's message, as far as the transport reads it (the Bot API's Message). */
export interface TelegramMessage {
	message_id?: number;
	from?: { id?: number; is_bot?: boolean; username?: string; first_name?: string };
	chat?: { id?: number; type?: string };
	text?: string;
	/** What the text is made of: a `mention` is `@username`, at `offset` for `length` UTF-16 units. */
	entities?: Array<{ type: string; offset: number; length: number }>;
	/** The message this one answers, in a group. */
	reply_to_message?: { from?: { id?: number } };
	/** A forum topic's thread, when the message sits in one. */
	is_topic_message?: boolean;
	message_thread_id?: number;
}

export interface TelegramUpdate {
	update_id: number;
	message?: TelegramMessage;
}

/** Who may talk, and where the agent lives. */
export interface Allow {
	/** The bot's own Telegram user id and `username`: its own posts never come back as updates, but a group names it by username. */
	botId: string;
	botUsername?: string;
	userIds: ReadonlySet<string>;
	/**
	 * Configured chats: every message in one is answered — mention or not — and no other group is. Empty:
	 * private chats, and in any group only an @mention or a reply to the bot.
	 */
	chatIds: ReadonlySet<string>;
}

export type Verdict = { readonly ok: true; readonly message: InboundMessage } | { readonly ok: false; readonly reason: string };

/** Remove the bot's @username from a message; everything else stays as written. */
export function stripBotMention(text: string, entities: ReadonlyArray<{ type: string; offset: number; length: number }> = [], botUsername?: string): string {
	const mine = entities.filter(
		(entity) => entity.type === "mention" && botUsername !== undefined && text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === `@${botUsername.toLowerCase()}`,
	);
	let stripped = text;
	for (const entity of [...mine].sort((a, b) => b.offset - a.offset)) stripped = stripped.slice(0, entity.offset) + stripped.slice(entity.offset + entity.length);
	return stripped.trim();
}

/**
 * Decide whether a message is for the agent, and shape it if so. A private chat always is. With chats
 * configured, any message in one of them — and nothing else in a group. Otherwise: an @mention, or a
 * reply to the bot's own message, in any group. Either way, only allowlisted users get through.
 */
export function classify(message: TelegramMessage, allow: Allow): Verdict {
	const from = message.from;
	const chat = message.chat;
	if (!from?.id || !chat?.id || !message.message_id || !message.text) return { ok: false, reason: "not a text message" };
	if (from.is_bot || String(from.id) === allow.botId) return { ok: false, reason: "bot" };
	const dm = chat.type === "private";
	const text = stripBotMention(message.text, message.entities, allow.botUsername);
	const addressed = text !== message.text.trim() || String(message.reply_to_message?.from?.id ?? "") === allow.botId;
	if (!dm && allow.chatIds.size > 0 && !allow.chatIds.has(String(chat.id))) return { ok: false, reason: "chat not allowed" };
	if (!dm && allow.chatIds.size === 0 && !addressed) return { ok: false, reason: "not addressed" };
	if (!allow.userIds.has(String(from.id))) return { ok: false, reason: "user not allowed" };
	if (!text) return { ok: false, reason: "empty" };
	return {
		ok: true,
		message: {
			// A topic's thread rides in the chat id, so the reply lands in the topic it was asked in.
			chatId: message.is_topic_message && message.message_thread_id !== undefined ? `${chat.id}:${message.message_thread_id}` : String(chat.id),
			messageId: String(message.message_id), // the durable requestId: an update delivered twice is not run twice
			userId: String(from.id),
			username: from.username ? `@${from.username}` : from.first_name,
			text,
		},
	};
}

/** An error from the Bot API, with what tells the transport how to treat it. */
export class TelegramError extends Error {
	constructor(
		message: string,
		/** `denied`: the token is no good; `conflict`: something else is polling this bot; `stopped`: this transport is stopping. */
		readonly kind?: "denied" | "conflict" | "stopped",
	) {
		super(message);
	}
}

const kindOf = (error: unknown): TelegramError["kind"] | undefined => (error instanceof TelegramError ? error.kind : undefined);

/** A failed sign-in in the words a person needs. */
export function describe(error: unknown, method: string): Error {
	if (kindOf(error) === "denied") {
		return new Error("Telegram rejected TELEGRAM_BOT_TOKEN. Make a new one with @BotFather (/token), put it in .env, and start again.", { cause: error });
	}
	if (kindOf(error) === "conflict") {
		return new Error(
			`Telegram refused ${method}: another program is already polling this bot (a second profile sharing one token), or the bot has a webhook. Stop the other one, or call deleteWebhook, and start again.`,
			{ cause: error },
		);
	}
	return error instanceof Error ? error : new Error(String(error));
}

export interface TelegramOptions {
	/** The bot's token, from @BotFather. */
	token?: string;
	/**
	 * Telegram user ids allowed to talk to the agent. Required, and enforced: the agent can run shell
	 * commands on this machine, so whoever can message it can use them.
	 */
	allowedUserIds: readonly string[];
	/**
	 * The chats the agent lives in: every message in one is answered, mention or not. Unset: private
	 * chats, and in groups only an @mention or a reply to the bot. A group needs the bot's privacy mode
	 * off (@BotFather → /setprivacy) for every message to arrive at all.
	 */
	chatIds?: readonly string[];
	/** Base URL of the Bot API (default https://api.telegram.org). `TELEGRAM_API_BASE`, for the e2e suite's fake. */
	apiBase?: string;
	/** Injected by tests; defaults to the global fetch. */
	fetch?: typeof fetch;
	/** How often to send the "typing" action again; 0 turns it off. Default 4s (Telegram shows one for about 5s). */
	typingIntervalMs?: number;
	/** How long one long poll waits for an update; the default is Telegram's usual 25s. */
	pollSeconds?: number;
	/** How long to wait before the next poll after the nth failed one in a row. Default: 1s doubling to 30s. */
	retryMs?: (attempt: number) => number;
}

interface BotReply<T> {
	ok?: boolean;
	result?: T;
	error_code?: number;
	description?: string;
	parameters?: { retry_after?: number };
}

interface TelegramUser {
	id?: number;
	is_bot?: boolean;
	username?: string;
	first_name?: string;
	/** False while the bot's privacy mode is on. */
	can_read_all_group_messages?: boolean;
}

/**
 * Telegram (the Bot API): long polling over plain HTTPS — no public address, no dependency — with
 * each reply posted back by `sendMessage`, or as an OGG/Opus voice note when it has audio. The bot
 * signs in with its token (`getMe`). What is still in Telegram's 24-hour store when it starts is
 * answered, each once — the journal knows what was already taken — so a crash mid-turn brings the
 * message back, and nothing is answered twice. An update is confirmed — gone from the store — only
 * once its turn is over. Text goes out plain: the model writes Markdown for channels that render it, and Telegram
 * fails a whole message over one stray asterisk in a parse mode. The allowlist is the gate.
 */
export class TelegramTransport implements Transport {
	readonly name = "telegram";
	/** Told to the model each turn, since it shapes how answers should be written. */
	readonly context =
		"Channel: Telegram (a chat app). Replies show as plain text — Markdown shows literally, so write none — and a reply longer than 4096 characters is split into several messages, so keep each reply as short as the task allows.";
	/** Telegram carries voice notes. */
	readonly voice = true;
	/** With chats configured, a reply to a message from another channel is posted in the first of them. */
	readonly mirrorChatId: string | undefined;

	private readonly token: string;
	private readonly base: string;
	private readonly userIds: ReadonlySet<string>;
	private readonly chatIds: ReadonlySet<string>;
	private readonly fetcher: typeof fetch;
	private readonly typing: Typing;
	private readonly pollSeconds: number;
	private readonly retryMs: (attempt: number) => number;

	private onMessage: ((msg: InboundMessage) => Promise<void>) | null = null;
	private onEnd: (() => void) | null = null;
	private botId = "";
	private botUsername: string | undefined;
	private stopped = false;
	/** The next poll's offset: one past every update this process has taken in. */
	private offset = 0;
	private readonly abort = new AbortController();

	constructor(options: TelegramOptions) {
		this.token = options.token?.trim() ?? "";
		if (!this.token) throw new Error("TelegramTransport: TELEGRAM_BOT_TOKEN is not set. It comes from @BotFather: /newbot for a new bot, /token for an existing one.");
		this.userIds = allowlist(
			options.allowedUserIds,
			"TelegramTransport",
			"TELEGRAM_ALLOWED_USER_IDS",
			"Telegram user ids",
			"To find yours: message the bot once, then ask Telegram what it holds — curl \"https://api.telegram.org/bot<token>/getUpdates\" shows it as from.id — or ask @userinfobot.",
		);
		const chatIds = idList((options.chatIds ?? []).join(" "));
		this.chatIds = new Set(chatIds);
		this.mirrorChatId = chatIds[0];
		this.base = (options.apiBase?.trim() || "https://api.telegram.org").replace(/\/+$/, "");
		this.fetcher = options.fetch ?? fetch;
		this.pollSeconds = options.pollSeconds ?? POLL_SECONDS;
		this.retryMs = options.retryMs ?? ((attempt) => Math.min(30_000, 1000 * 2 ** (attempt - 1)));
		this.typing = new Typing(options.typingIntervalMs ?? TYPING_MS - 1_000, (chatId) => {
			void this.call("sendChatAction", { ...this.address(chatId), action: "typing" }).catch(() => {});
		});
	}

	/** Voice replies are on when `POCKET_TTS_URL` is set (see tts.ts); this reads the rest. */
	static fromEnv(): TelegramTransport {
		return new TelegramTransport({
			token: process.env.TELEGRAM_BOT_TOKEN,
			allowedUserIds: idList(process.env.TELEGRAM_ALLOWED_USER_IDS),
			chatIds: idList(process.env.TELEGRAM_CHAT_IDS),
			apiBase: process.env.TELEGRAM_API_BASE?.trim() || undefined,
		});
	}

	/** Check the token, and start polling. A bad token rejects in plain words. */
	async start(onMessage: (msg: InboundMessage) => Promise<void>, onEnd?: () => void): Promise<void> {
		this.onMessage = onMessage;
		this.onEnd = onEnd ?? null;
		let me: TelegramUser;
		try {
			me = await this.call<TelegramUser>("getMe");
			this.botId = String(me.id ?? "");
			this.botUsername = me.username;
			// A probe without an offset: it confirms nothing, so everything still in Telegram's store —
			// a crash-interrupted turn included — survives for the first poll. It exists to fail the
			// start in plain words when the token is refused or another program is polling this bot.
			await this.call<TelegramUpdate[]>("getUpdates", { timeout: 0, allowed_updates: JSON.stringify(["message"]) });
		} catch (error) {
			throw describe(error, "getUpdates");
		}
		console.log(`telegram: signed in as @${me.username ?? me.id} (${me.id})`);
		const chats = this.chatIds.size;
		console.log(`telegram: answering DMs${chats > 0 ? ` and every message in ${chats} listed chat${chats === 1 ? "" : "s"}, ignoring the rest` : " and @mentions of it (and replies to it) in groups"}`);
		if (chats > 0 && !me.can_read_all_group_messages) {
			console.warn("telegram: the bot's privacy mode is on, so in a group it hears only commands, @mentions and replies — turn it off with @BotFather (/setprivacy → Disable) for every message in a listed group to arrive");
		}
		void this.poll();
	}

	async send(chatId: string, text: string, reply?: Pick<OutboundReply, "key" | "replyTo">): Promise<void> {
		const parts = chunk(text, TELEGRAM_MAX_LENGTH);
		for (const [i, part] of parts.entries()) {
			await this.call(
				"sendMessage",
				{
					...this.address(chatId),
					text: part,
					// No parse mode: the text goes as written (see the class).
					link_preview_options: { is_disabled: true },
					...(i === 0 ? this.quote(reply) : {}), // the first part quotes the message answered
				},
				"json",
			);
		}
	}

	/**
	 * Settle a reply in whatever this channel takes first: a voice note — the TTS service's WAV → OGG/Opus
	 * by ffmpeg, which Telegram shows with its waveform — and, without ffmpeg or when Telegram refuses
	 * it, the text. Nothing here is idempotent (Telegram has no request ids), so a reply redelivered
	 * after a crash can appear twice: the delivery sweep's at-least-once, as on Discord.
	 */
	async deliver(chatId: string, reply: OutboundReply): Promise<void> {
		if (!reply.audio) return this.send(chatId, reply.text, reply);
		const { data } = reply.audio;
		const why = (error: unknown): string => (error instanceof Error ? error.message : String(error));
		try {
			const ogg = await wavToOpusOgg(data);
			const form = new FormData();
			for (const [key, value] of Object.entries(this.address(chatId))) form.set(key, String(value));
			form.set("voice", new Blob([Buffer.from(ogg)], { type: "audio/ogg" }), "voice-message.ogg");
			const duration = wavDuration(data);
			if (duration !== undefined) form.set("duration", String(duration));
			const quoted = this.quote(reply).reply_parameters;
			if (quoted) form.set("reply_parameters", JSON.stringify(quoted)); // an object field travels as JSON inside multipart
			await this.call("sendVoice", {}, form);
		} catch (error) {
			console.error(`[telegram] voice message not sent (${why(error)}); sending the text`);
			await this.send(chatId, reply.text, reply);
		}
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.abort.abort(); // ends the long poll; every call in flight rejects as stopped
		this.typing.endAll();
	}

	/** The inference turn is over: typing stops before delivery work (the voice upload), as on Discord. */
	endTyping(chatId: string): void {
		this.typing.end(chatId);
	}

	/**
	 * Ask for updates until stopped. A batch's turns run before the next poll, so an update is
	 * confirmed only once its turn is over (see the class). A failed poll is tried again with backoff;
	 * a refused token ends the process, as a dead one does on Apron.
	 */
	private async poll(): Promise<void> {
		let attempts = 0;
		while (!this.stopped) {
			const asked = Date.now();
			try {
				const updates = await this.call<TelegramUpdate[]>(
					"getUpdates",
					{ ...(this.offset > 0 ? { offset: this.offset } : {}), timeout: this.pollSeconds, allowed_updates: JSON.stringify(["message"]) },
					undefined,
					(this.pollSeconds + 15) * 1000,
				);
				attempts = 0;
				for (const update of updates) this.offset = Math.max(this.offset, update.update_id + 1);
				await Promise.all(updates.flatMap((update) => this.take(update)));
				// A poll that answers at once with nothing (a server that ignores the timeout) must not spin.
				if (!updates.length && Date.now() - asked < this.pollSeconds * 100) await sleep(this.pollSeconds * 40);
			} catch (error) {
				if (this.stopped) return;
				if (kindOf(error) === "denied") {
					console.error("[telegram] the token was refused; not reconnecting — make a new one and restart");
					return void this.onEnd?.();
				}
				const delay = this.retryMs(++attempts);
				console.warn(`[telegram] polling failed (${error instanceof Error ? error.message : String(error)}); polling again in ${Math.round(delay / 1000)} s`);
				await sleep(delay);
			}
		}
	}

	/** One update, handed to the agent when it is for it (`classify`); typing shows until its turn ends. Returns the turn's promise, when one started. */
	private take(update: TelegramUpdate): Array<Promise<void>> {
		const message = update.message;
		if (!message || this.stopped || !this.onMessage) return [];
		const verdict = classify(message, { botId: this.botId, botUsername: this.botUsername, userIds: this.userIds, chatIds: this.chatIds });
		if (!verdict.ok) {
			if (verdict.reason === "user not allowed") console.warn(`[telegram] ignored ${message.from?.id} in ${message.chat?.id}: not in TELEGRAM_ALLOWED_USER_IDS`);
			return [];
		}
		const { chatId } = verdict.message;
		this.typing.start(chatId);
		return [this.onMessage(verdict.message).catch((error) => this.endTurn(chatId, error))];
	}

	private endTurn(chatId: string, error: unknown): void {
		this.typing.end(chatId); // send() never came
		console.error("[telegram] handler failed:", error);
	}

	/** Where a chat id sends to: the chat, and a forum topic's thread when the id names one. */
	private address(chatId: string): { chat_id: string; message_thread_id?: number } {
		const [chat, thread] = chatId.split(":");
		return { chat_id: chat!, ...(thread !== undefined && /^\d+$/.test(thread) ? { message_thread_id: Number(thread) } : {}) };
	}

	/** What quotes the message answered, when it is one message of this channel and Telegram can place it. */
	private quote(reply?: Pick<OutboundReply, "key" | "replyTo">): { reply_parameters?: { message_id: number; allow_sending_without_reply: true } } {
		return reply?.replyTo && /^\d+$/.test(reply.replyTo) ? { reply_parameters: { message_id: Number(reply.replyTo), allow_sending_without_reply: true } } : {};
	}

	/**
	 * One Bot API call. `body` absent: a GET with the parameters in the query; `"json"`: a POST of
	 * them as JSON; a FormData: a POST of that (a file). Waits out a rate limit and sends the same
	 * request again. No error carries the address: the token is in it.
	 */
	private async call<T>(method: string, params: Record<string, unknown> = {}, body?: "json" | FormData, timeoutMs = 20_000): Promise<T> {
		const search = body ? "" : new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)])).toString();
		for (;;) {
			let response: Response;
			let reply: BotReply<T> = {};
			try {
				response = await this.fetcher(`${this.base}/bot${this.token}/${method}${search ? `?${search}` : ""}`, {
					method: body ? "POST" : "GET",
					body: body === "json" ? JSON.stringify(params) : (body ?? null),
					redirect: "error",
					signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(timeoutMs)]),
				});
				reply = (await response.json().catch(() => ({}))) as BotReply<T>;
			} catch {
				if (this.stopped) throw new TelegramError("Telegram transport stopped", "stopped");
				throw new TelegramError(`Telegram ${method} did not answer`);
			}
			const status = response.ok ? (reply.error_code ?? 0) : response.status;
			if (status === 401 || status === 403) {
				throw new TelegramError(`Telegram refused the token on ${method} (${redact(reply.description ?? String(status))})`, "denied");
			}
			if (status === 409) throw new TelegramError(`Telegram refused ${method}: another program is already polling this bot, or the bot has a webhook`, "conflict");
			if (status === 429) {
				const asked = Number(reply.parameters?.retry_after ?? 1);
				const wait = Number.isFinite(asked) && asked >= 0 ? asked : 1;
				console.warn(`[telegram] rate limited on ${method}; retrying in ${wait} s`);
				await sleep(wait * 1000);
				continue;
			}
			if (status !== 0 || !reply.ok || reply.result === undefined) {
				throw new TelegramError(redact(`Telegram refused ${method} (${reply.description ?? `HTTP ${response.status}`})`));
			}
			return reply.result;
		}
	}
}
