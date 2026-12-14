import { createModels, createProvider, type ApiKeyAuth, type Models, type Provider } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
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

/**
 * Every provider this agent can use: pi-ai's built-ins, without OpenAI, and with
 * Anthropic replaced by Z.ai's Anthropic adapter on the Coding Plan.
 */
export function createAppModels(env: Record<string, string | undefined> = process.env): Models {
	const models = builtinModels();
	models.deleteProvider("openai");
	models.deleteProvider("anthropic");
	models.setProvider(zaiProvider(env));
	return models;
}
