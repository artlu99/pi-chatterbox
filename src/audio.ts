import { spawn } from "node:child_process";

/**
 * Convert a WAV with ffmpeg, through pipes: no temp files. `output` selects the codec and container;
 * `forWhat` completes the plain-words error when ffmpeg is missing.
 */
function encode(wav: Uint8Array, output: string[], forWhat: string): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		const ffmpeg = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "wav", "-i", "pipe:0", ...output, "pipe:1"], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		const chunks: Buffer[] = [];
		let stderr = "";
		let settled = false;
		const done = (error: unknown, result?: Uint8Array): void => {
			if (settled) return;
			settled = true;
			error ? reject(error) : resolve(result!);
		};
		ffmpeg.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		ffmpeg.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk;
		});
		ffmpeg.on("error", (error) => {
			const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
			done(new Error(missing ? `ffmpeg is not installed; it is needed to turn WAV replies into ${forWhat}` : String(error)));
		});
		ffmpeg.on("close", (code) => {
			const ogg = Buffer.concat(chunks);
			if (code === 0 && ogg.length > 0) done(null, new Uint8Array(ogg));
			else done(new Error(`ffmpeg exited with ${code}${stderr.trim() ? `: ${stderr.trim().slice(0, 200)}` : " and produced nothing"}`));
		});
		ffmpeg.stdin.end(Buffer.from(wav));
	});
}

/** Discord voice messages are OGG/Opus, and PocketTTS produces WAV. */
export const wavToOpusOgg = (wav: Uint8Array): Promise<Uint8Array> => encode(wav, ["-c:a", "libopus", "-b:a", "48k", "-f", "ogg"], "voice messages");

/**
 * Apron has no voice bubble: it plays an upload in whatever player the client has, so the reply is
 * MP3 — the one codec every browser engine and native player takes (WebKit will not play Discord's
 * OGG/Opus) — at about a fifth of the WAV.
 */
export const wavToMp3 = (wav: Uint8Array): Promise<Uint8Array> => encode(wav, ["-c:a", "libmp3lame", "-b:a", "64k", "-ar", "44100", "-f", "mp3"], "Apron audio replies");

const ascii = (wav: Uint8Array, from: number, length: number): string =>
	Array.from(wav.slice(from, from + length), (b) => String.fromCharCode(b)).join("");
const u32 = (wav: Uint8Array, from: number): number => wav[from]! | (wav[from + 1]! << 8) | (wav[from + 2]! << 16) | (wav[from + 3]! << 24);
const u16 = (wav: Uint8Array, from: number): number => wav[from]! | (wav[from + 1]! << 8);

/** One RIFF chunk of a WAV: its id and where its body starts. */
interface RiffChunk {
	id: string;
	bodyStart: number;
	size: number;
}

/**
 * Walk a WAV's RIFF chunks. Shared by `wavDuration` and `wavWaveform` — the walk and its
 * wrinkle live once: PocketTTS streams WAVs with a placeholder data size, so each reader
 * trusts the bytes that actually arrived over the header's size, and a chunk size bigger
 * than the file (placeholder or corruption) ends the walk there.
 */
function* riffChunks(wav: Uint8Array): Generator<RiffChunk> {
	if (ascii(wav, 0, 4) !== "RIFF" || ascii(wav, 8, 4) !== "WAVE") return;
	for (let offset = 12; offset + 8 <= wav.length; ) {
		const id = ascii(wav, offset, 4);
		const size = u32(wav, offset + 4) >>> 0;
		const bodyStart = offset + 8;
		yield { id, bodyStart, size };
		if (size > wav.length - offset) return;
		offset += 8 + size + (size % 2);
	}
}

/**
 * Duration of a WAV file in whole seconds. `undefined` when the bytes don't parse as PCM
 * WAV we understand — callers then omit it.
 */
export function wavDuration(wav: Uint8Array): number | undefined {
	try {
		let byteRate: number | undefined;
		for (const chunk of riffChunks(wav)) {
			if (chunk.id === "fmt " && chunk.bodyStart + 16 <= wav.length) byteRate = u32(wav, chunk.bodyStart + 8); // sample rate × channels × bytes per sample
			if (chunk.id === "data") {
				const audioBytes = Math.max(0, Math.min(chunk.size, wav.length - chunk.bodyStart));
				return byteRate ? Math.round(audioBytes / byteRate) : undefined;
			}
		}
	} catch {
		// A malformed file just means "duration unknown".
	}
	return undefined;
}

/**
 * A 256-bucket amplitude profile of a WAV — the `waveform` metadata Discord's voice bubble
 * renders. The max of |sample| per bucket, normalized so the loudest bucket is 255.
 * `undefined` when the bytes aren't 16-bit PCM WAV we understand — callers then omit it.
 */
export function wavWaveform(wav: Uint8Array): Uint8Array | undefined {
	try {
		let bitsPerSample: number | undefined;
		for (const chunk of riffChunks(wav)) {
			if (chunk.id === "fmt " && chunk.bodyStart + 16 <= wav.length) bitsPerSample = u16(wav, chunk.bodyStart + 14);
			if (chunk.id === "data") {
				if (bitsPerSample !== 16) return undefined;
				const bytes = Math.max(0, Math.min(chunk.size, wav.length - chunk.bodyStart));
				const samples = Math.floor(bytes / 2);
				const heights = new Uint16Array(256);
				let peak = 0;
				if (samples > 0) {
					const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
					for (let i = 0; i < samples; i++) {
						const sample = Math.abs(view.getInt16(chunk.bodyStart + i * 2, true));
						const bucket = Math.floor((i * 256) / samples);
						if (sample > heights[bucket]) heights[bucket] = sample;
						if (sample > peak) peak = sample;
					}
				}
				const profile = new Uint8Array(256);
				for (let bucket = 0; bucket < 256; bucket++) profile[bucket] = peak > 0 ? Math.round((heights[bucket] / peak) * 255) : 0;
				return profile;
			}
		}
	} catch {
		// A malformed file just means "no waveform metadata".
	}
	return undefined;
}
