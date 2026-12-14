import path from "node:path";
import { loadEnvFile } from "./env.js";
import { resolveCompactorReasoning, resolveCompactorSpec, resolveModelSpec } from "./model.js";
import { Agent } from "./agent.js";
import { PocketTts } from "./tts.js";
import { Persona } from "./persona.js";
import type { InboundMessage, Transport } from "./transport/types.js";
import { CliTransport } from "./transport/cli.js";
import { TelegramTransport } from "./transport/telegram.js";
import { SlackTransport } from "./transport/slack.js";

loadEnvFile();

const CHANNEL = (process.env.CHANNEL ?? "cli").toLowerCase();
/** One profile per process: its own database, memory and instructions. */
const PROFILE = (process.env.OPTCHAT_PROFILE ?? "default").trim().replace(/[^\w.-]+/g, "-") || "default";
/** Where SOUL.md, IDENTITY.md and ROLE.md live. Point it elsewhere for a different persona per profile. */
const PERSONA_DIR = path.resolve(process.cwd(), process.env.PERSONA_DIR ?? "persona");

async function createTransport(): Promise<Transport> {
	switch (CHANNEL) {
		case "cli":
			return new CliTransport();
		case "discord":
			// Loaded on demand: discord.js is a real dependency, but the CLI shouldn't pay to start it.
			return (await import("./transport/discord.js")).DiscordTransport.fromEnv();
		case "telegram":
			return new TelegramTransport();
		case "slack":
			return new SlackTransport();
		default:
			console.error(`Unknown CHANNEL "${CHANNEL}" (cli | telegram | discord | slack)`);
			process.exit(1);
	}
}

async function main(): Promise<void> {
	const model = resolveModelSpec();
	const compactor = resolveCompactorSpec(model);
	console.log(`profile "${PROFILE}" — model ${model.provider}/${model.modelId}, compactor ${compactor.provider}/${compactor.modelId} (${resolveCompactorReasoning()})`);

	// First, so a bad channel configuration fails before the profile database is opened.
	const transport = await createTransport();
	// Voice replies are on only when POCKET_TTS_URL is set (a running `pocket-tts serve`).
	const tts = PocketTts.fromEnv();
	if (tts) console.log(`voice replies: on → ${tts.url}${tts.voice ? `, voice "${tts.voice}"` : ", default voice"}`);

	const agent = await Agent.open({
		profile: PROFILE,
		dataDir: path.join(process.cwd(), "data"),
		model,
		compactor,
		compactorReasoning: resolveCompactorReasoning(),
		instructions: process.env.SYSTEM_PROMPT, // optional; the persona files are the default
		turnContext: [transport.context, tts?.context].filter(Boolean).join(" "),
		persona: new Persona(PERSONA_DIR),
		settleMs: Number(process.env.OPTCHAT_SETTLE_MS) || 10_000,
		search: process.env.OPTCHAT_SEARCH === "1",
	});

	// A handler already running when shutdown begins finishes first, so an answer in flight is
	// delivered (and a local command still prints) before the harness closes under it.
	const inFlight = new Set<Promise<void>>();
	const handleMessage = (msg: InboundMessage): Promise<void> => {
		// Never rejects: a failure to reply is logged, not a fatal unhandled rejection.
		const done: Promise<void> = handle(msg)
			.catch((err) => console.error("[handler] failed:", err))
			.finally(() => inFlight.delete(done));
		inFlight.add(done);
		return done;
	};

	async function handle(msg: InboundMessage): Promise<void> {
		const requestId = `${transport.name}:${msg.chatId}:${msg.messageId}`; // durable idempotency key
		if (transport.name === "cli" && msg.text === "/prompt") {
			// Local only: the persona layers and the rest of the system prompt, in order.
			await transport.send(msg.chatId, await agent.prompt());
			return;
		}
		if (transport.name === "cli" && msg.text === "/memory") {
			// Local only: show what the agent's next request starts from.
			await transport.send(msg.chatId, agent.view() || "(memory is empty)");
			return;
		}
		const who = msg.username ? `${msg.username}: ` : "";
		console.log(`[${transport.name}/${msg.chatId}] ${who}${msg.text}`);
		try {
			const answer = await agent.ask(msg.text, requestId);
			await transport.send(msg.chatId, answer);
			if (tts) {
				// The text reply already went out; a voice problem must not become an error message.
				try {
					const audio = await tts.speak(answer);
					if (audio) await transport.sendVoice?.(msg.chatId, audio);
				} catch (error) {
					console.error("[tts] voice reply failed:", error);
				}
			}
		} catch (err) {
			console.error("[agent] failed:", err);
			await transport.send(msg.chatId, `error: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	let closing = false;
	const shutdown = async (reason: string): Promise<void> => {
		closing = true;
		console.log(`\n${reason}: stopping transport, waiting for in-flight work…`);
		await transport.stop();
		await Promise.allSettled(inFlight);
		await agent.close();
		process.exit(0);
	};
	// A second signal doesn't wait. Anything it interrupts is durable: the run resumes on the next start.
	const exitNow = (signal: string): void => {
		console.log(`\n${signal} again: exiting without waiting; interrupted work resumes on the next start`);
		process.exit(130);
	};
	process.on("SIGINT", () => void (closing ? exitNow("SIGINT") : shutdown("SIGINT")));
	process.on("SIGTERM", () => void (closing ? exitNow("SIGTERM") : shutdown("SIGTERM")));

	await transport.start(handleMessage, () => void (closing ? undefined : shutdown("EOF")));

	console.log(`agent up — profile "${PROFILE}" on channel "${CHANNEL}"; data/profiles/${PROFILE}/agent.sqlite`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
