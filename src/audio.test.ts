import test from "node:test";
import assert from "node:assert/strict";
import { wavDuration, wavToOpusOgg } from "./audio.js";

/** A minimal 16-bit mono PCM RIFF file of `seconds` at 24 kHz. */
function wav(seconds = 2, sampleRate = 24_000): Uint8Array {
	const dataBytes = sampleRate * 2 * seconds;
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + dataBytes, 4);
	header.write("WAVE", 8);
	header.write("fmt ", 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(1, 22); // mono
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(sampleRate * 2, 28); // byte rate
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(dataBytes, 40);
	return new Uint8Array(Buffer.concat([header, Buffer.alloc(dataBytes)]));
}

test("wavDuration: reads whole seconds from the header", () => {
	assert.equal(wavDuration(wav(2)), 2);
	assert.equal(wavDuration(wav(17, 16_000)), 17);
	assert.equal(wavDuration(wav(0.4)), 0); // shorter than a second rounds to 0
});

test("wavDuration: garbage is undefined, never a crash", () => {
	assert.equal(wavDuration(new Uint8Array([1, 2, 3])), undefined);
	assert.equal(wavDuration(new Uint8Array()), undefined);
});

test("wavDuration: PocketTTS streams WAVs with a placeholder data size — measure what arrived", () => {
	const streamed = wav(2);
	Buffer.from(streamed).writeUInt32LE(2_000_000_000, 40); // the header claims ~2 GB
	assert.equal(wavDuration(streamed), 2);
});

test("wavToOpusOgg: without ffmpeg on the PATH it rejects with a plain-words reason", async () => {
	const saved = process.env.PATH;
	process.env.PATH = "/data/tmp/opencode/none";
	try {
		await assert.rejects(wavToOpusOgg(wav(1)), /ffmpeg is not installed/);
	} finally {
		process.env.PATH = saved;
	}
});
