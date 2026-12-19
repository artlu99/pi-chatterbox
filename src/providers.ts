import { createModels, createProvider, type ApiKeyAuth, type Model, type Models, type Provider } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { ZAI_MODELS } from "@earendil-works/pi-ai/providers/zai.models";
import { baseAccept, completionToSse, type Completion, decodePaymentRequired, imgnWallet, toNonStreaming } from "./imgn-wallet.js";

/**
 * Z.ai's Anthropic-compatible endpoint for the GLM Coding Plan.
 *
 * Z.ai serves the Coding Plan over two protocols; the base URL decides which one, and
 * which quota is used:
 *
 *   https://api.z.ai/api/anthropic        Anthropic Messages  → Coding Plan quota
 *   https://api.z.ai/api/coding/paas/v4   OpenAI Chat         → Coding Plan quota
 *   https://api.z.ai/api/paas/v4          OpenAI Chat         → pay-as-you-go balance
 *
 * This uses the first. pi-ai's built-in `zai` provider uses the second (OpenAI protocol),
 * so it is replaced here by one that speaks Anthropic Messages. `anthropic.z.ai` is not a
 * real host: it does not resolve. Override with `ZAI_ANTHROPIC_BASE_URL` if that changes.
 */
export const DEFAULT_ZAI_BASE_URL = "https://api.z.ai/api/anthropic";
export const ZAI_BASE_URL_ENV = "ZAI_ANTHROPIC_BASE_URL";
export const ZAI_API_KEY_ENV = "ZAI_API_KEY";

/** The only models the Coding Plan serves, per Z.ai's own FAQ. Anything else would be refused, or billed elsewhere. */
export const CODING_PLAN_MODELS: readonly string[] = ["glm-5.4", "glm-5.3", "glm-5.3-flash"];

/**
 * Z.ai authenticates with a Bearer token (its own tooling sets `ANTHROPIC_AUTH_TOKEN`),
 * not with Anthropic's `x-api-key` header. So this resolves to a header rather than a key;
 * pi-ai's Anthropic adapter sends header-owned auth as given.
 */
const zaiBearerAuth: ApiKeyAuth = {
	name: "Z.ai API key",
	async resolve({ ctx, credential }) {
		const key = credential?.key ?? (await ctx.env(ZAI_API_KEY_ENV));
		if (!key) return undefined;
		return { auth: { headers: { Authorization: `Bearer ${key}` } }, source: ZAI_API_KEY_ENV };
	},
};

/** The GLM Coding Plan over the Anthropic Messages protocol. Replaces pi-ai's built-in `zai` (OpenAI protocol). */
export function zaiProvider(env: Record<string, string | undefined> = process.env): Provider<"anthropic-messages"> {
	const baseUrl = env[ZAI_BASE_URL_ENV]?.trim() || DEFAULT_ZAI_BASE_URL;
	return createProvider({
		id: "zai",
		name: "Z.ai GLM Coding Plan (Anthropic API)",
		baseUrl,
		auth: { apiKey: zaiBearerAuth },
		models: Object.values(ZAI_MODELS)
			.filter((model) => CODING_PLAN_MODELS.includes(model.id))
			// The catalog entries are stamped for the OpenAI endpoint, and `createProvider` does not
			// rewrite a model's own URL, so each is pointed at the Anthropic endpoint here. Its
			// `compat` block means something else under the OpenAI protocol and is dropped.
			.map(({ compat: _openAiCompat, ...model }) => ({ ...model, api: "anthropic-messages" as const, baseUrl })),
		api: anthropicMessagesApi(),
	});
}

// — imgnAI Katana and Venice.ai: the private path's primary and its fallback — two providers cut
// to one shape, an OpenAI-compatible chat endpoint behind either an API key or an x402 wallet (a
// prepaid USDC balance on Base). API facts verified
// 2026-12-16 (docs.venice.ai, the Venice client's own dist) and 2026-12-18 (Katana's llms.txt and
// anonymous calls to its live API) — re-verify after any bump. Both add and retire models often,
// so each catalog is a hand-pinned list, refreshed against the vendor's own model list and pricing
// when it drifts. The boot stays offline: resolveModels checks MODEL against the list, and a
// retired pin fails fast with it.

type Env = Record<string, string | undefined>;

type CatalogPin = {
	readonly id: string;
	readonly name: string;
	readonly contextWindow: number;
	readonly cost: { readonly input: number; readonly output: number; readonly cacheRead: number };
};

/**
 * What differs between the two providers. The logic — `providerMode`, `walletProvider`,
 * `handleLedger402`, the boot line — is written once over it.
 */
export interface WalletProviderDef {
	id: string;
	name: string;
	defaultBaseUrl: string;
	baseUrlEnv: string;
	apiKeyEnv: string;
	walletKeyEnv: string;
	topUpEnv: string;
	/** The assisted top-up when the knob is unset: Venice's is 5 (its minimum), Katana's is 1. */
	defaultTopUpUsd: number;
	catalog: readonly CatalogPin[];
	/** What the plain-words failures call it. */
	label: string;
	/** The log prefix, and the first word of the boot line. */
	tag: string;
	/** Wallet auth for one chat request: the proof, the 402 dance, whatever else its wire needs. */
	walletFetch: (baseUrl: string, key: string, env: Env) => typeof fetch;
	/** The wallet's address, for the boot line. */
	addressOf: (key: string) => Promise<string>;
}

/** Venice's assisted top-up when its ledger runs dry, in USD; 0 disables. Its minimum top-up is about $5, so 1 would be refused. */
export const WALLET_TOPUP_DEFAULT_USD = 5;
/** Bound on auto-spend per process, so a failure loop cannot drain the wallet. */
export const WALLET_TOPUP_MAX_PER_PROCESS = 3;

export const DEFAULT_VENICE_BASE_URL = "https://api.venice.ai/api/v1";
export const VENICE_BASE_URL_ENV = "VENICE_BASE_URL";
export const VENICE_API_KEY_ENV = "VENICE_API_KEY";
export const VENICE_X402_KEY_ENV = "VENICE_X402_PRIVATE_KEY";
export const VENICE_TOPUP_ENV = "VENICE_X402_TOPUP_USD";

/** Prices are USD per 1M tokens (docs.venice.ai/pricing, 2026-12-16). */
const VENICE_CATALOG = [
	{ id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", contextWindow: 1_000_000, cost: { input: 0.138, output: 0.275, cacheRead: 0.028 } },
	{ id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", contextWindow: 1_000_000, cost: { input: 1.65, output: 3.301, cacheRead: 0.33 } },
	{ id: "venice-uncensored-1-2", name: "Venice Uncensored 1.2", contextWindow: 131_072, cost: { input: 0.2, output: 0.9, cacheRead: 0 } },
	{ id: "z-ai-glm-5-3-flash", name: "GLM 5.3 Flash (via Venice)", contextWindow: 1_000_000, cost: { input: 0.15, output: 0.5, cacheRead: 0.03 } },
	// The private pair (2026-12-16): Venice private-tier models — the heretic GLM tune for
	// conversation, GPT-OSS for summaries. 200K / 128K contexts per the docs.
	{ id: "olafangensan-glm-4.7-flash-heretic", name: "GLM 4.7 Flash Heretic", contextWindow: 200_000, cost: { input: 0.07, output: 0.4, cacheRead: 0 } },
	{ id: "openai-gpt-oss-120b", name: "GPT OSS 120B", contextWindow: 131_072, cost: { input: 0.07, output: 0.3, cacheRead: 0 } },
] as const;

/** The pinned model ids; MODEL=venice/<id>. Unique to this provider by the registry's (provider, id) keying. */
export const VENICE_MODELS: readonly string[] = VENICE_CATALOG.map((m) => m.id);

// — imgnAI Katana (kat.imgnai.com): the second key-or-wallet provider. The API key is the
// combined `<api_key>:<api_secret>`, sent as one Bearer. The wallet needs no account — Venice's
// has to be linked first. Prices are USD per 1M tokens at the published reference of $0.0052 a
// credit (kat.imgnai.com/v1/models/text, 2026-12-18). Katana's privacy labels: everything but
// glm-4-7-flash is `Private`, run in-house under a TEE attestation; glm-4-7-flash is
// `Anonymized` — the account is withheld, but the model operator may process prompt content.
export const DEFAULT_IMGN_BASE_URL = "https://kat.imgnai.com/v1";
export const IMGN_BASE_URL_ENV = "IMGN_BASE_URL";
export const IMGN_API_KEY_ENV = "IMGN_API_KEY";
export const IMGN_X402_KEY_ENV = "IMGN_X402_PRIVATE_KEY";
export const IMGN_TOPUP_ENV = "IMGN_X402_TOPUP_USD";
/** Katana accepted a $1 top-up when asked (2026-12-18); Venice's minimum is about $5, hence the two defaults. */
export const IMGN_TOPUP_DEFAULT_USD = 1;

const IMGN_CATALOG = [
	// Conversation, uncensored and in-house. The first entry is the pick: it stands in for
	// Venice's uncensored heretic GLM (`olafangensan-glm-4.7-flash-heretic`, $0.07/$0.40 there)
	// at Venice's own price, with 1M of context to its 200K; A3B = 3B active parameters, which is
	// the "flash" in fast. The GLM-named uncensored one below is the like-for-like brand at about
	// 20× the price — kept for when brand beats cost. Checked 2026-12-19; prices drift.
	{ id: "qwen4-35b-a3b-uncensored-private", name: "Qwen4 35B A3B Uncensored (TEE Private)", contextWindow: 1_048_576, cost: { input: 0.0618, output: 0.3708, cacheRead: 0 } },
	{ id: "gemma-4-26b-a4b-uncensored-private", name: "Gemma 4 26B A4B Uncensored (TEE Private)", contextWindow: 262_144, cost: { input: 0.1545, output: 0.721, cacheRead: 0 } },
	{ id: "glm-uncensored-latest-private", name: "GLM Uncensored Latest (TEE Private)", contextWindow: 1_048_576, cost: { input: 1.442, output: 4.532, cacheRead: 0 } },
	// Summaries: glm-flash-latest-private keeps them in-house; glm-4-7-flash is the anonymized alternative.
	{ id: "glm-flash-latest-private", name: "GLM Flash Latest (TEE Private)", contextWindow: 1_048_576, cost: { input: 0.1545, output: 0.515, cacheRead: 0 } },
	{ id: "glm-4-7-flash", name: "GLM 4.7 Flash (Anonymized)", contextWindow: 131_072, cost: { input: 0.0623, output: 0.412, cacheRead: 0 } },
] as const;

/** The pinned model ids; MODEL=imgn_ai/<id>. */
export const IMGN_MODELS: readonly string[] = IMGN_CATALOG.map((m) => m.id);

/**
 * Neither provider documents per-model output caps; 8192 covers chat replies and summary lines.
 * pi-ai sends a model's own `maxTokens` whenever a caller names none, so this is what a turn
 * asks for. Katana's pre-paid reserve grows with the cap above a floor of 10 credits ($0.052):
 * at 8192 every pinned model stays at that floor. The summarizer names 16,384 of its own
 * (src/summarize.ts) — $0.074 a call on glm-uncensored-latest-private.
 */
const WALLET_MAX_TOKENS = 8192;

export type VeniceMode = "key" | "wallet" | "none";

/** Which credential is live. Boot-time env, and the API key wins when both are set (decided 2026-12-16). */
export function providerMode(env: Env = process.env, def: WalletProviderDef = IMGNAI): VeniceMode {
	if (env[def.apiKeyEnv]?.trim()) return "key";
	if (env[def.walletKeyEnv]?.trim()) return "wallet";
	return "none";
}
export const imgnMode = (env: Env = process.env): VeniceMode => providerMode(env, IMGNAI);
export const veniceMode = (env: Env = process.env): VeniceMode => providerMode(env, VENICE);

/** Assisted top-up amount: unset/empty is the provider's default, 0 disables, garbage falls back to the default. */
export function topUpUsdFromEnv(env: Env = process.env, topUpEnv: string = IMGN_TOPUP_ENV, defaultUsd: number = IMGN_TOPUP_DEFAULT_USD): number {
	const raw = env[topUpEnv]?.trim();
	if (!raw) return defaultUsd;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : defaultUsd;
}
export const imgnTopUpUsd = (env: Env = process.env): number => topUpUsdFromEnv(env, IMGN_TOPUP_ENV, IMGN_TOPUP_DEFAULT_USD);
export const veniceTopUpUsd = (env: Env = process.env): number => topUpUsdFromEnv(env, VENICE_TOPUP_ENV, WALLET_TOPUP_DEFAULT_USD);

function pinnedModels(def: WalletProviderDef, baseUrl: string): Model<"openai-completions">[] {
	return def.catalog.map((pin) => ({
		id: pin.id,
		name: pin.name,
		api: "openai-completions" as const,
		provider: def.id,
		baseUrl,
		// We do not manage reasoning: nothing is sent, so reasoning models apply the vendor's server
		// default, and their `reasoning_content` deltas still map to thinking blocks inbound (pi-ai
		// does that regardless of the flag).
		reasoning: false,
		input: ["text"],
		cost: { ...pin.cost, cacheWrite: 0 },
		contextWindow: pin.contextWindow,
		maxTokens: WALLET_MAX_TOKENS,
		// Both vendors document `max_tokens`, not OpenAI's newer max_completion_tokens.
		compat: { maxTokensField: "max_tokens" as const },
	}));
}

/**
 * The wallet-side ledger contract, narrow so tests can fake it. x402 facts, checked against
 * venice-x402-client 0.2.0 and Katana's llms.txt: on both, a 402 on a paid route is a money
 * problem (a 401 would be a bad signature), and a top-up runs the challenge → sign → paid-retry
 * dance itself and needs no auth. Credit lands some time after payment — Venice settles itself
 * within seconds, Katana through Coinbase's facilitator, on-chain — hence confirm-before-retry.
 */
export interface WalletLedger {
	address: string;
	topUp(usd: number): Promise<void>;
	confirmFunded(deadlineMs?: number): Promise<boolean>;
	fetchAgain(): Promise<Response>;
}

/** Runs after a 402 from a paid route: top up (bounded per process), confirm funded, retry once. */
export async function handleLedger402(
	ledger: WalletLedger,
	topUpUsd: number,
	topUps: { count: number },
	provider: Pick<WalletProviderDef, "label" | "tag" | "topUpEnv"> = IMGNAI,
): Promise<Response> {
	if (topUpUsd <= 0) {
		throw new Error(`the ${provider.label} ledger for ${ledger.address} is empty — fund it with USDC on Base, or set ${provider.topUpEnv} (0 disables)`);
	}
	if (topUps.count >= WALLET_TOPUP_MAX_PER_PROCESS) {
		throw new Error(
			`the ${provider.label} ledger ran out and the top-up limit for this process (${WALLET_TOPUP_MAX_PER_PROCESS} × $${topUpUsd.toFixed(2)}) is used up — top up manually or restart`,
		);
	}
	topUps.count++;
	console.log(`[${provider.tag}] ledger empty; topping up $${topUpUsd.toFixed(2)} via x402 (attempt ${topUps.count}/${WALLET_TOPUP_MAX_PER_PROCESS})`);
	await ledger.topUp(topUpUsd);
	if (!(await ledger.confirmFunded())) {
		throw new Error(`the ${provider.label} top-up for ${ledger.address} has not landed yet — retry the message in a moment`);
	}
	const retried = await ledger.fetchAgain();
	if (retried.status === 402) {
		throw new Error(`the ${provider.label} ledger for ${ledger.address} still refuses paid requests after a top-up — check the wallet on Base`);
	}
	return retried;
}

/** Balance bookkeeping, best-effort: Venice only "may include" its header, Katana reports it in `usage.imgnai`. */
function noteBalance(remaining: number | undefined, tag: string, warnedLow: { value: boolean }): void {
	if (remaining === undefined || !Number.isFinite(remaining)) return;
	console.debug(`[${tag}] balance remaining $${remaining.toFixed(2)}`);
	if (remaining < 1 && !warnedLow.value) {
		warnedLow.value = true;
		console.warn(`[${tag}] ledger low: $${remaining.toFixed(2)} remaining`);
	}
}

/** A placeholder Bearer (from pi-ai's auth gate) must never reach a vendor — wallet auth is the proof alone. */
function withoutAuthorization(init: RequestInit | undefined): RequestInit | undefined {
	if (!init?.headers) return init;
	const headers = new Headers(init.headers);
	headers.delete("authorization");
	return { ...init, headers };
}

/**
 * A failure of the dance as a 402 response carrying the plain sentence. A thrown Error would
 * surface through the OpenAI SDK as "Connection error." and bury it, while a 402 body reaches the
 * reply verbatim — the same grammar as a provider's 401 — and pi-ai does not retry it.
 */
function asPlain402(err: unknown): Response {
	return new Response(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }), {
		status: 402,
		headers: { "content-type": "application/json" },
	});
}

/**
 * Poll until `funded()` holds or the deadline passes. Credit lands some time after payment, and
 * retrying early burns money and fails.
 */
async function fundedWithin(funded: () => Promise<boolean>, deadlineMs: number): Promise<boolean> {
	const deadline = Date.now() + deadlineMs;
	for (;;) {
		if (await funded()) return true;
		if (Date.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
}

// — Venice —

/** `venice-x402-client` 0.2.0 (ethers + siwe + x402 v1) loads on the first wallet request, so key-mode boots never pay for it. */
export const VENICE: WalletProviderDef = {
	id: "venice_ai",
	name: "Venice.ai",
	defaultBaseUrl: DEFAULT_VENICE_BASE_URL,
	baseUrlEnv: VENICE_BASE_URL_ENV,
	apiKeyEnv: VENICE_API_KEY_ENV,
	walletKeyEnv: VENICE_X402_KEY_ENV,
	topUpEnv: VENICE_TOPUP_ENV,
	defaultTopUpUsd: WALLET_TOPUP_DEFAULT_USD,
	catalog: VENICE_CATALOG,
	label: "Venice",
	tag: "venice",
	walletFetch,
	addressOf: async (key) => new (await import("venice-x402-client")).VeniceSigner(key).address,
};

/**
 * Wallet mode rides pi-ai's per-request `fetch` seam (the openai-completions handler passes it
 * into the OpenAI SDK): `VeniceClient.fetch` signs a fresh SIWX header on every call, and this
 * wrapper turns a 402 into the bounded top-up dance. Venice's x402 is wallet-as-identity plus a
 * prepaid ledger, not per-request payment: every call carries a fresh `X-Sign-In-With-X` (single
 * use, five minutes) and debits the ledger keyed to the wallet; `X-Balance-Remaining` may ride
 * responses. The top-up is the only x402 dance — the payer needs USDC on Base, no ETH and no
 * allowance — and its client refuses below the challenge's minimum.
 */
function walletFetch(baseUrl: string, key: string, env: Env): typeof fetch {
	type VeniceClient = import("venice-x402-client").VeniceClient;
	const topUpUsd = topUpUsdFromEnv(env, VENICE_TOPUP_ENV, WALLET_TOPUP_DEFAULT_USD);
	const topUps = { count: 0 };
	const warnedLow = { value: false };
	let session: Promise<VeniceClient> | undefined;
	const ensure = () =>
		(session ??= import("venice-x402-client").then(
			({ VeniceClient }) => new VeniceClient(key, { apiUrl: new URL(baseUrl).origin, timeoutMs: 0 }),
		));
	return async (input, init) => {
		const client = await ensure();
		const outgoing = withoutAuthorization(init);
		const first = await client.fetch(input, outgoing);
		const balanceOf = (res: Response) => noteBalance(Number.parseFloat(res.headers.get("x-balance-remaining") ?? ""), "venice", warnedLow);
		if (first.status !== 402) {
			balanceOf(first);
			return first;
		}
		try {
			return await handleLedger402(
				{
					address: client.address,
					topUp: (usd) => client.topUp(usd),
					// Venice self-settles: the credit shows within seconds.
					confirmFunded: (deadlineMs = 10_000) => fundedWithin(async () => (await client.getBalance()).canConsume, deadlineMs),
					fetchAgain: async () => {
						const retried = await client.fetch(input, outgoing);
						balanceOf(retried);
						return retried;
					},
				},
				topUpUsd,
				topUps,
				VENICE,
			);
		} catch (err) {
			return asPlain402(err);
		}
	};
}

// — imgnAI Katana —

/** Katana's credit lands through Coinbase's facilitator, on-chain: give it longer than Venice's self-settlement. */
const IMGN_SETTLE_MS = 60_000;

export const IMGNAI: WalletProviderDef = {
	id: "imgn_ai",
	name: "imgnAI Katana",
	defaultBaseUrl: DEFAULT_IMGN_BASE_URL,
	baseUrlEnv: IMGN_BASE_URL_ENV,
	apiKeyEnv: IMGN_API_KEY_ENV,
	walletKeyEnv: IMGN_X402_KEY_ENV,
	topUpEnv: IMGN_TOPUP_ENV,
	defaultTopUpUsd: IMGN_TOPUP_DEFAULT_USD,
	catalog: IMGN_CATALOG,
	label: "imgnAI",
	tag: "imgn",
	walletFetch: imgnWalletFetch,
	addressOf: async (key) => imgnWallet(key).address,
};

/**
 * Wallet mode on Katana rides the same `fetch` seam and the same 402 dance, over `imgnWallet`
 * (src/imgn-wallet.ts): a fresh proof per request and no Bearer, every chat body de-streamed, and
 * a JSON reply handed back as the SSE the OpenAI SDK is reading. Katana reserves a call's cost
 * from the wallet's on-site balance before it runs and refunds what the call does not use; the
 * 402 that a short balance earns quotes that reserve, which is what the balance must cover
 * before the retry. The wrapper is created once per process, for the same reason as Venice's.
 */
function imgnWalletFetch(baseUrl: string, key: string, env: Env): typeof fetch {
	const wallet = imgnWallet(key, new URL(baseUrl).origin);
	const topUpUsd = topUpUsdFromEnv(env, IMGN_TOPUP_ENV, IMGN_TOPUP_DEFAULT_USD);
	const topUps = { count: 0 };
	const warnedLow = { value: false };
	/** What the refused call had reserved, in atomic USDC. */
	let refused = 0n;
	const send = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const headers = new Headers(init?.headers);
		headers.set("X-Sign-In-With-X", await wallet.proof());
		return fetch(input, { ...init, headers });
	};
	return async (input, init) => {
		const outgoing = withoutAuthorization(toNonStreaming(init));
		let res = await send(input, outgoing);
		if (res.status === 402) {
			try {
				refused = BigInt(baseAccept(decodePaymentRequired(res)).amount);
				res = await handleLedger402(
					{
						address: wallet.address,
						topUp: wallet.topUp,
						confirmFunded: (deadlineMs = IMGN_SETTLE_MS) =>
							fundedWithin(async () => {
								const balance = await wallet.balance();
								return balance !== undefined && balance >= refused;
							}, deadlineMs),
						fetchAgain: () => send(input, outgoing),
					},
					topUpUsd,
					topUps,
					IMGNAI,
				);
			} catch (err) {
				return asPlain402(err);
			}
		}
		return asStream(res, warnedLow);
	};
}

/**
 * Katana answers a de-streamed call with JSON; hand it back as the SSE the OpenAI SDK is reading
 * — it decided this is a stream from the request body, before the wrapper rewrote that. A reply
 * that cannot be bridged comes back as a 4xx on purpose: pi-ai retries 5xx and connection errors,
 * and a retry would pay for the same call twice. Other failures pass as they came, their bodies
 * reaching the reply verbatim, like a provider's 401.
 */
async function asStream(res: Response, warnedLow: { value: boolean }): Promise<Response> {
	if (!res.ok || !res.headers.get("content-type")?.includes("application/json")) return res;
	const completion: Completion = await res.json();
	if (!Array.isArray(completion?.choices)) {
		const message = `imgnAI's reply to a paid call has no choices: ${JSON.stringify(completion).slice(0, 200)}`;
		return new Response(JSON.stringify({ error: { message, type: "invalid_request_error" } }), {
			status: 422,
			headers: { "content-type": "application/json" },
		});
	}
	const after: unknown = (completion.usage?.imgnai as { wallet_balance_after_decimal?: unknown } | undefined)?.wallet_balance_after_decimal;
	noteBalance(Number(after), "imgn", warnedLow);
	return new Response(completionToSse(completion), { status: res.status, headers: { "content-type": "text/event-stream" } });
}

/**
 * One provider behind either an API key or an x402 wallet. Wallet mode rides pi-ai's per-request
 * `fetch` seam: the provider wraps `openAICompletionsApi()`'s stream/streamSimple to inject the
 * provider's wallet fetch. The wallet's auth resolver returns a placeholder `Authorization:
 * "unused"` solely to pass pi-ai's `getClientApiKey` gate (it demands a non-empty authorization
 * header or an apiKey and throws `No API key for provider` otherwise); the wallet fetch strips it
 * before the wire, because `createAuthFetch` preserves outgoing headers — without the strip a
 * bogus Bearer would reach the vendor. The fetch is created once, not per request: the wrapper's
 * top-up counter is WALLET_TOPUP_MAX_PER_PROCESS, a per-process bound on auto-spend, and its
 * client session and low-balance warn live for the process too. A fresh wrapper per request
 * would reset the bound on every turn. No credential: the provider registers, and the first
 * request fails `No API key for provider`.
 */
function walletProvider(def: WalletProviderDef, env: Env): Provider<"openai-completions"> {
	const baseUrl = env[def.baseUrlEnv]?.trim() || def.defaultBaseUrl;
	const mode = providerMode(env, def);
	const walletKey = env[def.walletKeyEnv]?.trim();
	// Fail a malformed wallet key at boot, before anything opens: the client itself only errors later.
	if (mode === "wallet" && !/^0x[0-9a-fA-F]{64}$/.test(walletKey!)) {
		throw new Error(`${def.walletKeyEnv} must be a 0x-prefixed 64-hex EVM private key`);
	}
	const auth: ApiKeyAuth =
		mode === "wallet"
			? {
					name: `${def.label} x402 wallet`,
					async resolve() {
						// The placeholder only satisfies pi-ai's "the provider has a key" gate; the fetch
						// wrapper strips it before the wire, where wallet auth is the proof alone.
						return { auth: { headers: { Authorization: "unused" } }, source: def.walletKeyEnv };
					},
				}
			: {
					name: `${def.label} API key`,
					async resolve({ ctx, credential }) {
						const key = credential?.key ?? (await ctx.env(def.apiKeyEnv));
						if (!key) return undefined;
						return { auth: { headers: { Authorization: `Bearer ${key}` } }, source: def.apiKeyEnv };
					},
				};
	const inner = openAICompletionsApi();
	const fetcher = mode === "wallet" ? def.walletFetch(baseUrl, walletKey!, env) : undefined;
	const api = fetcher
		? {
				stream: ((model, context, options) => inner.stream(model, context, { ...options, fetch: fetcher })) as typeof inner.stream,
				streamSimple: ((model, context, options) =>
					inner.streamSimple(model, context, { ...options, fetch: fetcher })) as typeof inner.streamSimple,
			}
		: inner;
	return createProvider({ id: def.id, name: def.name, baseUrl, auth: { apiKey: auth }, models: pinnedModels(def, baseUrl), api });
}

/** The boot line for a wallet provider: which credential mode is live, and what spending is armed. */
async function describeWalletProvider(def: WalletProviderDef, env: Env): Promise<string> {
	const mode = providerMode(env, def);
	if (mode === "key") return `${def.tag}: API key mode`;
	if (mode === "none") return `${def.tag}: no credential set — set ${def.apiKeyEnv} or ${def.walletKeyEnv}`;
	const topUpUsd = topUpUsdFromEnv(env, def.topUpEnv, def.defaultTopUpUsd);
	const armed =
		topUpUsd > 0
			? `top-up $${topUpUsd.toFixed(2)} up to ${WALLET_TOPUP_MAX_PER_PROCESS}× per process`
			: `top-up disabled (${def.topUpEnv}=0)`;
	let address = "0x…";
	try {
		address = await def.addressOf(env[def.walletKeyEnv]!.trim());
	} catch {
		// The placeholder keeps the boot line honest without failing the boot over a display detail.
	}
	return `${def.tag}: wallet ${address} on Base; ${armed}`;
}

export const imgnProvider = (env: Env = process.env): Provider<"openai-completions"> => walletProvider(IMGNAI, env);
export const describeImgn = (env: Env = process.env): Promise<string> => describeWalletProvider(IMGNAI, env);
export const veniceProvider = (env: Env = process.env): Provider<"openai-completions"> => walletProvider(VENICE, env);
export const describeVenice = (env: Env = process.env): Promise<string> => describeWalletProvider(VENICE, env);

/**
 * Every provider this agent can use: pi-ai's built-ins, without OpenAI, with Anthropic replaced
 * by Z.ai's Anthropic adapter on the Coding Plan, plus the private pair's two key-or-wallet
 * providers — imgnAI the primary, Venice its fallback.
 */
export function createAppModels(env: Env = process.env): Models {
	const models = builtinModels();
	models.deleteProvider("openai");
	models.deleteProvider("anthropic");
	models.setProvider(zaiProvider(env));
	models.setProvider(imgnProvider(env));
	models.setProvider(veniceProvider(env));
	return models;
}
