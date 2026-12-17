/**
 * The seam between the durable agent core and any chat platform.
 *
 * A Transport is deliberately dumb: it moves text in and out. All state,
 * history, retries and resume live in the durable harness (SQLite), so a
 * transport can die and come back without losing anything.
 */
export interface InboundMessage {
	/** Stable chat identifier within the transport (e.g. Telegram chat id). */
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
}

export interface Transport {
	/** "cli" | "discord" | "apron" — prefixes the durable requestId. */
	readonly name: string;
	/**
	 * What the model should know about this channel, told to it each turn: how replies render,
	 * how long they may be. Optional; omitted, the model is told nothing about the channel.
	 */
	readonly context?: string;
	/**
	 * Where a reply goes when its message came from another transport: several channels can share one
	 * agent, and every reply goes to each of them. Unset: only this transport's own messages are answered here.
	 */
	readonly mirrorChatId?: string;
	/** Connect and start delivering inbound messages to the handler. `onEnd` fires when the transport's input ends for good. */
	start(onMessage: (msg: InboundMessage) => Promise<void>, onEnd?: () => void): Promise<void>;
	/** Push a message into a chat. Long answers may be called multiple times per run. */
	send(chatId: string, text: string): Promise<void>;
	stop(): Promise<void>;
	/**
	 * Attach a voice reply to a chat. Optional: channels without audio omit it, and callers
	 * must cope with that (the text reply is the source of truth, never the audio).
	 */
	sendVoice?(chatId: string, audio: VoiceAudio): Promise<void>;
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
}

/** An audio attachment for a voice reply. */
export interface VoiceAudio {
	/** Raw audio bytes (WAV from the TTS service; transports convert as their channel needs). */
	data: Uint8Array;
	mimeType: string;
	name: string;
}
