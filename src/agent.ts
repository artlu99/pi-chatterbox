import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AssistantEntry, Harness, ResetEntry, createRegistry, type AgentChange, type Conversation, type Cursor, type EntryId, type Storage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { NodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { isRetryableAssistantError, type Api, type AssistantMessage, type Model, type ThinkingLevel } from "@earendil-works/pi-ai";
import { createCompressor, openMemory, type Compressor, type Memory } from "pi-optchat/core";
import { optchat, SqliteStore, type Read } from "pi-optchat/durable";
import { waitForMemory } from "./readiness.js";
import { deliveryInput, replyKey, type DeliveryInput } from "./forward.js";
import { createSummarizer } from "./summarize.js";
import type { RunLive, RunView } from "./trace.js";
import { Persona, type PersonaLayer } from "./persona.js";
import { privateMode, resolveCompactorSpec, resolveModelSpec } from "./model.js";
import { createAppModels } from "./providers.js";

const ctx: Context = BACKGROUND_CONTEXT;

/**
 * COMPACT's tuning — for the one input that still uses it: a message with images, whose task
 * attaches them to the request. Everything textual goes through `src/summarize.ts` instead.
 *
 * On Z.ai's Coding Plan these are code constants, not env knobs (the env knobs left 2026-12-15):
 * Z.ai forces thinking on GLM-5.x and cannot be disabled — "off" only omits the `thinking`
 * field and the server thinks anyway; a level's `budget_tokens` is ignored and merely inflates
 * the max_tokens arithmetic. COMPACT's rules make a merge think 25,000–41,000 output tokens
 * (measured 2026-12-16 on the real root merge), so its cap must sit above that — 32768 does;
 * at 8192 every big merge was cut off and retried, 23 refusals in 8 h, none completed.
 */
const COMPACTOR_REASONING: ThinkingLevel | "off" = "off";
const COMPACTOR_MAX_TOKENS = 32768;

/** Prefix of the prompt section keys that come from persona files (see `Persona.extension()`). */
const PERSONA_KEY = "persona/";

export interface ModelSpec {
	provider: string;
	modelId: string;
}

export interface AgentOptions {
	/** Profile name: its own database, memory and instructions (like OptChat's `work` / `personal`). */
	profile: string;
	dataDir: string;
	/** Main model for the root conversation. */
	model: ModelSpec;
	/** Model that writes OptChat's summary lines; defaults to the main model. */
	compactor?: ModelSpec;
	/** The three persona layers (SOUL.md, IDENTITY.md, ROLE.md) that lead the prompt. */
	persona: Persona;
	/** Extra instructions, rendered after every section (so after the persona and the tool and memory docs). Unset means none. */
	instructions?: string;
	/** What the model should know about the channel it answers on (`Transport.context`): how replies render, how long they may be. */
	turnContext?: string;
	/** Offer the `search` tool over original messages (off by default, as in the recipe). */
	search?: boolean;
	/** How long shutdown waits for pending summaries before giving up (they resume next start). */
	settleMs?: number;
	/** Summary builds in flight at once (pi-optchat `jobs`, default 8). Lower this to spread the small compactor calls over time — each counts against the plan's requests-per-minute limit, not just its token quota. */
	summaryJobs?: number;
	/** How long a failed summary waits before its retry (pi-optchat `retryMs`, default 10 s). Raising this calms a saturated requests-per-minute limit. */
	summaryRetryMs?: number;
	/** How long boot waits for the memory's backlog before coming online anyway; default 5 min, 0 waits forever. */
	readyTimeoutMs?: number;
}

/** Text of an assistant entry, joining its text blocks. */
function answerText(entry: { model?: unknown[] } | undefined): string {
	const msg = entry?.model?.[0] as { content?: unknown } | undefined;
	const content = msg?.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((b): b is { type: "text"; text: string } => (b as { type?: string } | null)?.type === "text")
			.map((b) => b.text)
			.join("")
			.trim();
	}
	return "(empty answer)";
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const indent = (text: string): string => text.split("\n").map((line) => `     ${line}`).join("\n");

interface ResolvedModels {
	readonly models: ReturnType<typeof createAppModels>;
	/** The model that writes OptChat's summary lines. */
	readonly compactor: Model<Api>;
}

/**
 * Check a model pair against what their providers serve, naming what the provider does list:
 * a model it doesn't would otherwise fail at the first request with a provider error. `vars`
 * names the env variables for the error messages (the private path reads different names).
 */
function resolvePair(
	models: ReturnType<typeof createAppModels>,
	model: ModelSpec,
	compactorSpec: ModelSpec,
	vars: { model: string; compactor: string } = { model: "MODEL", compactor: "COMPACTOR_MODEL" },
): { main: Model<Api>; compactor: Model<Api> } {
	const provider = models.getProvider(model.provider);
	if (!provider) {
		throw new Error(`No provider "${model.provider}" for ${vars.model}. Known: ${models.getProviders().map((p) => p.id).join(", ")}`);
	}
	const mainModel = models.getModel(model.provider, model.modelId) as Model<Api> | undefined;
	if (!mainModel) {
		throw new Error(`${provider.name} does not list ${model.modelId}. It serves: ${provider.getModels().map((m) => m.id).join(", ")}`);
	}
	const compactor = (compactorSpec === model ? mainModel : models.getModel(compactorSpec.provider, compactorSpec.modelId)) as Model<Api> | undefined;
	if (!compactor) {
		throw new Error(
			`Compactor model ${compactorSpec.provider}/${compactorSpec.modelId} is not in this registry; ` +
				`set ${vars.compactor} to a model its provider serves`,
		);
	}
	return { main: mainModel, compactor };
}

function resolveModels(opts: AgentOptions): ResolvedModels {
	const models = createAppModels(); // pi-ai's built-ins, minus OpenAI, Anthropic swapped for Z.ai's adapter
	// The pair the sentinel selected reads different variable names; the errors should name them.
	const vars = privateMode() ? { model: "MODEL_PRIVATE", compactor: "COMPACTOR_PRIVATE" } : { model: "MODEL", compactor: "COMPACTOR_MODEL" };
	const { compactor } = resolvePair(models, opts.model, opts.compactor ?? opts.model, vars);
	// The endpoint that will answer is worth seeing: on Z.ai it decides protocol and billing.
	const provider = models.getProvider(opts.model.provider)!;
	console.log(`model ${opts.model.provider}/${opts.model.modelId} → ${provider.baseUrl ?? "(the provider's default endpoint)"}`);
	return { models, compactor };
}

/**
 * The durable agent core: one profile, one SQLite database, one endless
 * conversation.
 *
 * Pi Durable (`@earendil-works/pi-durable`) keeps the run: transcript, inbox,
 * retries and crash recovery. OptChat (`pi-optchat/durable`) keeps the memory in
 * the same database: every message is logged and folded into a summary tree, and
 * each request is built from a bounded view of that tree instead of Pi's
 * compaction (Victor Taelin's OptChat recipe).
 */
export class Agent {
	readonly harness: Harness;
	readonly profile: string;
	private readonly root: Conversation;
	private readonly storage: Storage;
	private readonly memory: Memory;
	private readonly persona: Persona;
	private readonly detach: () => void;
	private readonly settleMs: number;

	private readonly models: ReturnType<typeof createAppModels>;
	/** The compactor model of the currently applied era — every summary build reads it fresh. */
	private readonly active: { compactor: Model<Api> };
	/** The last model pair successfully applied; a turn re-resolves the sentinel against it. */
	private pair: { model: ModelSpec; compactor: ModelSpec };

	private constructor(harness: Harness, root: Conversation, storage: Storage, memory: Memory, detach: () => void, models: ReturnType<typeof createAppModels>, active: { compactor: Model<Api> }, opts: AgentOptions) {
		this.harness = harness;
		this.profile = opts.profile;
		this.root = root;
		this.storage = storage;
		this.memory = memory;
		this.persona = opts.persona;
		this.detach = detach;
		this.settleMs = opts.settleMs ?? 10_000;
		this.models = models;
		// The same object the summarizer closures captured in boot(): the flip swaps THIS box.
		this.active = active;
		this.pair = { model: opts.model, compactor: opts.compactor ?? opts.model };
	}

	static async open(opts: AgentOptions): Promise<Agent> {
		// Configuration is checked before anything is written: a bad MODEL leaves no profile behind.
		const resolved = resolveModels(opts);

		const profileDir = path.join(opts.dataDir, "profiles", opts.profile);
		const workspaceDir = path.join(profileDir, "workspace");
		mkdirSync(workspaceDir, { recursive: true });

		// One SQLite connection for everything, so OptChat's writes share Pi's queue and never
		// interleave with a Pi transaction. The pragmas mirror chord's openNodeSqliteDatabase();
		// we open the connection ourselves to keep it for memory's synchronous reads.
		const sqlite = new DatabaseSync(path.join(profileDir, "agent.sqlite"), { timeout: 5_000 });
		const db = new NodeSqliteDatabase(sqlite);
		try {
			await db.exec("PRAGMA journal_mode = WAL");
			await db.exec("PRAGMA synchronous = NORMAL");
			await db.exec("PRAGMA wal_autocheckpoint = 1000");
			const read: Read = (sql, ...params) => sqlite.prepare(sql).iterate(...params) as Iterable<Record<string, unknown>>;
			return await Agent.boot(db, read, workspaceDir, opts, resolved);
		} catch (error) {
			await db.close().catch(() => {});
			throw error;
		}
	}

	private static async boot(
		db: NodeSqliteDatabase,
		read: Read,
		workspaceDir: string,
		opts: AgentOptions,
		resolved: ResolvedModels,
	): Promise<Agent> {
		const storage = await SqliteStorage.open(db);
		const { models } = resolved;
		const active = { compactor: resolved.compactor };
		const onUsage = (reply: AssistantMessage) => {
			// Rate-limited attempts report zero usage; logging those would scroll on every retry (the
			// memory retries pending summaries). Real failures surface via the warn callback.
			if (reply.usage?.totalTokens) console.debug(`[optchat] summary usage ${JSON.stringify(reply.usage)}`);
		};
		// Text goes through the plain-prompt summarizer: on glm-5.3-flash a root merge costs it
		// ~1,400–2,700 output tokens in ~18 s, where COMPACT's rules cost 25,000–41,000 in 4–9 min
		// (src/summarize.ts has the measurements). COMPACT stays for the one input it is still
		// needed for — a message with images, which its task attaches to the request.
		const withImages = createCompressor({
			model: () => ({
				model: active.compactor,
				reasoning: COMPACTOR_REASONING === "off" ? undefined : COMPACTOR_REASONING,
				stream: (model, context, options) => models.streamSimple(model, context, { ...options, maxTokens: COMPACTOR_MAX_TOKENS }),
			}),
			retryable: isRetryableAssistantError,
			onUsage,
		});
		// `model` as a getter: the summarizer reads it per build, so a sentinel flip swaps it live.
		const summarize = createSummarizer({ get model() { return active.compactor; }, stream: models, onUsage });
		const compress: Compressor = (input, signal) => (input.images.length > 0 ? withImages(input, signal) : summarize(input, signal));
		const memory = await openMemory(new SqliteStore(db, read), compress, {
			warn: (warning) => console.warn(`[optchat] ${warning}`),
			jobs: opts.summaryJobs,
			retryMs: opts.summaryRetryMs,
		});
		let harness: Harness | undefined;
		try {
			const memoryExtension = optchat({
				memory,
				// The app's own context for a turn, sent right after the view: cheap, never logged.
				afterView: () =>
					`Now: ${new Date().toISOString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})${opts.turnContext ? `\n${opts.turnContext}` : ""}`,
				search: opts.search,
			});

			const registry = createRegistry();
			// Sections render in install order, so the persona goes first: it leads the prompt,
			// ahead of the tool docs, OptChat's memory doc and any instructions.
			registry.install(opts.persona.extension());
			// Never throws: a persona problem degrades the prompt, it never stops the boot.
			const layers = await opts.persona.statusOfAll();
			const present = layers.flatMap((l) => (l.status === "present" ? [l.layer] : []));
			const notes = [
				...layers.flatMap((l) => (l.status === "missing" ? [`no ${l.layer}`] : [])),
				...layers.flatMap((l) =>
					l.status === "unreadable" ? [`${l.layer} unreadable: ${l.code}; the prompt keeps its last shown text`] : [],
				),
			];
			console.log(
				present.length
					? `persona: ${present.join(", ")} from ${opts.persona.dir}${notes.length ? ` (${notes.join("; ")})` : ""}`
					: `persona: none of SOUL.md, IDENTITY.md, ROLE.md readable in ${opts.persona.dir} — the agent has no persona`,
			);
			registry.install(createCodingTools()); // bash, read, write, edit
			registry.install(memoryExtension.extension);

			harness = await Harness.open(
				storage,
				{
					models,
					registry,
					env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? workspaceDir }),
					// OptChat's summaries replace Pi's compaction; the extension declines any that starts.
					// A run pi-durable fails — model_error, no_model, interrupted, restart_limit,
					// nothing_to_answer, turn_limit — starts the next run with the inputs queued behind
					// it, as an answered one does. Pi's default, "keep", leaves them queued until the next
					// admission on any channel: that chat would type forever, and the sweep — which stops
					// at a queued input — would deliver nothing later, on any channel, until someone wrote
					// again. A faulted or orphaned run ends without a boundary and still parks the queue
					// (CONTRIBUTING.md, "The durable loop's states").
					settings: { compaction: { enabled: false }, afterFailedRun: "continue" },
					onReport: ({ kind, error }) => console.warn(`[harness] ${kind}: ${error instanceof Error ? error.message : String(error)}`),
				},
				ctx,
			);
			const detach = memoryExtension.attach(harness, ctx);
			harness.resume(); // continue runs the last process left unfinished

			// The root conversation is the one OptChat remembers. Created on first use, then
			// reconfigured so MODEL / instructions in the environment always take effect.
			const root = await harness.root(ctx, { agent: { model: opts.model, cwd: workspaceDir } });
			const agent = await root.agent(ctx);
			const change: { -readonly [K in keyof AgentChange]: AgentChange[K] } = {};
			if (agent.model?.provider !== opts.model.provider || agent.model?.modelId !== opts.model.modelId) change.model = opts.model;
			if (agent.cwd !== workspaceDir) change.cwd = workspaceDir;
			// An unset `SYSTEM_PROMPT` means none: clear whatever an earlier start stored.
			if (agent.instructions !== opts.instructions) change.instructions = opts.instructions ?? null;
			if (Object.keys(change).length > 0) await root.configure(change, ctx);

			// Come online only once the memory's view is ready (or the wait is capped): a turn that
			// lands mid-backlog would otherwise sit behind the summary builds, typing for minutes.
			await waitForMemory(memory, { timeoutMs: opts.readyTimeoutMs ?? 300_000, log: console.log });

			return new Agent(harness, root, storage, memory, detach, models, active, opts);
		} catch (error) {
			await harness?.close(ctx).catch(() => {});
			await memory.close().catch(() => {});
			throw error;
		}
	}

	/**
	 * Re-check the .private sentinel and, when it moved, flip the model pair. The handler runs
	 * this before every turn. The swap is **drain-then-swap**: pending summary builds finish
	 * under the old compactor (bounded by the settle window — a wedged old provider degrades to
	 * a bounded wait), then the in-flight run is awaited under the same bound, so the configure
	 * lands between runs and queued messages keep the era they were sent in. Past the bound, a
	 * run can still be reconfigured mid-flight, and pi-durable batches queued inputs into the
	 * next run — the residual window is documented, not eliminated. A flip that cannot resolve
	 * (a variable unset, a model retired) fails the turn with the boot-style reason and the old
	 * pair keeps serving.
	 */
	async applyModelPair(): Promise<void> {
		const model = resolveModelSpec();
		const compactorSpec = resolveCompactorSpec(model);
		if (
			model.provider === this.pair.model.provider &&
			model.modelId === this.pair.model.modelId &&
			compactorSpec.provider === this.pair.compactor.provider &&
			compactorSpec.modelId === this.pair.compactor.modelId
		) {
			return;
		}
		const vars = privateMode() ? { model: "MODEL_PRIVATE", compactor: "COMPACTOR_PRIVATE" } : { model: "MODEL", compactor: "COMPACTOR_MODEL" };
		const { compactor } = resolvePair(this.models, model, compactorSpec, vars);
		// Drain what the old era still owes before the era changes (bounded — see the doc above):
		// first pending summary builds under the old compactor, then the in-flight run, so the
		// configure lands between runs and queued messages keep the era they were sent in — up
		// to the same bound, after which a run can still be reconfigured mid-flight (residual,
		// documented).
		const deadline = Date.now() + this.settleMs;
		await Promise.race([this.memory.settle().catch(() => {}), sleep(Math.max(0, deadline - Date.now()))]);
		await Promise.race([this.harness.waitForIdle(ctx).catch(() => {}), sleep(Math.max(0, deadline - Date.now()))]);
		// The conversation first, then the in-memory pair: a configure that throws leaves the flip
		// unapplied whole — the old model and the old compactor keep serving, and the next turn
		// retries it — instead of half-applied, with the summarizer on the new pair for good.
		await this.root.configure({ model }, ctx);
		this.pair = { model, compactor: compactorSpec };
		this.active.compactor = compactor;
		console.log(`privacy flip: model ${model.provider}/${model.modelId}, compactor ${compactorSpec.provider}/${compactorSpec.modelId}`);
	}

	/**
	 * Send one message and wait for its run to settle. `requestId` makes it durable and
	 * idempotent: a redelivered message returns the original submission instead of
	 * running twice. A message that arrives mid-run queues behind the current one.
	 * `admitted` runs once the input is in the journal — the point after which durable
	 * state elsewhere may move past it, such as a replay cursor (src/replay.ts).
	 *
	 * `view`, if given, is told what the run shows while it is on — the conversation's live
	 * document, `pi.live`, at each change (src/trace.ts) — and, when the run settles, the key its
	 * reply is delivered under, the same one the sweep gives it (src/forward.ts). The watch sees
	 * whichever run is on: one conversation, runs one at a time, so a message queued behind a
	 * running one is shown from that run until its own begins.
	 *
	 * The reply itself never comes from here: an answered or a failed run alike reaches its chat
	 * through the delivery sweep, which reads the journal, so nothing depends on this caller
	 * living to see the run end. Resolves when the run settled; rejects when the input could not
	 * be admitted or the wait itself failed.
	 */
	async ask(text: string, requestId: string, admitted?: () => void | Promise<void>, view?: RunView): Promise<void> {
		const submission = await this.root.submit({ type: "input", content: text, requestId }, ctx);
		await admitted?.();
		// The watch is a nicety: one that cannot be opened costs the live messages the run, never the run itself.
		const watch = view
			? await this.root.watch(ctx).catch((error: unknown) => {
					console.error("[trace] the run cannot be watched, so it will not be shown live:", error instanceof Error ? error.message : error);
					return undefined;
				})
			: undefined;
		const show = (docs: Readonly<Record<string, unknown>>): void => view?.live(docs["pi.live"] as RunLive | undefined);
		if (watch) {
			show(watch.value.docs);
			watch.start(async (call) => {
				if (call.kind === "value") show(call.value.docs);
			});
		}
		try {
			const settled = await submission.wait(ctx);
			view?.settled(replyKey(Number(submission.id), settled));
		} finally {
			await watch?.stop();
		}
	}

	/**
	 * Every input submission of the root conversation with id > since, ascending — the
	 * journal, as the delivery sweep's source of truth (src/forward.ts). Non-input
	 * submissions (memory writes, continues) are skipped: only inputs are owed a reply.
	 * Every state an input can be in reaches the sweep (`deliveryInput`).
	 */
	async inputsSince(since: number): Promise<DeliveryInput[]> {
		// The walk starts at the conversation's first submission every time: pi-durable's
		// SubmissionQuery has no after-id filter to push the cursor down. One indexed scan per
		// sweep is cheap at personal scale; worth revisiting only if pi-durable grows an id
		// bound or the journal reaches hundreds of thousands of rows.
		const out: DeliveryInput[] = [];
		let cursor: Cursor | undefined;
		for (;;) {
			const page = await this.storage.scanSubmissions({ conversationId: this.root.id, order: "ascending" }, 200, cursor, ctx);
			for (const submission of page.items) {
				if (submission.type !== "input" || Number(submission.id) <= since) continue;
				out.push(deliveryInput(submission));
			}
			if (!page.next) return out;
			cursor = page.next;
		}
	}

	/** Journal text of one answer entry, rendered fresh per delivery attempt. */
	async entryText(entryId: number): Promise<string> {
		const entry = await this.root.commit((tx) => tx.entry(AssistantEntry, entryId as EntryId), ctx);
		return answerText(entry as { model?: unknown[] } | undefined);
	}

	/** The memory view the next request starts from (what the model "remembers"). */
	view(): string {
		return this.memory.render();
	}

	/**
	 * The system prompt's sections in order, to see what prepends every request: the
	 * persona layers and the instructions spelled out, everything else by key.
	 */
	async prompt(): Promise<string> {
		const agent = await this.root.agent(ctx);
		const lines: string[] = [];
		for (const [index, section] of agent.sections.entries()) {
			const n = index + 1;
			if (section.key.startsWith(PERSONA_KEY)) {
				const status = await this.persona.status(section.key.slice(PERSONA_KEY.length) as PersonaLayer);
				lines.push(
					status.status === "present"
						? `  ${n}. ${section.key}\n${indent(status.text)}`
						: `  ${n}. ${section.key}  (${
								status.status === "unreadable"
									? `unreadable: ${status.code}; the prompt keeps its last shown text`
									: "missing or empty: left out of the prompt"
							})`,
				);
			} else if (section.key === "instructions") {
				lines.push(agent.instructions ? `  ${n}. instructions\n${indent(agent.instructions)}` : `  ${n}. instructions (none)`);
			} else {
				lines.push(`  ${n}. ${section.key}`);
			}
		}
		return `system prompt, in order:\n${lines.join("\n")}`;
	}

	/**
	 * Wait until OptChat has reset the context and finished remembering the last run, then give
	 * pending summaries whatever is left of the settle window. Anything not finished is redone on
	 * the next start, from the log's receipts, so the bound only trades a little redo for a prompt exit.
	 */
	private async drain(): Promise<void> {
		const deadline = Date.now() + this.settleMs;
		while (Date.now() < deadline) {
			await this.harness.waitForIdle(ctx);
			// After a run, the extension resets the context (one reset entry, nothing else) and starts remembering.
			const context = (await this.root.context(ctx)).entries;
			const remembering = (await this.harness.inspect(ctx)).tasks.some((task) => task.record.kind === "optchat.remember");
			if (!context.some((entry) => entry.kind !== ResetEntry.kind) && !remembering) break;
			await sleep(50);
		}
		await Promise.race([this.memory.settle().catch(() => {}), sleep(Math.max(0, deadline - Date.now()))]);
	}

	/** Wait for in-flight runs, let OptChat remember them, then close storage cleanly. */
	async close(): Promise<void> {
		await this.harness.waitForIdle(ctx);
		await this.drain();
		this.detach();
		await this.memory.close();
		await this.harness.close(ctx);
	}
}
