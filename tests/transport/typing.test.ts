import { test } from "node:test";
import assert from "node:assert/strict";
import { Typing } from "../../src/transport/typing.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("Typing: on from a chat's first turn, sent again while one runs, off when the last one ends — and told off once", async () => {
	const shown: string[] = [];
	const hidden: string[] = [];
	const typing = new Typing(5, (chatId) => shown.push(chatId), (chatId) => hidden.push(chatId));
	typing.start("a");
	typing.start("a"); // a second message waiting behind a running one
	typing.start("b");
	assert.deepEqual(shown, ["a", "b"]);
	typing.end("a");
	assert.deepEqual(hidden, [], "a still has a turn in flight");
	typing.end("a");
	assert.deepEqual(hidden, ["a"]);
	await sleep(25);
	const b = shown.filter((chatId) => chatId === "b").length;
	assert.ok(b >= 3, `b keeps being refreshed (${b})`);
	assert.equal(shown.filter((chatId) => chatId === "a").length, 1, "a is not sent again once its turns ended");
	typing.endAll();
	assert.deepEqual(hidden, ["a", "b"]);
	await sleep(25);
	assert.equal(shown.filter((chatId) => chatId === "b").length, b, "nothing is sent once every chat is done");
});

test("Typing: 0 turns the signal off, and a chat with no turn to end is left alone", () => {
	const shown: string[] = [];
	const typing = new Typing(0, (chatId) => shown.push(chatId));
	typing.start("a");
	typing.end("nowhere");
	typing.endAll();
	assert.deepEqual(shown, []);
});
