/**
 * imgnAI Katana scenarios over the fake in fakes.ts: the real bot, with MODEL pointed at the
 * pinned imgn_ai catalog and `IMGN_BASE_URL` at the fake. The compactor stays on the zai default
 * (its endpoint is never contacted in these scenarios — the messages stay short, so no summaries
 * are due).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeDiscord, FakeImgn, OWNER_ID, rmProfile, spawnBot, until } from "./fakes.js";

const WALLET_KEY = `0x${"11".repeat(32)}`;
/** That key's address, as ethers checksums it. */
const WALLET_ADDRESS = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A";
/** The fake's payee for a top-up. */
const PAY_TO = "0xE2e0000000000000000000000000000000000002";

const decode = (header: string) => JSON.parse(Buffer.from(header, "base64").toString("utf8"));

/** The fakes of every scenario here, up on loopback. */
async function startImgnFakes() {
	const fakes = { imgn: new FakeImgn(), discord: new FakeDiscord() };
	await Promise.all(Object.values(fakes).map((fake) => fake.start()));
	return fakes;
}

test("e2e imgnAI: a turn on API-key mode rides the combined Bearer end to end, streaming", { timeout: 120_000 }, async () => {
	const profile = "e2e-imgn-key";
	rmProfile(profile);
	const fakes = await startImgnFakes();
	const bot = spawnBot({
		profile,
		discordPort: fakes.discord.port,
		extraEnv: {
			MODEL: "imgn_ai/glm-4-7-flash",
			IMGN_API_KEY: "e2e-imgn-key:e2e-imgn-secret",
			IMGN_X402_PRIVATE_KEY: "",
			IMGN_BASE_URL: `http://127.0.0.1:${fakes.imgn.port}/v1`,
		},
	});
	try {
		await bot.waitUp();
		assert.match(bot.output, /imgn: API key mode/);
		await until(() => fakes.discord.identifies >= 1, "the gateway IDENTIFY");

		fakes.discord.sendDm(OWNER_ID, "Say the thing, imgn");
		await until(() => fakes.discord.textMessages.length === 1, "the reply");
		assert.equal(fakes.discord.textMessages[0]!.content, "IMGNAI-REPLY");

		assert.equal(fakes.imgn.chatRequests.length, 1);
		const request = fakes.imgn.chatRequests[0]!;
		assert.equal(request.authorization, "Bearer e2e-imgn-key:e2e-imgn-secret", "the combined key:secret, unsplit, as one Bearer");
		assert.equal(request.siwx, undefined, "no wallet proof in key mode");
		assert.equal(request.body.model, "glm-4-7-flash");
		assert.equal(request.body.stream, true, "key mode streams: the wallet wrapper is not in the path");
		assert.equal(fakes.imgn.payments.length, 0, "no x402 activity in key mode");

		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await Promise.all(Object.values(fakes).map((fake) => fake.close()));
		rmProfile(profile);
	}
});

test("e2e imgnAI: the wallet proves itself unstreamed, an empty balance tops up over x402 v2, and the counter is per process", { timeout: 150_000 }, async () => {
	const profile = "e2e-imgn-wallet";
	rmProfile(profile);
	const fakes = await startImgnFakes();
	const bot = spawnBot({
		profile,
		discordPort: fakes.discord.port,
		extraEnv: {
			MODEL: "imgn_ai/glm-4-7-flash",
			IMGN_API_KEY: "",
			IMGN_X402_PRIVATE_KEY: WALLET_KEY,
			IMGN_X402_TOPUP_USD: "5",
			IMGN_BASE_URL: `http://127.0.0.1:${fakes.imgn.port}/v1`,
		},
	});
	try {
		await bot.waitUp();
		assert.match(bot.output, new RegExp(`imgn: wallet ${WALLET_ADDRESS} on Base; top-up \\$5\\.00 up to 3× per process`));
		await until(() => fakes.discord.identifies >= 1, "the gateway IDENTIFY");

		// Turn 1 on an empty balance — the dance: attempt → 402 → challenge → signed payment →
		// credit → confirm → retry → reply.
		fakes.discord.sendDm(OWNER_ID, "Say the thing, imgn");
		await until(() => fakes.discord.textMessages.length === 1, "the reply after the top-up");
		assert.equal(fakes.discord.textMessages[0]!.content, "IMGNAI-REPLY");
		assert.match(bot.output, /\[imgn\] ledger empty; topping up \$5\.00 via x402 \(attempt 1\/3\)/);

		// The payment. The fake credited the balance only because the signature recovered this
		// wallet over the EIP-3009 authorization, so a reply here is a valid signature.
		assert.equal(fakes.imgn.payments.length, 1, "exactly one signed top-up");
		const payment = decode(fakes.imgn.payments[0]!);
		assert.equal(payment.x402Version, 2);
		assert.deepEqual(payment.accepted, fakes.imgn.quote(5), "the challenge's Base entry, copied verbatim from PAYMENT-REQUIRED");
		assert.deepEqual(
			[payment.payload.authorization.from, payment.payload.authorization.to, payment.payload.authorization.value],
			[WALLET_ADDRESS, PAY_TO, "5000000"],
		);
		assert.deepEqual(fakes.imgn.topUpBodies, ['{"amount_usdc":"5.00"}', '{"amount_usdc":"5.00"}'], "the discovery and the paid retry carry the same body");

		// The two chat calls: the refused one and the funded one.
		assert.equal(fakes.imgn.chatRequests.length, 2);
		for (const request of fakes.imgn.chatRequests) {
			assert.equal(request.authorization, undefined, "wallet mode sends no Bearer: the placeholder was stripped");
			assert.equal(request.body.stream, false, "x402 text is not streamed");
			assert.equal(request.body.stream_options, undefined, "and carries no stream options");
		}
		const [refused, funded] = fakes.imgn.siwxHeaders.map(decode);
		assert.deepEqual([refused.network, refused.address], ["eip155:8453", WALLET_ADDRESS], "the proof is imgnAI's format, not venice's");
		assert.ok(refused.message.includes("Network: eip155:8453"));
		assert.notEqual(refused.message, funded.message, "the retry carried a fresh proof");
		assert.ok(fakes.imgn.balanceFetches.length >= 1, "the balance was confirmed before the retry");

		// Turn 2 is funded: no top-up, a silent debit, and the balance line in the log.
		fakes.discord.sendDm(OWNER_ID, "Say the thing again, imgn");
		await until(() => fakes.discord.textMessages.length === 2, "the funded reply");
		assert.equal(fakes.discord.textMessages[1]!.content, "IMGNAI-REPLY");
		assert.equal(fakes.imgn.payments.length, 1, "a funded turn tops up nothing");
		assert.match(bot.output, /\[imgn\] balance remaining \$4\.99/, "the balance Katana reports in usage.imgnai");

		// Drain the balance and run a third turn: the top-up counter is per process, so a fresh
		// wrapper per request (which would reset it to 1/3 per turn) would let a failure loop spend
		// without bound.
		fakes.imgn.balanceUsd = 0;
		fakes.discord.sendDm(OWNER_ID, "Once more, imgn");
		await until(() => fakes.discord.textMessages.length === 3, "the third reply after its own top-up");
		assert.equal(fakes.discord.textMessages[2]!.content, "IMGNAI-REPLY");
		assert.match(bot.output, /\(attempt 2\/3\)/, "the same process's counter carried across turns");
		assert.equal(fakes.imgn.payments.length, 2, "one signed top-up per drained turn");

		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await Promise.all(Object.values(fakes).map((fake) => fake.close()));
		rmProfile(profile);
	}
});

test("e2e imgnAI: with top-up disabled the run fails in plain words, spending nothing", { timeout: 120_000 }, async () => {
	const profile = "e2e-imgn-broke";
	rmProfile(profile);
	const fakes = await startImgnFakes();
	const bot = spawnBot({
		profile,
		discordPort: fakes.discord.port,
		extraEnv: {
			MODEL: "imgn_ai/glm-4-7-flash",
			IMGN_API_KEY: "",
			IMGN_X402_PRIVATE_KEY: WALLET_KEY,
			IMGN_X402_TOPUP_USD: "0",
			IMGN_BASE_URL: `http://127.0.0.1:${fakes.imgn.port}/v1`,
		},
	});
	try {
		await bot.waitUp();
		assert.match(bot.output, /top-up disabled \(IMGN_X402_TOPUP_USD=0\)/);
		await until(() => fakes.discord.identifies >= 1, "the gateway IDENTIFY");

		fakes.discord.sendDm(OWNER_ID, "Say the thing, imgn");
		await until(() => fakes.discord.textMessages.length === 1, "the plain-words failure");
		const delivered = fakes.discord.textMessages[0]!.content;
		assert.match(delivered, new RegExp(`the imgnAI ledger for ${WALLET_ADDRESS}`));
		assert.match(delivered, /fund it with USDC on Base, or set IMGN_X402_TOPUP_USD/);

		assert.equal(fakes.imgn.payments.length, 0, "nothing was spent");
		assert.equal(fakes.imgn.topUpBodies.length, 0, "not even a challenge was fetched");
		assert.equal(fakes.imgn.chatRequests.length, 1, "one attempt, no retry");
		assert.equal(fakes.imgn.balanceFetches.length, 0, "no balance polling on a disabled top-up");

		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await Promise.all(Object.values(fakes).map((fake) => fake.close()));
		rmProfile(profile);
	}
});
