import { existsSync } from "node:fs";
import path from "node:path";
import { privateMode, resolveCompactorSpec, resolveModelSpec } from "./model.js";
import { Agent } from "./agent.js";
import { describeImgn, describeVenice, imgnMode, veniceMode } from "./providers.js";
import { PocketTts, describeVoice } from "./tts.js";
import { Forwarder } from "./forward.js";
import { ReplayCursor, planReplay } from "./replay.js";
import { Notes } from "./notes.js";
import { Persona } from "./persona.js";
import { liveReplies, Trace } from "./trace.js";
import { redact } from "./redact.js";
import type { InboundMessage, LiveReply, Transport } from "./transport/types.js";
import { CliTransport } from "./transport/cli.js";
import { acquireProfileLock } from "./single-writer.js";

// Node's own .env loader: real env wins, inline ` # comments` are comments, a missing file is fine.
if (existsSync(".env")) process.loadEnvFile();

/** The channels this process serves: one name, or several as "discord,apron" — then every reply goes to each of them. */
const CHANNELS = [...new Set((process.env.CHANNEL ?? "cli").toLowerCase().split(/[,\s]+/).filter(Boolean))];
/** One profile per process: its own database, memory and instructions. One shared history by design. */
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
/**
 * How long a turn's start waits for its live messages to open. They are a nicety: a slow channel
 * must not hold the reply back, so the turn starts without them, and one that opens late is dropped.
 */
const LIVE_OPEN_MS = 3_000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One transport per named channel, built in parallel: a bad configuration on any fails before the database opens. */
async function createTransports(): Promise<Transport[]> {
	return Promise.all(
		CHANNELS.map(async (channel) => {
			switch (channel) {
				case "cli":
					return new CliTransport();
				case "discord":
					// Loaded on demand: discord.js is a real dependency, but the other channels shouldn't pay to start it.
					return (await import("./transport/discord.js")).DiscordTransport.fromEnv();
				case "apron":
					return (await import("./transport/apron.js")).ApronTransport.fromEnv();
				case "telegram":
					return (await import("./transport/telegram.js")).TelegramTransport.fromEnv();
				case "slack":
					return (await import("./transport/slack.js")).SlackTransport.fromEnv();
				default:
					console.error(`Unknown CHANNEL "${channel}" (cli | discord | apron | telegram | slack; several at once: "discord,apron")`);
					process.exit(1);
			}
		}),
	);
}

async function main(): Promise<void> {
	// Signals work from the first line. Before the graceful stop exists (anything up to the
	// agent being open) they exit at once — nothing durable is owed during boot, and a hang
	// here (the memory catch-up can take minutes) must never eat a Ctrl+C. Afterwards they
	// run the graceful stop; a second signal still exits without waiting.
	let closing = false;
	let live: ((reason: string) => Promise<void>) | undefined;
	const exitNow = (signal: string): void => {
		console.log(`\n${signal} again: exiting without waiting; interrupted work resumes on the next start`);
		process.exit(130);
	};
	const onSignal = (signal: string): void => {
		if (live === undefined) {
			console.log(`\n${signal} during boot: exiting at once; interrupted work resumes on the next start`);
			process.exit(130);
		}
		void (closing ? exitNow(signal) : live(signal));
	};
	process.on("SIGINT", () => onSignal("SIGINT"));
	process.on("SIGTERM", () => onSignal("SIGTERM"));

	const model = resolveModelSpec();
	const compactor = resolveCompactorSpec(model);
	console.log(`profile "${PROFILE}" — model ${model.provider}/${model.modelId}, compactor ${compactor.provider}/${compactor.modelId}`);
	// The sentinel selects the model pair per turn; the history is one shared profile, so
	// private-era content is a known consideration (strict separation = a distinct OS user).
	console.log(
		`privacy: ${privateMode() ? "private pair (sentinel present, re-checked per turn; history is one shared profile)" : "standard pair (no sentinel, re-checked per turn; history is one shared profile)"}`,
	);
	for (const [id, describe, mode, tag] of [
		["imgn_ai", describeImgn, imgnMode, "imgn"],
		["venice_ai", describeVenice, veniceMode, "venice"],
	] as const) {
		if (model.provider !== id && compactor.provider !== id) continue;
		console.log(await describe());
		if (compactor.provider === id && mode() === "wallet") {
			console.warn(`warning: the compactor writes every summary with a paid ${tag} call — wallet mode spends real money per message`);
		}
	}

	// First, so a bad channel configuration fails before the profile database is opened.
	const transports = await createTransports();
	// Voice replies are on only when POCKET_TTS_URL is set (a running `pocket-tts serve`) —
	// and only on a channel that can actually deliver them: generating audio to throw away
	// would waste the service, and telling the model voice is on when nothing plays would
	// make it promise sound that never arrives.
	const tts = PocketTts.fromEnv();
	const voiced = transports.filter((t) => t.voice);
	const voiceOn = tts !== undefined && voiced.length > 0;
	if (tts && voiced.length > 0) {
		console.log(`voice replies: on → ${tts.url}${describeVoice(tts)}${transports.length > 1 ? ` (on ${voiced.map((t) => t.name).join(", ")})` : ""}`);
	} else if (tts) {
		console.log(`voice replies: POCKET_TTS_URL is set, but channel "${CHANNELS.join(", ")}" cannot deliver audio; voice off`);
	}

	// One writer per profile database (src/single-writer.ts): a second process commits the same
	// durable request ids and latches every later message. Held for the process's whole life;
	// a SIGKILL leaves the socket file, and the next boot proves it dead and takes over.
	const lock = await acquireProfileLock(path.join(process.cwd(), "data", "profiles", PROFILE, "agent.lock"));

	// Channels that keep a log (Apron) can say what arrived while the agent was down. Each has a
	// cursor — the newest position durably taken in (src/replay.ts) — opened before the transports
	// start, so a live message's position is kept from the first one.
	const replays = new Map<Transport, ReplayCursor>();
	for (const transport of transports) {
		if (transport.missed) replays.set(transport, await ReplayCursor.open(path.join(process.cwd(), "data", "profiles", PROFILE, `${transport.name}-cursor.json`)));
	}

	const agent = await Agent.open({
		profile: PROFILE,
		dataDir: path.join(process.cwd(), "data"),
		model,
		compactor,
		instructions: process.env.SYSTEM_PROMPT, // optional; the persona files are the default
		turnContext: [...transports.map((t) => t.context), tts && voiceOn ? tts.context : null].filter(Boolean).join(" "),
		persona: new Persona(PERSONA_DIR),
		settleMs: SETTLE_MS,
		summaryJobs: SUMMARY_JOBS,
		summaryRetryMs: SUMMARY_RETRY_MS,
		readyTimeoutMs: READY_TIMEOUT_MS,
		search: SEARCH,
	});

	// Durable delivery (src/forward.ts): the journal, not the handler, is the source of truth
	// for what a chat is owed. The sweep walks settled inputs past a cursor file and delivers
	// each voice-first (Apron: its text at once, the voice note after); a crash anywhere between
	// the answer's commit and its send only delays
	// delivery to the next boot or the next sweep tick.
	const forwarder = await Forwarder.open({
		inputsSince: (since) => agent.inputsSince(since),
		entryText: (entryId) => agent.entryText(entryId),
		transports,
		tts,
		cursorFile: path.join(process.cwd(), "data", "profiles", PROFILE, "delivery-cursor.json"),
	});

	// A handler already running when shutdown begins finishes first, so an answer in flight is
	// delivered (and a local command still prints) before the harness closes under it.
	const inFlight = new Set<Promise<void>>();
	// What a channel wants the agent to know without answering — a reaction to its own message — is told
	// in front of the agent's next turn in that chat, and held only until then (src/notes.ts).
	const notes = new Notes();
	const handleMessage = (transport: Transport, msg: InboundMessage, taken?: () => void): Promise<void> => {
		// Never rejects: a failure to reply is logged, not a fatal unhandled rejection.
		const done: Promise<void> = handle(transport, msg, taken)
			.catch((err) => console.error("[handler] failed:", err))
			.finally(() => inFlight.delete(done));
		inFlight.add(done);
		return done;
	};

	async function handle(transport: Transport, msg: InboundMessage, taken?: () => void): Promise<void> {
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
		if (msg.note) {
			// Nothing to answer: the agent is told at its next turn in this chat.
			notes.register(transport, msg);
			if (msg.text) console.log(`[${transport.name}/${msg.chatId}] ${who}${msg.text} — noted for the next turn, not answered`);
			return;
		}
		const started = Date.now();
		const lives: LiveReply[] = []; // the run's live messages, if a channel can hold one
		try {
			// The sentinel is re-checked per turn; a flip drains pending summaries under the old
			// compactor before swapping, so no pending message is ever built by the other provider.
			await agent.applyModelPair();
			// What was registered since goes in front of this turn's message — taken only now, as the
			// turn is about to be journaled, so a turn that never starts loses no note.
			const text = notes.into(transport, msg);
			console.log(`[${transport.name}/${msg.chatId}] ${who}${text}`);
			// Where the reply will land — the origin chat only (src/trace.ts) — a channel that can hold a live message
			// shows the run while it is made; the turn waits no longer than LIVE_OPEN_MS for it to open.
			const opening = liveReplies(transport, msg);
			const opened = await Promise.race([opening, sleep(LIVE_OPEN_MS).then(() => null)]);
			if (opened) lives.push(...opened);
			else void opening.then((late) => void late.forEach((live) => live.drop()), () => {});
			const trace = new Trace();
			await agent.ask(
				text,
				requestId,
				async () => {
					// The input is in the journal from here, so a channel with a log may move its cursor past it.
					if (msg.position) await replays.get(transport)?.advance(msg.position);
					taken?.();
				},
				lives.length > 0
					? {
							live: (state) => {
								const shown = trace.update(state);
								if (shown !== undefined) for (const live of lives) live.show(redact(shown));
							},
							settled: (key) => {
								for (const live of lives) live.settled(key);
							},
						}
					: undefined,
			);
			transport.endTyping?.(msg.chatId); // the turn is over; voice synthesis and delivery run silent
			console.log(`[${transport.name}/${msg.chatId}] replied in ${((Date.now() - started) / 1000).toFixed(1)} s`);
			// The sweep delivers this answer (and anything else the journal owes), voice-first — Apron: text first, the voice note after.
			await forwarder.sweep();
		} catch (err) {
			console.error("[agent] failed:", err);
			transport.endTyping?.(msg.chatId); // the turn is over for this channel too; its error send follows
			// The bubble keeps a readable sentence; the full error — provider JSON and all — is in
			// the log line above.
			const message = redact(err instanceof Error ? err.message : String(err));
			const short = message.length > 300 ? `${message.slice(0, 300).trimEnd()} …` : message;
			// No reply will settle the run's live message now: it takes the error, even when the error itself cannot be sent.
			try {
				await transport.send(msg.chatId, `error: ${short}`);
			} finally {
				for (const live of lives) live.drop();
			}
		}
	}

	const shutdown = async (reason: string): Promise<void> => {
		closing = true;
		console.log(`\n${reason}: stopping transport, waiting for in-flight work…`);
		await forwarder.stop(); // an in-flight sweep finishes first, while the transport can still send
		await Promise.all(transports.map((t) => t.stop()));
		await Promise.allSettled(inFlight);
		await agent.close();
		lock.release();
		process.exit(0);
	};
	live = shutdown; // from here on — the agent exists — signals run the graceful stop

	await Promise.all(transports.map((t) => t.start((msg) => handleMessage(t, msg), () => void (closing ? undefined : shutdown("EOF")))));
	// What arrived while the agent was down, on the channels that can say: bounded, and folded into a
	// few turns (src/replay.ts). Each turn is in the journal before the cursor moves past it.
	for (const [transport, cursor] of replays) {
		const read = transport.missed;
		if (!read) continue;
		try {
			const { messages, position } = await read.call(transport, cursor.at);
			const turns = planReplay(messages);
			if (turns.length > 0) console.log(`[replay] ${messages.length} message(s) arrived on ${transport.name} while the agent was away — ${turns.length} turn(s)`);
			for (const turn of turns) {
				const taken = Promise.withResolvers<void>();
				void handleMessage(transport, turn, () => taken.resolve()).then(() => taken.resolve(), () => taken.resolve());
				await taken.promise;
			}
			await cursor.advance(position);
		} catch (error) {
			console.error(`[replay] could not read what arrived on ${transport.name} while the agent was away:`, error instanceof Error ? error.message : error);
		}
	}
	forwarder.start(); // catch-up sweep now, then one every 10 s for answers that settle with nobody waiting

	console.log(
		`agent up — profile "${PROFILE}" on channel${transports.length > 1 ? "s" : ""} "${transports.map((t) => t.name).join(", ")}"; data/profiles/${PROFILE}/agent.sqlite`,
	);
}

main().catch((err) => {
	// The exit waits for the write: left to process.exit, a boot error can still be buffered in the
	// stderr pipe and never reach the log — seen as an e2e that missed the plain-words refusal.
	process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : err}\n`, () => process.exit(1));
});
