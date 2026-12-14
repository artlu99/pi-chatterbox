import type { VoiceAudio } from "./transport/types.js";

export interface PocketTtsOptions {
	/** Base URL of `pocket-tts serve`, e.g. `http://localhost:8000`. Its presence turns voice replies on. */
	url: string;
	/**
	 * Voice for spoken replies: a built-in name ("alba", "marius", …) or an http(s)/hf:// URL.
	 * Unset: whatever voice `pocket-tts serve` was started with.
	 */
	voice?: string;
	/** Replies longer than this many characters are not spoken. 0 or unset: no limit. */
	maxChars?: number;
}

/**
 * Client for Kyutai's PocketTTS run as a separate service (`pocket-tts serve`).
 *
 * `POST /tts` (multipart) takes `text` and an optional `voice_url`, and streams `audio/wav`
 * back. Errors never throw: the text reply has already been delivered, so a failed voice
 * reply just logs.
 */
export class PocketTts {
	readonly url: string;
	readonly voice: string | undefined;
	readonly maxChars: number;
	/** Told to the model each turn, so it writes answers that survive being read aloud. */
	readonly context =
		"Voice replies are on: this answer is also read aloud as an audio message. Prefer short, plain prose; avoid code blocks, tables and links unless the task needs them.";

	constructor(options: PocketTtsOptions) {
		this.url = options.url.replace(/\/+$/, "");
		this.voice = options.voice || undefined;
		this.maxChars = options.maxChars ?? 0;
	}

	/** Voice replies are on only when `POCKET_TTS_URL` is set. */
	static fromEnv(env: Record<string, string | undefined> = process.env): PocketTts | undefined {
		const url = env.POCKET_TTS_URL?.trim();
		if (!url) return undefined;
		return new PocketTts({
			url,
			voice: env.TTS_VOICE,
			maxChars: Number(env.VOICE_MAX_CHARS) || 0,
		});
	}

	/** Speech for `text`, verbatim bytes. `null` when the service fails, the reply is too long, or it says nothing. */
	async speak(text: string): Promise<VoiceAudio | null> {
		const speech = speakable(text);
		if (!speech) return null;
		if (this.maxChars > 0 && speech.length > this.maxChars) {
			console.debug(`[tts] reply of ${speech.length} chars is over the ${this.maxChars}-char voice cap; text only`);
			return null;
		}
		const form = new FormData();
		form.append("text", speech);
		if (this.voice) form.append("voice_url", this.voice);
		try {
			const response = await fetch(`${this.url}/tts`, { method: "POST", body: form });
			if (!response.ok) {
				console.error(`[tts] ${response.status} from ${this.url}/tts: ${(await response.text()).slice(0, 200)}`);
				return null;
			}
			const data = new Uint8Array(await response.arrayBuffer());
			if (data.length === 0) return null;
			return { data, mimeType: "audio/wav", name: "reply.wav" };
		} catch (error) {
			console.error("[tts] failed:", error instanceof Error ? error.message : error);
			return null;
		}
	}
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
