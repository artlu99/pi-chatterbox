import { test } from "node:test";
import assert from "node:assert/strict";
import { createModels } from "@earendil-works/pi-ai";
import { CODING_PLAN_MODELS, DEFAULT_ZAI_BASE_URL, ZAI_BASE_URL_ENV, ZAI_API_KEY_ENV, createAppModels, zaiProvider } from "./providers.js";

const OPENAI_CODING_ENDPOINT = "https://api.z.ai/api/coding/paas/v4";

const registry = (env: Record<string, string> = {}) => {
	const models = createModels();
	models.setProvider(zaiProvider(env));
	return models;
};

test("the app's registry drops OpenAI and Anthropic, and keeps the other built-ins", () => {
	const ids = createAppModels({}).getProviders().map((p) => p.id);
	assert.ok(!ids.includes("openai"), "OpenAI is gone");
	assert.ok(!ids.includes("anthropic"), "the Anthropic provider is gone");
	for (const id of ["openrouter", "google", "groq", "zai"]) assert.ok(ids.includes(id), `${id} is still there`);
});

test("zai is Z.ai's Coding Plan over the Anthropic protocol, not the OpenAI one", () => {
	const zai = createAppModels({}).getProvider("zai")!;
	assert.equal(zai.baseUrl, DEFAULT_ZAI_BASE_URL);
	assert.match(zai.baseUrl, /\/api\/anthropic$/);
	assert.match(zai.name, /Anthropic/);
});

test("zai offers exactly the models the Coding Plan serves, each on the Anthropic endpoint", () => {
	const models = registry({}).getModels("zai");
	assert.deepEqual(
		models.map((m) => m.id).sort(),
		[...CODING_PLAN_MODELS].sort(),
	);
	for (const model of models) {
		assert.equal(model.api, "anthropic-messages");
		assert.equal(model.provider, "zai");
		// The catalog bakes the OpenAI coding endpoint into every model; it must be rewritten.
		assert.equal(model.baseUrl, DEFAULT_ZAI_BASE_URL);
		assert.notEqual(model.baseUrl, OPENAI_CODING_ENDPOINT);
	}
	assert.equal(models.find((m) => m.id === "glm-5.4")?.contextWindow, 1_000_000);
});

test("a model outside the plan, like glm-4.7, is not offered", () => {
	assert.equal(registry({}).getModel("zai", "glm-4.7"), undefined);
	assert.ok(registry({}).getModel("zai", "glm-5.4"));
});

test("ZAI_ANTHROPIC_BASE_URL overrides the endpoint, on the provider and on every model", () => {
	const custom = "https://example.invalid/api/anthropic";
	const models = registry({ [ZAI_BASE_URL_ENV]: `  ${custom}  ` });
	assert.equal(models.getProvider("zai")!.baseUrl, custom);
	assert.ok(models.getModels("zai").every((m) => m.baseUrl === custom));
});

/** Auth is resolved from the real environment, so tests set it, and put it back. */
async function withEnvKey(key: string | undefined, run: () => Promise<void>): Promise<void> {
	const saved = process.env[ZAI_API_KEY_ENV];
	if (key === undefined) delete process.env[ZAI_API_KEY_ENV];
	else process.env[ZAI_API_KEY_ENV] = key;
	try {
		await run();
	} finally {
		if (saved === undefined) delete process.env[ZAI_API_KEY_ENV];
		else process.env[ZAI_API_KEY_ENV] = saved;
	}
}

test("without a key the provider is unconfigured", async () => {
	await withEnvKey(undefined, async () => {
		assert.equal(await registry({}).getAuth("zai"), undefined);
	});
});

test("the key is sent as a Bearer token, the way Z.ai documents it, never as x-api-key", async () => {
	await withEnvKey("secret-zai-key", async () => {
		const auth = await registry({}).getAuth("zai");
		assert.ok(auth);
		assert.equal(auth.source, ZAI_API_KEY_ENV);
		assert.deepEqual(auth.auth.headers, { Authorization: "Bearer secret-zai-key" });
		assert.equal(auth.auth.apiKey, undefined);
	});
});

test("the default model and compactor of .env.example resolve in this registry", () => {
	const models = createAppModels({});
	assert.ok(models.getModel("zai", "glm-5.4"), "MODEL=zai/glm-5.4");
	assert.ok(models.getModel("zai", "glm-5.3-flash"), "COMPACTOR_MODEL=zai/glm-5.3-flash");
});
