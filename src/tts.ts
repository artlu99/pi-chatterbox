import { readFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { VoiceAudio } from "./transport/types.js";

export interface PocketTtsOptions {
	/** Base URL of `pocket-tts serve`, e.g. `http://localhost:8000`. Its presence turns voice replies on. */
	url: string;
	/**
	 * Voice for spoken replies, sent as the `voice_url` form field: a built-in name
	 * ("alba", "marius", …) or an http(s)/hf:// URL. Unset: whatever voice
	 * `pocket-tts serve` was started with.
	 */
	voice?: string;
	/**
	 * Path to a cloned-voice .safetensors file, uploaded fresh on every reply as the
	 * `voice_wav` form field — replacing the file needs no restart. Set by fromEnv from
	 * TTS_VOICE + TTS_VOICE_DIR; wins over `voice`.
	 */
	voiceFile?: string;
	/** Replies whose speakable text exceeds this many chars are not voiced (text fallback). Unset: VOICE_BUDGET_CHARS. 0: no limit. */
	maxChars?: number;
	/** How long the service may take to answer one synthesis before the reply falls back to text. Unset: TTS_TIMEOUT_MS. */
	timeoutMs?: number;
}

/** Voice budget: replies whose speakable text exceeds this arrive as text. 1350 ≈ 90 s of speech at the measured ~15 chars/s. */
const VOICE_BUDGET_CHARS = 1350;
/**
 * How long one synthesis may take, headers and body together. A hung service is the one failure
 * that would not surface on its own: without this, the reply never falls back to text, and every
 * later reply on every channel waits behind it in the single delivery queue. The slowest synthesis
 * plus delivery on record is 18.5 s for 57 s of audio (the live bot's log, 2026-12-17), so this is
 * about three times a slow but working one.
 */
const TTS_TIMEOUT_MS = 60_000;

/** An http(s) or hf:// URL — `voice_url` accepts these verbatim. */
function isVoiceUrl(voice: string): boolean {
	return /^(https?|hf):\/\//.test(voice);
}

/** An audio-file extension, i.e. a value meant as a path rather than a voice name (.safetensors excluded: it is the cloned-voice format, handled by TTS_VOICE_DIR). */
const AUDIO_EXT = /\.(wav|mp3|flac|ogg|opus|m4a|aiff?)$/i;

/**
 * A local file path — `voice_url` only takes built-in names or http(s)/hf:// URLs, so a
 * path would fail every request with a 400. Cloned voices go through TTS_VOICE_DIR
 * instead, or serve one as the service default (`pocket-tts serve --default-voice`).
 */
function localVoiceFile(voice: string): boolean {
	return !isVoiceUrl(voice) && (/[\\/]/.test(voice) || /\.(wav|mp3|flac|ogg|opus|m4a|aiff?|safetensors)$/i.test(voice));
}

/** One line saying what a TTS_VOICE_DIR holds, for the missing-voice warning. */
function describeVoiceDir(dir: string): string {
	try {
		const ids = readdirSync(dir)
			.filter((f) => /\.safetensors$/i.test(f))
			.map((f) => f.replace(/\.safetensors$/i, ""))
			.sort();
		return ids.length > 0 ? `available: ${ids.join(", ")}` : "directory exists but holds no .safetensors files";
	} catch {
		return "directory missing or unreadable";
	}
}

/** The voice part of the "voice replies: on" boot line: what would actually speak. */
export function describeVoice(tts: { voice?: string; voiceFile?: string }): string {
	if (tts.voiceFile) return `, voice "${path.basename(tts.voiceFile).replace(/\.safetensors$/i, "")}" (cloned: ${tts.voiceFile})`;
	if (tts.voice) return `, voice "${tts.voice}"`;
	return ", default voice";
}

/**
 * Client for Kyutai's PocketTTS run as a separate service (`pocket-tts serve`).
 *
 * `POST /tts` (multipart) takes `text` plus one optional voice — `voice_url` (built-in
 * name or http(s)/hf:// URL) or `voice_wav` (uploaded audio or .safetensors file) — and
 * streams `audio/wav` back. Errors never throw: the text reply has already been delivered,
 * so a failed voice reply just logs.
 */
export class PocketTts {
	readonly url: string;
	readonly voice: string | undefined;
	readonly voiceFile: string | undefined;
	readonly maxChars: number;
	readonly timeoutMs: number;
	/** Told to the model each turn, so it writes answers that survive being read aloud. */
	readonly context =
		"Voice replies are on: this answer is delivered as a voice message, and text goes out only if audio fails. Prefer short, plain prose; avoid code blocks, tables and links unless the task needs them.";

	constructor(options: PocketTtsOptions) {
		this.url = options.url.replace(/\/+$/, "");
		this.voice = options.voice || undefined;
		this.voiceFile = options.voiceFile || undefined;
		this.maxChars = options.maxChars ?? VOICE_BUDGET_CHARS;
		this.timeoutMs = options.timeoutMs ?? TTS_TIMEOUT_MS;
	}

	/**
	 * Voice replies are on only when `POCKET_TTS_URL` is set. TTS_VOICE names the voice: a
	 * built-in name or http(s)/hf:// URL goes out as `voice_url`; when TTS_VOICE_DIR is set,
	 * a bare identifier (optionally written with its .safetensors suffix) names a cloned-voice
	 * file in that directory, uploaded fresh as `voice_wav` on every reply.
	 */
	static fromEnv(env: Record<string, string | undefined> = process.env): PocketTts | undefined {
		const url = env.POCKET_TTS_URL?.trim();
		if (!url) return undefined;
		const voiceDir = env.TTS_VOICE_DIR?.trim() || undefined;
		let voice = env.TTS_VOICE?.trim() || undefined;
		let voiceFile: string | undefined;
		const id = voice ? voice.replace(/\.safetensors$/i, "") : undefined;
		if (voice && voiceDir && id && !isVoiceUrl(voice) && !/[\\/]/.test(voice) && !AUDIO_EXT.test(voice)) {
			// Cloned voice by identifier: <dir>/<identifier>.safetensors.
			voiceFile = path.join(voiceDir, `${id}.safetensors`);
			voice = undefined;
			if (!existsSync(voiceFile)) {
				console.warn(
					`[tts] TTS_VOICE "${id}" has no file at ${voiceFile} (${describeVoiceDir(voiceDir)}). ` +
						"Voice replies fall back to text until it exists; no restart needed. " +
						"To use a built-in voice name instead, leave TTS_VOICE_DIR unset.",
				);
			}
		} else if (voice && localVoiceFile(voice)) {
			console.warn(
				`[tts] TTS_VOICE="${voice}" looks like a local file, but pocket-tts serve's voice_url only takes built-in ` +
					"names or http(s)/hf:// URLs. For a cloned voice: put its .safetensors file in TTS_VOICE_DIR and set " +
					"TTS_VOICE to the file's identifier, or serve it as the service default with " +
					"`pocket-tts serve --default-voice voice.safetensors`. Using the service's default voice.",
			);
			voice = undefined;
		} else if (voice && !voiceDir && !isVoiceUrl(voice)) {
			console.log(`[tts] TTS_VOICE "${voice}" has no TTS_VOICE_DIR, so it goes to pocket-tts as a built-in voice name (cloned voices need TTS_VOICE_DIR).`);
		}
		// The voice budget is the VOICE_BUDGET_CHARS constant — tuning is code, not configuration.
		return new PocketTts({
			url,
			voice,
			voiceFile,
		});
	}

	/**
	 * Whether `speak` would try at all — the gate and the speakable text decide before any request.
	 * Says so when it would not, in `speak`'s words: a textFirstThenVoice channel gates here, and
	 * never reaches `speak`, so without this a reply without its voice would be a silent one.
	 */
	wouldSpeak(text: string): boolean {
		const gate = voiceGate(text, this.maxChars);
		if (gate) console.debug(`[tts] reply gated from voice: ${gate}`);
		return gate === null && speakable(text) !== "";
	}

	/** Speech for `text`, verbatim bytes. `null` when the gate, the service, or the cap says no. */
	async speak(text: string): Promise<VoiceAudio | null> {
		const speech = speakable(text);
		const gate = voiceGate(text, this.maxChars, speech);
		if (gate) {
			console.debug(`[tts] reply gated from voice: ${gate}`);
			return null;
		}
		if (!speech) return null;
		// The start marker for the generation — the longest silence in a voice reply.
		console.debug(`[tts] voicing ${speech.length} chars…`);
		const form = new FormData();
		form.append("text", speech);
		if (this.voiceFile) {
			// Uploaded fresh on every reply, so a re-exported voice applies on the next turn.
			try {
				const voiceBytes = await readFile(this.voiceFile);
				form.append("voice_wav", new Blob([voiceBytes]), path.basename(this.voiceFile));
			} catch (error) {
				console.error(`[tts] voice file ${this.voiceFile} unreadable, replying as text:`, error instanceof Error ? error.message : error);
				return null;
			}
		} else if (this.voice) {
			form.append("voice_url", this.voice);
		}
		try {
			const response = await fetch(`${this.url}/tts`, { method: "POST", body: form, signal: AbortSignal.timeout(this.timeoutMs) });
			if (!response.ok) {
				console.error(`[tts] ${response.status} from ${this.url}/tts: ${(await response.text()).slice(0, 200)}`);
				return null;
			}
			const data = new Uint8Array(await response.arrayBuffer());
			if (data.length === 0) return null;
			return { data, mimeType: "audio/wav", name: "reply.wav" };
		} catch (error) {
			if (error instanceof Error && error.name === "TimeoutError") console.error(`[tts] no answer from ${this.url}/tts within ${Math.round(this.timeoutMs / 1000)} s`);
			else console.error("[tts] failed:", error instanceof Error ? error.message : error);
			return null;
		}
	}
}

/** A fenced code block, terminated or not — the fence marker alone is evidence enough. */
const FENCE = /```/;
/** One markdown list marker (bulleted or ordered) at a line start; a dash mid-sentence is prose. */
const LIST_MARKER = /^\s{0,3}[-*+]\s+/m;
const ORDERED_MARKER = /^\s{0,3}\d+[.)]\s+/m;
/** A markdown link — [label](url) — optionally an image. */
const MD_LINK = /!?\[[^\]]*\]\([^)]*\)/;
/** A bare URL, scheme or www. Reading one aloud is worse than not speaking the reply. */
const BARE_URL = /https?:\/\/\S+|www\.\S+/i;
/** A markdown table row. */
const TABLE_ROW = /^\s{0,3}\|.*\|\s*$/m;
/** PocketTTS on this box speaks ~15 chars per second (measured 2026-12: 55 chars → 3.6 s WAV). */
const CHARS_PER_SECOND = 15;

/**
 * Decide whether a reply should be read aloud, and if not, why. Returns null when the
 * reply is voice-worthy; otherwise the reasons, for the log. Runs on the RAW reply —
 * speakable() erases the evidence (fences become ", code omitted,", bullets become
 * commas) — while the budget is checked against the speakable text, which is what would
 * be synthesized. All-or-nothing: one reason gates the whole reply, which then goes out
 * as text (deliverReply's fallback), exactly where the journal keeps it anyway.
 * `speech` lets a caller that already ran `speakable` pass it in, so it runs once.
 */
export function voiceGate(text: string, maxChars: number, speech: string = speakable(text)): string | null {
	const reasons: string[] = [];
	if (FENCE.test(text)) reasons.push("code fence");
	if (LIST_MARKER.test(text) || ORDERED_MARKER.test(text)) reasons.push("list");
	if (MD_LINK.test(text) || BARE_URL.test(text)) reasons.push("link");
	if (TABLE_ROW.test(text)) reasons.push("table");
	if (maxChars > 0 && speech.length > maxChars) {
		reasons.push(`over the ${maxChars}-char voice budget (~${Math.round(maxChars / CHARS_PER_SECOND)} s of speech at ~${CHARS_PER_SECOND} chars/s)`);
	}
	return reasons.length > 0 ? reasons.join(", ") : null;
}

/** Text as it should be spoken: Markdown is not pronounceable. */
export function speakable(text: string): string {
	return text
		.replace(/```[\s\S]*?(?:```|$)/g, ", code omitted,") // fenced blocks, even unterminated ones
		.replace(/`([^`]+)`/g, "$1") // inline code keeps its content, loses the ticks
		.replace(/!?\[([^\]]*)\]\(([^)]*)\)/g, (_match, label: string, url: string) => label || url)
		.replace(/^\s{0,3}#{1,6}\s+/gm, "") // heading markers
		.replace(/(\*\*\*|\*\*|__|\*|~~)/g, "") // emphasis and strikethrough markers
		.replace(/^\s*>\s?/gm, "") // quote markers
		.replace(/^\s*\|.*\|\s*$/gm, "") // table rows read terribly; drop them
		.replace(/^\s*[-*_]{3,}\s*$/gm, "") // horizontal rules
		.replace(/^\s*[-*+]\s+/gm, ", ") // list markers become pauses
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
