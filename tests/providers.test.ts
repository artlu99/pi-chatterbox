import { test } from "node:test";
import assert from "node:assert/strict";
import { createModels } from "@earendil-works/pi-ai";
import {
	CODING_PLAN_MODELS,
	DEFAULT_VENICE_BASE_URL,
	DEFAULT_ZAI_BASE_URL,
	ZAI_BASE_URL_ENV,
	ZAI_API_KEY_ENV,
	VENICE_API_KEY_ENV,
	VENICE_BASE_URL_ENV,
	VENICE_MODELS,
	VENICE_TOPUP_ENV,
	WALLET_TOPUP_MAX_PER_PROCESS,
	VENICE_X402_KEY_ENV,
	DEFAULT_IMGN_BASE_URL,
	IMGN_API_KEY_ENV,
	IMGN_BASE_URL_ENV,
	IMGN_MODELS,
	IMGN_TOPUP_ENV,
	IMGN_X402_KEY_ENV,
	IMGNAI,
	VENICE,
	createAppModels,
	describeImgn,
	describeVenice,
	handleLedger402,
	imgnMode,
	imgnProvider,
	imgnTopUpUsd,
	veniceMode,
	veniceProvider,
	veniceTopUpUsd,
	zaiProvider,
} from "../src/providers.js";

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

// — Venice —

const WALLET_KEY = `0x${"11".repeat(32)}`;

const veniceRegistry = (env: Record<string, string | undefined>) => {
	const models = createModels();
	models.setProvider(veniceProvider(env));
	return models;
};

test("venice is registered with exactly the six pinned models on the OpenAI protocol", () => {
	const venice = createAppModels({}).getProvider("venice_ai")!;
	assert.ok(venice, "venice_ai is in the app registry");
	assert.equal(VENICE_MODELS.length, 6);
	assert.deepEqual(
		venice.getModels().map((m) => m.id).sort(),
		[...VENICE_MODELS].sort(),
	);
	for (const model of venice.getModels()) {
		assert.equal(model.api, "openai-completions");
		assert.equal(model.baseUrl, DEFAULT_VENICE_BASE_URL);
	}
	assert.equal(venice.getModels().find((m) => m.id === "deepseek-v4-flash")?.contextWindow, 1_000_000);
	const models = createAppModels({});
	assert.ok(models.getModel("venice_ai", "z-ai-glm-5-3-flash"), "MODEL=venice_ai/z-ai-glm-5-3-flash resolves");
	assert.ok(models.getModel("venice_ai", "olafangensan-glm-4.7-flash-heretic"), "the private conversation model resolves");
	assert.ok(models.getModel("venice_ai", "openai-gpt-oss-120b"), "the private compactor model resolves");
	assert.equal(models.getModel("venice_ai", "venice-uncensored-9"), undefined, "unpinned ids are not offered");
});

test("VENICE_BASE_URL overrides the endpoint, on the provider and on every model", () => {
	const custom = "http://127.0.0.1:8443/api/v1";
	const models = veniceRegistry({ [VENICE_BASE_URL_ENV]: `  ${custom}  ` });
	assert.equal(models.getProvider("venice_ai")!.baseUrl, custom);
	assert.ok(models.getModels("venice_ai").every((m) => m.baseUrl === custom));
});

test("venice auth: Bearer in key mode, empty headers in wallet mode, unconfigured when unset", async () => {
	assert.equal(await veniceRegistry({}).getAuth("venice_ai"), undefined, "no credential set");

	// Key mode reads the key from the real environment, exactly like zai.
	await withEnv(VENICE_API_KEY_ENV, "venice-secret", async () => {
		const auth = await veniceRegistry({}).getAuth("venice_ai");
		assert.ok(auth);
		assert.equal(auth.source, VENICE_API_KEY_ENV);
		assert.deepEqual(auth.auth.headers, { Authorization: "Bearer venice-secret" });
		assert.equal(auth.auth.apiKey, undefined);
	});

	const walletAuth = await veniceRegistry({ [VENICE_X402_KEY_ENV]: WALLET_KEY }).getAuth("venice_ai");
	assert.ok(walletAuth);
	assert.equal(walletAuth.source, VENICE_X402_KEY_ENV);
	// The placeholder satisfies pi-ai's auth gate; the fetch wrapper strips it before the wire,
	// where wallet auth is SIWX-only.
	assert.deepEqual(walletAuth.auth.headers, { Authorization: "unused" });
});

test("the API key wins when both venice credentials are set", async () => {
	assert.equal(veniceMode({ [VENICE_API_KEY_ENV]: "k", [VENICE_X402_KEY_ENV]: WALLET_KEY }), "key");
	await withEnv(VENICE_API_KEY_ENV, "venice-secret", async () => {
		const auth = await veniceRegistry({ [VENICE_API_KEY_ENV]: "k", [VENICE_X402_KEY_ENV]: WALLET_KEY }).getAuth("venice_ai");
		assert.deepEqual(auth?.auth.headers, { Authorization: "Bearer venice-secret" });
	});
});

test("a malformed wallet key fails provider construction, before anything opens", () => {
	assert.throws(() => veniceProvider({ [VENICE_X402_KEY_ENV]: "dummy" }), /64-hex EVM private key/);
	assert.throws(() => veniceProvider({ [VENICE_X402_KEY_ENV]: `0x${"zz".repeat(32)}` }), /64-hex EVM private key/);
});

test("the top-up amount: unset/empty/garbage is the $5 default, 0 disables, numbers pass through", () => {
	assert.equal(veniceTopUpUsd({}), 5);
	assert.equal(veniceTopUpUsd({ [VENICE_TOPUP_ENV]: "" }), 5);
	assert.equal(veniceTopUpUsd({ [VENICE_TOPUP_ENV]: "garbage" }), 5);
	assert.equal(veniceTopUpUsd({ [VENICE_TOPUP_ENV]: "0" }), 0);
	assert.equal(veniceTopUpUsd({ [VENICE_TOPUP_ENV]: "12.5" }), 12.5);
	assert.equal(veniceTopUpUsd({ [VENICE_TOPUP_ENV]: " -3 " }), 5, "negative falls back to the default");
});

/** Handle the 402 dance against a scripted ledger: money logic, so every branch is pinned. */
function scriptedLedger(script: { topUp?: () => Promise<void>; confirm?: boolean; retryStatus: number }, calls: string[] = []) {
	return {
		address: "0xabc",
		topUp: async () => {
			calls.push("topUp");
			await script.topUp?.();
		},
		confirmFunded: async () => {
			calls.push("confirm");
			return script.confirm ?? true;
		},
		fetchAgain: async () => {
			calls.push("retry");
			return new Response(null, { status: script.retryStatus });
		},
	};
}

test("handleLedger402: top up, confirm funded, retry once", async () => {
	const calls: string[] = [];
	const retried = await handleLedger402(scriptedLedger({ retryStatus: 200 }, calls), 5, { count: 0 });
	assert.equal(retried.status, 200);
	assert.deepEqual(calls, ["topUp", "confirm", "retry"]);
});

test("handleLedger402: disabled top-up fails with the fund-it sentence and never spends", async () => {
	const calls: string[] = [];
	await assert.rejects(
		handleLedger402(scriptedLedger({ retryStatus: 200 }, calls), 0, { count: 0 }, VENICE),
		/is empty — fund it with USDC on Base, or set VENICE_X402_TOPUP_USD/,
	);
	assert.deepEqual(calls, [], "no spend attempts when disabled");
});

test("handleLedger402: the per-process cap stops the spend loop", async () => {
	const calls: string[] = [];
	await assert.rejects(
		handleLedger402(scriptedLedger({ retryStatus: 200 }, calls), 5, { count: WALLET_TOPUP_MAX_PER_PROCESS }),
		/top-up limit for this process/,
	);
	assert.deepEqual(calls, []);
});

test("handleLedger402: a failed or unconfirmed top-up surfaces plainly, and a retry that still 402s gives up", async () => {
	await assert.rejects(handleLedger402(scriptedLedger({ topUp: async () => { throw new Error("chain down"); }, retryStatus: 200 }), 5, { count: 0 }), /chain down/);
	await assert.rejects(
		handleLedger402(scriptedLedger({ confirm: false, retryStatus: 200 }), 5, { count: 0 }),
		/has not landed yet — retry the message in a moment/,
	);
	const calls: string[] = [];
	await assert.rejects(
		handleLedger402(scriptedLedger({ retryStatus: 402 }, calls), 5, { count: 0 }),
		/still refuses paid requests after a top-up/,
	);
	assert.deepEqual(calls, ["topUp", "confirm", "retry"], "exactly one retry, no loop");
});

test("describeVenice names the mode and the armed spending", async () => {
	assert.match(await describeVenice({}), /no credential set — set VENICE_API_KEY or VENICE_X402_PRIVATE_KEY/);
	assert.equal(await describeVenice({ [VENICE_API_KEY_ENV]: "k" }), "venice: API key mode");
	const line = await describeVenice({ [VENICE_X402_KEY_ENV]: WALLET_KEY });
	assert.match(line, /venice: wallet 0x[0-9a-fA-F]{10}.* on Base; top-up \$5\.00 up to 3× per process/);
	assert.match(
		await describeVenice({ [VENICE_X402_KEY_ENV]: WALLET_KEY, [VENICE_TOPUP_ENV]: "0" }),
		/top-up disabled \(VENICE_X402_TOPUP_USD=0\)/,
	);
});

// — imgnAI Katana —

const imgnRegistry = (env: Record<string, string | undefined>) => {
	const models = createModels();
	models.setProvider(imgnProvider(env));
	return models;
};

test("imgn_ai is registered beside venice_ai, with exactly its own pinned models on the OpenAI protocol", () => {
	const imgn = createAppModels({}).getProvider("imgn_ai")!;
	assert.ok(imgn, "imgn_ai is in the app registry");
	assert.equal(IMGN_MODELS.length, 5);
	const ids = createAppModels({}).getProviders().map((p) => p.id);
	assert.ok(ids.indexOf("imgn_ai") < ids.indexOf("venice_ai"), "imgn_ai is the private path's primary: registered before venice_ai");
	assert.deepEqual(
		imgn.getModels().map((m) => m.id).sort(),
		[...IMGN_MODELS].sort(),
	);
	for (const model of imgn.getModels()) {
		assert.equal(model.api, "openai-completions");
		assert.equal(model.baseUrl, DEFAULT_IMGN_BASE_URL);
		assert.equal(model.provider, "imgn_ai");
	}
	assert.equal(imgn.getModels().find((m) => m.id === "glm-uncensored-latest-private")?.contextWindow, 1_048_576);
	assert.equal(createAppModels({}).getModel("imgn_ai", "openai-gpt-oss-120b"), undefined, "Venice's ids are not Katana's");
	assert.equal(createAppModels({}).getModel("venice_ai", "glm-flash-latest-private"), undefined, "nor the other way round");
});

test("IMGN_BASE_URL overrides the endpoint, on the provider and on every model", () => {
	const custom = "http://127.0.0.1:8443/v1";
	const models = imgnRegistry({ [IMGN_BASE_URL_ENV]: `  ${custom}  ` });
	assert.equal(models.getProvider("imgn_ai")!.baseUrl, custom);
	assert.ok(models.getModels("imgn_ai").every((m) => m.baseUrl === custom));
});

test("imgn_ai auth: the combined key:secret rides the Bearer, wallet mode is venice's placeholder, unconfigured when unset", async () => {
	assert.equal(await imgnRegistry({}).getAuth("imgn_ai"), undefined, "no credential set");

	await withEnv(IMGN_API_KEY_ENV, "key:secret", async () => {
		const auth = await imgnRegistry({}).getAuth("imgn_ai");
		assert.ok(auth);
		assert.equal(auth.source, IMGN_API_KEY_ENV);
		assert.deepEqual(auth.auth.headers, { Authorization: "Bearer key:secret" }, "the documented combined token, unsplit");
		assert.equal(auth.auth.apiKey, undefined);
	});

	const walletAuth = await imgnRegistry({ [IMGN_X402_KEY_ENV]: WALLET_KEY }).getAuth("imgn_ai");
	assert.ok(walletAuth);
	assert.equal(walletAuth.source, IMGN_X402_KEY_ENV);
	assert.deepEqual(walletAuth.auth.headers, { Authorization: "unused" });
	assert.equal(imgnMode({ [IMGN_API_KEY_ENV]: "k", [IMGN_X402_KEY_ENV]: WALLET_KEY }), "key", "the API key wins here too");
});

test("a malformed imgnAI wallet key fails provider construction, naming its own variable", () => {
	assert.throws(() => imgnProvider({ [IMGN_X402_KEY_ENV]: "dummy" }), /IMGN_X402_PRIVATE_KEY must be a 0x-prefixed 64-hex EVM private key/);
	assert.throws(() => imgnProvider({ [IMGN_X402_KEY_ENV]: `0x${"zz".repeat(32)}` }), /IMGN_X402_PRIVATE_KEY must be/);
});

test("imgnAI's top-up knob parses like venice's, with its own $1 default", () => {
	assert.equal(imgnTopUpUsd({}), 1);
	assert.equal(imgnTopUpUsd({ [VENICE_TOPUP_ENV]: "0" }), 1, "venice's knob does not reach imgnAI");
	assert.equal(imgnTopUpUsd({ [IMGN_TOPUP_ENV]: "0" }), 0);
	assert.equal(imgnTopUpUsd({ [IMGN_TOPUP_ENV]: "5" }), 5);
	assert.equal(imgnTopUpUsd({ [IMGN_TOPUP_ENV]: "garbage" }), 1);
});

test("describeImgn names the mode and the armed spending", async () => {
	assert.match(await describeImgn({}), /no credential set — set IMGN_API_KEY or IMGN_X402_PRIVATE_KEY/);
	assert.equal(await describeImgn({ [IMGN_API_KEY_ENV]: "k" }), "imgn: API key mode");
	assert.match(await describeImgn({ [IMGN_X402_KEY_ENV]: WALLET_KEY }), /^imgn: wallet 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A on Base; top-up \$1\.00 up to 3× per process$/);
	assert.match(await describeImgn({ [IMGN_X402_KEY_ENV]: WALLET_KEY, [IMGN_TOPUP_ENV]: "0" }), /top-up disabled \(IMGN_X402_TOPUP_USD=0\)/);
});

test("handleLedger402 names the provider it ran for", async () => {
	await assert.rejects(
		handleLedger402(scriptedLedger({ retryStatus: 200 }, []), 0, { count: 0 }, IMGNAI),
		/the imgnAI ledger for 0xabc is empty — fund it with USDC on Base, or set IMGN_X402_TOPUP_USD/,
	);
});

/** Set one env var for the body of a test, then put the old value back. */
async function withEnv(key: string, value: string | undefined, run: () => Promise<void>): Promise<void> {
	const saved = process.env[key];
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
	try {
		await run();
	} finally {
		if (saved === undefined) delete process.env[key];
		else process.env[key] = saved;
	}
}
