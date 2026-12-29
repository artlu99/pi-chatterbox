import { readFile, rename, writeFile } from "node:fs/promises";
import type { SubmissionRecord } from "@earendil-works/pi-durable";
import { redact } from "./redact.js";
import type { OutboundReply, ReplyTag, Transport } from "./transport/types.js";
import { deliverReply, voiceFor } from "./deliver.js";
import type { PocketTts } from "./tts.js";

/** How often the sweep looks for answers that settled with nobody waiting: resumed runs, admissions after a restart. */
const SWEEP_MS = 10_000;
/** Failed sweeps tolerated for one input before it is given up on, so a permanently dead chat cannot block every other one. */
const GIVE_UP_AFTER_SWEEPS = 5;

/**
 * One input submission of the root conversation, as the delivery sweep sees it: every state of
 * an input's durable lifecycle (pi-durable's `SubmissionRecord`, `type: "input"`) is a member.
 * `requestId` is the inbound idempotency key `transport:chatId:messageId`, which names the one
 * chat the reply is owed to (`chatIdOf`).
 *
 *   queued ──▶ placed ──▶ done (answer)          delivered under `a<answer entry>`
 *                     └─▶ unanswered (reason)    told in plain words, under `u<submission id>`
 *
 * `queued` (admitted, not yet in the transcript) and `placed` (in it, owned by a running run) are
 * both still owed, and both stop the sweep: runs are sequential, so every later reply waits too.
 */
export type DeliveryInput =
	| { readonly id: number; readonly requestId?: string; readonly status: "queued" }
	| { readonly id: number; readonly requestId?: string; readonly status: "placed" }
	| { readonly id: number; readonly requestId?: string; readonly status: "done"; readonly answer: number }
	| { readonly id: number; readonly requestId?: string; readonly status: "unanswered"; readonly reason: string; readonly detail?: unknown };

/** One of pi-durable's input records: the journal's own state, which the sweep's view is built from. */
export type InputRecord = Extract<SubmissionRecord, { readonly type: "input" }>;

/**
 * The journal's record of one input as the sweep takes it — a switch over every status pi-durable
 * gives an input, so one it grows fails the typecheck here instead of falling through the sweep as
 * an unanswered run.
 */
export function deliveryInput(record: InputRecord): DeliveryInput {
	const base = { id: Number(record.id), requestId: record.requestId };
	const { status } = record;
	switch (status) {
		case "queued":
		case "placed":
			return { ...base, status };
		case "done":
			return { ...base, status, answer: Number(record.answer) };
		case "unanswered":
			return { ...base, status, reason: record.reason, detail: record.detail };
		default:
			return assertNever(status);
	}
}

function assertNever(value: never): never {
	throw new Error(`unhandled state: ${String(value)}`);
}

/**
 * The key a reply is delivered under, from how its submission settled: `a<answer entry>` for an
 * answered input, `u<submission id>` for a run that ended without one. Derived here alone, on both
 * sides of the journal — the run's end tells it to its live message (`Agent.ask`) and the sweep
 * delivers under it — so a live message is settled by the reply that owes it and by nothing else.
 */
export function replyKey(id: number, settled: { readonly status: string; readonly answer?: number }): string {
	return settled.status === "done" ? `a${settled.answer ?? id}` : `u${id}`;
}

/** The message a request id answers — its last part — for a channel that quotes what it replies to. */
export function messageIdOf(requestId: string | undefined): string | undefined {
	return requestId?.split(":").at(-1); // the last part: a chat id may itself contain a colon
}

/**
 * The chat a reply is owed to, out of the idempotency key; undefined when it names another transport.
 * A key is `transport:chatId:messageId`: the chat id may itself contain colons (Apron forbids only
 * whitespace in one), the message id never does.
 */
export function chatIdOf(requestId: string | undefined, transportName: string): string | undefined {
	if (!requestId) return undefined;
	const [transport, ...rest] = requestId.split(":");
	const chatId = rest.slice(0, -1).join(":");
	return transport === transportName && chatId ? chatId : undefined;
}

export interface ForwarderOptions {
	/** Every input submission with id > since, ascending — the journal, as the sweep's source of truth. */
	inputsSince: (since: number) => Promise<DeliveryInput[]>;
	/** Journal text of one answer entry, rendered fresh per delivery attempt. */
	entryText: (entryId: number) => Promise<string>;
	/**
	 * Every channel the agent answers on. A reply is owed to the one its message came from, and to no
	 * other — origin-only, the owner's decision of 2026-12-18 (before that, every reply went to every
	 * channel at once, each channel mirroring to its first configured chat).
	 */
	transports: readonly Transport[];
	tts?: PocketTts;
	/** Holds the one durable number: the id of the last delivered submission. */
	cursorFile: string;
}

/**
 * Durable reply delivery.
 *
 * Delivery used to live in the message handler, after `ask()` returned — process state,
 * not durable state, so a death between the journal's answer commit and the send lost
 * the reply forever (2026-12-16: a watch-mode self-restart killed two answered messages
 * mid-delivery; their text was committed, never sent). The journal, not the handler, is
 * now the source of truth: a sweep walks settled input submissions past a durable cursor
 * and delivers each in order — voice-first via deliverReply (a textFirstThenVoice channel: its
 * text at once, the voice note after, each tagged with the submission's id), audio synthesized at
 * delivery time (deterministic voice gate, regenerated per attempt; audio never enters
 * the journal). Crash before the send: the next boot's sweep delivers. Crash between
 * send and cursor write: one duplicate — the honest price of at-least-once. The handler
 * triggers the sweep right after its `ask()` (the normal path, immediate); answers that
 * settle with nobody waiting are caught by the interval.
 *
 * With several channels, every reply goes to the one its message came from, and to no other
 * (origin-only): the voice is synthesized once for it, and the transport encodes it its own way.
 */
export class Forwarder {
	private cursor = 0;
	private sweeping = false;
	private inFlight: Promise<void> = Promise.resolve();
	private timer: ReturnType<typeof setInterval> | undefined;
	/** Consecutive failed sweeps per input id; cleared on success or give-up. In memory only — a restart resets the budget. */
	private readonly failures = new Map<number, number>();

	private constructor(private readonly opts: ForwarderOptions) {}

	/**
	 * Load the cursor; without one, mark everything already settled delivered — the
	 * cutover baseline, so deploying the forwarder never replays old replies at anyone.
	 */
	static async open(opts: ForwarderOptions): Promise<Forwarder> {
		const forwarder = new Forwarder(opts);
		let raw: string | undefined;
		try {
			raw = await readFile(opts.cursorFile, "utf8");
		} catch {
			// First boot of the forwarder: everything before this moment counts as delivered.
		}
		if (raw === undefined) {
			const settled = (await opts.inputsSince(0)).filter((i) => i.status === "done" || i.status === "unanswered");
			forwarder.cursor = settled.at(-1)?.id ?? 0;
			console.log(`delivery: cutover — ${settled.length} prior repl${settled.length === 1 ? "y" : "ies"} marked delivered (cursor ${forwarder.cursor})`);
			await forwarder.save();
		} else {
			try {
				forwarder.cursor = Number(JSON.parse(raw).lastDelivered) || 0;
			} catch {
				throw new Error(`delivery cursor is unreadable: ${opts.cursorFile} — fix or remove it (removing re-delivers every settled reply)`);
			}
		}
		return forwarder;
	}

	/** Deliver everything the journal owes past the cursor, in order. Concurrent calls share one sweep. */
	sweep(): Promise<void> {
		if (this.sweeping) return this.inFlight;
		this.sweeping = true;
		this.inFlight = this.run().finally(() => {
			this.sweeping = false;
		});
		return this.inFlight;
	}

	private async run(): Promise<void> {
		try {
			for (;;) {
				// One pass fetches the journal once, and delivering a reply (voice synthesis takes
				// seconds) can outlast an input's settle — so loop until a pass owes nothing new,
				// which also covers a sweep call that joined an in-flight pass mid-delivery.
				const before = this.cursor;
				let stopped = false;
				for (const input of await this.opts.inputsSince(this.cursor)) {
					// Runs are sequential: a queued or placed input's answer — and every later
					// submission's — is still owed, so the sweep stops here and tries again later.
					if (input.status === "queued" || input.status === "placed") {
						stopped = true;
						break;
					}
					const origin = this.opts.transports.find((t) => chatIdOf(input.requestId, t.name) !== undefined);
					const chatId = origin ? chatIdOf(input.requestId, origin.name) : undefined;
					try {
						if (!origin || !chatId) {
							console.warn(
								`[delivery] submission ${input.id} names no chat on any of "${this.opts.transports.map((t) => t.name).join(", ")}" (requestId ${JSON.stringify(input.requestId)}); marked delivered`,
							);
						} else if (input.status === "done") {
							// Redacted before anything is made of it: the voice would otherwise speak what the text cannot say.
							// Origin-only: the reply belongs to the channel its message came from, and to no other.
							const text = redact(await this.opts.entryText(input.answer));
							const key = replyKey(input.id, input); // names the reply across redeliveries: a channel that dedupes posts it once
							const replyTo = messageIdOf(input.requestId);
							const tts = this.opts.tts;
							// A textFirstThenVoice channel (Apron) has every message tagged for a client that pairs a
							// reply's text with its voice note: both under the submission's id, the text saying whether
							// a voice will follow. The gate runs here, so that is known before the text leaves; only a
							// synthesis or a send that fails later leaves a "pending" unanswered (the client's timeout).
							const tag: ReplyTag | undefined = origin.textFirstThenVoice
								? { seq: input.id, part: "text", voice: tts && origin.voice && tts.wouldSpeak(text) ? "pending" : "none" }
								: undefined;
							if (tag?.voice === "pending") {
								// The text settles at once — the live trace message becomes it without waiting for
								// synthesis — and the voice note follows as its own message under the same key: a sweep
								// that retries a failed voice finds the text already out (the channel remembers it) and
								// posts nothing twice.
								await deliverReply(origin, chatId, { text, audio: null, key, replyTo, tag });
								const audio = tts ? await voiceFor(tts, text) : null;
								if (audio) await origin.deliver(chatId, { text, audio, key, replyTo, tag: { seq: input.id, part: "voice" } });
							} else {
								await deliverReply(origin, chatId, {
									text,
									audio: !tag && tts && origin.voice ? await voiceFor(tts, text) : null, // a tagged text is one no voice follows
									key,
									replyTo,
									tag,
								});
							}
						} else {
							// Unanswered — the one status left once queued, placed and done are told apart. The chat gets
							// plain words: a string detail is the provider's own message and rides along; an object
							// detail is raw provider JSON — logged, not bubbled.
							const plain = typeof input.detail === "string" && input.detail;
							if (!plain && input.detail !== undefined) console.warn(`[delivery] submission ${input.id} failed: ${input.reason} ${JSON.stringify(input.detail)}`);
							const notice = redact(`run ended without an answer: ${input.reason}${plain ? ` (${input.detail})` : ""}`);
							const quoted = messageIdOf(input.requestId);
							await origin.send(chatId, notice, { key: replyKey(input.id, input), replyTo: quoted, tag: origin.textFirstThenVoice ? { seq: input.id, part: "text", voice: "none" } : undefined });
						}
					} catch (error) {
						const why = error instanceof Error ? error.message : String(error);
						const count = (this.failures.get(input.id) ?? 0) + 1;
						this.failures.set(input.id, count);
						if (count < GIVE_UP_AFTER_SWEEPS) {
							// Probably transient (transport down, TTS gone): stop here — the cursor still
							// names the last delivered reply, and the next sweep retries the same reply.
							console.error(`[delivery] submission ${input.id} failed to deliver (${count}/${GIVE_UP_AFTER_SWEEPS}), retrying on the next sweep: ${why}`);
							stopped = true;
							break;
						}
						// Permanent (a deleted channel, the bot kicked from the guild): skipping this one
						// unblocks every later chat; at-least-once loses to never-delivering at all.
						console.error(`[delivery] giving up on submission ${input.id} → chat ${chatId} after ${count} failed sweeps: ${why} — later replies are no longer blocked by it`);
					}
					this.failures.delete(input.id);
					this.cursor = input.id;
					await this.save();
				}
				if (stopped || this.cursor === before) return;
			}
		} catch (error) {
			// The scan itself failed (database, disk): nothing was delivered; retry whole next sweep.
			console.error("[delivery] sweep stopped early, retrying on the next sweep:", error instanceof Error ? error.message : error);
		}
	}

	/** One immediate catch-up sweep, then one every SWEEP_MS. */
	start(): void {
		this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
		this.timer.unref?.();
		void this.sweep();
	}

	/** Stop scheduling; resolves when an in-flight sweep ends. */
	stop(): Promise<void> {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		return this.inFlight;
	}

	private async save(): Promise<void> {
		// Write-then-rename: a crash mid-write leaves the old cursor, never a corrupt one.
		const tmp = `${this.opts.cursorFile}.tmp`;
		await writeFile(tmp, `${JSON.stringify({ lastDelivered: this.cursor })}\n`);
		await rename(tmp, this.opts.cursorFile);
	}
}
