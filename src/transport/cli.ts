import * as readline from "node:readline";
import type { InboundMessage, OutboundReply, Transport } from "./types.js";

/** Local terminal transport, for trying the agent without any chat platform. */
export class CliTransport implements Transport {
	readonly name = "cli";
	readonly context = "Channel: a terminal on the owner's computer. Plain text only: no Markdown is rendered.";
	/** A terminal has no voice: every reply is printed as text, whatever audio it has. */
	readonly voice = false;
	private rl: readline.Interface | null = null;
	private onMessage: ((msg: InboundMessage) => Promise<void>) | null = null;
	private closed = false;

	async start(onMessage: (msg: InboundMessage) => Promise<void>, onEnd?: () => void): Promise<void> {
		this.onMessage = onMessage;
		this.rl = readline.createInterface({ input: process.stdin, terminal: true });
		console.log("pi-chatterbox CLI — type a message; /prompt shows the persona and system prompt, /memory what it remembers; Ctrl+C to exit");
		let counter = 0;
		this.rl.on("line", (line) => {
			const text = line.trim();
			if (!text) return;
			void this.onMessage!({
				chatId: "cli",
				messageId: `cli-${Date.now()}-${++counter}`,
				userId: "you",
				username: "you",
				text,
			});
		});
		// EOF (piped input ended): let the host shut down gracefully.
		this.rl.on("close", () => {
			if (!this.closed) onEnd?.();
		});
	}

	async send(chatId: string, text: string): Promise<void> {
		console.log(`assistant: ${text}`);
	}

		async deliver(chatId: string, reply: OutboundReply): Promise<void> {
			await this.send(chatId, reply.text);
		}

	async stop(): Promise<void> {
		this.closed = true;
		this.rl?.close();
	}
}
