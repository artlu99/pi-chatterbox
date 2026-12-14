import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelSpec } from "./agent.js";

function parseModel(raw: string, variable: string): ModelSpec {
	const slash = raw.indexOf("/");
	if (slash <= 0 || slash === raw.length - 1) {
		console.error(`${variable} must look like "provider/model-id", got "${raw}"`);
		process.exit(1);
	}
	return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
}

/** Providers with an environment API key, for startup diagnostics; the Coding Plan first. Mirrors `createAppModels()`. */
const KNOWN_PROVIDER_KEYS: Array<[provider: string, envKeys: string[]]> = [
	["zai", ["ZAI_API_KEY", "ZAI_CODING_CN_API_KEY"]],
	["openrouter", ["OPENROUTER_API_KEY"]],
	["google", ["GEMINI_API_KEY", "GOOGLE_CLOUD_API_KEY"]],
	["groq", ["GROQ_API_KEY"]],
	["xai", ["XAI_API_KEY"]],
	["deepseek", ["DEEPSEEK_API_KEY"]],
	["mistral", ["MISTRAL_API_KEY"]],
	["together", ["TOGETHER_API_KEY"]],
	["nvidia", ["NVIDIA_API_KEY"]],
];

/** MODEL="provider/model-id" (everything after the first / is the model id). */
export function resolveModelSpec(): ModelSpec {
	const raw = process.env.MODEL;
	if (raw) return parseModel(raw, "MODEL");
	const available = KNOWN_PROVIDER_KEYS.filter(([, keys]) => keys.some((k) => process.env[k]));
	console.error(
		[
			"No MODEL set.",
			"Add them to .env, for example (GLM Coding Plan):",
			"  ZAI_API_KEY=your-zai-key",
			"  MODEL=zai/glm-5.4",
			"Provider env keys found in this environment:",
			...(available.length
				? available.map(([provider, keys]) => `  ${provider}: ${keys.filter((k) => process.env[k]).join(", ")}`)
				: ["  (none)"]),
			"All provider env keys this build knows about:",
			...KNOWN_PROVIDER_KEYS.map(([p, keys]) => `  ${p}: ${keys.join(", ")}`),
		].join("\n"),
	);
	process.exit(1);
}

/** COMPACTOR_MODEL="provider/model-id" for OptChat's summaries; defaults to the main model. */
export function resolveCompactorSpec(main: ModelSpec): ModelSpec {
	const raw = process.env.COMPACTOR_MODEL;
	return raw ? parseModel(raw, "COMPACTOR_MODEL") : main;
}

const THINKING_LEVELS: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** COMPACTOR_REASONING for the summary model; "medium" by default, as in Pi. */
export function resolveCompactorReasoning(): ThinkingLevel {
	const raw = process.env.COMPACTOR_REASONING ?? "medium";
	if (!(THINKING_LEVELS as readonly string[]).includes(raw)) {
		console.error(`COMPACTOR_REASONING must be one of ${THINKING_LEVELS.join(", ")}, got "${raw}"`);
		process.exit(1);
	}
	return raw as ThinkingLevel;
}
