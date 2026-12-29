/**
 * imgnAI Katana scenarios over the fake in fakes.ts: the real bot, with MODEL pointed at the
 * pinned imgn_ai catalog and `IMGN_BASE_URL` at the fake. The compactor is left unset, so it
 * falls back to the wallet model — the same door as the conversation, as it is live.
 *
 * What each scenario is for: the happy paths (key mode, the wallet dance, a tool round, a
 * summary), and everything on the wallet path that could lose money, loop, or fail unreadably.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { APRON_ROOM, type Bot, FakeApron, FakeDiscord, FakeImgn, OWNER_ID, rmProfile, spawnBot, until } from "./fakes.js";

const WALLET_KEY = `0x${"11".repeat(32)}`;
/** That key's address, as ethers checksums it. */
const WALLET_ADDRESS = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A";
/** The fake's payee for a top-up. */
const PAY_TO = "0xE2e0000000000000000000000000000000000002";

type Env = Record<string, string | undefined>;
type Fakes = { imgn: FakeImgn; discord: FakeDiscord };

const decode = (header: string) => JSON.parse(Buffer.from(header, "base64").toString("utf8"));

/** Over the 512-byte line threshold, so the memory pipeline summarizes it (like venice.test.ts). */
const longMessage = (topic: string) =>
	`${topic} — this is a long message so the memory pipeline has real work: it must be logged and ` +
	"summarized by the compactor model before the next turn's request is allowed to reach the model. " +
	"The weather is lovely today, the meeting is at three, and the groceries are bread, milk, onions and coffee beans. " +
	"More filler to cross the five-hundred-twelve-byte line comfortably: the router firmware is old, the ssh key was rotated " +
	"last week, and the piano needs tuning before the end of the month. Please acknowledge all of this.";

/** Wallet mode on the fake, as `extra` changes it; the key is left empty, so the wallet is the mode. */
const wallet = (extra: Env = {}): Env => ({ MODEL: "imgn_ai/glm-4-7-flash", IMGN_X402_PRIVATE_KEY: WALLET_KEY, ...extra });

/** One scenario: the fakes up on loopback, `run`, the fakes down. */
async function withFakes(run: (fakes: Fakes) => Promise<void>): Promise<void> {
	const fakes: Fakes = { imgn: new FakeImgn(), discord: new FakeDiscord() };
	await Promise.all(Object.values(fakes).map((fake) => fake.start()));
	try {
		await run(fakes);
	} finally {
		await Promise.all(Object.values(fakes).map((fake) => fake.close()));
	}
}

/**
 * Boot the real bot over the fakes with `extraEnv` over the imgn defaults, wait until it is on
 * the gateway, run `body`, and see it out with exit code 0. `ports` adds a channel.
 */
async function withBot(
	fakes: Fakes,
	profile: string,
	extraEnv: Env,
	body: (bot: Bot) => Promise<void>,
	ports: { apronPort?: number } = {},
): Promise<void> {
	rmProfile(profile);
	const identifies = fakes.discord.identifies;
	const bot = spawnBot({
		profile,
		discordPort: fakes.discord.port,
		...ports,
		extraEnv: { IMGN_API_KEY: "", IMGN_BASE_URL: `http://127.0.0.1:${fakes.imgn.port}/v1`, ...extraEnv },
	});
	try {
		await bot.waitUp();
		await until(() => fakes.discord.identifies > identifies, "the gateway IDENTIFY");
		await body(bot);
		assert.equal(await bot.stop(), 0);
	} finally {
		await bot.stop().catch(() => {});
		rmProfile(profile);
	}
}

/** Send one DM and wait for the n-th reply this Discord fake has carried (1-based, across every bot that used it). */
async function ask(fakes: Fakes, n: number, text = "Say the thing, imgn"): Promise<string> {
	fakes.discord.sendDm(OWNER_ID, text);
	await until(() => fakes.discord.textMessages.length >= n, `reply ${n}`);
	return fakes.discord.textMessages[n - 1]!.content;
}

/** Every chat call the wallet door took: no Bearer, not streamed, no stream options. */
function assertUnstreamedWalletCalls(fakes: Fakes): void {
	for (const request of fakes.imgn.chatRequests) {
		assert.equal(request.authorization, undefined, "wallet mode sends no Bearer: the placeholder was stripped");
		assert.ok(request.siwx, "and carries a wallet proof");
		assert.equal(request.body.stream, false, "x402 text is not streamed");
		assert.equal(request.body.stream_options, undefined, "and carries no stream options");
	}
}

test("e2e imgnAI: key mode — the combined Bearer streams, it wins over a wallet key, and a wrong key fails in the server's own words", { timeout: 120_000 }, async () => {
	await withFakes(async (fakes) => {
		fakes.imgn.apiKey = "e2e-imgn-key:e2e-imgn-secret";
		// Both credentials set: the key wins, so no wallet can be spent by accident.
		await withBot(fakes, "e2e-imgn-key", { MODEL: "imgn_ai/glm-4-7-flash", IMGN_API_KEY: "e2e-imgn-key:e2e-imgn-secret", IMGN_X402_PRIVATE_KEY: WALLET_KEY }, async (bot) => {
			assert.match(bot.output, /imgn: API key mode/);
			assert.equal(await ask(fakes, 1), "IMGNAI-REPLY");
			const request = fakes.imgn.chatRequests[0]!;
			assert.equal(request.authorization, "Bearer e2e-imgn-key:e2e-imgn-secret", "the combined key:secret, unsplit, as one Bearer");
			assert.equal(request.siwx, undefined, "no wallet proof in key mode");
			assert.equal(request.body.model, "glm-4-7-flash");
			assert.equal(request.body.stream, true, "key mode streams: the wallet wrapper is not in the path");
			assert.equal(fakes.imgn.payments.length + fakes.imgn.refusedPayments.length, 0, "no x402 activity in key mode");
		});
		// A wrong key: Katana's own refusal, reaching the chat, and nothing else happens.
		await withBot(fakes, "e2e-imgn-wrong-key", { MODEL: "imgn_ai/glm-4-7-flash", IMGN_API_KEY: "wrong:wrong" }, async () => {
			const delivered = await ask(fakes, 2);
			assert.match(delivered, /model_error/);
			assert.match(delivered, /401/);
			assert.match(delivered, /Invalid API credentials/);
			assert.equal(fakes.imgn.chatRequests.length, 2, "one attempt: a 401 is not retried");
			assert.equal(fakes.imgn.payments.length, 0, "and a 401 is never a reason to top up");
		});
	});
});

test("e2e imgnAI: the wallet proves itself unstreamed, an empty balance tops up over x402 v2, and the spend stops at three per process", { timeout: 150_000 }, async () => {
	await withFakes(async (fakes) => {
		await withBot(fakes, "e2e-imgn-wallet", wallet({ IMGN_X402_TOPUP_USD: "5" }), async (bot) => {
			assert.match(bot.output, new RegExp(`imgn: wallet ${WALLET_ADDRESS} on Base; top-up \\$5\\.00 up to 3× per process`));
			assert.match(bot.output, /the compactor writes every summary with a paid imgn call/, "the compactor fell back to the wallet model, and the boot says so");

			// Turn 1 on an empty balance — the dance: attempt → 402 → challenge → signed payment →
			// credit → confirm → retry → reply.
			assert.equal(await ask(fakes, 1), "IMGNAI-REPLY");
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
			assert.deepEqual(fakes.imgn.paymentHeaderNames, ["payment-signature"], "under the header name Katana prefers");
			assert.deepEqual(fakes.imgn.topUpBodies, ['{"amount_usdc":"5.00"}', '{"amount_usdc":"5.00"}'], "the discovery and the paid retry carry the same body");

			// The two chat calls: the refused one and the funded one — the same request twice.
			assert.equal(fakes.imgn.chatRequests.length, 2);
			assertUnstreamedWalletCalls(fakes);
			const [refused, funded] = fakes.imgn.chatRequests;
			assert.deepEqual(funded!.body, refused!.body, "the retry was the original request");
			assert.ok(Array.isArray(refused!.body.tools) && refused!.body.tools.length > 0, "the coding tools are still offered on the unstreamed wire");
			assert.equal(refused!.body.max_tokens, 8192, "the pinned cap reaches the wire — pi-ai sends the model's own when a caller names none — and it keeps Katana's reserve at its floor");
			const [firstProof, secondProof] = fakes.imgn.siwxHeaders.map(decode);
			assert.deepEqual([firstProof.network, firstProof.address], ["eip155:8453", WALLET_ADDRESS], "the proof is imgnAI's format, not venice's");
			assert.ok(firstProof.message.includes("Network: eip155:8453"));
			assert.notEqual(firstProof.message, secondProof.message, "the retry carried a fresh proof");
			assert.ok(fakes.imgn.balanceFetches.length >= 1, "the balance was confirmed before the retry");

			// Turn 2 is funded, and thinly: no top-up, a silent debit, the balance line, and the
			// low-balance warning — once per process.
			fakes.imgn.balanceUsd = 0.5;
			assert.equal(await ask(fakes, 2, "Say the thing again, imgn"), "IMGNAI-REPLY");
			assert.equal(fakes.imgn.payments.length, 1, "a funded turn tops up nothing");
			assert.match(bot.output, /\[imgn\] balance remaining \$0\.49/, "the balance Katana reports in usage.imgnai");
			assert.equal((bot.output.match(/ledger low:/g) ?? []).length, 1, "the low-balance warning");

			// Turn 3 on a drained balance: the top-up counter is per process, so a fresh wrapper per
			// request (which would reset it to 1/3 per turn) would let a failure loop spend without bound.
			fakes.imgn.balanceUsd = 0;
			assert.equal(await ask(fakes, 3, "Once more, imgn"), "IMGNAI-REPLY");
			assert.match(bot.output, /\(attempt 2\/3\)/, "the same process's counter carried across turns");
			assert.equal(fakes.imgn.payments.length, 2, "one signed top-up per drained turn");
			assert.equal((bot.output.match(/ledger low:/g) ?? []).length, 1, "and the low-balance warning is still only once");

			// Two more drained turns: the third top-up is the last this process may make, and the
			// turn after it is refused with nothing signed — the bound on auto-spend.
			fakes.imgn.balanceUsd = 0;
			assert.equal(await ask(fakes, 4, "And again, imgn"), "IMGNAI-REPLY");
			assert.match(bot.output, /\(attempt 3\/3\)/, "the last top-up this process may make");
			assert.equal(fakes.imgn.payments.length, 3);
			fakes.imgn.balanceUsd = 0;
			const turnedAway = await ask(fakes, 5, "Once too many, imgn");
			assert.match(turnedAway, /the imgnAI ledger ran out and the top-up limit for this process \(3 × \$5\.00\) is used up — top up manually or restart/);
			assert.equal(fakes.imgn.payments.length, 3, "the cap held: no fourth payment");
			assert.equal(fakes.imgn.topUpBodies.length, 6, "and no fourth challenge was even fetched");
		});
	});
});

test("e2e imgnAI: a tool call crosses the bridge, the tool runs, and its result goes back over the same unstreamed wire", { timeout: 120_000 }, async () => {
	await withFakes(async (fakes) => {
		fakes.imgn.balanceUsd = 1;
		// The command's text does not contain its output, so finding the output in the next request
		// proves the tool ran.
		fakes.imgn.toolCall = { name: "bash", arguments: JSON.stringify({ command: "printf 'tool-%s' output" }) };
		await withBot(fakes, "e2e-imgn-tool", wallet(), async (bot) => {
			assert.equal(await ask(fakes, 1), "IMGNAI-REPLY", "the answer after the tool round");
			assert.equal(fakes.imgn.chatRequests.length, 2, "the tool round: the call that asked for the tool, then the answer");
			assertUnstreamedWalletCalls(fakes);
			const history = JSON.stringify(fakes.imgn.chatRequests[1]!.body);
			assert.ok(history.includes("tool-output"), "the tool's output is in the next request");
			assert.ok(history.includes('"tool_call_id":"call_e2e_1"'), "under the id the bridge carried across");
			assert.equal(fakes.imgn.payments.length, 0, "a funded balance: no top-up");
			assert.match(bot.output, /\[imgn\] balance remaining \$0\.98/, "each call of the round was paid from the balance");
		});
	});
});

test("e2e imgnAI: the summarizer rides the same unstreamed wallet door", { timeout: 120_000 }, async () => {
	await withFakes(async (fakes) => {
		fakes.imgn.balanceUsd = 1;
		await withBot(fakes, "e2e-imgn-summary", wallet(), async () => {
			assert.equal(await ask(fakes, 1, longMessage("Remember these imgn errands")), "IMGNAI-REPLY");
			await until(() => fakes.imgn.chatRequests.length >= 2, "the summary over the wallet door");
			assertUnstreamedWalletCalls(fakes);
			assert.ok(fakes.imgn.chatRequests.slice(1).some((request) => JSON.stringify(request.body).includes("imgn errands")), "the compactor saw the message");
			// What each kind of call asks for, since it is what Katana reserves against.
			assert.equal(fakes.imgn.chatRequests[0]!.body.max_tokens, 8192, "the turn: the pinned cap");
			assert.equal(fakes.imgn.chatRequests[1]!.body.max_tokens, 16_384, "the summarizer asks for 16,384 of its own");
			assert.equal(fakes.imgn.payments.length, 0, "a funded balance: no top-up");
		});
	});
});

test("e2e imgnAI: a credit that lands late is waited for, then the one retry goes", { timeout: 120_000 }, async () => {
	await withFakes(async (fakes) => {
		fakes.imgn.settleAfterPolls = 2;
		await withBot(fakes, "e2e-imgn-late", wallet({ IMGN_X402_TOPUP_USD: "1" }), async (bot) => {
			assert.equal(await ask(fakes, 1), "IMGNAI-REPLY");
			assert.match(bot.output, /\[imgn\] ledger empty; topping up \$1\.00 via x402 \(attempt 1\/3\)/);
			assert.equal(fakes.imgn.payments.length, 1);
			assert.ok(fakes.imgn.balanceFetches.length >= 3, `the balance was read until the credit showed: ${fakes.imgn.balanceFetches.length} reads`);
			assert.equal(fakes.imgn.chatRequests.length, 2, "the refused call, then one retry — after the credit");
			assert.doesNotMatch(bot.output, /has not landed yet/);
		});
	});
});

test("e2e imgnAI: with top-up disabled the run fails in plain words, spending nothing", { timeout: 120_000 }, async () => {
	await withFakes(async (fakes) => {
		await withBot(fakes, "e2e-imgn-broke", wallet({ IMGN_X402_TOPUP_USD: "0" }), async (bot) => {
			assert.match(bot.output, /top-up disabled \(IMGN_X402_TOPUP_USD=0\)/);
			const delivered = await ask(fakes, 1);
			assert.match(delivered, new RegExp(`the imgnAI ledger for ${WALLET_ADDRESS}`));
			assert.match(delivered, /fund it with USDC on Base, or set IMGN_X402_TOPUP_USD/);
			assert.equal(fakes.imgn.payments.length + fakes.imgn.refusedPayments.length, 0, "nothing was spent");
			assert.equal(fakes.imgn.topUpBodies.length, 0, "not even a challenge was fetched");
			assert.equal(fakes.imgn.chatRequests.length, 1, "one attempt, no retry");
			assert.equal(fakes.imgn.balanceFetches.length, 0, "no balance polling on a disabled top-up");
		});
	});
});

test("e2e imgnAI: what is not a short balance never reaches for the wallet", { timeout: 150_000 }, async (t) => {
	await withFakes(async (fakes) => {
		let replies = 0;
		const cases = [
			{
				name: "a refused proof is a 401, not a 402",
				arrange: () => (fakes.imgn.refuseProofs = true),
				delivered: [/401/, /X-Sign-In-With-X message must include the network/],
				topUpBodies: 0,
				payments: 0,
			},
			{
				name: "a challenge quoting another amount than the top-up asked for is not signed",
				arrange: () => {
					fakes.imgn.refuseProofs = false;
					fakes.imgn.quoteUsd = 9;
				},
				delivered: [/imgnAI quoted 9\.000000 USDC for a \$5\.00 top-up — not signing/],
				topUpBodies: 1,
				payments: 0,
			},
			{
				// The body is the live API's answer, on 2026-12-18, to a correctly shaped signed
				// top-up from a wallet with no USDC: the facilitator got as far as simulating the
				// transfer. It must reach the chat as it is, and the balance must not move.
				name: "a refused payment is the server's own words, and the balance stays what it was",
				arrange: () => {
					fakes.imgn.quoteUsd = null;
					fakes.imgn.refusePayments = true;
				},
				delivered: [/imgnAI refused the top-up payment \(HTTP 402/, /Coinbase x402 facilitator POST \/settle failed/, /failed to unpack result/],
				// The counters are the fake's, so they carry across the three bots: this is a running total.
				topUpBodies: 3,
				payments: 0,
			},
		];
		for (const [i, scenario] of cases.entries()) {
			await t.test(scenario.name, async () => {
				scenario.arrange();
				await withBot(fakes, `e2e-imgn-not-money-${i}`, wallet({ IMGN_X402_TOPUP_USD: "5" }), async () => {
					const delivered = await ask(fakes, ++replies);
					for (const expected of scenario.delivered) assert.match(delivered, expected);
					assert.match(delivered, /model_error/, "a failure reaches the chat as a failure");
					assert.equal(fakes.imgn.topUpBodies.length, scenario.topUpBodies, "the top-up requests made so far");
					assert.equal(fakes.imgn.payments.length, scenario.payments, "no payment was accepted");
					assert.equal(fakes.imgn.balanceUsd, 0, "the balance never moved");
					assert.equal(fakes.imgn.chatRequests.length, replies, "one attempt per turn: nothing retried");
				});
			});
		}
	});
});

test("e2e imgnAI: a door that stays shut after a top-up is given up after one retry, in plain words", { timeout: 120_000 }, async () => {
	await withFakes(async (fakes) => {
		fakes.imgn.refuseChat = true;
		await withBot(fakes, "e2e-imgn-shut", wallet({ IMGN_X402_TOPUP_USD: "1" }), async (bot) => {
			const delivered = await ask(fakes, 1);
			assert.match(delivered, new RegExp(`the imgnAI ledger for ${WALLET_ADDRESS} still refuses paid requests after a top-up — check the wallet on Base`));
			assert.equal(fakes.imgn.payments.length, 1, "one top-up, not a loop");
			assert.equal(fakes.imgn.chatRequests.length, 2, "the refused call and its one retry");
			assert.match(bot.output, /\(attempt 1\/3\)/);
			assert.doesNotMatch(bot.output, /\(attempt 2\/3\)/);
		});
	});
});

test("e2e imgnAI: a reply that cannot be bridged fails once, in plain words — a retry would pay twice", { timeout: 120_000 }, async () => {
	await withFakes(async (fakes) => {
		fakes.imgn.balanceUsd = 1;
		fakes.imgn.replyWithoutChoices = true;
		await withBot(fakes, "e2e-imgn-unbridgeable", wallet(), async () => {
			const delivered = await ask(fakes, 1);
			assert.match(delivered, /model_error/);
			assert.match(delivered, /422/);
			assert.match(delivered, /imgnAI's reply to a paid call has no choices/);
			assert.equal(fakes.imgn.chatRequests.length, 1, "the paid call was made exactly once");
			assert.ok(Math.abs(fakes.imgn.balanceUsd - 0.99) < 1e-9, "and debited once");
		});
	});
});

test("e2e imgnAI: a wallet turn asked on Discord and on Apron is answered on each alone; Apron's live message is a typing indicator that the reply settles", { timeout: 120_000 }, async () => {
	await withFakes(async (fakes) => {
		const apron = new FakeApron({ liveText: true });
		await apron.start();
		try {
			fakes.imgn.balanceUsd = 1;
			await withBot(
				fakes,
				"e2e-imgn-both",
				wallet({ CHANNEL: "discord,apron" }),
				async (bot) => {
					await until(() => apron.signIns >= 1, "the Apron sign-in");
					assert.match(bot.output, /on channels "discord, apron"/);

					// Asked on Discord, answered on Discord alone.
					assert.equal(await ask(fakes, 1), "IMGNAI-REPLY");
					assert.equal(apron.posts.length, 0, "origin-only: Apron sees nothing of a Discord reply");

					// Asked on Apron, answered on Apron alone. The reply arrives whole from the wallet door, so
					// the live message gets its thinking at once, and the reply settles that message.
					const asked = apron.sendRoomMessage(OWNER_ID, "Say it on Apron, imgn");
					await until(() => apron.saves.length >= 1, "the reply settling the live message");
					assert.deepEqual(
						apron.posts.map((post) => [post.roomId, post.replyTo, post.body.embeds?.[0]?.kind]),
						[[APRON_ROOM, asked, "append"]],
						"the live message alone, quoting the question",
					);
					// The reply arrives whole, and the settle follows at once: nothing streams into the live
					// text beyond the newline that opens the write. On the wallet door the live message is a
					// typing indicator, then the reply.
					assert.equal(apron.trace.length, 1, "the live message opened its write");
					assert.equal(apron.trace[0]!.writes.join("").trim(), "", "and no thinking or text was written to it");
					assert.deepEqual(
						apron.saves.map((save) => [save.messageId, save.body]),
						[[apron.messageIds[0], { text: "IMGNAI-REPLY", format: "markdown", pi: { seq: apron.saves[0]!.body?.pi?.seq, part: "text", voice: "none" } }]],
						"one save settles that message into the reply — tagged, voice off — and nothing else is posted",
					);
					assert.equal(fakes.discord.textMessages.length, 1, "nothing of an Apron reply reaches Discord");
					assert.equal(fakes.imgn.chatRequests.length, 2, "one call per turn, both unstreamed");
					assertUnstreamedWalletCalls(fakes);
				},
				{ apronPort: apron.port },
			);
		} finally {
			await apron.close();
		}
	});
});
