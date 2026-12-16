import { existsSync } from "node:fs";
import path from "node:path";
import { resolveCompactorSpec, resolveModelSpec } from "./model.js";
import { Agent } from "./agent.js";
import { PocketTts } from "./tts.js";
import { deliverReply } from "./deliver.js";
import { Persona } from "./persona.js";
import type { InboundMessage, Transport } from "./transport/types.js";
import { CliTransport } from "./transport/cli.js";
import { TelegramTransport } from "./transport/telegram.js";
import { SlackTransport } from "./transport/slack.js";

// Node's own .env loader: real env wins, inline ` # comments` are comments, a missing file is fine.
if (existsSync(".env")) process.loadEnvFile();

const CHANNEL = (process.env.CHANNEL ?? "cli").toLowerCase();
/** One profile per process: its own database, memory and instructions. */
const PROFILE = (process.env.OPTCHAT_PROFILE ?? "default").trim().replace(/[^\w.-]+/g, "-") || "default";
/** Where SOUL.md, IDENTITY.md and ROLE.md live. Point it elsewhere for a different persona per profile. */
const PERSONA_DIR = path.resolve(process.cwd(), process.env.PERSONA_DIR ?? "persona");

// — Tuning is code, not configuration. These were found by operating the bot (the 2026-12-15
// summary storm), and they are the defaults precisely so `.env` carries only user settings.
/** How long shutdown waits for pending summaries before letting them resume on next start. */
const SETTLE_MS = 10_000;
/** Summary builds in flight at once — each is one long request once builds succeed. */
const SUMMARY_JOBS = 4;
/** Wait before a failed summary retries; raised when the plan's requests-per-minute limit trips. */
const SUMMARY_RETRY_MS = 60_000;
/** Boot waits this long for the memory backlog before coming online anyway (the bot shows offline rather than answering slowly). */
const READY_TIMEOUT_MS = 300_000;
/** The `search` tool over original messages is core to a memory-first agent: always on. */
const SEARCH = true;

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
	const compactor = resolveCompactorSpec();
	console.log(`profile "${PROFILE}" — model ${model.provider}/${model.modelId}, compactor ${compactor.provider}/${compactor.modelId}`);

	// First, so a bad channel configuration fails before the profile database is opened.
	const transport = await createTransport();
	// Voice replies are on only when POCKET_TTS_URL is set (a running `pocket-tts serve`) —
	// and only on a channel that can actually deliver them: generating audio to throw away
	// would waste the service, and telling the model voice is on when nothing plays would
	// make it promise sound that never arrives.
	const tts = PocketTts.fromEnv();
	const voiceOn = tts !== undefined && transport.sendVoice !== undefined;
	if (tts && transport.sendVoice) {
		const voiceDesc = tts.voiceFile
			? `, voice "${path.basename(tts.voiceFile).replace(/\.safetensors$/i, "")}" (cloned: ${tts.voiceFile})`
			: tts.voice
				? `, voice "${tts.voice}"`
				: ", default voice";
		console.log(`voice replies: on → ${tts.url}${voiceDesc}`);
	} else if (tts) {
		console.log(`voice replies: POCKET_TTS_URL is set, but channel "${transport.name}" cannot deliver audio; voice off`);
	}

	const agent = await Agent.open({
		profile: PROFILE,
		dataDir: path.join(process.cwd(), "data"),
		model,
		compactor,
		instructions: process.env.SYSTEM_PROMPT, // optional; the persona files are the default
		turnContext: [transport.context, tts && voiceOn ? tts.context : null].filter(Boolean).join(" "),
		persona: new Persona(PERSONA_DIR),
		settleMs: SETTLE_MS,
		summaryJobs: SUMMARY_JOBS,
		summaryRetryMs: SUMMARY_RETRY_MS,
		readyTimeoutMs: READY_TIMEOUT_MS,
		search: SEARCH,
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
		const started = Date.now();
		try {
			const answer = await agent.ask(msg.text, requestId);
			console.log(`[${transport.name}/${msg.chatId}] replied in ${((Date.now() - started) / 1000).toFixed(1)} s`);
			// Voice-first where possible; the journal already committed the answer's text.
			await deliverReply(transport, tts, msg.chatId, answer);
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
