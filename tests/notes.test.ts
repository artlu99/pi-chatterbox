import { test } from "node:test";
import assert from "node:assert/strict";
import { NOTES_KEPT, Notes, reactionNote } from "../src/notes.js";
import type { InboundMessage, Transport } from "../src/transport/types.js";

const apron = { name: "apron" } as Transport;
const discord = { name: "discord" } as Transport;
const OWNER = "owner-1";
const GUEST = "guest-7";

/** A note: `who`'s reaction on the agent's message `about`. */
const note = (who: string, about: string, text: string, chatId = "general"): InboundMessage => ({ chatId, messageId: about, userId: who, text, note: true });
const message = (text: string, chatId = "general"): InboundMessage => ({ chatId, messageId: "m1", userId: OWNER, username: "owner", text });

test("reactionNote: who put which emoji on which of the agent's messages, as one short line", () => {
	assert.equal(
		reactionNote("Run", ["👍️", "🎉", "👍️"], "The capital of France is **Paris**.\nIt has been so since 508."),
		'(Run reacted 👍 🎉 to your message: "The capital of France is **Paris**. It has been so since 508.")',
		"as a server stores them — fully qualified — with a duplicate; on one line",
	);
	// A long message is quoted to its first 160 characters.
	assert.equal(reactionNote("Run", ["👍"], "first line\n" + "word ".repeat(100)), `(Run reacted 👍 to your message: "first line ${"word ".repeat(29)}word…")`);
	// A voice reply whose words were not written down.
	assert.equal(reactionNote("Run", ["❤️"], "  "), "(Run reacted ❤ to an earlier message of yours)");
});

test("Notes: a note is told in front of the next turn's message in that chat, once — the turn after that is plain again", () => {
	const notes = new Notes();
	notes.register(apron, note(OWNER, "r501", '(owner reacted 👍 to your message: "I\'m Juno.")'));
	assert.equal(notes.into(apron, message("and the weather?")), '(owner reacted 👍 to your message: "I\'m Juno.")\nand the weather?');
	assert.equal(notes.into(apron, message("hello?")), "hello?", "told once");
});

test("Notes: the latest note about a thing replaces the earlier one — a set that changes in steps is told once, as it ended up — while other things and other people are told each, and an emptied one is taken back", () => {
	const notes = new Notes();
	notes.register(apron, note(OWNER, "r501", "one 👍"));
	notes.register(apron, note(OWNER, "r502", "two 👎"));
	notes.register(apron, note(OWNER, "r501", "one 👍 🎉"));
	notes.register(apron, note(GUEST, "r501", "guest 👍"));
	notes.register(apron, note(OWNER, "r502", ""));
	assert.equal(notes.into(apron, message("hi")), "one 👍 🎉\nguest 👍\nhi", "what was reacted to first comes first");
	// Taking back what was never registered is nothing.
	notes.register(apron, note(OWNER, "r502", ""));
	assert.equal(notes.into(apron, message("hm")), "hm");
});

test("Notes: a note belongs to its own chat and its own channel, and only the newest are kept", () => {
	const notes = new Notes();
	notes.register(apron, note(OWNER, "r501", "apron general 👍"));
	notes.register(apron, note(OWNER, "r501", "apron random 👍", "random"));
	notes.register(discord, note(OWNER, "r501", "discord 👍"));
	assert.equal(notes.into(discord, message("hi", "general")), "discord 👍\nhi", "the same chat id on another channel is another conversation");
	assert.equal(notes.into(apron, message("hi", "random")), "apron random 👍\nhi");
	assert.equal(notes.into(apron, message("hi")), "apron general 👍\nhi");
	for (let i = 0; i < NOTES_KEPT + 5; i++) notes.register(apron, note(OWNER, `r${i}`, `note ${i}`));
	const told = notes.into(apron, message("enough")).split("\n");
	assert.equal(told.length, NOTES_KEPT + 1, `the message and the ${NOTES_KEPT} newest notes`);
	assert.equal(told[0], "note 5", "the oldest were let go");
});
