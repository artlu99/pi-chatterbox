import { createModels, createProvider, type ApiKeyAuth, type Model, type Models, type Provider } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { ZAI_MODELS } from "@earendil-works/pi-ai/providers/zai.models";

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

// — Venice.ai: the parallel provider. API facts verified 2026-12-16 (docs.venice.ai); models
// are added and retired often, so the catalog is a hand-pinned list, refreshed against
// /api/v1/models and docs.venice.ai/pricing when it drifts. The boot stays offline:
// resolveModels checks MODEL against this list and a retired pin fails fast with the list.
export const DEFAULT_VENICE_BASE_URL = "https://api.venice.ai/api/v1";
export const VENICE_BASE_URL_ENV = "VENICE_BASE_URL";
export const VENICE_API_KEY_ENV = "VENICE_API_KEY";
export const VENICE_X402_KEY_ENV = "VENICE_X402_PRIVATE_KEY";
export const VENICE_TOPUP_ENV = "VENICE_X402_TOPUP_USD";

/** Assisted top-up when the prepaid ledger runs dry, in USD; 0 disables. */
export const VENICE_TOPUP_DEFAULT_USD = 5;
/** Bound on auto-spend per process, so a failure loop cannot drain the wallet. */
export const VENICE_TOPUP_MAX_PER_PROCESS = 3;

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

/** Venice does not document per-model output caps; 8192 covers chat replies and summary lines. */
const VENICE_MAX_TOKENS = 8192;

export type VeniceMode = "key" | "wallet" | "none";

/** The API key wins when both credentials are set (decided 2026-12-16). */
export function veniceMode(env: Record<string, string | undefined> = process.env): VeniceMode {
	if (env[VENICE_API_KEY_ENV]?.trim()) return "key";
	if (env[VENICE_X402_KEY_ENV]?.trim()) return "wallet";
	return "none";
}

/** Assisted top-up amount: unset/empty is the $5 default, 0 disables, garbage falls back to the default. */
export function veniceTopUpUsd(env: Record<string, string | undefined> = process.env): number {
	const raw = env[VENICE_TOPUP_ENV]?.trim();
	if (!raw) return VENICE_TOPUP_DEFAULT_USD;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : VENICE_TOPUP_DEFAULT_USD;
}

function veniceModels(baseUrl: string): Model<"openai-completions">[] {
	return VENICE_CATALOG.map((pin) => ({
		id: pin.id,
		name: pin.name,
		api: "openai-completions" as const,
		provider: "venice_ai" as const,
		baseUrl,
		// We do not manage reasoning: nothing is sent, so reasoning models apply Venice's server
		// default, and their `reasoning_content` deltas still map to thinking blocks inbound.
		reasoning: false,
		input: ["text"],
		cost: { ...pin.cost, cacheWrite: 0 },
		contextWindow: pin.contextWindow,
		maxTokens: VENICE_MAX_TOKENS,
		// Venice documents `max_tokens`, not OpenAI's newer max_completion_tokens.
		compat: { maxTokensField: "max_tokens" as const },
	}));
}

/**
 * The wallet-side ledger contract, narrow so tests can fake it. x402 facts (checked against
 * venice-x402-client 0.2.0): a 402 on a paid route is a money problem (a 401 would be a bad
 * signature); `topUp()` runs the whole challenge→sign→retry dance itself and needs no auth;
 * credit lands on settlement, which can lag a few seconds — hence confirm-before-retry.
 */
export interface VeniceLedger {
	address: string;
	topUp(usd: number): Promise<void>;
	confirmFunded(deadlineMs?: number): Promise<boolean>;
	fetchAgain(): Promise<Response>;
}

/** Runs after a 402 from a paid route: top up (bounded per process), confirm funded, retry once. */
export async function handleLedger402(ledger: VeniceLedger, topUpUsd: number, topUps: { count: number }): Promise<Response> {
	if (topUpUsd <= 0) {
		throw new Error(`the Venice ledger for ${ledger.address} is empty — fund it with USDC on Base, or set ${VENICE_TOPUP_ENV} (0 disables)`);
	}
	if (topUps.count >= VENICE_TOPUP_MAX_PER_PROCESS) {
		throw new Error(
			`the Venice ledger ran out and the top-up limit for this process (${VENICE_TOPUP_MAX_PER_PROCESS} × $${topUpUsd.toFixed(2)}) is used up — top up manually or restart`,
		);
	}
	topUps.count++;
	console.log(`[venice] ledger empty; topping up $${topUpUsd.toFixed(2)} via x402 (attempt ${topUps.count}/${VENICE_TOPUP_MAX_PER_PROCESS})`);
	await ledger.topUp(topUpUsd);
	if (!(await ledger.confirmFunded())) {
		throw new Error(`the Venice top-up for ${ledger.address} has not landed yet — retry the message in a moment`);
	}
	const retried = await ledger.fetchAgain();
	if (retried.status === 402) {
		throw new Error(`the Venice ledger for ${ledger.address} still refuses paid requests after a top-up — check the wallet on Base`);
	}
	return retried;
}

/** Balance bookkeeping from `X-Balance-Remaining`, best-effort (Venice only "may include" it). */
function noteBalance(res: Response, warnedLow: { value: boolean }): void {
	const remaining = Number.parseFloat(res.headers.get("x-balance-remaining") ?? "");
	if (!Number.isFinite(remaining)) return;
	console.debug(`[venice] balance remaining $${remaining.toFixed(2)}`);
	if (remaining < 1 && !warnedLow.value) {
		warnedLow.value = true;
		console.warn(`[venice] ledger low: $${remaining.toFixed(2)} remaining`);
	}
}

/** The SDK's placeholder Bearer (from the auth gate) must never reach Venice — wallet auth is SIWX-only. */
function withoutAuthorization(init: RequestInit | undefined): RequestInit | undefined {
	if (!init?.headers) return init;
	const headers = new Headers(init.headers);
	headers.delete("authorization");
	return { ...init, headers };
}

/**
 * Wallet mode rides pi-ai's per-request `fetch` seam (the openai-completions handler passes it
 * into the OpenAI SDK): `VeniceClient.fetch` signs a fresh SIWX header on every call, and this
 * wrapper turns a 402 into the bounded top-up dance. The client library (ethers + x402) loads
 * on the first request, so key-mode boots never pay for it.
 */
function walletFetch(baseUrl: string, key: string, env: Record<string, string | undefined>): typeof fetch {
	type VeniceClient = import("venice-x402-client").VeniceClient;
	const topUpUsd = veniceTopUpUsd(env);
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
		if (first.status !== 402) {
			noteBalance(first, warnedLow);
			return first;
		}
		try {
			return await handleLedger402(
				{
					address: client.address,
					topUp: (usd) => client.topUp(usd),
					confirmFunded: async (deadlineMs = 10_000) => {
						const deadline = Date.now() + deadlineMs;
						for (;;) {
							if ((await client.getBalance()).canConsume) return true;
							if (Date.now() >= deadline) return false;
							await new Promise((resolve) => setTimeout(resolve, 500));
						}
					},
					fetchAgain: async () => {
						const retried = await client.fetch(input, outgoing);
						noteBalance(retried, warnedLow);
						return retried;
					},
				},
				topUpUsd,
				topUps,
			);
		} catch (err) {
			// A throw here would surface through the OpenAI SDK as "Connection error." and bury the
			// sentence; a 402 response body reaches the reply verbatim, like a provider's 401 does.
			return new Response(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }), {
				status: 402,
				headers: { "content-type": "application/json" },
			});
		}
	};
}

/** Venice.ai — OpenAI-compatible chat over either an API key or an x402 wallet (prepaid USDC ledger on Base). */
export function veniceProvider(env: Record<string, string | undefined> = process.env): Provider<"openai-completions"> {
	const baseUrl = env[VENICE_BASE_URL_ENV]?.trim() || DEFAULT_VENICE_BASE_URL;
	const mode = veniceMode(env);
	const walletKey = env[VENICE_X402_KEY_ENV]?.trim();
	// Fail a malformed wallet key at boot, before anything opens: the client itself only errors later.
	if (mode === "wallet" && !/^0x[0-9a-fA-F]{64}$/.test(walletKey!)) {
		throw new Error(`${VENICE_X402_KEY_ENV} must be a 0x-prefixed 64-hex EVM private key`);
	}
	const auth: ApiKeyAuth =
		mode === "wallet"
			? {
					name: "Venice x402 wallet",
					async resolve() {
						// The placeholder only satisfies pi-ai's "the provider has a key" gate; the fetch
						// wrapper strips it before the wire, where wallet auth is SIWX-only.
						return { auth: { headers: { Authorization: "unused" } }, source: VENICE_X402_KEY_ENV };
					},
				}
			: {
					name: "Venice API key",
					async resolve({ ctx, credential }) {
						const key = credential?.key ?? (await ctx.env(VENICE_API_KEY_ENV));
						if (!key) return undefined;
						return { auth: { headers: { Authorization: `Bearer ${key}` } }, source: VENICE_API_KEY_ENV };
					},
				};
	const inner = openAICompletionsApi();
	// Created once, not per request: the wrapper's top-up counter is VENICE_TOPUP_MAX_PER_PROCESS
	// (a per-process bound on auto-spend), and its client session and low-balance warn live for
	// the process too. A fresh wrapper per request would reset the bound on every turn.
	const fetcher = mode === "wallet" ? walletFetch(baseUrl, walletKey!, env) : undefined;
	const api =
		mode === "wallet"
			? {
					stream: ((model, context, options) => inner.stream(model, context, { ...options, fetch: fetcher })) as typeof inner.stream,
					streamSimple: ((model, context, options) =>
						inner.streamSimple(model, context, { ...options, fetch: fetcher })) as typeof inner.streamSimple,
				}
			: inner;
	return createProvider({ id: "venice_ai", name: "Venice.ai", baseUrl, auth: { apiKey: auth }, models: veniceModels(baseUrl), api });
}

/** The boot line for a venice model: which credential mode is live, and what spending is armed. */
export async function describeVenice(env: Record<string, string | undefined> = process.env): Promise<string> {
	const mode = veniceMode(env);
	if (mode === "key") return "venice: API key mode";
	if (mode === "none") return `venice: no credential set — set ${VENICE_API_KEY_ENV} or ${VENICE_X402_KEY_ENV}`;
	const topUpUsd = veniceTopUpUsd(env);
	const armed =
		topUpUsd > 0
			? `top-up $${topUpUsd.toFixed(2)} up to ${VENICE_TOPUP_MAX_PER_PROCESS}× per process`
			: `top-up disabled (${VENICE_TOPUP_ENV}=0)`;
	let address = "0x…";
	try {
		const { VeniceSigner } = await import("venice-x402-client");
		address = new VeniceSigner(env[VENICE_X402_KEY_ENV]!.trim()).address;
	} catch {
		// The placeholder keeps the boot line honest without failing the boot over a display detail.
	}
	return `venice: wallet ${address} on Base; ${armed}`;
}

/**
 * Every provider this agent can use: pi-ai's built-ins, without OpenAI, and with
 * Anthropic replaced by Z.ai's Anthropic adapter on the Coding Plan.
 */
export function createAppModels(env: Record<string, string | undefined> = process.env): Models {
	const models = builtinModels();
	models.deleteProvider("openai");
	models.deleteProvider("anthropic");
	models.setProvider(zaiProvider(env));
	models.setProvider(veniceProvider(env));
	return models;
}
