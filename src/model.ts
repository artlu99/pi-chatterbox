import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ModelSpec } from "./agent.js";

function parseModel(raw: string, variable: string): ModelSpec {
	const slash = raw.indexOf("/");
	if (slash <= 0 || slash === raw.length - 1) {
		console.error(`${variable} must look like "provider/model-id", got "${raw}"`);
		process.exit(1);
	}
	return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
}

/**
 * The privacy switch is a sentinel file next to `.env`, not a config value: its mere
 * existence picks the model pair, so the private choice never lands in a committed file.
 * `PRIVATE_SENTINEL` overrides the path (the e2e suite's seam, like DISCORD_API_BASE).
 */
export const PRIVATE_SENTINEL = ".private";

/** True when the sentinel exists: the private pair (MODEL_PRIVATE/COMPACTOR_PRIVATE) is live. */
export function privateMode(): boolean {
	const file = process.env.PRIVATE_SENTINEL?.trim() || join(process.cwd(), PRIVATE_SENTINEL);
	return existsSync(file);
}

/** MODEL="provider/model-id" from the active path's variable; missing = actionable boot failure. */
export function resolveModelSpec(): ModelSpec {
	const priv = privateMode();
	const name = priv ? "MODEL_PRIVATE" : "MODEL";
	const raw = process.env[name]?.trim();
	if (raw) return parseModel(raw, name);
	throw new Error(
		priv
			? `MODEL_PRIVATE is not set, but the ${PRIVATE_SENTINEL} sentinel selects the private path — set MODEL_PRIVATE=venice_ai/<model> in .env (or remove the sentinel for the standard pair)`
			: `No MODEL set — set MODEL=zai/glm-5.4 and MODEL_PRIVATE=venice_ai/<model> in .env (touch the ${PRIVATE_SENTINEL} sentinel to run the private pair)`,
	);
}

/** The active path's summary model; unset falls back to that path's conversation model. */
export function resolveCompactorSpec(main: ModelSpec): ModelSpec {
	const name = privateMode() ? "COMPACTOR_PRIVATE" : "COMPACTOR_MODEL";
	const raw = process.env[name]?.trim();
	return raw ? parseModel(raw, name) : main;
}
