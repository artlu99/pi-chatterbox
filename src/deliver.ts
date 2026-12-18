import type { OutboundReply, Transport, VoiceAudio } from "./transport/types.js";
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
 * Hand one reply to one channel. The channel settles its shape (`Transport.deliver`): its voice
 * where there is audio and the channel carries it, else its text. If that throws while audio was in
 * play, the text still goes out — a reply is never dropped for want of a voice path — and only a
 * channel that cannot take the text either rejects. The conversation journal is unaffected either
 * way: pi-durable commits the answer's text before this runs, and audio never enters it.
 */
export async function deliverReply(transport: Transport, chatId: string, reply: OutboundReply): Promise<void> {
	// An answer with no text (a tool-only run) would otherwise deliver as nothing at all — typing
	// stops, no bubble, no error. Name what happened, as text; a meta-line is not worth synthesizing.
	const text = reply.text.trim() ? reply.text : "(no text reply)";
	const started = Date.now();
	try {
		await transport.deliver(chatId, { ...reply, text });
	} catch (error) {
		if (!reply.audio) throw error;
		console.error(`[tts] voice reply failed on ${transport.name}, falling back to text:`, error);
		await transport.send(chatId, text, reply);
		return;
	}
	if (reply.audio) {
		const seconds = wavDuration(reply.audio.data);
		const kb = Math.round(reply.audio.data.length / 1024);
		console.debug(`[tts] voice reply delivered on ${transport.name} in ${((Date.now() - started) / 1000).toFixed(1)} s (${seconds ?? "?"} s of audio, ${kb} KB wav)`);
	}
}
