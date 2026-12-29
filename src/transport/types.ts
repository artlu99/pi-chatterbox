/**
 * The seam between the durable agent core and any chat platform.
 *
 * A Transport is deliberately dumb: it moves messages in and out. All state,
 * history, retries and resume live in the durable harness (SQLite), so a
 * transport can die and come back without losing anything.
 *
 * THE MULTI-CHANNEL CONTRACT
 *
 * One process may serve several channels over one profile. The core treats them
 * alike and never asks for a channel by name; whatever is channel-specific is
 * expressed here, as an optional member. A member that is present is a capability.
 *
 *                        Discord        Apron            Telegram        Slack           CLI
 * carries text           send()         send()           send()          send()          send()
 * carries a voice reply  voice → true   voice → true     voice → true    voice → true    voice → false
 * shows a working        endTyping()    endTyping()      endTyping()     — (none for      —
 *   indicator                                                               an app)
 * replays what arrived   —              missed(),        —               —               —
 *   while the agent was                  position on
 *   down                                 every message
 * quotes the message     —              replyTo on every  replyTo on the    — (it threads    —
 *   answered                             reply            first part      the reply)
 * posts a redelivered    — (cannot)      key on every     — (cannot)       — (cannot)       —
 *   reply once                           reply
 * notices a reaction     as a note,      as a note,       —               —               —
 *   on the agent's own   told at the     told at the
 *   message              next turn       next turn
 * holds a live,          —              liveReply(),      —               —               —
 *   replaceable message
 *
 * Replies go only to the channel a message came from — origin-only, the owner's
 * decision of 2026-12-18; the mirror row above was removed with it.
 *
 * What the core owes a channel: every reply carries a `key` that stays the same
 * across redeliveries and a `replyTo` when it answers one message of that
 * channel; typing is ended once per turn on the message's own channel; a
 * message is handed over exactly once per process, live or by replay.
 *
 * What a channel owes the core: `deliver` settles a reply in whatever shape the
 * channel can — never nothing, unless the channel itself is broken — and
 * `send`/`deliver` reject when a message did not go out. Something that is not
 * a message may still be handed over as one, flagged `note` (Apron: a reaction
 * on the agent's own message): the core registers it and puts it in front of
 * the agent's next turn, wherever that comes from — it starts no turn, is owed
 * no reply, shows no typing and is never replayed. `reactionNote`
 * (src/notes.ts) writes its line, the same on every channel. The model is never
 * told which channel a message came from (owner decision, 2026-12-17): it holds
 * one conversation, wherever it is held.
 *
 * A live message (`LiveReply`) is a reply shown while it is made: best-effort
 * in everything. Nothing it does may cost the reply, which `deliver` and `send`
 * settle in the ordinary way whenever the live message is not there to take it.
 */

/** A message on its way in. */
export interface InboundMessage {
	/**
	 * Stable chat identifier within the transport (a Telegram chat id, a Slack channel id), and where
	 * the reply must land when that is narrower than the chat: a Discord thread's own id, a Telegram
	 * forum topic as `<chat>:<thread>`, a Slack thread as `<channel>:<ts>`.
	 */
	chatId: string;
	/** Transport-native message id; used as the durable requestId, so redeliveries dedupe. */
	messageId: string;
	userId?: string;
	username?: string;
	text: string;
	/**
	 * Where this message sits in its channel's log, when the channel keeps one (Apron). Positions are
	 * decimal strings that order as numbers; the agent persists the newest one it has taken in, so a
	 * restart can replay what arrived while it was down (src/replay.ts).
	 */
	position?: string;
	/**
	 * Not something to answer but something to know: the agent is told `text` at its next turn, in
	 * front of that turn's message, and nothing else happens — no turn, no reply, no typing, never a
	 * replay. A channel sets it for a reaction put on a message of the agent's own (Apron and Discord).
	 * `messageId` then names what the note is about, so a later note about the same thing from the
	 * same user replaces it, and an empty `text` takes it back.
	 */
	readonly note?: true;
}

/**
 * What a message is of a reply whose text and voice go out separately (`Transport.textFirstThenVoice`,
 * Apron alone), as the channel writes it on the message for a client that pairs the two: both
 * carry the reply's `seq` — the journal submission id, durable and increasing, so a voice note
 * delayed by retries is still placed — and the text says whether a voice will follow.
 */
export type ReplyTag = { readonly seq: number; readonly part: "text"; readonly voice: "pending" | "none" } | { readonly seq: number; readonly part: "voice" };

/**
 * A reply on its way out, as far as the core knows it. The channel decides the shape it takes.
 */
export interface OutboundReply {
	text: string;
	/** The reply's voice, synthesized once for every channel. `null` or absent: the reply is text. */
	audio?: VoiceAudio | null;
	/**
	 * Names this reply across attempts: a reply redelivered after a crash carries the same key. A
	 * channel that deduplicates posts (Apron, by request id) then posts it once; the others ignore it.
	 */
	key?: string;
	/**
	 * This channel's id of the message being answered, when the reply answers exactly one. A channel
	 * that can quote does (Apron). A reply to several messages at once carries none. A quote that the
	 * channel cannot place must never cost the reply.
	 */
	replyTo?: string;
	/** Set only by the core, only for a `textFirstThenVoice` channel; the others ignore it. */
	tag?: ReplyTag;
}

/**
 * A message that shows a run while it is made and becomes its reply (src/trace.ts writes what it
 * shows). Apron holds it as live text; Discord has nothing of the kind, so it has none.
 */
export interface LiveReply {
	/** Show `text` in place of whatever the message shows. The channel paces its writes; never throws. */
	show(text: string): void;
	/**
	 * The run ended, and the reply delivered under `key` (`OutboundReply.key`) settles this message
	 * instead of being posted. Any other reply posted into the chat leaves it alone.
	 */
	settled(key: string): void;
	/** The turn failed, and nothing will settle this message: leave nothing behind. */
	drop(): void;
}

export interface Transport {
	/** "cli" | "discord" | "apron" | "telegram" | "slack" — prefixes the durable requestId. */
	readonly name: string;
	/**
	 * What the model should know about this channel, told to it each turn: how replies render,
	 * how long they may be. Optional; omitted, the model is told nothing about the channel.
	 */
	readonly context?: string;
	/** Whether the channel can carry a voice reply at all. False: every reply goes out as text, whatever audio it has. */
	readonly voice: boolean;
	/**
	 * Whether the reply's text settles at once, the voice note following as its own message once
	 * synthesized. False (the default): the voice carries the reply, the text only as its fallback.
	 */
	readonly textFirstThenVoice?: boolean;
	/** Connect and start delivering inbound messages to the handler. `onEnd` fires when the transport's input ends for good. */
	start(onMessage: (msg: InboundMessage) => Promise<void>, onEnd?: () => void): Promise<void>;
	/**
	 * Push one message into a chat — a notice, an error, a command's output. Long answers may be
	 * called multiple times per run. `reply` is passed when the text is a reply, so a channel that
	 * can quote or deduplicate can; it rejects when the message did not go out.
	 */
	send(chatId: string, text: string, reply?: Pick<OutboundReply, "key" | "replyTo" | "tag">): Promise<void>;
	/**
	 * Settle a reply in this chat in whatever shape the channel can: its voice if there is audio and
	 * the channel carries it, else its text — never nothing, unless the channel itself is broken,
	 * in which case it rejects. The shape is the channel's to choose (Discord: a voice bubble, then
	 * the audio as a regular attachment, then text; Apron: one message, the audio if the server takes
	 * it and the text if not).
	 */
	deliver(chatId: string, reply: OutboundReply): Promise<void>;
	stop(): Promise<void>;
	/**
	 * What arrived while the agent was not listening: the messages after `since` (the newest position
	 * it took in), oldest first and each carrying its position, plus the position to resume from next
	 * time, which is past everything the channel had when asked. With `since` undefined — a first
	 * boot, no baseline — it returns no messages and the current position, so nothing older is ever
	 * replayed. Only a channel with a server-side log can answer; the others are asked nothing.
	 */
	missed?(since: string | undefined): Promise<{ messages: InboundMessage[]; position: string }>;
	/**
	 * End this chat's "typing" indicator once the inference turn is over — before delivery
	 * work continues (voice synthesis, chunked sends). Optional; the reply's own send is
	 * still a fallback that ends it, so a transport without this stays correct.
	 */
	endTyping?(chatId: string): void;
	/**
	 * A message shown now in `chatId`, quoting `replyTo` when the channel can, that becomes the
	 * reply once the run settles (`LiveReply.settled`). Null when the channel cannot hold one now.
	 * One per chat while a run is on: asked again there, the same one comes back.
	 */
	liveReply?(chatId: string, replyTo?: string): Promise<LiveReply | null>;
}

/** An audio attachment for a voice reply. */
export interface VoiceAudio {
	/** Raw audio bytes (WAV from the TTS service; transports convert as their channel needs). */
	data: Uint8Array;
	mimeType: string;
	name: string;
}
