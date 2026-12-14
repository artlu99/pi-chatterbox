import type { InboundMessage, Transport } from "./types.js";

/**
 * Telegram transport template (channel decision pending).
 *
 * When Telegram wins, `bun add telegraf`, set TELEGRAM_BOT_TOKEN (from @BotFather)
 * and pin down the two marked spots. Uses long polling; no public address needed,
 * which fits a sandbox/VM well.
 */
export class TelegramTransport implements Transport {
	readonly name = "telegram";

	constructor(private readonly token = process.env.TELEGRAM_BOT_TOKEN) {}

	async start(onMessage: (msg: InboundMessage) => Promise<void>): Promise<void> {
		if (!this.token) throw new Error("TelegramTransport: set TELEGRAM_BOT_TOKEN and `bun add telegraf`");

		const { Telegraf } = await import("telegraf");
		const bot = new Telegraf(this.token);

		bot.on("message", async (ctx: any) => {
			const text = ctx.message && "text" in ctx.message ? ctx.message.text : undefined;
			if (!text) return;
			const msg: InboundMessage = {
				chatId: String(ctx.chat.id),
				messageId: String(ctx.message.message_id),
				userId: ctx.from ? String(ctx.from.id) : undefined,
				username: ctx.from?.username,
				text,
			};
			await onMessage(msg);
		});

		await bot.launch();
		console.log("telegram: long polling started");
		process.once("SIGINT", () => void bot.stop("SIGINT"));
		process.once("SIGTERM", () => void bot.stop("SIGTERM"));
	}

	// TODO: split long answers (Telegram caps messages at 4096 chars).
	async send(chatId: string, text: string): Promise<void> {
		if (!this.token) throw new Error("TelegramTransport: set TELEGRAM_BOT_TOKEN and `bun add telegraf`");
		const { Telegraf } = await import("telegraf");
		await new Telegraf(this.token).telegram.sendMessage(chatId, text.slice(0, 4096));
	}

	/**
	 * Untested (the whole template is): converts the WAV to OGG/Opus (ffmpeg on the PATH) and
	 * sends it as a voice note, which Telegram renders with a waveform.
	 */
	async sendVoice(chatId: string, audio: import("./types.js").VoiceAudio): Promise<void> {
		if (!this.token) throw new Error("TelegramTransport: set TELEGRAM_BOT_TOKEN and `bun add telegraf`");
		const { wavToOpusOgg } = await import("../audio.js");
		const ogg = await wavToOpusOgg(audio.data);
		const { Telegraf } = await import("telegraf");
		await new Telegraf(this.token).telegram.sendVoice(chatId, { source: Buffer.from(ogg), filename: "voice-message.ogg" });
	}

	async stop(): Promise<void> {}
}
