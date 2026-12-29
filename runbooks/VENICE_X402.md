# Runbook: smoke-testing the Venice x402 wallet mode

Goal: verify the wallet path of the Venice provider against the real API — SIWX auth, the
prepaid ledger, and the 402 → top-up → confirm-funded → retry dance — first free, then with
real money on the live bot. Takes about twenty minutes plus Base USDC funding.

## How wallet mode works (what you are testing)

The wallet key is identity, not a per-request payment: every API call carries a fresh
`X-Sign-In-With-X` signature and debits Venice's **internal USDC ledger** keyed to the wallet
address. When the ledger runs dry, the bot tops it up through the x402 dance — a 402
challenge, a signed USDC payment on Base, credit on settlement — and retries the same
request. Failure grammar: **401 = signature problem, 402 = money problem**.

## Credentials: what can and cannot live where

- **`VENICE_API_KEY`** (key mode) — Secret-eligible. Keep a dummy in `.env`; save the real
  key as an instabox Secret scoped to `api.venice.ai` and select it (`instabox secrets set
  VENICE_API_KEY --host api.venice.ai`, then `instabox secrets select <box>` / `push`). The
  proxy swaps the placeholder in the Bearer header in transit. After selecting any Secret,
  Node needs the proxy CA (`NODE_EXTRA_CA_CERTS`, already exported by this box's `.bashrc`).
- **`VENICE_X402_PRIVATE_KEY`** (wallet mode) — **cannot be an instabox Secret.** The Secret
  system delivers a placeholder that a proxy splices into HTTPS headers; SIWX signing happens
  *locally* with the key material itself, before any header exists. A placeholder fails the
  boot's `0x`-64-hex check (the unit crash-loops until the Secret selection is removed), and
  even past that would produce garbage signatures → 401. The real key goes in `.env`
  (git-ignored) or a real env var — the same exception class as `DISCORD_BOT_TOKEN`.

## Preconditions

- An EVM private key you control (`0x` + 64 hex). It only ever signs locally; the boot log
  prints the derived **address**, never the key.
- **USDC, native, on the Base network** (`0x833589fC…02913`) — USDC.e, other chains, or raw
  transfers to a `payTo` address never credit the ledger. No ETH needed: Venice self-settles,
  the payer pays no gas.
- `VENICE_X402_TOPUP_USD` arms the dance (default $5, up to 3× per process; `0` disables).
- Key hygiene: read the key from a file or `.env`, never a shell history line.

## Stage 0 — free: plumbing and the 401 (fake key)

Keep it on ONE line — pasted multi-line continuations can break apart, and a broken
continuation drops every env prefix and boots the real default-profile bot from `.env`
(this happened once; the tell is `profile "default"` in the boot instead of `smoke-test`):

```bash
printf 'hi\n' | CHANNEL=cli OPTCHAT_PROFILE=smoke-test MODEL=venice_ai/deepseek-v4-flash VENICE_X402_PRIVATE_KEY=0x$(printf '11%.0s' {1..32}) VENICE_X402_TOPUP_USD=0 ./node_modules/.bin/tsx src/index.ts
```

Expected: boot prints `venice: wallet 0x… on Base; top-up disabled (VENICE_X402_TOPUP_USD=0)`,
then the turn fails with a **401** — a well-formed key still signs, and an identity problem is
a 401, not a 402. Verified 2026-12-17, the real reply for an unregistered wallet:

```
model_error ("401 \"Wallet user is not allowed to authenticate\"")
```

That wording means the signature was accepted and Venice rejected the *wallet* (its
`X402_USER_NOT_ALLOWED`): the address must be linked with Venice — connect it on venice.ai —
before wallet-mode calls work. If you see this with your real key in Stage 1, that's the fix,
not a key problem. Exit 0. Afterwards: `rm -rf data/profiles/smoke-test`.

## Stage 1 — free: real key, empty ledger, top-up disabled

Same command with your real key in `.env` (where the live bot needs it anyway).
Expected, the pass signal:

```
error: the Venice ledger for 0x<your-address> is empty — fund it with USDC on Base, or set VENICE_X402_TOPUP_USD
```

A **402-shaped** failure means your wallet identity was accepted and nothing was spent. A 401
instead means the key/address is wrong — stop and check. Verified 2026-12-17: the pass reply
reached the chat verbatim as
`model_error ("402: {"message":"the Venice ledger for 0x8C84…846B is empty — fund it with USDC on Base, or set VENICE_X402_TOPUP_USD (0 disables)"}")`,
in 0.8 s. Ledger check anytime — the balance endpoint is itself x402-protected (a bare curl
returns the SIWX challenge, not a balance), so it must be signed. From the repo root:

```bash
set -a; . ./.env; set +a
node --input-type=module -e 'import { VeniceClient } from "venice-x402-client";
const c = new VeniceClient(process.env.VENICE_X402_PRIVATE_KEY, { apiUrl: "https://api.venice.ai", timeoutMs: 0 });
console.log(await c.getBalance());'
```

Expected: `{ balanceUsd: <number>, canConsume: <bool>, minimumTopUpUsd: <number> }`.

## Stage 2 — $5: the full top-up dance, on the live bot

Fund the wallet (exchange withdrawal, **Base**, $5–10 — the challenge enforces a per-top-up
minimum around $5), then:

1. `.env`: real `VENICE_X402_PRIVATE_KEY=0x…`, `VENICE_X402_TOPUP_USD=5`
   (or `0` first for a dry run on the live bot — recommended).
2. `touch .private` && `systemctl --user restart pi-chatterbox`. Boot must show
   `privacy: private`, `venice: wallet 0x… on Base; top-up …`, and the heretic model line.
   (A malformed key crash-loops the unit: `systemctl --user status`, fix `.env`, restart.)
3. **DM the bot.** `journalctl --user -u pi-chatterbox -f` shows
   `[venice] ledger empty; topping up $5.00 via x402 (attempt 1/3)` → confirm-funded pause →
   the reply arrives. With `TOPUP_USD=0`: the chat error names the wallet and the knob,
   nothing spent.
4. **Second DM** = a normal funded turn: no top-up line, a silent debit (a short reply is
   fractions of a cent; the balance debug line shows it).
5. Back to standard: `rm .private` && `systemctl --user restart pi-chatterbox`. The default
   profile/Z.ai pair returns; the shared history stays as it is (one profile by design —
   see README's known consideration).

## Pass/fail summary

| Check | Pass looks like |
| --- | --- |
| Boot line names mode, address, armed spending | `venice: wallet 0x… on Base; …` |
| Fake key → 401; real key, empty ledger → 402-shaped plain-words error | Stages 0–1 |
| Empty + armed → one top-up, confirm pause, one retry, reply delivered | Stage 2, exactly one `topping up` line |
| Funded turn debits silently | Stage 2 step 4, no top-up line, balance drops |
| Spend bounds | Top-up only when armed; at most 3 per process (unit-pinned — don't burn money proving it) |

**Not covered by any smoke** (pinned by unit/e2e against fakes instead): the
cap-exhausted path, the settlement-delay retry (confirm-funded loop), and live Discord
voice bubbles for a wallet-mode reply. Smoke runs on `smoke-test` are removed after each
stage; the live bot's runs share the one real history by design.
