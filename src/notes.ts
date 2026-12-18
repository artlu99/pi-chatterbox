import type { InboundMessage, Transport } from "./transport/types.js";

/** How many notes are held for one chat's next turn; past that, the oldest are let go. */
export const NOTES_KEPT = 20;
/** How many of the agent's own messages a channel remembers for a reaction on them; past that, the oldest are let go. */
export const OWN_MESSAGES_KEPT = 500;

/**
 * The line the agent is told when someone reacts to a message of its own — the same on every channel
 * that notices reactions. `ownText` is that message as the agent said it, or "" when its words were not
 * written down (a voice reply).
 */
export function reactionNote(who: string, emojis: readonly string[], ownText: string): string {
	// A server stores each emoji fully qualified (Apron, §4.7); the variation selector is noise to a reader.
	const set = [...new Set(emojis.map((emoji) => emoji.replace(/\uFE0F/g, "")))].filter(Boolean);
	const chars = [...ownText.replace(/\s+/g, " ").trim()];
	const words = chars.length > 160 ? `${chars.slice(0, 160).join("")}…` : chars.join("");
	return `(${who} reacted ${set.join(" ")} to ${words ? `your message: "${words}"` : "an earlier message of yours"})`;
}

/**
 * What a channel wants the agent to know without answering (`InboundMessage.note`): a reaction to a
 * message of its own. Nothing runs and nothing is owed — the agent is told at its next turn in that
 * chat, the notes in front of that turn's message, oldest first.
 *
 * A note replaces an earlier one about the same thing from the same user, and an empty one takes it
 * back. So a reaction set that changes in steps — emoji picked one at a time, then some taken off — is
 * told once, as it ended up.
 *
 * In memory only: a note still waiting when the process stops is lost, as a reaction is never replayed.
 */
export class Notes {
	/** Per chat, by transport and chat id: who, and what about → the note. Insertion order keeps what was reacted to first. */
	private readonly pending = new Map<string, Map<string, string>>();

	register(transport: Transport, message: InboundMessage): void {
		const key = this.key(transport, message);
		const about = `${message.userId ?? ""}\u0000${message.messageId}`;
		if (!message.text) {
			this.pending.get(key)?.delete(about);
			return;
		}
		let chat = this.pending.get(key);
		if (!chat) {
			chat = new Map();
			this.pending.set(key, chat);
		}
		chat.set(about, message.text);
		if (chat.size > NOTES_KEPT) chat.delete(chat.keys().next().value!);
	}

	/** The text of the agent's next turn in this chat: the notes waiting, oldest first, then the message itself. */
	into(transport: Transport, message: InboundMessage): string {
		const chat = this.pending.get(this.key(transport, message));
		this.pending.delete(this.key(transport, message));
		return chat?.size ? [...chat.values(), message.text].join("\n") : message.text;
	}

	/** A chat id is unique only within its transport, and may contain colons (Apron). */
	private key(transport: Transport, message: InboundMessage): string {
		return `${transport.name}\n${message.chatId}`;
	}
}
