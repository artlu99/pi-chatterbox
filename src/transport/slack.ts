import type { InboundMessage, Transport } from "./types.js";

/**
 * Slack transport template (channel decision pending).
 *
 * When Slack wins, `bun add @slack/bolt`, set SLACK_BOT_TOKEN (xoxb-…) and
 * SLACK_APP_TOKEN (xapp-…, Socket Mode) and subscribe to
 * `message.channels` / `message.im` events in the app config.
 */
export class SlackTransport implements Transport {
	readonly name = "slack";
	private client: any = null;

	constructor(
		private readonly botToken = process.env.SLACK_BOT_TOKEN,
		private readonly appToken = process.env.SLACK_APP_TOKEN,
	) {}

	async start(onMessage: (msg: InboundMessage) => Promise<void>): Promise<void> {
		if (!this.botToken || !this.appToken) {
			throw new Error("SlackTransport: set SLACK_BOT_TOKEN and SLACK_APP_TOKEN and `bun add @slack/bolt`");
		}

		const { App } = await import("@slack/bolt");
		const app = new App({ token: this.botToken, socketMode: true, appToken: this.appToken });

		app.message(async ({ message, say }: any) => {
			const m = message as { text?: string; ts?: string; user?: string; subtype?: string; channel?: string };
			if (!m.text || m.subtype) return;
			const msg: InboundMessage = {
				chatId: m.channel ?? "",
				messageId: m.ts ?? `${Date.now()}`,
				userId: m.user,
				text: m.text,
			};
			await onMessage(msg);
		});

		await app.start();
		this.client = app.client;
		console.log("slack: socket mode connected");
	}

	// TODO: split long answers if you post anywhere near ~40k chars.
	async send(chatId: string, text: string): Promise<void> {
		if (!this.client) throw new Error("SlackTransport: start() first");
		await this.client.chat.postMessage({ channel: chatId, text });
	}

	/**
	 * Untested (the whole template is): uploads OGG/Opus, which Slack gives an audio player.
	 * Slack has no voice-bubble styling, so this is a file upload, not a voice note.
	 */
	async sendVoice(chatId: string, audio: import("./types.js").VoiceAudio): Promise<void> {
		const { wavToOpusOgg } = await import("../audio.js");
		const ogg = await wavToOpusOgg(audio.data);
		if (!this.client) throw new Error("SlackTransport: start() first");
		await this.client.filesUploadV2({
			channel_id: chatId,
			file: Buffer.from(ogg),
			filename: "voice-message.ogg",
			title: "Voice reply",
		});
	}

	async stop(): Promise<void> {
		this.client = null;
	}
}
