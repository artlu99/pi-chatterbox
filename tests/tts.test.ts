import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PocketTts, describeVoice, speakable, voiceGate } from "../src/tts.js";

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

test("fromEnv: URL turns voice on, with an optional voice and the constant budget", () => {
	const logs: string[] = [];
	const saved = console.log;
	console.log = (message: string) => logs.push(String(message));
	try {
		const tts = PocketTts.fromEnv({ POCKET_TTS_URL: " http://localhost:8000/ ", TTS_VOICE: "marius" });
		assert.ok(tts);
		assert.equal(tts.url, "http://localhost:8000");
		assert.equal(tts.voice, "marius");
		assert.equal(tts.maxChars, 1350);
		// The bare-name hint fired exactly once, and the value still went through.
		assert.equal(logs.length, 1);
		assert.match(logs[0]!, /TTS_VOICE_DIR/);
	} finally {
		console.log = saved;
	}
});

test("fromEnv: a local voice file is warned about and dropped — the service's default voice is used", () => {
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		const tts = PocketTts.fromEnv({ POCKET_TTS_URL: "http://localhost:8000", TTS_VOICE: "/data/voices/me.safetensors" });
		assert.ok(tts);
		assert.equal(tts.voice, undefined);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /--default-voice/);
	} finally {
		console.warn = saved;
	}
	// Built-in names and http(s)/hf:// URLs pass through untouched; only the bare name hints.
	const logs: string[] = [];
	const savedLog = console.log;
	console.log = (message: string) => logs.push(String(message));
	try {
		assert.equal(PocketTts.fromEnv({ POCKET_TTS_URL: "http://localhost:8000", TTS_VOICE: "alba" })?.voice, "alba");
		assert.equal(
			PocketTts.fromEnv({ POCKET_TTS_URL: "http://localhost:8000", TTS_VOICE: "hf://kyutai/tts-voices/alba-mackenna/casual.wav" })?.voice,
			"hf://kyutai/tts-voices/alba-mackenna/casual.wav",
		);
		assert.equal(logs.length, 1); // the hint is for the bare name; the URL needs no hint
		assert.match(logs[0]!, /"alba" has no TTS_VOICE_DIR/);
	} finally {
		console.log = savedLog;
	}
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

test("voiceGate: plain prose is voice-worthy — null means go", () => {
	assert.equal(voiceGate("Plain reply, a couple of sentences. Nothing structured.", 1350), null);
});

test("voiceGate: code fences gate, terminated or not", () => {
	assert.match(voiceGate("Look:\n```js\nx()\n```", 1350)!, /code fence/);
	assert.match(voiceGate("Look:\n```js\nx()", 1350)!, /code fence/);
});

test("voiceGate: bullet and numbered lists gate, a dash in prose does not", () => {
	assert.match(voiceGate("- one\n- two", 1350)!, /list/);
	assert.match(voiceGate("* item", 1350)!, /list/);
	assert.match(voiceGate("+ item", 1350)!, /list/);
	assert.match(voiceGate("1. first\n2. second", 1350)!, /list/);
	assert.equal(voiceGate("well - actually, a dash mid-sentence is fine", 1350), null);
});

test("voiceGate: markdown links and bare URLs gate", () => {
	assert.match(voiceGate("see [the docs](https://example.com/x)", 1350)!, /link/);
	assert.match(voiceGate("open https://example.com/x now", 1350)!, /link/);
	assert.match(voiceGate("check <https://example.com>", 1350)!, /link/);
	assert.equal(voiceGate("example.com without a scheme is just words", 1350), null);
});

test("voiceGate: tables gate", () => {
	assert.match(voiceGate("here you go:\n| a | b |\n| - | - |\n| 1 | 2 |", 1350)!, /table/);
});

test("voiceGate: over the char budget gates, with the budget and its seconds in the reason", () => {
	const long = "word ".repeat(400); // 2000 chars of plain prose, nothing structural
	const gate = voiceGate(long, 1350)!;
	assert.match(gate, /1350/);
	assert.match(gate, /90 s/); // 1350 chars ≈ 90 s at the measured ~15 chars/s
	assert.equal(voiceGate(long, 0), null); // 0 = no limit
});

test("speak: a gated reply returns null before any request is made", async () => {
	let called = 0;
	const saved = globalThis.fetch;
	globalThis.fetch = (async () => {
		called++;
		return new Response(new Uint8Array([1]), { status: 200 });
	}) as typeof fetch;
	try {
		const out = await new PocketTts({ url: "http://localhost:8000", maxChars: 1350 }).speak("Look:\n```js\nx()\n```");
		assert.equal(out, null);
		assert.equal(called, 0);
	} finally {
		globalThis.fetch = saved;
	}
});

test("fromEnv: the voice budget is the code constant (~90 s); code can still pass an explicit cap, 0 means unlimited", () => {
	assert.equal(PocketTts.fromEnv({ POCKET_TTS_URL: "http://x" })!.maxChars, 1350);
	assert.equal(new PocketTts({ url: "http://x" }).maxChars, 1350);
	assert.equal(new PocketTts({ url: "http://x", maxChars: 600 }).maxChars, 600);
	assert.equal(new PocketTts({ url: "http://x", maxChars: 0 }).maxChars, 0);
});

test("fromEnv: a TTS_VOICE_DIR identifier resolves to the cloned-voice file, with or without its .safetensors suffix", () => {
	const dir = mkdtempSync(join(tmpdir(), "tts-voices-"));
	writeFileSync(join(dir, "sample.safetensors"), "fake-voice-state");
	const tts = PocketTts.fromEnv({ POCKET_TTS_URL: "http://localhost:8000", TTS_VOICE: "sample", TTS_VOICE_DIR: dir });
	assert.ok(tts);
	assert.equal(tts.voice, undefined);
	assert.equal(tts.voiceFile, join(dir, "sample.safetensors"));
	assert.equal(PocketTts.fromEnv({ POCKET_TTS_URL: "http://localhost:8000", TTS_VOICE: "sample.safetensors", TTS_VOICE_DIR: dir })?.voiceFile, join(dir, "sample.safetensors"));
	// The suffix strip is case-insensitive.
	writeFileSync(join(dir, "AH.safetensors"), "shouting-voice");
	assert.equal(PocketTts.fromEnv({ POCKET_TTS_URL: "http://localhost:8000", TTS_VOICE: "AH.SAFETENSORS", TTS_VOICE_DIR: dir })?.voiceFile, join(dir, "AH.safetensors"));
});

test("fromEnv: a missing cloned voice warns with the available identifiers, and still resolves the path so a later file self-heals", () => {
	const dir = mkdtempSync(join(tmpdir(), "tts-voices-"));
	writeFileSync(join(dir, "zz.safetensors"), "other-voice");
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		const tts = PocketTts.fromEnv({ POCKET_TTS_URL: "http://localhost:8000", TTS_VOICE: "sample", TTS_VOICE_DIR: dir });
		assert.ok(tts);
		assert.ok(tts.voiceFile?.endsWith("sample.safetensors"));
		assert.equal(tts.voice, undefined);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /"sample" has no file/);
		assert.match(warnings[0]!, /available: zz/);
		assert.match(warnings[0]!, /fall back to text/);
	} finally {
		console.warn = saved;
	}
});

test("fromEnv: a missing TTS_VOICE_DIR warns that the directory is gone", () => {
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		const tts = PocketTts.fromEnv({ POCKET_TTS_URL: "http://localhost:8000", TTS_VOICE: "sample", TTS_VOICE_DIR: join(tmpdir(), "tts-voices-gone-xyz") });
		assert.ok(tts?.voiceFile?.endsWith("sample.safetensors"));
		assert.match(warnings[0]!, /directory missing or unreadable/);
	} finally {
		console.warn = saved;
	}
});

test("fromEnv: a bare name with TTS_VOICE_DIR set is an identifier even when it collides with a built-in name; URLs are never hijacked", () => {
	const dir = mkdtempSync(join(tmpdir(), "tts-voices-"));
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		// "alba" is a real pocket-tts built-in — but with the dir set, a bare name is a
		// cloned-voice identifier, and a missing one never silently becomes a built-in.
		const missing = PocketTts.fromEnv({ POCKET_TTS_URL: "http://x", TTS_VOICE: "alba", TTS_VOICE_DIR: dir });
		assert.ok(missing);
		assert.ok(missing.voiceFile?.endsWith("alba.safetensors"));
		assert.equal(missing.voice, undefined);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /"alba" has no file/);
		assert.match(warnings[0]!, /leave TTS_VOICE_DIR unset/);
		// URLs pass through untouched.
		const hf = "hf://kyutai/tts-voices/alba-mackenna/casual.wav";
		const url = PocketTts.fromEnv({ POCKET_TTS_URL: "http://x", TTS_VOICE: hf, TTS_VOICE_DIR: dir });
		assert.equal(url?.voice, hf);
		assert.equal(url?.voiceFile, undefined);
	} finally {
		console.warn = saved;
	}
});

test("fromEnv: a bare name without TTS_VOICE_DIR passes through as a built-in name, with a hint", () => {
	const logs: string[] = [];
	const saved = console.log;
	console.log = (message: string) => logs.push(String(message));
	try {
		const tts = PocketTts.fromEnv({ POCKET_TTS_URL: "http://x", TTS_VOICE: "marius" });
		assert.equal(tts?.voice, "marius");
		assert.equal(tts?.voiceFile, undefined);
		assert.match(logs[0]!, /TTS_VOICE_DIR/);
	} finally {
		console.log = saved;
	}
});

test("fromEnv: an audio-file value is still warned about and dropped, with TTS_VOICE_DIR or not", () => {
	const dir = mkdtempSync(join(tmpdir(), "tts-voices-"));
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		for (const voiceDir of [undefined, dir]) {
			const tts = PocketTts.fromEnv({ POCKET_TTS_URL: "http://x", TTS_VOICE: "me.wav", TTS_VOICE_DIR: voiceDir });
			assert.ok(tts);
			assert.equal(tts.voice, undefined);
			assert.equal(tts.voiceFile, undefined);
		}
		assert.equal(warnings.length, 2);
		assert.match(warnings[0]!, /TTS_VOICE_DIR/);
	} finally {
		console.warn = saved;
	}
});

test("speak: a cloned-voice file is uploaded as voice_wav under its own name, with no voice_url", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tts-voices-"));
	const file = join(dir, "sample.safetensors");
	writeFileSync(file, "voice-bytes");
	const fieldsByCall: Array<Record<string, string>> = [];
	const files: Record<string, File> = {};
	const saved = globalThis.fetch;
	globalThis.fetch = (async (_url: any, init: any) => {
		const fields: Record<string, string> = {};
		for (const [key, value] of (init.body as FormData).entries()) {
			if (typeof value === "string") fields[key] = value;
			else files[key] = value as File;
		}
		fieldsByCall.push(fields);
		return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
	}) as typeof fetch;
	try {
		const tts = new PocketTts({ url: "http://localhost:8000", voiceFile: file });
		const audio = await tts.speak("hello");
		assert.ok(audio);
		assert.deepEqual([...audio.data], [1, 2, 3]);
		assert.equal(fieldsByCall[0]!.text, "hello");
		assert.ok(!("voice_url" in fieldsByCall[0]!), "no voice_url next to an uploaded voice");
		assert.equal(files.voice_wav?.name, "sample.safetensors");
		assert.equal(await files.voice_wav?.text(), "voice-bytes");
		// The file is read fresh per reply: replacing it takes effect without a restart.
		writeFileSync(file, "re-cloned-bytes");
		await tts.speak("hello again");
		assert.equal(await files.voice_wav?.text(), "re-cloned-bytes");
	} finally {
		globalThis.fetch = saved;
	}
});

test("speak: an unreadable voice file returns null and the service is never called", async () => {
	let called = 0;
	const saved = globalThis.fetch;
	globalThis.fetch = (async () => {
		called++;
		return new Response(new Uint8Array([1]), { status: 200 });
	}) as typeof fetch;
	const savedError = console.error;
	console.error = () => {};
	try {
		const tts = new PocketTts({ url: "http://localhost:8000", voiceFile: join(tmpdir(), "tts-no-such-voice", "sample.safetensors") });
		assert.equal(await tts.speak("hello"), null);
		assert.equal(called, 0);
	} finally {
		globalThis.fetch = saved;
		console.error = savedError;
	}
});

test("speak: a voice file wins over a voice_url when both are set — pocket-tts rejects the combination", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tts-voices-"));
	const file = join(dir, "sample.safetensors");
	writeFileSync(file, "voice-bytes");
	const fields: Record<string, string> = {};
	const files: Record<string, File> = {};
	const saved = globalThis.fetch;
	globalThis.fetch = (async (_url: any, init: any) => {
		for (const [key, value] of (init.body as FormData).entries()) {
			if (typeof value === "string") fields[key] = value;
			else files[key] = value as File;
		}
		return new Response(new Uint8Array([1]), { status: 200 });
	}) as typeof fetch;
	try {
		await new PocketTts({ url: "http://localhost:8000", voice: "alba", voiceFile: file }).speak("hello");
		assert.equal(files.voice_wav?.name, "sample.safetensors");
		assert.ok(!("voice_url" in fields), "voice_url must not ride along with voice_wav");
	} finally {
		globalThis.fetch = saved;
	}
});

test("fromEnv: a bare .safetensors filename without TTS_VOICE_DIR is a local file — warned and dropped", () => {
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		const tts = PocketTts.fromEnv({ POCKET_TTS_URL: "http://x", TTS_VOICE: "me.safetensors" });
		assert.ok(tts);
		assert.equal(tts.voice, undefined);
		assert.equal(tts.voiceFile, undefined);
		assert.match(warnings[0]!, /looks like a local file/);
	} finally {
		console.warn = saved;
	}
});

test("fromEnv: a suffix-only TTS_VOICE is a local file, never an empty identifier", () => {
	const dir = mkdtempSync(join(tmpdir(), "tts-voices-"));
	const warnings: string[] = [];
	const saved = console.warn;
	console.warn = (message: string) => warnings.push(String(message));
	try {
		const tts = PocketTts.fromEnv({ POCKET_TTS_URL: "http://x", TTS_VOICE: ".safetensors", TTS_VOICE_DIR: dir });
		assert.ok(tts);
		assert.equal(tts.voice, undefined);
		assert.equal(tts.voiceFile, undefined);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /looks like a local file/);
	} finally {
		console.warn = saved;
	}
});

test("describeVoice: the boot line names the cloned file, the voice_url voice, or the service default", () => {
	assert.equal(describeVoice({ voiceFile: "/v/sample.safetensors" }), `, voice "sample" (cloned: /v/sample.safetensors)`);
	assert.equal(describeVoice({ voice: "alba" }), `, voice "alba"`);
	assert.equal(describeVoice({}), ", default voice");
});

test("speak: a service that accepts the request and never answers is given up on — the reply falls back to text instead of hanging", { timeout: 10_000 }, async () => {
	// A real socket, not a stub: Node's own abort has to work, both before the headers and in a stalled body.
	for (const stall of ["before the headers", "in the body"]) {
		const server = createServer((_req, res) => {
			if (stall === "in the body") {
				res.writeHead(200, { "content-type": "audio/wav" });
				res.write("RIFF"); // then silence
			}
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		const errors: string[] = [];
		const saved = console.error;
		console.error = (message: string) => errors.push(String(message));
		try {
			const started = Date.now();
			assert.equal(await new PocketTts({ url: `http://127.0.0.1:${port}`, timeoutMs: 100 }).speak("hello"), null, stall);
			assert.ok(Date.now() - started < 3_000, `${stall}: it gave up on time`);
			assert.match(errors.at(-1) ?? "", new RegExp(`no answer from http://127\\.0\\.0\\.1:${port}/tts within \\d+ s`));
		} finally {
			console.error = saved;
			server.closeAllConnections(); // the stalled request would otherwise keep the server from closing
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}
});

test("wouldSpeak: the gate and the speakable text decide before any request, as speak then does", () => {
	const tts = new PocketTts({ url: "http://localhost:8000" });
	assert.equal(tts.wouldSpeak("The capital of France is Paris."), true);
	assert.equal(tts.wouldSpeak("See https://example.com"), false, "a link stays text");
	assert.equal(tts.wouldSpeak("- one\n- two"), false, "a list stays text");
	assert.equal(tts.wouldSpeak(""), false, "nothing speakable");
});

test("speak: every synthesis carries the timeout, and the default is the code constant", async () => {
	const saved = globalThis.fetch;
	const signals: AbortSignal[] = [];
	globalThis.fetch = (async (_url: any, init: any) => {
		signals.push(init.signal);
		return new Response(new Uint8Array([1]), { status: 200 });
	}) as typeof fetch;
	try {
		await new PocketTts({ url: "http://localhost:8000" }).speak("hello");
		assert.ok(signals[0] instanceof AbortSignal, "the request can be aborted");
		// A fresh signal each time: one synthesis's deadline never cuts off the next one's.
		await new PocketTts({ url: "http://localhost:8000" }).speak("hello");
		assert.notEqual(signals[0], signals[1]);
	} finally {
		globalThis.fetch = saved;
	}
});
