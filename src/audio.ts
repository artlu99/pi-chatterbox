import { spawn } from "node:child_process";

/**
 * Convert a WAV to OGG/Opus with ffmpeg, through pipes: no temp files.
 * Telegram and Discord voice messages are OGG/Opus, and PocketTTS produces WAV.
 */
export async function wavToOpusOgg(wav: Uint8Array): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		const ffmpeg = spawn(
			"ffmpeg",
			["-hide_banner", "-loglevel", "error", "-f", "wav", "-i", "pipe:0", "-c:a", "libopus", "-b:a", "48k", "-f", "ogg", "pipe:1"],
			{ stdio: ["pipe", "pipe", "pipe"] },
		);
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
			done(new Error(missing ? "ffmpeg is not installed; it is needed to turn WAV replies into voice messages" : String(error)));
		});
		ffmpeg.on("close", (code) => {
			const ogg = Buffer.concat(chunks);
			if (code === 0 && ogg.length > 0) done(null, new Uint8Array(ogg));
			else done(new Error(`ffmpeg exited with ${code}${stderr.trim() ? `: ${stderr.trim().slice(0, 200)}` : " and produced nothing"}`));
		});
		ffmpeg.stdin.end(Buffer.from(wav));
	});
}

/**
 * Duration of a WAV file in whole seconds. Read from the RIFF header, with one wrinkle:
 * PocketTTS streams its WAVs with a placeholder data size (the length isn't known while
 * streaming), so the real remaining bytes are what counts. `undefined` when the bytes
 * don't parse as PCM WAV we understand — callers then omit it.
 */
export function wavDuration(wav: Uint8Array): number | undefined {
	try {
		const ascii = (from: number, length: number): string =>
			Array.from(wav.slice(from, from + length), (b) => String.fromCharCode(b)).join("");
		const u32 = (from: number): number => wav[from]! | (wav[from + 1]! << 8) | (wav[from + 2]! << 16) | (wav[from + 3]! << 24);
		if (ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") return undefined;
		let byteRate: number | undefined;
		let audioBytes: number | undefined;
		for (let offset = 12; offset + 8 <= wav.length; ) {
			const id = ascii(offset, 4);
			const size = u32(offset + 4) >>> 0;
			const bodyStart = offset + 8;
			if (id === "fmt " && bodyStart + 16 <= wav.length) byteRate = u32(bodyStart + 8); // sample rate × channels × bytes per sample
			if (id === "data") {
				// The header's size can be a placeholder on streamed WAVs; trust the bytes we actually have.
				audioBytes = Math.max(0, Math.min(size, wav.length - bodyStart));
				break;
			}
			if (size > wav.length - offset) break; // corrupt or placeholder size on a non-data chunk
			offset += 8 + size + (size % 2);
		}
		if (!byteRate || audioBytes === undefined) return undefined;
		return Math.round(audioBytes / byteRate);
	} catch {
		// A malformed file just means "duration unknown".
	}
	return undefined;
}

/**
 * A 256-bucket amplitude profile of a WAV — the `waveform` metadata Discord's voice bubble
 * renders. The max of |sample| per bucket, normalized so the loudest bucket is 255. Reads the
 * bytes that actually arrived (PocketTTS's streamed placeholder sizes, as in `wavDuration`).
 * `undefined` when the bytes aren't 16-bit PCM WAV we understand — callers then omit it.
 */
export function wavWaveform(wav: Uint8Array): Uint8Array | undefined {
	try {
		const ascii = (from: number, length: number): string =>
			Array.from(wav.slice(from, from + length), (b) => String.fromCharCode(b)).join("");
		const u32 = (from: number): number => wav[from]! | (wav[from + 1]! << 8) | (wav[from + 2]! << 16) | (wav[from + 3]! << 24);
		const u16 = (from: number): number => wav[from]! | (wav[from + 1]! << 8);
		if (ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") return undefined;
		let bitsPerSample: number | undefined;
		let audio: { start: number; end: number } | undefined;
		for (let offset = 12; offset + 8 <= wav.length; ) {
			const id = ascii(offset, 4);
			const size = u32(offset + 4) >>> 0;
			const bodyStart = offset + 8;
			if (id === "fmt " && bodyStart + 16 <= wav.length) bitsPerSample = u16(bodyStart + 14);
			if (id === "data") {
				const bytes = Math.max(0, Math.min(size, wav.length - bodyStart));
				audio = { start: bodyStart, end: bodyStart + bytes };
				break;
			}
			if (size > wav.length - offset) break; // corrupt or placeholder size on a non-data chunk
			offset += 8 + size + (size % 2);
		}
		if (bitsPerSample !== 16 || !audio) return undefined;
		const samples = Math.floor((audio.end - audio.start) / 2);
		const heights = new Uint16Array(256);
		let peak = 0;
		if (samples > 0) {
			const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
			for (let i = 0; i < samples; i++) {
				const sample = Math.abs(view.getInt16(audio.start + i * 2, true));
				const bucket = Math.floor((i * 256) / samples);
				if (sample > heights[bucket]) heights[bucket] = sample;
				if (sample > peak) peak = sample;
			}
		}
		const profile = new Uint8Array(256);
		for (let bucket = 0; bucket < 256; bucket++) profile[bucket] = peak > 0 ? Math.round((heights[bucket] / peak) * 255) : 0;
		return profile;
	} catch {
		// A malformed file just means "no waveform metadata".
	}
	return undefined;
}
