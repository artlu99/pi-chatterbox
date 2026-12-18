import {
	Client,
	DiscordjsErrorCodes,
	Events,
	GatewayIntentBits,
	MessageFlags,
	PermissionsBitField,
	type Message,
	type MessageReaction,
	type User,
} from "discord.js";
import { wavDuration, wavToOpusOgg, wavWaveform } from "../audio.js";
import { OWN_MESSAGES_KEPT, reactionNote } from "../notes.js";
import type { InboundMessage, OutboundReply, Transport } from "./types.js";

/** Discord rejects message content longer than this many characters. */
export const DISCORD_MAX_LENGTH = 2000;

export interface DiscordOptions {
	token?: string;
	/**
	 * Discord user ids allowed to talk to the agent. Required, and enforced: the agent can run
	 * shell commands on this machine, so whoever can message it can use them.
	 */
	allowedUserIds: readonly string[];
	/**
	 * The channels the agent lives in: every message in one of them is answered (mention or
	 * not), and every other server channel is ignored. DMs are always served. Unset: DMs and
	 * @mentions anywhere. Requests the privileged Message Content intent, which must also be
	 * enabled in the Developer Portal.
	 */
	allowedChannelIds?: readonly string[];
	/**
	 * Base URL of Discord's REST API (default https://discord.com/api). The gateway connects
	 * wherever `/gateway/bot` answers, so this one setting relocates both. `DISCORD_API_BASE`,
	 * for the e2e suite's fake Discord; production leaves it unset.
	 */
	apiBase?: string;
	/** Injected by tests; defaults to a real discord.js client. */
	client?: Client;
	/** How often to refresh the "typing" indicator; 0 turns it off. Default 9s (Discord shows one call for 10s). */
	typingIntervalMs?: number;
}

/** What `classify()` needs to know about a message and who may talk. */
export interface Allow {
	botId: string;
	userIds: ReadonlySet<string>;
	/**
	 * Configured channels: the agent answers every message there — a thread hanging off one
	 * counts too — and ignores every other server channel. Empty: DMs and @mentions anywhere.
	 */
	channelIds: ReadonlySet<string>;
}

export type Verdict = { readonly ok: true; readonly message: InboundMessage } | { readonly ok: false; readonly reason: string };

/** Remove the bot's @mention from a message; everything else stays as written. */
export function stripBotMention(content: string, botId: string): string {
	if (!botId) return content.trim();
	return content.replace(new RegExp(`<@!?${botId}>`, "g"), "").trim();
}

/**
 * Whether the agent serves a chat: DMs always. With channels configured, those channels — a thread
 * hanging off one counts too — and no other server channel. Without a channel list, every server
 * channel: there the agent only posts where it was addressed, so anything of its own in one was asked for.
 */
function served(channel: Message["channel"], allow: Allow): boolean {
	if (channel.isDMBased() || allow.channelIds.size === 0) return true;
	// A thread's own id is its channelId, so the parent channel decides. (A plain channel's
	// parentId is its category, which must not match.)
	return allow.channelIds.has(channel.id) || (channel.isThread() && allow.channelIds.has(channel.parentId ?? ""));
}

/**
 * Decide whether a message is for the agent, and shape it if so. With channels configured,
 * any message in one of them counts — a thread hanging off one too — and nothing else on a
 * server does. Otherwise: a DM or an @mention. Either way, only allowlisted users get through.
 */
export function classify(message: Message, allow: Allow): Verdict {
	if (message.author.bot || message.author.id === allow.botId) return { ok: false, reason: "bot" };
	const dm = message.channel.isDMBased();
	if (!served(message.channel, allow)) return { ok: false, reason: "channel not allowed" };
	// DMs are always served; with no channel list, an @mention from anywhere is for the agent.
	if (!dm && allow.channelIds.size === 0 && !message.mentions.has(allow.botId)) return { ok: false, reason: "not addressed" };
	if (!allow.userIds.has(message.author.id)) return { ok: false, reason: "user not allowed" };
	const text = stripBotMention(message.content, allow.botId);
	if (!text) return { ok: false, reason: "empty" };
	return {
		ok: true,
		message: {
			chatId: message.channelId, // a thread's own id, so replies stay in the thread
			messageId: message.id, // the durable requestId: a redelivered message is not run twice
			userId: message.author.id,
			username: message.author.displayName,
			text,
		},
	};
}

/** What a reaction change tells `classifyReaction()`: the message it is on, who reacted, and that user's whole set there, as it stands now. */
export interface ReactionChange {
	message: Message;
	userId: string;
	username: string;
	/** The user's whole set on that message, after this change. Empty: the note takes the earlier one back. */
	emojis: readonly string[];
}

/**
 * Decide whether a reaction is for the agent, and shape it if so: an allowed user, in a chat it
 * serves, on a message of the agent's own. What comes out is a note (`InboundMessage.note`): told at
 * the agent's next turn, never answered. `ownText` is that message as the agent said it, or ""
 * when its words were not written down (a voice reply nobody remembered the words of).
 */
export function classifyReaction(change: ReactionChange, allow: Allow, ownText: string): Verdict {
	const { message } = change;
	if (message.author.id !== allow.botId) return { ok: false, reason: "not the agent's message" };
	if (change.userId === allow.botId) return { ok: false, reason: "own reaction" };
	if (!served(message.channel, allow)) return { ok: false, reason: "channel not allowed" };
	if (!allow.userIds.has(change.userId)) return { ok: false, reason: "user not allowed" };
	return {
		ok: true,
		message: {
			chatId: message.channelId,
			messageId: `r${message.id}`, // what the note is about — the agent's message — so its later changes replace it
			userId: change.userId,
			username: change.username,
			text: change.emojis.length ? reactionNote(change.username, change.emojis, ownText) : "",
			note: true,
		},
	};
}

/** An emoji as the agent should read it: a custom one as :name:, a Unicode one as itself. */
function emojiOf(emoji: MessageReaction["emoji"]): string {
	return emoji.id ? `:${emoji.name}:` : (emoji.name ?? emoji.toString());
}

/**
 * Split text into Discord-sized messages, cutting at the best boundary inside the limit:
 * a paragraph break, then a line break, then a space; a hard cut when there is none.
 * Only the separators between parts are dropped, nothing else.
 */
export function chunk(text: string, maxLength = DISCORD_MAX_LENGTH): string[] {
	const parts: string[] = [];
	let rest = text;
	while (rest.length > maxLength) {
		const head = rest.slice(0, maxLength);
		let cut = Math.max(head.lastIndexOf("\n\n"), head.lastIndexOf("\n"), head.lastIndexOf(" "));
		if (cut <= 0) cut = maxLength;
		// Never split a surrogate pair (an emoji) in half.
		if (cut < rest.length && /[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
		parts.push(rest.slice(0, cut));
		rest = rest.slice(cut).replace(/^\s+/, "");
	}
	if (rest) parts.push(rest);
	return parts;
}

/** Turn discord.js's errors into the message a person needs. */
export function describe(error: unknown): Error {
	const { code, status, message } = (error ?? {}) as { code?: unknown; status?: unknown; message?: unknown };
	const text = typeof message === "string" ? message : "";
	if (code === DiscordjsErrorCodes.TokenInvalid || code === DiscordjsErrorCodes.TokenMissing || status === 401) {
		return new Error("Discord rejected DISCORD_BOT_TOKEN. Reset the token in the Developer Portal (Bot → Reset Token) and update .env.", {
			cause: error,
		});
	}
	// The gateway's own refusal (portal toggle off) arrives as a bare Error without a code —
	// only the message identifies it.
	if (
		code === DiscordjsErrorCodes.DisallowedIntents ||
		code === DiscordjsErrorCodes.InvalidIntents ||
		/disallowed intents|invalid intents/i.test(text)
	) {
		return new Error(
			'Discord refused the gateway intents: enable "Message Content Intent" under Privileged Gateway Intents on the Bot page of the Developer Portal, or remove DISCORD_ALLOWED_CHANNEL_IDS from .env to run without it.',
			{ cause: error },
		);
	}
	return error instanceof Error ? error : new Error(String(error));
}

const idList = (value: string | undefined): string[] => (value ?? "").split(/[,\s]+/).filter(Boolean);

/** How long Discord shows a "typing" indicator after one call. */
const TYPING_MS = 10_000;
/** How long an ended turn's claim survives for its reply's send. Voice synthesis of a full-budget reply takes ~10 s; past this, the reply was given up on. */
const CLAIM_TTL_MS = 30_000;

export class DiscordTransport implements Transport {
	readonly name = "discord";
	/** Told to the model each turn, since it shapes how answers should be written. */
	readonly context =
		"Channel: Discord (a chat app). Replies render Markdown. A reply longer than 2000 characters is split into several messages, so keep each reply as short as the task allows.";
	/** Discord carries voice messages. */
	readonly voice = true;
	/** With channels configured, a reply to a message from another channel is posted in the first of them. */
	readonly mirrorChatId: string | undefined;

	private readonly token: string;
	private readonly allow: Allow;
	private readonly client: Client;
	private readonly typingIntervalMs: number;
	private onMessage: ((msg: InboundMessage) => Promise<void>) | null = null;
	/** Per chat: how many runs are in flight and the timer that keeps the typing indicator on. */
	private readonly typing = new Map<string, { waiting: number; timer: NodeJS.Timeout }>();
	/**
	 * Per chat, one claim per ended turn whose reply has not gone out yet (expiries, oldest
	 * first). A reply send carries no turn identity, so claims expire: a send that finds only
	 * expired claims falls back to decrementing, which can never leak a forever-typing state.
	 */
	private readonly claims = new Map<string, number[]>();
	/**
	 * The agent's voice replies by message id and the words spoken. A voice bubble carries no text, so a
	 * reaction on one can only say what it was put on because `deliver` remembered it here.
	 */
	private readonly spoken = new Map<string, string>();
	/**
	 * Per chat, per message of the agent's, per user: that user's emoji there and their name. Discord
	 * reports one emoji at a time, where Apron sends the whole set; the note tells the set as it ended
	 * up, so it has to be kept here.
	 */
	private readonly sets = new Map<string, Map<string, Map<string, { name: string; emojis: ReadonlySet<string> }>>>();
	private stopped = false;

	constructor(options: DiscordOptions) {
		this.token = options.token?.trim() ?? "";
		if (!this.token) throw new Error("DiscordTransport: DISCORD_BOT_TOKEN is not set.");
		const userIds = new Set(options.allowedUserIds.map((id) => id.trim()).filter(Boolean));
		if (userIds.size === 0) {
			throw new Error(
				"DiscordTransport: DISCORD_ALLOWED_USER_IDS is empty. The agent can run shell commands on this machine, " +
					"so only the Discord user ids listed there may talk to it. To find yours: Discord → Settings → Advanced → " +
					"Developer Mode, then right-click your name → Copy User ID.",
			);
		}
		const channelIds = new Set((options.allowedChannelIds ?? []).map((id) => id.trim()).filter(Boolean));
		this.allow = { botId: "", userIds, channelIds };
		this.mirrorChatId = channelIds.values().next().value;

		// Least privilege by default: DMs and @mentions carry their content without the
		// privileged Message Content intent. Channel mode needs it — without the intent,
		// non-mention messages arrive with empty content — so it is requested whenever
		// channels are configured. Not enabled on the Developer Portal, login fails and
		// describe() explains. The reaction intents are standard ones — no Portal toggle — and
		// only ever bring a note: a reaction on a message the agent posted (see `reacted`).
		const intents = [
			GatewayIntentBits.Guilds,
			GatewayIntentBits.GuildMessages,
			GatewayIntentBits.DirectMessages,
			GatewayIntentBits.GuildMessageReactions,
			GatewayIntentBits.DirectMessageReactions,
		];
		if (channelIds.size > 0) intents.push(GatewayIntentBits.MessageContent);
		this.client = options.client ?? new Client({ intents, ...(options.apiBase ? { rest: { api: options.apiBase } } : {}) });
		this.typingIntervalMs = options.typingIntervalMs ?? TYPING_MS - 1_000;
	}

	static fromEnv(): DiscordTransport {
		return new DiscordTransport({
			token: process.env.DISCORD_BOT_TOKEN,
			allowedUserIds: idList(process.env.DISCORD_ALLOWED_USER_IDS),
			allowedChannelIds: idList(process.env.DISCORD_ALLOWED_CHANNEL_IDS),
			apiBase: process.env.DISCORD_API_BASE?.trim() || undefined,
		});
	}

	async start(onMessage: (msg: InboundMessage) => Promise<void>, onEnd?: () => void): Promise<void> {
		this.onMessage = onMessage;
		this.client.on(Events.MessageCreate, (message) => void this.receive(message));
		// A reaction on a message the agent posted is a note for its next turn, never a turn.
		this.client.on(Events.MessageReactionAdd, (reaction, user) => this.reacted(reaction as MessageReaction, user as User, 1));
		this.client.on(Events.MessageReactionRemove, (reaction, user) => this.reacted(reaction as MessageReaction, user as User, -1));
		// Bulk removals — every reaction on a message, or one emoji everywhere — so a note never keeps an emoji that is gone.
		this.client.on(Events.MessageReactionRemoveEmoji, (reaction) => this.cleared(reaction.message as Message, emojiOf((reaction as MessageReaction).emoji)));
		this.client.on(Events.MessageReactionRemoveAll, (message) => this.cleared(message as Message)); // partials are never enabled: these are whole messages
		this.client.on(Events.ClientReady, (client) => {
			const bot = client.user;
			const permissions = new PermissionsBitField([
				PermissionsBitField.Flags.ViewChannel,
				PermissionsBitField.Flags.SendMessages,
				PermissionsBitField.Flags.EmbedLinks,
				PermissionsBitField.Flags.ReadMessageHistory,
				PermissionsBitField.Flags.AttachFiles, // voice replies are attachments
			]).bitfield.toString();
			console.log(`discord: logged in as ${bot?.tag ?? bot?.id}${bot ? ` (${bot.id})` : ""}`);
			const channels = this.allow.channelIds.size;
			console.log(`discord: answering DMs${channels > 0 ? ` and every message in ${channels} configured channel(s), ignoring the rest` : " and @mentions"}`);
			// The bot's user id is its application id, which is all an invite link needs.
			console.log(`discord: invite it to a server with https://discord.com/oauth2/authorize?client_id=${bot?.id}&scope=bot&permissions=${permissions}`);
		});
		this.client.on(Events.Error, (error) => {
			console.error("[discord] client error:", describe(error).message);
			const code = (error as { code?: unknown } | undefined)?.code;
			if (code === DiscordjsErrorCodes.TokenInvalid || code === DiscordjsErrorCodes.TokenMissing) onEnd?.(); // it can never reconnect
		});
		this.client.on(Events.ShardReconnecting, () => console.warn("[discord] gateway connection lost; reconnecting…"));
		this.client.on(Events.ShardResume, () => console.log("[discord] gateway connection resumed"));
		this.client.on(Events.Invalidated, () => console.warn("[discord] session invalidated; the client reconnects with a new session"));

		try {
			await this.client.login(this.token);
		} catch (error) {
			throw describe(error);
		}
	}

	/** The channel to post in. `isTextBased()` alone still admits group DMs, which have no `send` in discord.js's types. */
	private async textChannel(chatId: string) {
		const channel = await this.client.channels.fetch(chatId);
		if (!channel?.isTextBased() || !("send" in channel)) throw new Error(`Discord channel ${chatId} is not a text channel`);
		return channel;
	}

	async send(chatId: string, text: string): Promise<void> {
		this.consumeTyping(chatId); // endTyping normally spent this run's claim; error paths send without it
		const channel = await this.textChannel(chatId);
		for (const part of chunk(text)) await channel.send({ content: part });
	}

	/**
	 * Settle a reply in whatever this channel takes first: a voice message (the TTS service's WAV →
	 * OGG/Opus by ffmpeg, with duration and waveform so the bubble renders its real shape), then the
	 * WAV as a regular attachment (it plays, minus the bubble) — without ffmpeg, or when Discord
	 * refuses the voice message, since Send Voice Messages is its own permission — and then the text.
	 * Nothing here is idempotent (Discord has no request ids), so a reply redelivered after a crash
	 * can appear twice: the delivery sweep's at-least-once, as before.
	 */
	async deliver(chatId: string, reply: OutboundReply): Promise<void> {
		if (!reply.audio) return this.send(chatId, reply.text);
		this.consumeTyping(chatId); // a voice reply never reaches send()
		const channel = await this.textChannel(chatId);
		const { data, name } = reply.audio;
		const duration = wavDuration(data);
		const waveform = wavWaveform(data);
		const why = (error: unknown): string => (error instanceof Error ? error.message : String(error));
		try {
			const ogg = await wavToOpusOgg(data);
			const sent = await channel.send({
				flags: [MessageFlags.IsVoiceMessage],
				files: [
					{
						attachment: Buffer.from(ogg),
						name: "voice-message.ogg",
						description: "Voice reply",
						...(duration !== undefined ? { duration } : {}),
						...(waveform !== undefined ? { waveform: Buffer.from(waveform).toString("base64") } : {}),
					},
				],
			});
			this.remember(sent?.id, reply.text); // the bubble carries no words; a reaction on it needs them
			return;
		} catch (error) {
			// Either step: without ffmpeg the WAV is all there is, and a voice message Discord refuses still plays as a regular attachment.
			console.error(`[discord] voice message not sent (${why(error)}); sending the WAV as a regular file instead`);
		}
		try {
			const attached = await channel.send({ files: [{ attachment: Buffer.from(data), name }] });
			this.remember(attached?.id, reply.text);
			return;
		} catch (error) {
			console.error(`[discord] the audio was refused as an attachment too (${why(error)}); sending the text`);
		}
		await this.send(chatId, reply.text);
	}

	async stop(): Promise<void> {
		this.stopped = true;
		for (const chatId of [...this.typing.keys()]) this.typingDone(chatId);
		this.claims.clear();
		this.client.destroy();
	}

	private async receive(message: Message): Promise<void> {
		if (this.stopped || !this.onMessage) return;
		const verdict = classify(message, { ...this.allow, botId: this.client.user?.id ?? "" });
		if (!verdict.ok) {
			if (verdict.reason === "user not allowed") {
				console.warn(`[discord] ignored ${message.author.id} in ${message.channelId}: not in DISCORD_ALLOWED_USER_IDS`);
			}
			return;
		}
		this.typingWhileWaiting(message.channelId, message.channel);
		try {
			await this.onMessage(verdict.message);
		} catch (error) {
			this.typingDone(message.channelId); // send() never came
			console.error("[discord] handler failed:", error);
		}
	}

	private typingWhileWaiting(chatId: string, channel: Message["channel"]): void {
		if (this.typingIntervalMs <= 0 || !("sendTyping" in channel)) return; // off, or group DMs, which discord.js types without it
		const state = this.typing.get(chatId);
		if (state) {
			state.waiting++;
			return;
		}
		const tick = () => void channel.sendTyping().catch(() => {});
		tick();
		this.typing.set(chatId, { waiting: 1, timer: setInterval(tick, this.typingIntervalMs) });
	}

	/**
	 * A reaction put on a message of the agent's, or taken off: a note, so nothing runs here — no
	 * typing, no reply (`classifyReaction`). Only this process's memory is asked: discord.js reports a
	 * reaction solely for a message it holds, so one on a reply from before the last start is never told.
	 */
	private reacted(reaction: MessageReaction, user: User, change: 1 | -1): void {
		if (this.stopped || !this.onMessage || user.bot) return; // as for messages: no bot answers a bot
		const message = reaction.message as Message; // typed as possibly partial; never is, while partials stay off
		const emojis = new Set(this.sets.get(message.channelId)?.get(message.id)?.get(user.id)?.emojis);
		const emoji = emojiOf(reaction.emoji);
		if (change > 0) emojis.add(emoji);
		else emojis.delete(emoji);
		if (this.tell(message, user.id, user.displayName, emojis)) this.keep(message, user.id, user.displayName, emojis);
	}

	/** Every reaction left a message (`emoji` unset), or one emoji taken off it everywhere: the sets kept for it change the same way. */
	private cleared(message: Message, emoji?: string): void {
		if (this.stopped) return;
		const users = this.sets.get(message.channelId)?.get(message.id);
		for (const [userId, { name, emojis: kept }] of [...(users ?? [])]) {
			const emojis = new Set(kept);
			if (emoji) emojis.delete(emoji);
			else emojis.clear();
			this.tell(message, userId, name, emojis);
			this.keep(message, userId, name, emojis);
		}
	}

	/**
	 * Tell the agent about a user's set on one message, if it is the agent's to know (`classifyReaction`):
	 * the note in their next turn's place. A voice bubble's words come from what `deliver` remembered.
	 * Returns whether it was told.
	 */
	private tell(message: Message, userId: string, username: string, emojis: ReadonlySet<string>): boolean {
		if (!this.onMessage) return false;
		const change: ReactionChange = { message, userId, username, emojis: [...emojis] };
		const words = this.spoken.get(message.id) ?? message.content ?? "";
		const verdict = classifyReaction(change, { ...this.allow, botId: this.client.user?.id ?? "" }, words);
		if (verdict.ok) void this.onMessage(verdict.message).catch((error) => console.error("[discord] handler failed:", error));
		return verdict.ok;
	}

	/** Keep a user's set for a message, or forget it once it is empty. */
	private keep(message: Message, userId: string, name: string, emojis: ReadonlySet<string>): void {
		if (emojis.size) this.usersOn(message).set(userId, { name, emojis });
		else this.sets.get(message.channelId)?.get(message.id)?.delete(userId);
	}

	/** The users who hold a reaction on a message of the agent's in this chat, by id — made on first use. */
	private usersOn(message: Message): Map<string, { name: string; emojis: ReadonlySet<string> }> {
		let chat = this.sets.get(message.channelId);
		if (!chat) {
			chat = new Map();
			this.sets.set(message.channelId, chat);
		}
		let users = chat.get(message.id);
		if (!users) {
			users = new Map();
			chat.set(message.id, users);
		}
		return users;
	}

	private remember(id: string | undefined, text: string): void {
		if (!id) return;
		this.spoken.set(id, text);
		if (this.spoken.size > OWN_MESSAGES_KEPT) this.spoken.delete(this.spoken.keys().next().value!);
	}

	private typingDone(chatId: string): void {
		const state = this.typing.get(chatId);
		if (!state) return;
		if (--state.waiting <= 0) {
			clearInterval(state.timer);
			this.typing.delete(chatId);
		}
	}

	/**
	 * The inference turn is over: typing stops before delivery work (voice synthesis), for
	 * text and voice alike. The turn leaves a claim; the reply's own send consumes it instead
	 * of decrementing — so a second queued run keeps typing until its own turn ends, and a
	 * message arriving between this turn's end and its reply keeps its own indicator.
	 */
	endTyping(chatId: string): void {
		const queue = this.claims.get(chatId);
		if (queue) queue.push(Date.now() + CLAIM_TTL_MS);
		else this.claims.set(chatId, [Date.now() + CLAIM_TTL_MS]);
		this.typingDone(chatId);
	}

	private consumeTyping(chatId: string): void {
		const queue = this.claims.get(chatId);
		while (queue?.length) {
			// Shift past stale claims (their turns were given up on); consume the first live one.
			if (queue.shift()! > Date.now()) return;
		}
		if (queue && queue.length === 0) this.claims.delete(chatId);
		this.typingDone(chatId);
	}
}
