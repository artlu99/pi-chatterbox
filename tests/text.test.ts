import { test } from "node:test";
import assert from "node:assert/strict";
import { chunk } from "../src/text.js";

const LIMIT = 2000;

test("chunk: a short reply is one message, unchanged", () => {
	const text = "Short answer.\n\n- one\n- two";
	assert.deepEqual(chunk(text, LIMIT), [text]);
	assert.deepEqual(chunk("", LIMIT), []);
});

test("chunk: a long reply is split within the limit and loses nothing", () => {
	const text = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: ${"lorem ipsum dolor sit amet ".repeat(9)}`).join("\n\n");
	assert.ok(text.length > LIMIT * 4);
	const parts = chunk(text, LIMIT);
	assert.ok(parts.length >= 5);
	for (const part of parts) {
		assert.ok(part.length <= LIMIT, `part of ${part.length} chars`);
		assert.equal(part, part.trimStart(), "parts don't start with the separator that was cut");
	}
	// Only the whitespace at the cuts is dropped: every word survives, in order.
	assert.deepEqual(parts.join(" ").split(/\s+/).filter(Boolean), text.split(/\s+/).filter(Boolean));
});

test("chunk: unbroken text is cut at the limit — each channel's own", () => {
	assert.deepEqual(chunk("x".repeat(4500), LIMIT).map((p) => p.length), [2000, 2000, 500]);
	assert.deepEqual(chunk("x".repeat(4500), 4096).map((p) => p.length), [4096, 404]);
	assert.deepEqual(chunk("x".repeat(4500), 12_000), ["x".repeat(4500)]);
});

test("chunk: never splits an emoji (a surrogate pair) in half", () => {
	const parts = chunk("a".repeat(1999) + "😀" + "b".repeat(10), LIMIT);
	assert.equal(parts.length, 2);
	assert.equal(parts[0]!.length, 1999);
	assert.ok(parts[1]!.startsWith("😀"));
});
