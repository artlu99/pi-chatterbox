import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRIVATE_SENTINEL, privateMode, resolveCompactorSpec, resolveModelSpec } from "../src/model.js";

/** Point the sentinel seam at a fresh temp file for the body of a test, then put everything back. */
async function withSentinel(present: boolean, run: () => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pi-chatterbox-sentinel-"));
	const saved = process.env.PRIVATE_SENTINEL;
	process.env.PRIVATE_SENTINEL = join(dir, PRIVATE_SENTINEL);
	if (present) writeFileSync(process.env.PRIVATE_SENTINEL, "");
	try {
		await run();
	} finally {
		if (saved === undefined) delete process.env.PRIVATE_SENTINEL;
		else process.env.PRIVATE_SENTINEL = saved;
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Set env vars for the body of a test, then put the old values back. */
async function withEnv(values: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
	const saved = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
	try {
		for (const [key, value] of Object.entries(values)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await run();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

test("standard path: MODEL and COMPACTOR_MODEL; an unset compactor falls back to the conversation model", async () => {
	await withSentinel(false, async () => {
		assert.equal(privateMode(), false);
		await withEnv({ MODEL: "zai/glm-5.4", COMPACTOR_MODEL: "zai/glm-5.3-flash" }, async () => {
			assert.deepEqual(resolveModelSpec(), { provider: "zai", modelId: "glm-5.4" });
			assert.deepEqual(resolveCompactorSpec(resolveModelSpec()), { provider: "zai", modelId: "glm-5.3-flash" });
		});
		await withEnv({ MODEL: "zai/glm-5.4", COMPACTOR_MODEL: undefined }, async () => {
			assert.deepEqual(resolveCompactorSpec(resolveModelSpec()), { provider: "zai", modelId: "glm-5.4" });
		});
	});
});

test("private path: the sentinel selects MODEL_PRIVATE/COMPACTOR_PRIVATE, even over a set MODEL", async () => {
	await withSentinel(true, async () => {
		assert.equal(privateMode(), true);
		await withEnv(
			{ MODEL: "zai/glm-5.4", MODEL_PRIVATE: "venice_ai/olafangensan-glm-4.7-flash-heretic", COMPACTOR_PRIVATE: "venice_ai/openai-gpt-oss-120b" },
			async () => {
				assert.deepEqual(resolveModelSpec(), { provider: "venice_ai", modelId: "olafangensan-glm-4.7-flash-heretic" });
				assert.deepEqual(resolveCompactorSpec(resolveModelSpec()), { provider: "venice_ai", modelId: "openai-gpt-oss-120b" });
			},
		);
		await withEnv({ MODEL_PRIVATE: "venice_ai/openai-gpt-oss-120b", COMPACTOR_PRIVATE: undefined }, async () => {
			assert.deepEqual(resolveCompactorSpec(resolveModelSpec()), { provider: "venice_ai", modelId: "openai-gpt-oss-120b" });
		});
	});
});

test("a missing variable for the active path fails the boot with an actionable message — never a silent cross-over", async () => {
	await withSentinel(true, async () => {
		await withEnv({ MODEL_PRIVATE: undefined }, async () => {
			assert.throws(() => resolveModelSpec(), /MODEL_PRIVATE is not set.*sentinel selects the private path/);
		});
	});
	await withSentinel(false, async () => {
		await withEnv({ MODEL: undefined, MODEL_PRIVATE: "venice_ai/openai-gpt-oss-120b" }, async () => {
			// A set MODEL_PRIVATE without the sentinel must NOT be picked up silently.
			assert.throws(() => resolveModelSpec(), /No MODEL set/);
		});
	});
});
