# Runbook: smoke-testing the imgnAI wallet mode

Goal: verify the wallet path of the imgnAI provider against the real API — the proof, the on-site
balance, a de-streamed text call, and the 402 → top-up → confirm → retry dance — first free, then
with real money on the live bot. The Venice twin is `runbooks/VENICE_X402.md`; what differs is on
the wire (`src/imgn-wallet.ts`, and CONTRIBUTING.md → Providers → imgnAI Katana).

## How wallet mode works on Katana (what you are testing)

The same idea as Venice's: the key is identity, every call carries a fresh proof, and an on-site
balance pays. A 402 is still a money problem and a 401 still a signature problem. Katana reserves
a call's cost up front (a floor of $0.052) and refunds what the call does not use. Three things
are not Venice's: the proof is a fixed message naming the network; a top-up names its amount in
the request body and is paid with an x402 **v2** envelope; and x402 text does not stream — the
provider sends `stream=false` and rebuilds the stream. No account or wallet linking is needed.

## Credentials: what can and cannot live where

- **`IMGN_API_KEY`** (key mode) — Secret-eligible, like `VENICE_API_KEY`:
  `instabox secrets set IMGN_API_KEY --host kat.imgnai.com`, then select and push. The value is the
  combined `<api_key>:<api_secret>`.
- **`IMGN_X402_PRIVATE_KEY`** (wallet mode) — **cannot be an instabox Secret**, for Venice's
  reason: signing needs the real key material in this process. The real key goes in `.env`
  (git-ignored) or a real env var.

## Preconditions

- An EVM private key you control (`0x` + 64 hex). It only ever signs locally; the boot log prints
  the derived **address**, never the key.
- **USDC, native, on the Base network** for Stage 1: $1–5. Katana quoted $1 for a $1 discovery on
  2026-12-18; the knob's default is $5. No ETH needed: Coinbase settles, and Base gas is not
  charged in USDC.
- `IMGN_X402_TOPUP_USD` arms the dance (default $5, up to 3× per process; `0` disables).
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
repo root (with your real key in `.env`, add `set -a; . ./.env; set +a` in front):

```bash
IMGN_X402_PRIVATE_KEY=0x$(printf '11%.0s' {1..32}) node --import tsx --input-type=module -e 'const { imgnWallet } = await import("./src/imgn-wallet.ts"); console.log(String(await imgnWallet(process.env.IMGN_X402_PRIVATE_KEY).balance()));'
```

Expected: `0` — the balance in atomic USDC.

## Stage 1 — $1: the full top-up dance, on the live bot

**Never run yet (2026-12-18).** It is the paid retry's first real run. Fund the wallet ($1–5, on
Base), then:

1. `.env`: the private pair on imgnAI (`MODEL_PRIVATE=imgn_ai/<id>` and
   `COMPACTOR_PRIVATE=imgn_ai/<id>`, picked from `IMGN_CATALOG` in `src/providers.ts`), the real
   `IMGN_X402_PRIVATE_KEY=0x…`, and `IMGN_X402_TOPUP_USD=1` for the first run.
2. `touch .private` && `sudo systemctl restart pi-chatterbox`. Boot must show `privacy: private`,
   the `imgn: wallet 0x… on Base; top-up $1.00 …` line, and the imgnAI model line.
3. **DM the bot.** `journalctl -u pi-chatterbox -f` shows
   `[imgn] ledger empty; topping up $1.00 via x402 (attempt 1/3)` → the confirm pause (up to
   60 s: the credit lands on-chain) → the reply, arriving whole rather than as it is written.
4. **Second DM** = a funded turn: no top-up line, a silent debit, and the
   `[imgn] balance remaining` debug line.
5. Back to standard: `rm .private` && `sudo systemctl restart pi-chatterbox`.

If the first run fails, the failure reaches the chat in plain words — `imgnAI refused the top-up
payment (HTTP …)` with the server's reason — and nothing is retried: read it before trying again.
A failed generation is refunded within five minutes, Katana's docs say.

## Pass/fail summary

| Check | Pass looks like |
| --- | --- |
| Boot line names mode, address, armed spending | `imgn: wallet 0x… on Base; …` |
| Throwaway key, empty balance → 402-shaped plain-words error | Stage 0 |
| Empty + armed → one top-up, confirm pause, one retry, reply delivered | Stage 1, exactly one `topping up` line |
| Funded turn debits silently | Stage 1 step 4, no top-up line, balance drops |
| Spend bounds | Top-up only when armed; at most 3 per process (unit-pinned — don't burn money proving it) |

**Not covered by any smoke** (pinned by unit/e2e against fakes instead): the cap-exhausted path,
the settlement-delay retry (the confirm-funded loop), and a live wallet stream — there is none on
Katana: x402 text arrives whole.
