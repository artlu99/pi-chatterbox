/**
 * Venice.ai scenarios over the fake in fakes.ts: the real bot, with MODEL pointed at the
 * pinned venice catalog and `VENICE_BASE_URL` at the fake. The compactor stays on the
 * zai default (its endpoint is never contacted in these scenarios — the messages stay
 * short, so no summaries are due).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { OWNER_ID, FakeDiscord, FakeModelServer, FakeVenice, rmProfile, spawnBot, until } from "./fakes.js";

const WALLET_KEY = `0x${"11".repeat(32)}`;

/** Over the 512-byte line threshold, so the memory pipeline summarizes it (like live.test.ts). */
const longMessage = (topic: string) =>
	`${topic} — this is a long message so the memory pipeline has real work: it must be logged and ` +
	"summarized by the compactor model before the next turn's request is allowed to reach the model. " +
	"The weather is lovely today, the meeting is at three, and the groceries are bread, milk, onions and coffee beans. " +
	"More filler to cross the five-hundred-twelve-byte line comfortably: the router firmware is old, the ssh key was rotated " +
	"last week, and the piano needs tuning before the end of the month. Please acknowledge all of this.";

interface VeniceFakes {
	venice: FakeVenice;
	discord: FakeDiscord;
}

async function startVeniceFakes(): Promise<VeniceFakes> {
	const venice = new FakeVenice();
	const discord = new FakeDiscord();
	await Promise.all([venice.start(), discord.start()]);
	return { venice, discord };
}

async function closeVeniceFakes(fakes: VeniceFakes): Promise<void> {
	await Promise.all([fakes.venice.close(), fakes.discord.close()]);
}

test("e2e venice: a turn on API-key mode rides a Bearer header end to end", { timeout: 120_000 }, async () => {
	const profile = "e2e-venice-key";
	rmProfile(profile);
	const fakes = await startVeniceFakes();
	const bot = spawnBot({
		profile,
		discordPort: fakes.discord.port,
		extraEnv: {
			MODEL: "venice_ai/deepseek-v4-flash",
			VENICE_API_KEY: "e2e-venice-key",
			VENICE_X402_PRIVATE_KEY: "",
			VENICE_BASE_URL: `http://127.0.0.1:${fakes.venice.port}/api/v1`,
		},
	});
	try {
		await bot.waitUp();
		assert.match(bot.output, /venice: API key mode/);
		await until(() => fakes.discord.identifies >= 1, "the gateway IDENTIFY");

		fakes.discord.sendDm(OWNER_ID, "Say the thing, venice");
		await until(() => fakes.discord.textMessages.length === 1, "the reply");
		assert.equal(fakes.discord.textMessages[0]!.content, "VENICE-REPLY");

		assert.equal(fakes.venice.chatRequests.length, 1);
		const request = fakes.venice.chatRequests[0]!;
		assert.equal(request.authorization, "Bearer e2e-venice-key", "the documented Bearer auth");
		assert.equal(request.siwx, undefined, "no wallet header in key mode");
		assert.equal(request.body.model, "deepseek-v4-flash");
		assert.equal(fakes.venice.paymentHeaders.length, 0, "no x402 activity in key mode");

		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await closeVeniceFakes(fakes);
		rmProfile(profile);
	}
});

test("e2e venice: an empty wallet ledger tops up over x402, then the same turn succeeds", { timeout: 120_000 }, async () => {
	const profile = "e2e-venice-wallet";
	rmProfile(profile);
	const fakes = await startVeniceFakes();
	const bot = spawnBot({
		profile,
		discordPort: fakes.discord.port,
		extraEnv: {
			MODEL: "venice_ai/deepseek-v4-flash",
			VENICE_API_KEY: "",
			VENICE_X402_PRIVATE_KEY: WALLET_KEY,
			VENICE_X402_TOPUP_USD: "5",
			VENICE_BASE_URL: `http://127.0.0.1:${fakes.venice.port}/api/v1`,
		},
	});
	try {
		await bot.waitUp();
		assert.match(bot.output, /venice: wallet 0x[0-9a-fA-F]+ on Base; top-up \$5\.00 up to 3× per process/);
		await until(() => fakes.discord.identifies >= 1, "the gateway IDENTIFY");

		fakes.discord.sendDm(OWNER_ID, "Say the thing, venice");
		await until(() => fakes.discord.textMessages.length === 1, "the reply after the top-up");
		assert.equal(fakes.discord.textMessages[0]!.content, "VENICE-REPLY");

		// The dance: attempt → 402 → balance → challenge → signed payment → credit → retry → reply.
		assert.match(bot.output, /\[venice\] ledger empty; topping up \$5\.00 via x402 \(attempt 1\/3\)/);
		assert.equal(fakes.venice.paymentHeaders.length, 1, "exactly one signed top-up");
		assert.ok(fakes.venice.topUpAttempts >= 2, "the challenge and the paid retry");
		assert.equal(fakes.venice.chatRequests.length, 2, "the refused attempt and the funded one");
		assert.equal(fakes.venice.chatRequests[0]!.authorization, undefined, "wallet mode sends no Bearer");
		assert.ok(fakes.venice.chatRequests[0]!.siwx, "the wallet front door saw a SIWX header");
		const [first, second] = fakes.venice.siwxHeaders;
		assert.ok(first && second && first !== second, "the retry signed a fresh SIWX header");
		assert.ok(fakes.venice.balanceFetches.length >= 1, "the ledger was confirmed before the retry");
		assert.ok(fakes.venice.balanceUsd > 4.9, `the fake debited the served call: ${fakes.venice.balanceUsd}`);

		// Drain the ledger and run a second turn: the 402 dance must show attempt 2/3 — the
		// top-up counter is per process, so a fresh wrapper per request (which would reset it
		// to 1/3 per turn) would let a failure loop spend without bound.
		fakes.venice.balanceUsd = 0;
		fakes.discord.sendDm(OWNER_ID, "Say the thing again, venice");
		await until(() => fakes.discord.textMessages.length === 2, "the second reply after its own top-up");
		assert.equal(fakes.discord.textMessages[1]!.content, "VENICE-REPLY");
		assert.match(bot.output, /\(attempt 2\/3\)/, "the same process's counter carried across turns");
		assert.equal(fakes.venice.paymentHeaders.length, 2, "one signed top-up per drained turn");

		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await closeVeniceFakes(fakes);
		rmProfile(profile);
	}
});

test("e2e venice: with top-up disabled the run fails in plain words, spending nothing", { timeout: 120_000 }, async () => {
	const profile = "e2e-venice-broke";
	rmProfile(profile);
	const fakes = await startVeniceFakes();
	const bot = spawnBot({
		profile,
		discordPort: fakes.discord.port,
		extraEnv: {
			MODEL: "venice_ai/deepseek-v4-flash",
			VENICE_API_KEY: "",
			VENICE_X402_PRIVATE_KEY: WALLET_KEY,
			VENICE_X402_TOPUP_USD: "0",
			VENICE_BASE_URL: `http://127.0.0.1:${fakes.venice.port}/api/v1`,
		},
	});
	try {
		await bot.waitUp();
		assert.match(bot.output, /top-up disabled \(VENICE_X402_TOPUP_USD=0\)/);
		await until(() => fakes.discord.identifies >= 1, "the gateway IDENTIFY");

		fakes.discord.sendDm(OWNER_ID, "Say the thing, venice");
		await until(() => fakes.discord.textMessages.length === 1, "the plain-words failure");
		const delivered = fakes.discord.textMessages[0]!.content;
		assert.match(delivered, /the Venice ledger for 0x/);
		assert.match(delivered, /fund it with USDC on Base, or set VENICE_X402_TOPUP_USD/);

		assert.equal(fakes.venice.paymentHeaders.length, 0, "nothing was spent");
		assert.equal(fakes.venice.chatRequests.length, 1, "one attempt, no retry");
		assert.equal(fakes.venice.balanceFetches.length, 0, "no ledger polling on a disabled top-up");

		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await closeVeniceFakes(fakes);
		rmProfile(profile);
	}
});

test("e2e venice: the .private sentinel flips the boot to the private model pair", { timeout: 120_000 }, async () => {
	const profile = "e2e-venice-private";
	rmProfile(profile);
	const fakes = await startVeniceFakes();
	const sentinelDir = mkdtempSync(join(tmpdir(), "pi-chatterbox-e2e-sentinel-"));
	const sentinel = join(sentinelDir, ".private");
	writeFileSync(sentinel, "");
	const bot = spawnBot({
		profile,
		discordPort: fakes.discord.port,
		extraEnv: {
			MODEL: "zai/glm-5.4",
			MODEL_PRIVATE: "venice_ai/deepseek-v4-flash",
			COMPACTOR_PRIVATE: "venice_ai/openai-gpt-oss-120b",
			PRIVATE_SENTINEL: sentinel,
			VENICE_API_KEY: "e2e-venice-key",
			VENICE_X402_PRIVATE_KEY: "",
			VENICE_BASE_URL: `http://127.0.0.1:${fakes.venice.port}/api/v1`,
		},
	});
	try {
		await bot.waitUp();
		assert.match(bot.output, /privacy: private/);
		assert.match(bot.output, /model venice_ai\/deepseek-v4-flash, compactor venice_ai\/openai-gpt-oss-120b/);
		await until(() => fakes.discord.identifies >= 1, "the gateway IDENTIFY");

		fakes.discord.sendDm(OWNER_ID, "Say the thing, venice");
		await until(() => fakes.discord.textMessages.length === 1, "the reply");
		assert.equal(fakes.discord.textMessages[0]!.content, "VENICE-REPLY");
		assert.equal(fakes.venice.chatRequests.length, 1);
		assert.equal(fakes.venice.chatRequests[0]!.body.model, "deepseek-v4-flash", "the private conversation model served the turn");

		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await closeVeniceFakes(fakes);
		rmProfile(profile);
		rmSync(sentinelDir, { recursive: true, force: true });
	}
});



test("e2e venice: the sentinel flips the pair per turn, draining pending summaries before the swap", { timeout: 150_000 }, async () => {
	const profile = "e2e-venice-flip";
	rmProfile(profile);
	const model = new FakeModelServer();
	const fakes = await startVeniceFakes();
	await model.start();
	const sentinelDir = mkdtempSync(join(tmpdir(), "pi-chatterbox-e2e-sentinel-"));
	const sentinel = join(sentinelDir, ".private");
	const bot = spawnBot({
		profile,
		modelPort: model.port,
		discordPort: fakes.discord.port,
		extraEnv: {
			MODEL: "zai/glm-5.4",
			COMPACTOR_MODEL: "zai/glm-5.3-flash",
			MODEL_PRIVATE: "venice_ai/deepseek-v4-flash",
			COMPACTOR_PRIVATE: "venice_ai/openai-gpt-oss-120b",
			PRIVATE_SENTINEL: sentinel,
			VENICE_API_KEY: "e2e-venice-key",
			VENICE_X402_PRIVATE_KEY: "",
			VENICE_BASE_URL: `http://127.0.0.1:${fakes.venice.port}/api/v1`,
		},
	});
	try {
		await bot.waitUp();
		assert.match(bot.output, /privacy: standard/);
		await until(() => fakes.discord.identifies >= 1, "the gateway IDENTIFY");

		// Turn 1 on the standard pair.
		model.chatReply = () => "ZAI-REPLY";
		fakes.discord.sendDm(OWNER_ID, longMessage("Remember these standard errands"));
		await until(() => fakes.discord.textMessages.length === 1, "turn 1's reply");
		assert.equal(fakes.discord.textMessages[0]!.content, "ZAI-REPLY");
		assert.equal(model.chatRequests.length, 1);
		assert.equal(fakes.venice.chatRequests.length, 0);
		await until(() => model.summaryRequests.length >= 1, "turn 1's summary (standard compactor)");

		// Touch the sentinel: turn 2 is served by the private pair, no restart.
		writeFileSync(sentinel, "");
		fakes.discord.sendDm(OWNER_ID, longMessage("Now a private errand"));
		await until(() => fakes.discord.textMessages.length === 2, "turn 2's reply");
		assert.equal(fakes.discord.textMessages[1]!.content, "VENICE-REPLY");
		assert.match(bot.output, /privacy flip: model venice_ai\/deepseek-v4-flash, compactor venice_ai\/openai-gpt-oss-120b/);
		assert.ok(fakes.venice.chatRequests.length >= 1, "the private pair served turn 2");
		assert.equal(fakes.venice.chatRequests[0]!.body.model, "deepseek-v4-flash");
		await until(() => fakes.venice.chatRequests.length >= 2, "turn 2's summary (private compactor)");

		// The private message's summary must have gone to the private compactor, never to zai:
		// the drain-then-swap guarantee. The zai fake's summarizer traffic stays turn-1-only.
		const zaiSawPrivate = model.summaryRequests.some((body) => JSON.stringify(body).includes("private errand"));
		assert.ok(!zaiSawPrivate, "the private message never reached the zai compactor");
		const veniceSawIt = fakes.venice.chatRequests.slice(1).some((r) => JSON.stringify(r.body).includes("private errand"));
		assert.ok(veniceSawIt, "the private compactor summarized the private message");

		// Remove it again: turn 3 is back on the standard pair.
		rmSync(sentinel);
		model.chatReply = () => "ZAI-REPLY";
		fakes.discord.sendDm(OWNER_ID, "standard again");
		await until(() => fakes.discord.textMessages.length === 3, "turn 3's reply");
		assert.equal(fakes.discord.textMessages[2]!.content, "ZAI-REPLY");
		assert.equal(model.chatRequests.length, 2);
		assert.match(bot.output, /privacy flip: model zai\/glm-5.4, compactor zai\/glm-5.3-flash/);

		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await model.close();
		await closeVeniceFakes(fakes);
		rmProfile(profile);
		rmSync(sentinelDir, { recursive: true, force: true });
	}
});
