# Runbook: smoke-testing the imgnAI wallet mode

Goal: verify the wallet path of the imgnAI provider against the real API — the proof, the on-site
balance, a de-streamed text call, and the 402 → top-up → confirm → retry dance. Three stages, in
order: **0 and 0b are free** (a throwaway key that holds nothing), and **1 is the first $1**. The
Venice twin is `runbooks/VENICE_X402.md`; what differs is on the wire (`src/imgn-wallet.ts`, and
CONTRIBUTING.md → Providers → imgnAI Katana).

## How wallet mode works on Katana (what you are testing)

The same idea as Venice's: the key is identity, every call carries a fresh proof, and an on-site
balance pays. A 402 is still a money problem and a 401 still a signature problem. Katana reserves
a call's cost up front and refunds what the call does not use — a floor of $0.052 with the
8,192-token cap a turn sends (the summarizer asks for 16,384: $0.074 on
`glm-uncensored-latest-private`). Three things are not Venice's: the proof is a fixed message
naming the network; a top-up names its amount in the request body and is paid with an x402 **v2**
envelope; and x402 text does not stream — the provider sends `stream=false` and rebuilds the
stream. No account or wallet linking is needed.

## Credentials: what can and cannot live where

- **`IMGN_API_KEY`** (key mode) — Secret-eligible, like `VENICE_API_KEY`:
  `instabox secrets set IMGN_API_KEY --host kat.imgnai.com`, then select and push. The value is the
  combined `<api_key>:<api_secret>`.
- **`IMGN_X402_PRIVATE_KEY`** (wallet mode) — **cannot be an instabox Secret**, for Venice's
  reason: signing needs the real key material in this process. The real key goes in `.env`
  (git-ignored) or a real env var — never a shell history line.

## Preconditions

- An EVM private key you control (`0x` + 64 hex). It only ever signs locally; the boot log prints
  the derived **address**, never the key.
- For Stage 1 only: **USDC, native, on the Base network** (`0x8335…2913`) in that wallet — $1–2.
  Not USDC.e, not another chain. No ETH needed: Coinbase settles, and Base gas is not charged in
  USDC.
- `IMGN_X402_TOPUP_USD` arms the dance (default $1 — Katana accepted a $1 top-up; up to 3× per
  process; `0` disables). The most one process can then spend is $3.
- The balance on Katana is its own: a wallet funded on Venice starts at zero here.

## Stage 0 — free: the proof, the de-streamed body and the 402 (throwaway key)

Keep it on ONE line — a broken continuation drops every env prefix and boots the default profile
(the tell is `profile "default"` in the boot):

```bash
printf 'hi\n' | CHANNEL=cli OPTCHAT_PROFILE=smoke-test MODEL=imgn_ai/glm-4-7-flash IMGN_X402_PRIVATE_KEY=0x$(printf '11%.0s' {1..32}) IMGN_X402_TOPUP_USD=0 ./node_modules/.bin/tsx src/index.ts
```

Nothing can be spent: with the top-up disabled, the dance stops before any payment is signed.
Verified 2026-12-18 against the real API. Expected, the boot line:

```
imgn: wallet 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A on Base; top-up disabled (IMGN_X402_TOPUP_USD=0)
```

then the turn fails, in about a second, with

```
run ended without an answer: model_error (402: {"message":"the imgnAI ledger for 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A is empty — fund it with USDC on Base, or set IMGN_X402_TOPUP_USD (0 disables)"})
```

A **402-shaped** failure means three things held on the real wire: the proof was accepted (a
rejected one is a **401**, and a Venice-format one says `X-Sign-In-With-X message must include the
network.`); the de-streamed request body passed validation (a streamed one is a **400**,
`x402_streaming_not_supported`); and the challenge parsed as x402 v2 with a Base entry. Exit 0.
Afterwards: `rm -rf data/profiles/smoke-test`.

The balance route, signed by the same throwaway — free, and `0` is the right answer. From the
repo root (with your key in `.env`, add `set -a; . ./.env; set +a` in front):

```bash
IMGN_X402_PRIVATE_KEY=0x$(printf '11%.0s' {1..32}) node --import tsx --input-type=module -e 'const { imgnWallet } = await import("./src/imgn-wallet.ts"); console.log(String(await imgnWallet(process.env.IMGN_X402_PRIVATE_KEY).balance()));'
```

## Stage 0b — still free: the signed payment, from a wallet that holds nothing (throwaway key)

The same one-liner with the top-up **armed**:

```bash
printf 'hi\n' | CHANNEL=cli OPTCHAT_PROFILE=smoke-test MODEL=imgn_ai/glm-4-7-flash IMGN_X402_PRIVATE_KEY=0x$(printf '11%.0s' {1..32}) IMGN_X402_TOPUP_USD=1 ./node_modules/.bin/tsx src/index.ts
```

Still nothing can be spent: the throwaway address holds 0 ETH and 0 USDC on Base (read on-chain
2026-12-18), so the $1 authorization it signs cannot settle. What it adds over Stage 0 is
everything after the 402: the discovery call, the challenge decoded, the amount guard, the
EIP-3009 signature, and the paid retry — with the facilitator's own answer coming back.

Expected today (verified 2026-12-18; about a second):

```
[imgn] ledger empty; topping up $1.00 via x402 (attempt 1/3)
run ended without an answer: model_error (402: {"message":"imgnAI refused the top-up payment (HTTP 402: {\"x402Version\":2,\"error\":\"Coinbase x402 facilitator POST /settle failed with HTTP 400: failed to unpack result: abi: attempting to unmarshal an empty string while arguments are expected\",\"accepts\":[]})"})
```

That is the **pass signal** for this stage: the facilitator behind Katana took the envelope past
its payload validation and failed at the transfer — which is all a wallet with no USDC can show
(in the published facilitator code, the transfer is simulated only after the signature has been
accepted). The Katana balance stays `0`, nothing is retried, and the failure reaches the chat in
plain words.

If it says instead `… input does not contain the discriminator property "type"`, or
`… discriminator property "type" has invalid value`: the envelope's shape did not match the
facilitator's. On 2026-12-18 that was the authorization's numbers sent as numbers (as Katana's
doc example shows them) instead of decimal strings; the client sends strings now, and it is what
this stage caught. Anything else from the facilitator is the server's own words — read it before
trying again.

**This stage is the gate.** Run it with the throwaway, then — *before funding it* — with the key
you intend to use, which reads the same while that wallet holds no USDC on Base. Go to Stage 1
only when both read as above.

## Stage 1 — $1: the first real top-up

**First run: 2026-12-19, passed.** The wallet held no Katana balance; the bot ran from the
terminal exactly as below, and the dance went end to end on the real API: 402, discovery, a
signed $1 EIP-3009 payment settled on-chain by Coinbase's facilitator (`0xce6d2f5e…ffcf26`), the
credit visible to the balance route within ~150 ms, the same request retried, and a valid turn.
The turn billed **$0.00052** — the $0.052 reserve held, $0.05148 refunded about two seconds later
("actual usage below reserve"), the floor of 0.1 credits. Balance after: $0.99948. To rerun (each
drain costs one top-up; 3 per process):

1. Put the key in `.env` as `IMGN_X402_PRIVATE_KEY=0x…` (not on the command line), then fund the
   wallet with $1–2 of native USDC on Base.
2. First from the terminal, not the live bot, and with the top-up at $1:

   ```bash
   set -a; . ./.env; set +a
   printf 'hi\n' | CHANNEL=cli OPTCHAT_PROFILE=smoke-test MODEL=imgn_ai/glm-4-7-flash IMGN_X402_TOPUP_USD=1 ./node_modules/.bin/tsx src/index.ts
   ```

   Expected: `[imgn] ledger empty; topping up $1.00 via x402 (attempt 1/3)`, a pause while
   Coinbase settles (seconds to the 60 s deadline), then `[imgn] balance remaining $0.9…` and the
   reply, arriving whole.
3. The balance (the one-liner from Stage 0, with your key): a little under `1000000` atomic USDC.
   `/v1/x402/transactions/<address>` names the settlement transaction; find it on a Base explorer.
4. **Second run** = a funded turn: no top-up line, a silent debit, the `[imgn] balance remaining`
   line.
5. Only then on the live bot: the private pair on imgnAI in `.env` (`MODEL_PRIVATE=imgn_ai/<id>`
   and `COMPACTOR_PRIVATE=imgn_ai/<id>`, picked from `IMGN_CATALOG` in `src/providers.ts`),
   `touch .private` && `systemctl --user restart pi-chatterbox`; back with `rm .private` and a restart.

How to read a failure — each one reaches the chat in plain words, and nothing is retried:

| The chat says | It means | Do |
| --- | --- | --- |
| `imgnAI refused the top-up payment (HTTP 402: … failed to unpack result …)` with a **funded** wallet | the transfer could not be simulated | Check the wallet holds *native* USDC on Base, not USDC.e or funds on another chain. |
| `… failed to unpack result …` or `FiatTokenV2: invalid signature` with native USDC present | see the note below | Nothing was lost; check the balance on a block explorer. | |
| `the imgnAI top-up for 0x… has not landed yet — retry the message in a moment` | the credit did not show within 60 s | Check the balance; if it has landed by then, the next message is a funded turn. |
| `… still refuses paid requests after a top-up — check the wallet on Base` | the retry met a 402 after a top-up | Check the balance and the transactions route. |

**Bound:** at most 3 top-ups per process, $1 each here — the most one run can spend is $3, and
only the first should ever be needed.

## A note for Stage 1, if it fails oddly

**Resolved by the 2026-12-19 run.** The day before, through the public Base RPC reachable from
the dev box, the `ecrecover` precompile recovered the throwaway wallet from the client's digest
and signature — while USDC's own `permit` and `transferWithAuthorization` simulations rejected
that same signature, with a domain separator equal to the contract's `DOMAIN_SEPARATOR()`. Stage
1 then settled on-chain anyway: the real contract accepts the signature, and those two simulation
answers from that RPC were not to be trusted. If a future run fails with `FiatTokenV2: invalid
signature`, re-check the wallet's balance on a block explorer before believing it.

## Pass/fail summary

| Check | Pass looks like |
| --- | --- |
| Boot line names mode, address, armed spending | `imgn: wallet 0x… on Base; …` |
| Stage 0: throwaway key, top-up disabled | 402-shaped plain-words error naming the knob; nothing spent |
| Stage 0b: throwaway key, armed | `refused the top-up payment (HTTP 402: … failed to unpack result …)`; balance still 0 |
| Stage 1: empty + armed + funded | one `topping up $1.00` line, a settle pause, the reply; balance just under $1 |
| Funded turn debits silently | Stage 1 step 4, no top-up line, balance drops |
| Spend bounds | Top-up only when armed; at most 3 per process (e2e-pinned across five turns) |

**Not covered by any smoke** (pinned by unit/e2e against fakes instead): the cap-exhausted path,
the confirm-funded timeout, and a live wallet stream — there is none on Katana: x402 text arrives
whole.
