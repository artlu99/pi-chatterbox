import { test } from "node:test";
import assert from "node:assert/strict";
import OpenAI from "openai";
import { Wallet, verifyMessage, verifyTypedData } from "ethers";
import { baseAccept, completionToSse, decodePaymentRequired, imgnProof, type PaymentAccept, signTopUp, toNonStreaming } from "../src/imgn-wallet.js";

// `openai` is pi-ai's own dependency: the reader the de-streaming bridge has to satisfy.

/** The runbook's throwaway key: no funds anywhere, and never the one in `.env`. */
const wallet = new Wallet(`0x${"11".repeat(32)}`);

/** EIP-3009 as published, spelled out here rather than imported, so the test pins the client's copy of it. */
const EIP3009_TYPES = {
	TransferWithAuthorization: [
		{ name: "from", type: "address" },
		{ name: "to", type: "address" },
		{ name: "value", type: "uint256" },
		{ name: "validAfter", type: "uint256" },
		{ name: "validBefore", type: "uint256" },
		{ name: "nonce", type: "bytes32" },
	],
};

/** The Base entry of a challenge, as the live top-up returned it for $1. */
const quoted = (amount: string): PaymentAccept => ({
	scheme: "exact",
	network: "eip155:8453",
	asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
	payTo: "0xE2e0000000000000000000000000000000000002",
	amount,
	maxAmountRequired: amount,
	resource: "imgnai-api-request",
	mimeType: "application/json",
	maxTimeoutSeconds: 3600,
	extra: { assetTransferMethod: "eip3009", name: "USD Coin", version: "2" },
});

/**
 * A 402 as the live API shapes it: the requirements in the `PAYMENT-REQUIRED` header, and a body
 * whose entries carry one field more (`description`).
 */
const challenge = (version = 2): Response => {
	const requirements = {
		x402Version: version,
		resource: { url: "https://kat.example/v1/x402/top-up", description: "Top up", mimeType: "application/json" },
		accepts: [quoted("1000000")],
		maxTimeoutSeconds: 3600,
		resourceUrl: "https://kat.example/v1/x402/top-up",
	};
	return new Response(JSON.stringify({ ...requirements, error: "Payment required", accepts: [{ ...quoted("1000000"), description: "via Base USDC" }] }), {
		status: 402,
		headers: { "content-type": "application/json", "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(requirements)).toString("base64") },
	});
};

test("imgnProof: the documented envelope, a signature that recovers the wallet, and a new nonce every time", async () => {
	const decode = (header: string) =>
		JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { network: string; address: string; message: string; signature: string; issued_at: number };
	const proof = decode(await imgnProof(wallet));
	assert.equal(proof.network, "eip155:8453");
	assert.equal(proof.address, wallet.address);
	assert.ok(Math.abs(proof.issued_at * 1000 - Date.now()) < 5_000, "issued now");
	// The message must carry imgnAI, the wallet, the network, a fresh nonce and a recent Issued At.
	assert.match(proof.message, /^imgnAI X-Sign-In-With-X\n/);
	assert.ok(proof.message.includes(`Wallet: ${wallet.address}`));
	assert.ok(proof.message.includes("Network: eip155:8453"));
	assert.match(proof.message, /\nNonce: [0-9a-f]{32}\n/);
	assert.match(proof.message, /\nIssued At: \d+$/);
	assert.equal(verifyMessage(proof.message, proof.signature), wallet.address);
	assert.notEqual(decode(await imgnProof(wallet)).message, proof.message, "a fresh nonce per proof");
});

test("decodePaymentRequired: the requirements come from the header, and only version 2 is spoken", () => {
	const requirements = decodePaymentRequired(challenge());
	assert.equal(requirements.x402Version, 2);
	assert.deepEqual(requirements.accepts, [quoted("1000000")], "the header's entry, without the body's description");
	assert.throws(() => decodePaymentRequired(challenge(1)), /x402 version 1; this client signs version 2 only/);
	assert.throws(() => decodePaymentRequired(new Response("{}", { status: 402 })), /no PAYMENT-REQUIRED header/);
});

test("baseAccept: Base, among the other networks", () => {
	const base = quoted("1000000");
	const solana = { ...base, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" };
	assert.equal(baseAccept({ x402Version: 2, accepts: [solana, base] }), base);
	assert.throws(() => baseAccept({ x402Version: 2, accepts: [solana] }), /offers no Base USDC payment/);
});

test("signTopUp: an x402 v2 envelope around a valid EIP-3009 authorization for the quoted amount", async () => {
	const accept = { ...quoted("5000000"), someFutureField: { kept: true } };
	const header = await signTopUp(wallet, accept, 5, { validForSeconds: 120 });
	const envelope = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
	assert.equal(envelope.x402Version, 2);
	assert.deepEqual(envelope.accepted, accept, "copied verbatim, extra and unknown fields included");
	assert.deepEqual(Object.keys(envelope.payload).sort(), ["authorization", "signature"], "the published exact-EVM payload: it is told apart by its signature, and carries no `type`");
	const authorization = envelope.payload.authorization;
	assert.deepEqual([authorization.from, authorization.to, authorization.value], [wallet.address, accept.payTo, "5000000"]);
	// Decimal strings, as the canonical client sends them; the window opens at 0, so a facilitator
	// whose clock runs behind ours cannot read it as starting in the future.
	assert.deepEqual([typeof authorization.value, typeof authorization.validAfter, typeof authorization.validBefore], ["string", "string", "string"]);
	assert.equal(authorization.validAfter, "0");
	assert.ok(Math.abs(Number(authorization.validBefore) * 1000 - Date.now() - 120_000) < 5_000, "valid for the 120 seconds asked");
	assert.match(authorization.nonce, /^0x[0-9a-f]{64}$/);
	const domain = { name: accept.extra.name, version: accept.extra.version, chainId: 8453, verifyingContract: accept.asset };
	assert.equal(verifyTypedData(domain, EIP3009_TYPES, authorization, envelope.payload.signature), wallet.address);
});

test("signTopUp: a challenge quoting another amount than the top-up asked for is not signed", async () => {
	await assert.rejects(signTopUp(wallet, quoted("1000000"), 5), /quoted 1\.000000 USDC for a \$5\.00 top-up — not signing/);
	await assert.rejects(signTopUp(wallet, quoted("5000001"), 5), /quoted 5\.000001 USDC/);
});

test("toNonStreaming: a streamed chat body becomes the non-streaming one; anything else is left alone", () => {
	const original = JSON.stringify({ model: "m", messages: [], stream: true, stream_options: { include_usage: true }, max_tokens: 8192 });
	const rewritten = toNonStreaming({ method: "POST", body: original })!;
	assert.deepEqual(JSON.parse(rewritten.body as string), { model: "m", messages: [], max_tokens: 8192, stream: false });
	assert.equal(rewritten.method, "POST");

	for (const untouched of [{ body: JSON.stringify({ stream: false }) }, { body: "not json" }, {}]) {
		assert.equal(toNonStreaming(untouched), untouched, "the same object goes back");
	}
	assert.equal(toNonStreaming(undefined), undefined);
});

/** The `data:` payloads of an SSE body, in order; `[DONE]` stays a string. */
function events(sse: string): any[] {
	return sse
		.split("\n\n")
		.filter(Boolean)
		.map((event) => event.slice("data: ".length))
		.map((data) => (data === "[DONE]" ? data : JSON.parse(data)));
}

test("completionToSse: thinking, then text, then the stop, then [DONE]", () => {
	const sse = completionToSse({
		id: "c1",
		created: 7,
		model: "m",
		choices: [{ message: { role: "assistant", content: "hi", reasoning_content: "thinking" }, finish_reason: "stop" }],
	});
	const [thinking, text, stop, done] = events(sse);
	assert.deepEqual(thinking.choices[0].delta, { reasoning_content: "thinking" });
	assert.deepEqual(text.choices[0].delta, { content: "hi" });
	assert.deepEqual(stop.choices[0], { index: 0, delta: {}, finish_reason: "stop" });
	assert.equal(done, "[DONE]");
	for (const event of [thinking, text, stop]) {
		assert.deepEqual([event.id, event.object, event.created, event.model], ["c1", "chat.completion.chunk", 7, "m"]);
	}
});

test("completionToSse: tool calls and usage ride along", () => {
	const call = { id: "call_1", type: "function" as const, function: { name: "bash", arguments: '{"command":"ls"}' } };
	const usage = { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 };
	const [tool, stop, billed, done] = events(completionToSse({ id: "c1", model: "m", choices: [{ message: { content: null, tool_calls: [call] }, finish_reason: "tool_calls" }], usage }));
	assert.deepEqual(tool.choices[0].delta.tool_calls, [{ index: 0, ...call }]);
	assert.equal(stop.choices[0].finish_reason, "tool_calls");
	assert.deepEqual(billed.usage, usage);
	assert.deepEqual(billed.choices, []);
	assert.equal(done, "[DONE]");
});

test("the OpenAI SDK reads a bridged reply as the stream it asked for", async () => {
	const sse = completionToSse({
		id: "c1",
		created: 7,
		model: "m",
		choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
		usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
	});
	const client = new OpenAI({ apiKey: "unused", fetch: async () => new Response(sse, { headers: { "content-type": "text/event-stream" } }) });
	const chunks: OpenAI.ChatCompletionChunk[] = [];
	for await (const chunk of await client.chat.completions.create({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true })) chunks.push(chunk);
	assert.deepEqual(
		chunks.filter((chunk) => chunk.choices.length > 0).map((chunk) => [chunk.choices[0]?.delta?.content ?? null, chunk.choices[0]?.finish_reason]),
		[["hi", null], [null, "stop"]],
	);
	assert.equal(chunks.at(-1)?.usage?.total_tokens, 8);
});
