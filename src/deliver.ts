import type { Transport, VoiceAudio } from "./transport/types.js";
import { wavDuration } from "./audio.js";
import type { PocketTts } from "./tts.js";

/**
 * A reply's voice, made once for every channel it goes to: null when the reply is text-only (no
 * service, gated away, or generation failed). Never throws — the text reply is the fallback.
 *
 * Logging is phase-boundary only: `speak()` marks when generation starts (the longest silence in a
 * voice reply), and this marks when the audio is ready — how long it took and how much of it there
 * is — so a quiet stretch between bubbles is never a mystery.
 */
export async function voiceFor(tts: PocketTts | undefined, answer: string): Promise<VoiceAudio | null> {
	if (!tts) return null;
	const started = Date.now();
	try {
		const audio = await tts.speak(answer);
		if (audio) {
			const seconds = wavDuration(audio.data);
			const kb = Math.round(audio.data.length / 1024);
			console.debug(`[tts] voice ready in ${((Date.now() - started) / 1000).toFixed(1)} s (${seconds ?? "?"} s of audio, ${kb} KB wav)`);
		}
		return audio;
	} catch (error) {
		console.error("[tts] voice reply failed, falling back to text:", error);
		return null;
	}
}

/**
 * Deliver an answer on one channel. Voice-first when there is audio and the channel can carry it:
 * the voice message is the reply and the text goes out only as a fallback — when the voice send
 * throws. Never both, so a working voice path doesn't spam a duplicate transcript bubble. The
 * conversation journal is unaffected either way: pi-durable commits the answer's text before this
 * runs, and audio never enters it.
 */
export async function deliverReply(transport: Transport, chatId: string, answer: string, audio: VoiceAudio | null): Promise<void> {
	// An answer with no text (a tool-only run) would otherwise deliver as nothing at all — typing
	// stops, no bubble, no error. Name what happened, as text; a meta-line is not worth synthesizing.
	if (!answer.trim()) {
		await transport.send(chatId, "(no text reply)");
		return;
	}
	if (!audio || !transport.sendVoice) {
		await transport.send(chatId, answer);
		return;
	}
	const started = Date.now();
	try {
		await transport.sendVoice(chatId, audio);
	} catch (error) {
		console.error(`[tts] voice reply failed on ${transport.name}, falling back to text:`, error);
		await transport.send(chatId, answer);
		return;
	}
	const seconds = wavDuration(audio.data);
	const kb = Math.round(audio.data.length / 1024);
	console.debug(`[tts] voice reply delivered on ${transport.name} in ${((Date.now() - started) / 1000).toFixed(1)} s (${seconds ?? "?"} s of audio, ${kb} KB wav)`);
}
