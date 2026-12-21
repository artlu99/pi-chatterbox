import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { planReplay, REPLAY_CHUNK, REPLAY_MAX_MESSAGES, ReplayCursor } from "../src/replay.js";
import type { InboundMessage } from "../src/transport/types.js";

/** The i-th missed message of a chat, at log position 1000 + i. */
const msg = (i: number, chatId = "general", username = "Owner"): InboundMessage => ({
	chatId,
	messageId: `m${i}`,
	userId: "u1",
	username,
	text: `text ${i}`,
	position: String(1000 + i),
});

/** `history` messages for the fake server: the same, as Apron broadcasts them. */
test("planReplay: one missed message is that message, unchanged — admitted as if it had arrived live", () => {
	assert.deepEqual(planReplay([msg(1)]), [msg(1)]);
	assert.deepEqual(planReplay([]), []);
});

test("planReplay: several are folded into one turn per chunk, oldest turn first, under a line saying what they are", () => {
	const turns = planReplay([1, 2, 3, 4, 5, 6, 7].map((i) => msg(i)));
	assert.equal(turns.length, 2);
	assert.deepEqual(turns[0], {
		chatId: "general",
		messageId: "m1..m5", // stable: the same missed messages replayed are the same submission
		userId: "u1",
		username: "Owner",
		position: "1005", // the last one's: the cursor may move up to here once this turn is in the journal
		text: "(5 messages sent while you were away, oldest first)\ntext 1\ntext 2\ntext 3\ntext 4\ntext 5",
	});
	assert.deepEqual(turns[1], {
		chatId: "general",
		messageId: "m6..m7",
		userId: "u1",
		username: "Owner",
		position: "1007",
		text: "(2 messages sent while you were away, oldest first)\ntext 6\ntext 7",
	});
});

test("planReplay: only the last ten are answered — before that the conversation has moved on", () => {
	const missed = Array.from({ length: 30 }, (_, i) => msg(i + 1));
	const turns = planReplay(missed);
	assert.deepEqual(
		turns.map((t) => t.messageId),
		["m21..m25", "m26..m30"],
	);
	assert.equal(REPLAY_MAX_MESSAGES, 10);
	assert.equal(REPLAY_CHUNK, 5);
});

test("planReplay: who said what only matters with several speakers, and chats are never mixed into one turn", () => {
	const turns = planReplay([msg(1), msg(2, "general", "Guest"), msg(3, "kitchen"), msg(4, "kitchen")]);
	assert.deepEqual(
		turns.map((t) => [t.chatId, t.text]),
		[
			["general", "(2 messages sent while you were away, oldest first)\nOwner: text 1\nGuest: text 2"],
			["kitchen", "(2 messages sent while you were away, oldest first)\ntext 3\ntext 4"],
		],
	);
});

test("ReplayCursor: a first boot has no baseline, and the cursor only ever moves forward", async () => {
	const file = join(mkdtempSync(join("/tmp/opencode", "replay-")), "apron-cursor.json");
	const cursor = await ReplayCursor.open(file);
	assert.equal(cursor.at, undefined, "nothing older than the first boot is ever replayed");
	await cursor.advance("1000");
	await cursor.advance("900"); // a turn admitted late must not drag it back
	assert.equal(cursor.at, "1000");
	assert.equal(JSON.parse(readFileSync(file, "utf8")).position, "1000");
	assert.equal((await ReplayCursor.open(file)).at, "1000", "it survives a restart");
});

test("ReplayCursor: an unreadable cursor starts a new baseline with a warning instead of failing the boot", async () => {
	const file = join(mkdtempSync(join("/tmp/opencode", "replay-")), "apron-cursor.json");
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		for (const content of ["{not json", '{"position":"somewhere"}', '{"position":12}']) {
			writeFileSync(file, content);
			assert.equal((await ReplayCursor.open(file)).at, undefined);
		}
		assert.ok(warnings.every((w) => /cursor is unreadable/.test(w)), warnings.join("\n"));
	} finally {
		console.warn = saved;
		rmSync(file, { recursive: true, force: true });
	}
});
