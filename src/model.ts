import type { ModelSpec } from "./agent.js";

function parseModel(raw: string, variable: string): ModelSpec {
	const slash = raw.indexOf("/");
	if (slash <= 0 || slash === raw.length - 1) {
		console.error(`${variable} must look like "provider/model-id", got "${raw}"`);
		process.exit(1);
	}
	return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
}

/** The default model: the plan's flagship. Override with MODEL="provider/model-id". */
export const DEFAULT_MODEL = "zai/glm-5.4";
/** The model that writes OptChat's summary lines — deliberately the plan's cheapest. Override with COMPACTOR_MODEL. */
export const DEFAULT_COMPACTOR = "zai/glm-5.3-flash";

/** MODEL="provider/model-id" (everything after the first / is the model id); defaults to DEFAULT_MODEL. */
export function resolveModelSpec(): ModelSpec {
	return parseModel(process.env.MODEL?.trim() || DEFAULT_MODEL, "MODEL");
}

/** COMPACTOR_MODEL="provider/model-id" for OptChat's summaries; defaults to DEFAULT_COMPACTOR. */
export function resolveCompactorSpec(): ModelSpec {
	return parseModel(process.env.COMPACTOR_MODEL?.trim() || DEFAULT_COMPACTOR, "COMPACTOR_MODEL");
}
