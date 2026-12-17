import type { Transport, VoiceAudio } from "./transport/types.js";
import { wavDuration } from "./audio.js";
import type { PocketTts } from "./tts.js";

/**
 * Deliver an answer on a channel. Voice-first when the channel can carry audio and the
 * service is configured: the voice message carries the reply and the text goes out only
 * as a fallback — when generation fails or the voice send throws. Never both, so a
 * working voice path doesn't spam a duplicate transcript bubble. The conversation
 * journal is unaffected either way: pi-durable commits the answer's text before this
 * runs, and audio never enters it.
 *
 * Logging is phase-boundary only: `speak()` marks when generation starts (the longest
 * silence in a voice reply), and this adds the delivery line — how long it took and how
 * much audio it carries — so a quiet stretch between bubbles is never a mystery.
 */
export async function deliverReply(transport: Transport, tts: PocketTts | undefined, chatId: string, answer: string): Promise<void> {
	// An answer with no text (a tool-only run) would otherwise deliver as nothing at all —
	// typing stops, no bubble, no error. Name what happened, as text; a meta-line is not
	// worth synthesizing.
	if (!answer.trim()) {
		await transport.send(chatId, "(no text reply)");
		return;
	}
	if (!tts || !transport.sendVoice) {
		await transport.send(chatId, answer);
		return;
	}
	const started = Date.now();
	let delivered: VoiceAudio | null = null;
	try {
		delivered = await tts.speak(answer);
		if (delivered) await transport.sendVoice(chatId, delivered);
	} catch (error) {
		console.error("[tts] voice reply failed, falling back to text:", error);
		delivered = null;
	}
	if (delivered) {
		const seconds = wavDuration(delivered.data);
		const kb = Math.round(delivered.data.length / 1024);
		console.debug(`[tts] voice reply delivered in ${((Date.now() - started) / 1000).toFixed(1)} s (${seconds ?? "?"} s of audio, ${kb} KB wav)`);
	} else {
		await transport.send(chatId, answer);
	}
}
