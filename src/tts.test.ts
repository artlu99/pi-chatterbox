import test from "node:test";
import assert from "node:assert/strict";
import { PocketTts, speakable } from "./tts.js";

test("speakable: fenced code blocks are announced, not read", () => {
	assert.equal(speakable("Look:\n```js\nconsole.log('secret');\n```"), "Look:\n, code omitted,");
});

test("speakable: unterminated fenced code still gets dropped", () => {
	assert.equal(speakable("```py\nprint(1)"), ", code omitted,");
});

test("speakable: inline code keeps its content without the ticks", () => {
	assert.equal(speakable("run `bun install` now"), "run bun install now");
});

test("speakable: links keep the label", () => {
	assert.equal(speakable("see [the docs](https://example.com/x)"), "see the docs");
});

test("speakable: heading, emphasis and quote markers go away", () => {
	assert.equal(speakable("## Done\n\n**Quick** note\n> quoted"), "Done\n\nQuick note\nquoted");
});

test("speakable: table rows are dropped entirely", () => {
	const spoken = speakable("Stats:\n| a | b |\n| - | - |\n| 1 | 2 |\nDone.");
	assert.ok(!spoken.includes("|"), "no table rows survive");
	assert.match(spoken, /Stats:/);
	assert.match(spoken, /Done\./);
});

test("speakable: a reply that is only a code block is announced as omitted", () => {
	assert.equal(speakable("```\nselect 1;\n```"), ", code omitted,");
});

test("speakable: plain prose is untouched", () => {
	const text = "Plain reply, maybe - with a dash and 2 numbers.";
	assert.equal(speakable(text), text);
});

test("fromEnv: voice replies are off without POCKET_TTS_URL", () => {
	assert.equal(PocketTts.fromEnv({}), undefined);
	assert.equal(PocketTts.fromEnv({ POCKET_TTS_URL: "  " }), undefined);
});

test("fromEnv: URL turns voice on, with optional voice and cap", () => {
	const tts = PocketTts.fromEnv({ POCKET_TTS_URL: " http://localhost:8000/ ", TTS_VOICE: "marius", VOICE_MAX_CHARS: "600" });
	assert.ok(tts);
	assert.equal(tts.url, "http://localhost:8000");
	assert.equal(tts.voice, "marius");
	assert.equal(tts.maxChars, 600);
});

test("speak: posts multipart text to /tts and returns the WAV bytes", async () => {
	const bodies: Array<Record<string, string>> = [];
	const saved = globalThis.fetch;
	globalThis.fetch = (async (url: any, init: any) => {
		const fields: Record<string, string> = {};
		for (const [key, value] of (init.body as FormData).entries()) if (typeof value === "string") fields[key] = value;
		bodies.push({ url: String(url), ...fields });
		return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "audio/wav" } });
	}) as typeof fetch;
	try {
		const tts = new PocketTts({ url: "http://localhost:8000/", voice: "alba" });
		const audio = await tts.speak("Hello **world**");
		assert.ok(audio);
		assert.deepEqual([...audio.data], [1, 2, 3]);
		assert.equal(audio.mimeType, "audio/wav");
		assert.equal(audio.name, "reply.wav");
		assert.equal(bodies.length, 1);
		assert.equal(bodies[0].url, "http://localhost:8000/tts");
		assert.equal(bodies[0].text, "Hello world"); // Markdown stripped
		assert.equal(bodies[0].voice_url, "alba");
	} finally {
		globalThis.fetch = saved;
	}
});

test("speak: the default voice is the server's (no voice_url sent)", async () => {
	const bodies: Array<Record<string, string>> = [];
	const saved = globalThis.fetch;
	globalThis.fetch = (async (_url: any, init: any) => {
		for (const [key, value] of (init.body as FormData).entries()) if (typeof value === "string") bodies.push({ [key]: value });
		return new Response(new Uint8Array([1]), { status: 200 });
	}) as typeof fetch;
	try {
		const tts = new PocketTts({ url: "http://localhost:8000" });
		await tts.speak("hello");
		assert.ok(!("voice_url" in bodies[0]), "no voice_url field was sent");
	} finally {
		globalThis.fetch = saved;
	}
});

test("speak: failures return null instead of throwing", async () => {
	const saved = globalThis.fetch;
	try {
		globalThis.fetch = (async () => new Response("boom", { status: 500 })) as typeof fetch;
		assert.equal(await new PocketTts({ url: "http://localhost:8000" }).speak("hello"), null);
		globalThis.fetch = (async () => {
			throw new Error("connection refused");
		}) as typeof fetch;
		assert.equal(await new PocketTts({ url: "http://localhost:8000" }).speak("hello"), null);
	} finally {
		globalThis.fetch = saved;
	}
});

test("speak: a reply that speaks to nothing is null, and the service is never called", async () => {
	let called = 0;
	const saved = globalThis.fetch;
	globalThis.fetch = (async () => {
		called++;
		return new Response(new Uint8Array([1]), { status: 200 });
	}) as typeof fetch;
	try {
		assert.equal(await new PocketTts({ url: "http://localhost:8000" }).speak("   \n  "), null);
		assert.equal(called, 0);
	} finally {
		globalThis.fetch = saved;
	}
});

test("speak: a reply over the character cap is not spoken", async () => {
	let called = 0;
	const saved = globalThis.fetch;
	globalThis.fetch = (async () => {
		called++;
		return new Response(new Uint8Array([1]), { status: 200 });
	}) as typeof fetch;
	try {
		const tts = new PocketTts({ url: "http://localhost:8000", maxChars: 10 });
		assert.equal(await tts.speak("a".repeat(50)), null);
		assert.equal(called, 0);
	} finally {
		globalThis.fetch = saved;
	}
});
