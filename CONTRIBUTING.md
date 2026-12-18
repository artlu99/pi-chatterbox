# Contributing to pi-chatterbox

`pi-chatterbox` — durable personal agent: `@earendil-works/pi-durable` keeps runs and checkpoints, `pi-optchat` keeps a summary-tree memory, behind a pluggable chat transport (CLI, Discord, Apron, Telegram and Slack), on Z.ai's GLM Coding Plan by default (a `.private` sentinel file flips the whole model pair to Venice's private tier — see [Providers](#providers)). Git repo, branch `main`. No build step, no linter. `bun run test` runs the tests on Node's built-in runner; `bun run test:e2e` drives the live path against fakes.

This is the manual for anyone changing the code, person or agent: how to run and test it, how every subsystem is wired, and the measured decisions and traps behind each. `README.md` is the tour for someone living with it; `TODO.md` lists the done and the open work.

`AGENTS.md` is deliberately **not** in the repository. It is git-ignored and holds only notes about one machine — its paths, units and accounts, and what was seen live on it — which are not repo content. Anything reusable belongs in this file, not there. This manual moved out of it on 2026-12-18.

## Ground rules

Each was learned the hard way; the linked section has the story. Read the section you are about to touch before you touch it.

- **The user allowlist is mandatory** on every transport. Whoever can message the agent can run shell commands on its machine. → [Transports](#transports)
- **One process per profile database, always.** A second writer latches its harness; the boot lock refuses it first. → [One process per profile database](#one-process-per-profile-database)
- **Leave the storage and the boot order alone**: one hand-opened SQLite connection for Pi Durable and OptChat, and memory → persona → coding tools → `optchat` → `Harness.open`. → [Storage and boot order](#storage-and-boot-order)
- **The model never learns which channel a message came from**, and the shape a reply takes is the channel's choice, never the core's: a capability is an optional member or a declared flag in `src/transport/types.ts`. → [Several channels in one process](#several-channels-in-one-process)
- **Keep `zai` replaced** by the Coding Plan provider over the Anthropic Messages protocol, and keep `zaiProvider()` setting the URL on each model. → [Z.ai](#zai)
- **Never add `declare module "discord.js"`** anywhere: an ambient declaration turns every discord.js import into `any`. → [Transports](#transports)
- **Never un-ignore a voice file.** `*.safetensors` and `tensors/` are in `.gitignore` because a working-tree snapshot once captured 115 MB of them. → [Voice](#voice)
- **The service runs the plain runner, never the watcher**, and an edit under `src/` applies only on restart. → [Running as a service](#running-as-a-service)
- **Before you call it done**: `bun run typecheck`, `bun run test`, `bun run test:e2e`. `tsx` does not type-check, so a green start proves nothing about types. → [Testing](#testing)
- **Do not report the provider, the memory pipeline or the Discord transport as fully verified.** The live path is tested against fakes; what is still unverified is listed under Testing, "Never exercised". → [What the tests prove](#what-the-tests-prove)

## Setup and commands

- **Bun manages the packages, Node runs the code.** `bun install` writes `bun.lock`. There is no `package-lock.json` and no `.npmrc`, and neither should come back: Bun resolves pi-optchat's optional peer range of pi-durable `~1.5 || ~1.6` by itself, where npm needed `legacy-peer-deps`, and pi-durable must not be downgraded to "fix" it. The scripts call `tsx`, `tsc` and `node` directly, and `bun run` executes them with the real Node on the PATH (verified on Bun 1.4.4); don't rewrite them as `bun src/…`. Bun blocks `protobufjs`'s post-install notice; nothing needs it.
- Node **26+** (declared in `engines`, bumped from 22.13 on 2026-12-16 — 26 "Lithium" is LTS since 2026-10-28, EOL 2029-04): `node:sqlite` is stable on 26 (no ExperimentalWarning) and ES2025 stdlib (`Promise.try`, `RegExp.escape`) is available, though tsconfig still targets ES2024. Verified with Bun-installed dependencies on 26.15.0: typecheck, the tests and the smoke tests.
- `bun run start` runs `tsx watch src/index.ts` (since 2026-12-15): a change to any imported file under `src/` restarts the process on the same profile, Ctrl+C stops it; `persona/` and `.env` are not imported, so they never trigger a restart (persona files are read on every request and never need one; a changed `.env` applies on the next start). The watcher also restarts on **any stdin data** and **stays alive after the script exits**, so it fits neither the CLI channel (every typed line would restart the bot) nor a piped one-shot run. Use the plain runner for those, `./node_modules/.bin/tsx src/index.ts`, which is what the smoke tests below use.

`CHANNEL` is `cli` when unset (`.env.example` sets `discord`); it names one channel or several (`"discord,apron"`), each loaded on demand — `discord` loads `src/transport/discord.ts` (and discord.js), `apron` loads `src/transport/apron.ts`, `telegram` loads `src/transport/telegram.ts`, `slack` loads `src/transport/slack.ts`.

`.env` is loaded by Node's own `process.loadEnvFile()` from `index.ts` (no dotenv, no `--env-file` flag, and `bun run` does not inject it either; the hand-rolled `src/env.ts` was deleted 2026-12-16); real environment variables win over the file, a missing file is skipped, inline ` # comments` after unquoted values are comments and quoted values keep their `#` — the same semantics the old parser pinned (an earlier version kept the comment in the value, silently disabling `OPTCHAT_SEARCH` and the summary pacing). A repeated key in the file: last wins.

The plain runner exits cleanly on stdin EOF. CLI-only commands: `/prompt` (persona and system-prompt sections, in order) and `/memory` (the memory view).

## Testing

Three layers: the unit tests, the end-to-end suite against fakes, and the smoke tests. All run through `tsx` on Node's built-in runner, and none of the first two needs a key, a server or the network.

### Typecheck and unit tests

- `bun run typecheck` (`tsc --noEmit`) and `bun run test` (239 tests; the two that read a key touch no network). `tsx` does not type-check, so a green start proves nothing about types. One test: `node --no-warnings --import tsx --test --test-name-pattern="Bearer" src/providers.test.ts`.
- `skipLibCheck` stays on: pi-ai's generated `*.models.d.ts` do not type-check (upstream). Nothing to fix here.

### End to end, against fakes

`bun run test:e2e` (`e2e/`, ~25 s, no network; kept out of `bun run test` so the unit suite stays fast): the real `src/index.ts` as a child process against fakes in `e2e/fakes.ts` — a fake Discord (gateway WebSocket + REST on one port; discord.js connects wherever `/gateway/bot` answers, reached via the `DISCORD_API_BASE` env seam in the transport), a fake Z.ai (Anthropic Messages SSE at `ZAI_ANTHROPIC_BASE_URL`, canned thinking+text blocks; summarizer requests are routed by their `system` prefix), a fake PocketTTS (`POST /tts` → a tiny WAV), a fake Apron (the `/ws` WebSocket and the upload write URL on one port, via `APRON_URL`) a fake Telegram (the Bot API on one port, via `TELEGRAM_API_BASE`), a fake Slack (the Web API, the file host and Socket Mode on one port, via `SLACK_API_BASE`) and a fake Venice (OpenAI SSE + the SIWX and x402-ledger front doors, reached via `VENICE_BASE_URL`, in `e2e/fakes.ts`).

Scenarios: a full turn end to end (stranger refused by the allowlist, the real prompt carries the persona and the inbound text, the reply arrives through journal + sweep, the summarizer's canned line gates turn 2's prompt, the delivery cursor moved, a second writer on the profile refuses naming the pid, SIGTERM exits 0); voice-first delivery with the real ffmpeg OGG on the wire and the voice-gate fallback to text for a link; journal redelivery — a reply committed while the fake Discord 500s is delivered by the next boot's sweep, without a cutover re-baseline; two channels at once (`CHANNEL=discord,apron`) — a reply asked on Discord lands on Discord and Apron, one asked on Apron on Apron, and one synthesis goes out as Discord's OGG and Apron's MP3 at the same time — and what is on the wire towards Apron is the contract's: each post's request id is the reply's key finished with a digest of what it posts, and a reply quotes the message it answers only on the channel that message came from; what arrived on Apron while the agent was down — a first boot takes a baseline and asks the model nothing, three messages sent while it is down come back as **one** turn on the next boot (one model request carrying all three in order, one reply, the cursor moved), and a third boot replays nothing; the voice service down (its URL on a dead port) — a speakable reply arrives as text on Discord and Apron alike, and nothing hangs; a thumbs-up on the agent's own voice reply on Apron — registered, not answered: no turn, no post and no typing, and the owner's next message in that room is the turn that is told, once, as the set ended up and with the words that were spoken (which are nowhere on the wire), while a stranger's, one on the owner's own message and one taken back before the turn are never told; the same thumbs-up on the agent's own voice reply on Discord, through discord.js's own reaction handling — registered, not answered, told once at the next message in that chat with the words that were spoken, a stranger's and one taken back never; a run shown live on Apron (`FakeApron({ liveText: true })`, the fake model pacing its reply so the thinking is committed while the run is on: one message holding the trace, which the voice reply settles with one save); and three Venice scenarios (`e2e/venice.test.ts`): a key-mode turn with the Bearer on the wire, an empty wallet ledger topped up over x402 mid-turn (the retry signs a fresh SIWX header; exactly one signed payment; the reply delivered), and a disabled top-up failing in plain words with nothing spent; Telegram and Slack at once (`e2e/channels.test.ts`, `CHANNEL=telegram,slack`) — a stranger refused on each, what arrived before the start dropped, a reply asked on either answered there and mirrored to the other, one synthesis as Telegram's OGG voice note and Slack's MP3 file through the three-step upload, a Slack thread answered in its thread, two Telegram messages arriving together answered in order, typing ended with the last turn, each channel's rendering note in the prompt, and a refused credential on either failing the boot in plain words with no token printed.

Facts the fakes pin that cost a round trip: discord.js 14.28's `MessageFlags.IsVoiceMessage` is 8192 (1<<13) in `payload_json`, and it sends attachment duration as `duration_secs` (whole seconds); OptChat's memory view and the transports' turn context land in the request's `messages`, not the `system` param — assert against the whole request body; the OpenAI SDK appends `/chat/completions` to the model's baseUrl, so a fake Venice URL must carry the `/api/v1` suffix like the real default; Telegram's `reply_parameters` is an object in a JSON body and a JSON string in multipart (the fake takes both); and a fake's ids must fit a double's integers — Telegram sends ids as numbers, and snowflake-sized ones rounded every test user onto the bot's own id.

`spawnBot` takes `extraEnv` (merged last, so scenarios set MODEL/VENICE_* over the defaults) and `modelPort` is optional.

The fakes also run on their own — `bun run fakes` (`e2e/serve-fakes.ts`) prints the environment that points the bot at them, and `--refuse` has the model, Discord and Apron refuse a credential as the real services do: the offline form of the smoke tests below.

The suite cleans up its `data/profiles/e2e-…` profiles itself; never `rm -rf data` (the live bot's profile).

### Smoke tests

**Offline first.** `bun run fakes` (`e2e/serve-fakes.ts`) runs the e2e fakes on their own — no server, no key, no network — and prints, as `export` lines on stdout, an environment that points the bot at them. A variable already set wins over `.env`, so nothing reaches a real server while they are. Telegram and Slack can be driven without either's app: with the bot on `CHANNEL=telegram,slack`, `curl 'http://127.0.0.1:<port>/say?text=hi'` is a DM from the owner on whichever fake listens on that port (both are in the printed environment; `chat=` names a listed Telegram chat, `channel=` a Slack channel or DM):

```bash
bun run fakes > /tmp/opencode/fakes.env &      # stays up until stopped; --refuse makes every server refuse its credential
. /tmp/opencode/fakes.env
printf 'hi\n' | CHANNEL=cli OPTCHAT_PROFILE=smoke-test ./node_modules/.bin/tsx src/index.ts
```

Expected: `model zai/glm-5.4 → http://127.0.0.1:<port>`, `[cli/cli] replied in 0.1 s`, `assistant: ack: <chat>` — a whole turn, the memory pipeline included, with nothing leaving the machine; `/prompt` and `/memory` work the same way. With `bun run fakes --refuse` the three sign-in checks below pass offline too, each fake imitating what its real service answered on the date given at the code: `printf '' | CHANNEL=discord OPTCHAT_PROFILE=smoke-test DISCORD_BOT_TOKEN=bogus ./node_modules/.bin/tsx src/index.ts` prints `Error: Discord rejected DISCORD_BOT_TOKEN. Reset the token in the Developer Portal …` and exits 1; the same with `CHANNEL=apron APRON_TOKEN=bogus` prints `Error: Apron refused the token (Session expired; sign in again). …` and exits 1; the same with `CHANNEL=telegram TELEGRAM_BOT_TOKEN=bogus` prints `Error: Telegram rejected TELEGRAM_BOT_TOKEN. Make a new one with @BotFather …`, and with `CHANNEL=slack SLACK_BOT_TOKEN=xoxb-bogus SLACK_APP_TOKEN=xapp-bogus` prints `Error: Slack rejected SLACK_BOT_TOKEN. Reinstall the app …`, each exiting 1; and `hi` on the CLI answers `run ended without an answer: model_error (401 {"error":{"message":"token expired or incorrect"}})`. Remove `data/profiles/smoke-test` afterwards, as below.

**Against the real services.** The only thing they add is proof that the real endpoint answers a bad credential as the fakes imitate; each command touches its service once, unauthenticated.

`CHANNEL=cli` is spelled out because `.env.example` makes Discord the default channel. These call the plain `tsx` runner, not `bun run start`: its watcher would restart on the piped input itself and then stay alive.

```bash
printf '/prompt\n' | CHANNEL=cli OPTCHAT_PROFILE=smoke-test MODEL=zai/glm-5.4 ./node_modules/.bin/tsx src/index.ts
printf 'hi\n' | CHANNEL=cli OPTCHAT_PROFILE=smoke-test ZAI_API_KEY=dummy MODEL=zai/glm-5.4 ./node_modules/.bin/tsx src/index.ts
printf '/memory\n' | CHANNEL=cli OPTCHAT_PROFILE=smoke-test ZAI_API_KEY=dummy MODEL=zai/glm-5.4 ./node_modules/.bin/tsx src/index.ts
```

Expected: run 1 prints `model zai/glm-5.4 → https://api.z.ai/api/anthropic`, then lists `persona/SOUL.md`, `persona/IDENTITY.md`, `persona/ROLE.md`, then `optchat` (no key, no request sent); run 2 answers `run ended without an answer: model_error ("401 {"error":{"message":"token expired or incorrect"…` (Z.ai's invalid-key reply: the request reached its Anthropic endpoint and the Bearer header was read); run 3 prints a `<chat>` view containing run 2's exchange. All exit 0. The `node:sqlite` ExperimentalWarning is noise. On a box with `POCKET_TTS_URL` set, every CLI run also logs `voice replies: POCKET_TTS_URL is set, but channel "cli" cannot deliver audio; voice off` — expected: voice is gated on the transport's `voice` flag (index.ts). Behind a TLS-intercepting proxy (an instabox box with a Secret selected for api.z.ai) run 2 additionally needs `NODE_EXTRA_CA_CERTS` pointing at the proxy's CA: without it the request fails with `UNABLE_TO_VERIFY_LEAF_SIGNATURE` instead of the 401. Afterwards `rm -rf data/profiles/smoke-test`: every run creates that profile's database, and dummy-key runs leave the 401 in its memory — and the default profile is the live bot's, so never `rm -rf data` while the service runs. The smoke runs pin `OPTCHAT_PROFILE=smoke-test` because of the profile lock (see the one-process rule): a default-profile run while the bot is up refuses to start instead of latching.

With `MODEL=venice/deepseek-v4-flash` instead of zai, run 1's boot additionally prints `venice: no credential set — set VENICE_API_KEY or VENICE_X402_PRIVATE_KEY` and `model venice/deepseek-v4-flash → https://api.venice.ai/api/v1`; run 2 with `VENICE_API_KEY=dummy` answers `model_error ("401 \"Authentication failed\"")` — Venice's invalid-key reply: the request reached api.venice.ai and the Bearer was read (2026-12-16). A Venice Secret selected behind that proxy brings the same `NODE_EXTRA_CA_CERTS` requirement as for Z.ai (see [Running as a service](#running-as-a-service)).

The Discord login path without a token (plain runner again, same reason):

```bash
printf '' | CHANNEL=discord OPTCHAT_PROFILE=smoke-test DISCORD_ALLOWED_USER_IDS=1 DISCORD_BOT_TOKEN=bogus MODEL=zai/glm-5.4 ./node_modules/.bin/tsx src/index.ts
```

Expected: `Discord rejected DISCORD_BOT_TOKEN…` and exit 1. A missing `DISCORD_BOT_TOKEN` or `DISCORD_ALLOWED_USER_IDS` fails earlier, in the transport's constructor, before the profile is opened; a rejected login comes after `Agent.open()`, so it leaves an empty smoke-test profile database behind (harmless, removed with the profile; reused next time). A well-formed fake token reaches Discord's API once, unauthenticated, and fails the same way.

The Apron sign-in path with a bogus token (plain runner; needs a running Apron server — its address is the `APRON_URL` of `.env`, spelled `ws://HOST:PORT/ws` below; no real address is kept in this repository):

```bash
printf '' | CHANNEL=apron OPTCHAT_PROFILE=smoke-test APRON_URL=ws://HOST:PORT/ws APRON_TOKEN=bogus APRON_ALLOWED_USER_IDS=1 APRON_ROOM_IDS=general MODEL=zai/glm-5.4 ./node_modules/.bin/tsx src/index.ts
```

Expected: `Error: Apron refused the token (Session expired; sign in again). Mint a fresh one…` with the server's `-32001` as its `cause`, and exit 1 — apron-go's answer to a token it does not know, so the `auth` frame reached the server and was read (checked live 2026-12-17). A missing `APRON_URL`, `APRON_TOKEN`, `APRON_ALLOWED_USER_IDS` or `APRON_ROOM_IDS`, or a URL without `ws://`/`wss://`, fails earlier, in the transport's constructor, before the profile is opened. A refused token is never retried — the server leaves the socket open, so the transport closes it and stays closed.

The suites drive the whole live path against canned fakes, so they verify the plumbing and not the real services' behavior; this is what has since been seen on the real ones (2026-12-18, unless dated). **A real completion from Z.ai:** 204 assistant entries and 49 answered turns in the live profile, 10 of them on the day's code with no failure. **The real summarizer at work:** 210 summary lines since it took over on 2026-12-16, every one within 512 bytes, 176 of them cut short with the marker, none empty — the 7 over-limit lines in the tree predate it, and a node with a newline inside is a short line the library kept whole and never sent to a summarizer (`core/memory.js`: a source of at most 512 bytes skips the compressor). **Most of a live Discord session:** the gateway's login with the transport's full intent set, voice replies delivered, a 👍 on the agent's own voice reply registered and told once at the next turn, a gateway drop recovered on its own (13:28 UTC), a Discord message's reply mirrored to Apron (13:30 UTC), and the voice bubble's rendering with its waveform (owner, 2026-12-17). **Telegram live:** from 2026-12-18 21:26 UTC the real bot answers @pi_chatterbox_bot's DMs (`CHANNEL=discord,apron,telegram`) — sign-in, `/start`, three turns (the first 19.3 s on the memory catch-up), voice notes of 15 s, 3 s and 7 s of audio — with nothing in the log but replies. **Apron's live text rendered:** in the web client build the server serves, in Chromium and Firefox against a private aprond with a throwaway account, and by the owner in the live room.

Never exercised: a real Slack workspace, beyond a refused credential — Socket Mode against slack.com, the `markdown` block, the three-step upload, a `disconnect` frame; Telegram beyond its first live day (since 2026-12-18: sign-in, DM turns, voice notes) — a group or forum topic, a 429, the privacy-mode path; Discord's rate limits (a 429, and how discord.js backs off — nothing here can force one); Safari's engine rendering the live text (it needs system libraries this box lacks); and the Venice wallet's funded paths (the Venice section). Do not report the memory pipeline or the Discord transport as fully verified.

### Testing without real servers

Three tiers, cheapest first. Nothing in this repository's tests or smoke commands needs a real server, and none names one: every endpoint is an environment seam (`ZAI_ANTHROPIC_BASE_URL`, `DISCORD_API_BASE`, `APRON_URL`, `POCKET_TTS_URL`, `VENICE_BASE_URL`), and the rule is that no test or documented command ever carries a real address.

1. **Fakes.** `bun run test` (239), `bun run test:e2e` (16 scenarios: the real `index.ts` against the fakes in `e2e/fakes.ts`, no network) and `bun run fakes` (the smoke tests above, and the bot by hand). Everything that is this code's own logic is proven here.
2. **The real server software, run privately.** For a wire fact a fake cannot prove — live text on 2026-12-18, the request-id memory and the inclusive `after` on 2026-12-17 — run the real `aprond-tokens` on loopback with throwaway accounts. `e2e/aprond.private.toml` is the whole recipe and holds no secret (the server writes fresh tokens at each start); `e2e/aprond-say.mjs` speaks as the test user:

   ```bash
   mkdir -p /tmp/aprond-private && cd /tmp/aprond-private                         # its paths are relative to here
   /path/to/aprond-tokens --config /path/to/pi-chatterbox/e2e/aprond.private.toml &  # accounts: tester, tracebot
   node /path/to/pi-chatterbox/e2e/aprond-say.mjs "hello"                          # prints the message id
   ```

   The bot against it, in another shell: `CHANNEL=apron OPTCHAT_PROFILE=private-apron APRON_URL=ws://127.0.0.1:18080/ws APRON_TOKEN_FILE=/tmp/aprond-private/tokens/tracebot APRON_ALLOWED_USER_IDS=tester APRON_ROOM_IDS=general ./node_modules/.bin/tsx src/index.ts` — a throwaway profile, removed afterwards. It takes a built server binary (`aprond-tokens` from the Apron server sources); set `static-dir` in the config to a web client build to watch a room in a browser. Run as written on 2026-12-18: the server up from the file, three `say` runs without colliding, one bot turn answered in voice (the helper's first version numbered its requests `say-1…` and the third run was refused as a reused id — the server keeps each account's latest ids across connections — so it uses random ids, as the transport does). It cannot stand in for Discord, Z.ai or Venice, which are hosted.
3. **The real hosted services, rarely.** The one check a fake cannot give: how the real endpoint answers a bad credential. Each command under "Against the real services" touches its service once, unauthenticated.

What the fakes cannot pin stays listed under "Never exercised", whichever tier ran.

### What the tests prove

The suites drive the real `src/index.ts` against fakes, so the plumbing is verified — the journal, the memory pipeline, the delivery sweep and the wire format towards each channel. What they cannot prove is how the real services behave beyond a refused credential; the paragraph "Never exercised" above lists what has never been. Do not report the provider, the memory pipeline or the Discord transport as fully verified.

## Decisions on record

Two dead ends, so that nobody walks into them again:

- Packages installed with `pi install npm:…` (extensions of the interactive Pi coding agent) do not load into a pi-durable host by themselves: pi-durable has its own extension format (earendil-works/pi#10386). A bridge exists since 2026-11 — `@elflodge/pi-durable-extension-adapter` runs coding-agent extensions unchanged inside pi-durable conversations, on Pi's own loader in worker threads — but it brings the whole coding-agent package and needs the Harness opened with an explicit `settings.extensions` list. Not taken up: nothing here needs a coding-agent extension yet; spike it when one is wanted (see "The pi ecosystem" under References). Only packages exposing a Pi Durable entry point fit as they are, as `pi-optchat/durable` does.
- Chat integrations were evaluated, don't redo it without new evidence. `@chat-adapter/discord` (Vercel Chat SDK) is well maintained but a poor fit: it drops a message that arrives while a handler is busy, truncates outgoing text at 2000 characters, requires the app's public key and a state adapter even for gateway-only use, and makes the privileged Message Content intent mandatory. `pi-durable-bot` ("Pots") is a complete alternative app on pi-durable, not a library, and needs Node 24.

## Wiring — order and identity matter

The core is `src/agent.ts`.

### Storage and boot order

- One SQLite connection for Pi Durable **and** OptChat. It is opened by hand (`new DatabaseSync` plus the three pragmas chord's `openNodeSqliteDatabase` applies) because OptChat's `SqliteStore` needs a synchronous `read` on the same connection and the adapter's handle is `protected`. Do not swap in `openNodeSqliteStorage()`.
- Boot order: build the memory, install the **persona** extension first, then the coding tools, then `optchat`, all before `Harness.open`; `attach()` after it, then `resume()`, then `harness.root()`. `settings.compaction.enabled` is `false`: OptChat's summaries replace compaction.

### Profiles: one memory per database

- OptChat binds to the root conversation only, one memory per database. So a **profile** (`OPTCHAT_PROFILE`, default `default`) is `data/profiles/<name>/agent.sqlite` plus one endless conversation. All chats on a channel share it; there are no per-chat conversations, by design.

### The memory pipeline

- **Summary pacing** (code constants in `src/index.ts`: `SUMMARY_JOBS` = 4, `SUMMARY_RETRY_MS` = 60_000 → `openMemory`'s `jobs`/`retryMs`; tuning is code, not env, since 2026-12-16): every settled message over 512 bytes is one summarizer call, plus pairwise tree merges — and the pump builds the **whole tree eagerly** (`queueParent` runs on every built node; the view budget only decides what the view *shows*), so each message costs ~2 summarizer calls for the life of the log — and failed builds re-fire whole bursts every `retryMs` with up to `jobs` in flight. All small, so the plan's **token** quota barely moves while its **requests-per-minute** limit trips (Z.ai 429 code 1302) — the 2026-12-15 storm. 4 / 60000: concurrency is cheap once builds *succeed* (each is one long request, not a burst), so 4 drains a backlog about twice as fast; the storms were many short **failed** requests.
**Summaries are written by our own summarizer, not by COMPACT** (`src/summarize.ts`, since 2026-12-16). pi-optchat's COMPACT prompt was the ocean-boiler: on glm-5.3-flash a real root merge (two ~500 B lines plus a 13 KB view) cost 25,000–41,000 output tokens and 4–9 minutes. Read off the wire: 41% of the thinking was hand byte-arithmetic against its 512-byte ruler, the rest re-derivation that its own task invites ("take details from the view") under "avoid omissions".

Measured: glm-5.4 10k–19k, glm-5.3 29k–44k — no plan model runs it economically; a brevity plea made it worse (33k); dropping the view or banning byte-counting changed nothing; **the prompt itself did**: the same model on the same task with one plain sentence, ~1,200 tokens and ~11 s.

The 5-arm matrix (minimal, terse, front-load, both, +STE100): terseness is the lever, front-loading orders the head so a cut is safe, STE100 adds nothing and causes no churn. The shipped prompt is the terse + front-load arm, verbatim.

The model is told **nothing about length or shape** — `asLine` flattens newlines, drops list markers and cuts to 512 bytes at a word boundary, whole characters only, marking the cut with ` …`, so a front-loaded line stays a usable index and `zoom` has the rest.

The thinking level comes from `reasoningFor`, the reference wrapper's clamp (never "no level", which on Z.ai means thinking on). Its 16,384 `maxTokens` is a backstop at 6× the largest measured reply, not a budget — the old 32,768 cap cut legitimate work. Verified through the module on the captured tasks: root merge 17–20 s / 1.4–2.7k tokens, mid merge 7 s / ~500.

COMPACT survives only for a message **with images** (its task attaches them), under the constants above it in `agent.ts`. Failure semantics stay pi-optchat's own: no text → `Refused`, so the node keeps its start; anything else → a plain error, so a 429 storm delays summaries (`retryMs`) instead of degrading them for good. Retryable errors are asked again twice with backoff first. All of it is pinned by tests in `src/summarize.test.ts`.
**A reply waits on the memory pipeline** (`memory.settle` in optchat's `beforeRequest`): a request's run does not reach the model until the summary tree has built every part of its view (or everything pending has failed) — no timeout, minutes with a failing backlog. That, not the model call, was the "bot hangs forever but logs every 2 s" of 2026-12-15: the settle gate sat behind the compactor storm above.

Restarting doesn't clear it (the backlog is in the DB), and a message that arrives mid-run **queues but is not re-admitted after a restart** — pi-durable places a submission only at admission time, so a queued input stays orphaned until the next admission; re-send it.

**So boot waits for it** (since 2026-12-16): `Agent.open` ends with `waitForMemory` (`src/readiness.ts`, pinned by tests) — the bot comes online only once the view is ready, and shows *offline* rather than typing for minutes. The pump already starts at open (`Memory`'s constructor calls `schedule()`), so the drain begins at boot, never at the first turn. The wait is capped by the `READY_TIMEOUT_MS` constant in `src/index.ts` (5 min), and a memory whose builds are failing still comes online.

Log lines, between `persona:` and `agent up`: `memory: catching up (N pending)…` — or `(merges due)`, because `pending` counts unbuilt messages only and a merge the view needs is work too, so the gate keys on `!memory.ready`, the same condition `settle` waits for — then `memory: ready in X s` | `… still catching up after X s (…); coming online anyway` | `N summaries`/`merges still unbuilt (why); coming online with placeholders — they retry in the background`. A silent boot means the view was already ready.
- **Hot-restart thrash (watch mode only; the service runs the plain runner)**: `tsx watch` SIGKILLs 5 s after SIGTERM (hardcoded in tsx, no flag) — shorter than any giant merge — so a hot change during a drain kills up to `jobs` in-flight builds (their tokens are lost; completed nodes persist, each build commits). With edits every few minutes the same giants get killed and restarted and may never finish: batch edits during a backlog, or restart via `systemctl`.
- The boot log line `Compactor N+1: 429 …` then a longer `summary usage` is the designed self-heal (429s are retried; the plan's requests-per-minute limit trips at code 1302).

### Models and the privacy switch

- `MODEL` and `SYSTEM_PROMPT` are re-applied to the profile on every boot; an unset `SYSTEM_PROMPT` clears what an earlier start stored. `MODEL` and `COMPACTOR_MODEL` are checked in `resolveModels()` before the database is opened, against what their providers serve, and the error lists them, so a bad one writes nothing.
- **Model choice lives in `.env`, not code** (since 2026-12-16; `src/model.ts`): `MODEL`/`COMPACTOR_MODEL` (standard pair) and `MODEL_PRIVATE`/`COMPACTOR_PRIVATE` (private pair), selected by the **`.private` sentinel file next to `.env`** — existence only, `/.private` git-ignored, path overridable via `PRIVATE_SENTINEL` (the test/e2e seam). The sentinel only picks which variable names are consulted: a missing variable for the active path fails the boot with an actionable message, an unset `COMPACTOR_*` falls back to that path's conversation model, and a set `MODEL_PRIVATE` without the sentinel is never picked up silently — crossing the privacy boundary is the sentinel's job alone.
- **The sentinel is re-checked per turn** (owner decision 2026-12-16, final — one shared history, profile selection reverted): `Agent.applyModelPair` runs before every turn; touching/removing `.private` flips the pair (`MODEL`/`COMPACTOR_MODEL` ↔ `MODEL_PRIVATE`/`COMPACTOR_PRIVATE`) on the next turn, e2e-pinned both directions with flip lines `privacy flip: model …, compactor …`. A flip that cannot resolve (variable unset, model retired) fails that turn with the boot-style reason; the old pair keeps serving. **Boundary (2026-12-17):** the flip applies to the next *run* — pi-durable reads the model from stored state at request time and batches queued inbox inputs into one run, so a message queued while a flip lands can be served by the other pair. The drain (next bullet) shrinks this to the admission race; only the drain bound's expiry reconfigures a run's later tool rounds mid-flight.
**The swap is drain-then-swap** — the wrong-compactor hole stays closed without era-stamping: on a flip, `applyModelPair` first waits (bounded by the settle window) for the pump's pending builds to finish **under the old compactor** (`memory.settle()` raced against `settleMs`), and only then swaps `active.compactor` and `root.configure`s the conversation model. The flip is the only place the compactor box changes, so a private-era message is never summarized by the standard compactor unless its build was still pending when the flip's bounded drain gave up (a wedged old provider — the pathological case).

Since 2026-12-17 the drain also awaits `harness.waitForIdle` under the same bound, so the `configure` lands between runs and queued messages keep the era they were sent in — past the bound (a run longer than `settleMs`), configure can still land mid-run and swap that run's later tool rounds.

The boot `active` object is the same one the summarizer closures captured; the constructor must receive it, not copy it (a copy made the flip a no-op for summaries — caught by the e2e).
- **History leakage across eras is a known consideration, accepted by the owner.** One profile means one shared tree: private-era summaries ride the view to Z.ai after a flip back, and `zoom`/`search` can pull private originals into a standard-era context. Strict separation is *operational*, not code: a distinct OS user + separate checkout with `chmod 700` on its data (safe from other users, **not from `root`**).

### A turn, end to end

- Shutdown: `forwarder.stop()` first (an in-flight sweep finishes while the transport can still send), then `index.ts` awaits the message handlers already running, then `Agent.close()` (wait for idle, drain, settle, close). Local commands are async too, so skipping that wait loses their output; closing the harness right after a run also races OptChat's idle hook (`could not reset the context: Session is closed`). A second SIGINT/SIGTERM exits at once (code 130); interrupted work resumes on the next start. Signals are registered from the first line of `main()` (2026-12-17): before the graceful stop exists — anything up to the agent being open, including the boot-time memory catch-up — they exit 130 at once with a logged line, so a `systemctl stop` during a slow boot no longer hard-kills silently.
- Inbound idempotency key is `transport:chatId:messageId` (the durable `requestId`).
- The transport is **constructed** before `Agent.open()`, so a bad channel configuration (missing token or allowlist) fails before the profile database is opened, and `start()`ed after it, once the agent exists to answer. Its optional `context` string (how the channel renders, how long replies may be) is handed to the agent as `turnContext` and appended to OptChat's `afterView` on every request.

### Several channels in one process

**Several channels in one process** (since 2026-12-17): `CHANNEL` may name several (`"discord,apron"`) over the one profile — one memory, one identity, and the two-writer rule is untouched (it is still one process). A message's channel is the prefix of its requestId, and **every reply goes to every transport at once** (`Forwarder.everywhere`): to the chat it was asked in on its own transport, and on each other transport to its `mirrorChatId` (Discord: the first `DISCORD_ALLOWED_CHANNEL_IDS` entry, none in DM mode; Apron: the first `APRON_ROOM_IDS`; Telegram: the first `TELEGRAM_CHAT_IDS`; Slack: the first `SLACK_CHANNEL_IDS`).

The voice is synthesized **once** (`voiceFor` in `src/deliver.ts`); the reply then travels to every channel as one `OutboundReply` — its text, its audio, its `key` and the message it answers — and each channel's `deliver` settles it in parallel, encoding the same WAV its own way (Discord OGG/Opus, Apron MP3), so the two ffmpeg runs overlap instead of queueing.

The shape a reply takes is the channel's to choose, never the core's. The origin's outcome is the reply's: its failed send stops the sweep for a retry, as with one channel, while a mirror's failure is logged and let go — the cursor moves on with the origin, so a channel that is down misses that reply (pinned by tests in `src/forward.test.ts`). A transport that ends for good (`onEnd`, a dead token) still stops the process, whatever the others are doing.

The model is **channel-agnostic** (owner decision, 2026-12-17): it is told every channel's `context` each turn and never which one a message came from — one conversation, wherever it is held — and typing ends only on the message's own transport (the handler calls `endTyping` when the turn ends *and* on a failed turn — Apron's indicator needs the latter, Discord's error `send` no longer has to be its own fallback).
**The multi-channel contract** is the header of `src/transport/types.ts` — a capability-by-channel table — and every capability is an optional member or a declared flag there; the core never asks for a channel by name. Settled 2026-12-17 (owner: "closing down all seams").

**One outbound call per reply:** `Transport.deliver(chatId, { text, audio, key, replyTo })`. `sendVoice` is gone, because a voice send on its own cannot be made safe to retry.

**`voice` is declared**, not inferred: Discord and Apron true, the CLI false, and Apron turns its own off when the server does not advertise `embed:upload`.

**A reply's identity is its `key`** — `a<journal answer entry id>`, or `u<submission id>` for a run that ended without an answer — and it is the same across redeliveries, so a channel that deduplicates posts it once. Apron derives its request ids from it (`<key>` for text, `audio-<key>` for the post carrying audio, `text-<key>` for the save, `drop-<key>` for the removal, each finished with a digest of what the request is for — see [Apron](#apron)); Discord has no request ids and ignores it, so a redelivered reply can still appear twice there — the delivery sweep's at-least-once, as before.

**`replyTo`** is the inbound message's id, handed to the channel it came from and to no mirror (another channel cannot place it); Apron quotes it when it is one message of that channel and never a folded replay turn.

**`LiveReply`** (`liveReply?`) is a message that shows a run while it is made and becomes its reply: `show(text)`, `settled(key)` — the reply delivered under that key settles the message instead of being posted — and `drop()`. Apron implements it (the `apron.ts` bullet); Discord has nothing of the kind. Its shape was settled by the thinking trace on 2026-12-18, against a server.

### Replay

**What arrived while the agent was down** (`src/replay.ts`, since 2026-12-17; Apron only — a channel is asked only if it keeps a server-side log). The seam: a message may carry a `position` in its channel's log, and a transport may offer `missed(since)`; Discord and the CLI offer neither and are asked nothing. `index.ts` opens a cursor per such channel before the transports start (`data/profiles/<name>/<channel>-cursor.json`: the newest position durably taken in) and, after `start()`, asks `missed(cursor)`, folds the answer with `planReplay`, and hands each turn to the normal handler.

**The bounds are the point** — a restart costs a turn or two, never a drain: only the last 15 minutes is read (`REPLAY_WINDOW_MS`; Apron log ids are commit times, so the time bound is the log bound), at most the 10 most recent messages of it are answered (`REPLAY_MAX_MESSAGES`), 5 to a turn (`REPLAY_CHUNK`); anything older is stale, the conversation has moved on.

One missed message is admitted unchanged, under its own durable requestId, as if it had arrived live. Several become one input — the texts in order under `(N messages sent while you were away, oldest first)`, each prefixed with its speaker only when more than one person is in the batch — carrying the last message's identity and position and a requestId of `first..last`, so the model sees where the conversation ended up and answers that, and a replay of the same messages is the same submission. Chats are never mixed into one turn.

**The cursor moves only once a turn is in the journal**: `Agent.ask` takes an `admitted` callback that runs after `root.submit` returns, and the cursor is advanced there — a crash cannot lose a message (the journal has it and the cursor is still behind it), and the final advance past skipped messages waits for every turn's admission. A first boot writes a baseline and replays nothing, like the delivery cutover; the baseline is the channel's own newest position, never this process's clock, which may run ahead of the server's and would hide the first moments after a stop. An unreadable cursor starts a new baseline with a warning — unlike the delivery cursor, because nothing is lost but the missed messages.

A dropped connection takes the same path inside the transport, from the last position it saw live.

### Notes: a reaction is told, not answered

**A note is told, not answered** (`src/notes.ts`, since 2026-12-18; used by Apron's and Discord's reactions). The seam is one flag: a channel hands over an `InboundMessage` with `note: true`, and the core registers it instead of running — no turn, no reply, no typing, nothing to replay — then puts the waiting notes of **that chat** (per transport and chat id) in front of the agent's next turn there, oldest first, as part of that turn's journaled input, so memory keeps them and the reply quotes the message as to any message.

`messageId` names what a note is about, so a later note about the same thing from the same user replaces it and an empty `text` takes it back: a reaction set that changes in steps — emoji picked one at a time, then some taken off — is told once, as it ended up. At most `NOTES_KEPT` (20) are held per chat, the oldest let go.

**In memory only:** a note still waiting when the process stops is lost, and a reaction is never replayed, so one given while the bot is down is never told. The notes are taken right before `ask` (after the sentinel check), so a turn that never starts loses none. Per chat, not per agent: one memory is already shared by every chat (a known limit), but a note quotes the agent's own words from one conversation and must not carry them into a reply in another.

`reactionNote` writes the line — `(${who} reacted ${emoji} to your message: "…")`, the words cut to one line of 160 characters, U+FE0F dropped — the same for every channel; the log line is `… — noted for the next turn, not answered`.

**Discord is wired too** (since 2026-12-18): `messageReactionAdd` and `messageReactionRemove` hand over the same note (`classifyReaction`) — an allowlisted user, in a chat the agent serves, on a message of the agent's own; the channel policy lives once, in `served()`, shared with `classify()`. Three things differ from Apron, each read off discord.js 14.28's source.

(1) discord.js reports a reaction **only for a message it holds in memory**, so one on a reply from before the last start is never told — supporting that would mean enabling the Message partial and fetching every reacted message.

(2) It reports **one emoji at a time**, where Apron sends the whole set, so the transport keeps each user's set per message (`sets`) and the note is told again as the set stands; the registry replaces by user and message, so the last telling is the one that counts. The bulk events are tracked too (`messageReactionRemoveAll`, `messageReactionRemoveEmoji`), so a note never keeps an emoji a moderator cleared.

(3) The agent's words are `reaction.message.content` for a text reply — an app always receives the content of its own messages, whatever the Message Content intent — and, for a voice bubble, which carries none, what `deliver` remembered having spoken (`spoken`, the last `OWN_MESSAGES_KEPT`; the constant lives in `src/notes.ts` for both channels). A custom emoji reads as `:name:`, a Unicode one as itself.

The two reaction intents (`GuildMessageReactions`, `DirectMessageReactions`) are **standard** and sit among the `Client` options in both modes: no Portal toggle and no role permission — per Discord's gateway docs the privileged intents are exactly `GUILD_PRESENCES`, `GUILD_MEMBERS` and `MESSAGE_CONTENT`, and only a privileged one requested unenabled closes the gateway with 4014 (this note said otherwise until 2026-12-18; corrected against the docs and the live server). The role permission Add Reactions is for *putting* reactions on; the bot's role on the owner's server has it, checked live through the API on 2026-12-18. The e2e fake dispatches a real `MESSAGE_REACTION_ADD` gateway event and discord.js turns it into the handler's call; what a fake cannot pin is the intents themselves, since Discord enforces those server-side — the unit test reads them off `client.options.intents`, and the real gateway accepted exactly that set on 2026-12-18 (a READY from a bare login built from it, then the live bot's own logins).

Seen live the same day: a 👍 on the agent's own voice reply was registered, not answered, and told once at the next message in that chat, with the words the transport remembered having spoken.

### The live trace

**A run is shown live where a channel can hold it** (`src/trace.ts`, since 2026-12-18; Apron only — Discord has nothing of the kind). Before `ask`, the handler opens a `LiveReply` on every channel that has `liveReply`, where the reply will land: the chat asked in (quoting the message) and each other channel's mirror (no quote). A channel that cannot hold one answers null, and a failure to open one is logged and never costs the turn; the turn waits at most `LIVE_OPEN_MS` (3 s) for them to open, since a hung connection must not hold the start of a turn back, and one that opens after that is dropped.

`liveReplies` is in `src/trace.ts`, with a test for the mirror direction (found in review: that direction had none).

`Agent.ask` takes a `RunView`: it opens a conversation watch for the length of the wait — and goes on without it if the watch cannot be opened, since by then the input is journaled and the run is on (review) — and hands `docs["pi.live"]` to the view at each commit — the response being generated (throttled to every 100 ms) and the round's tool calls; `Trace.update` turns that into the text to show, the end (1,500 characters, cut at a line) of the current round's thinking, kept across tool rounds and shown under `Running <tools>…` while tools are at work, and returns undefined when nothing changed, so nothing is written then.

When the submission settles the view is told the key the sweep will deliver under (`a<answer entry>`, else `u<submission>`) and the watch is stopped; the reply's ordinary delivery then settles each live message by that key (see [Apron](#apron)); a turn that fails sends its error to the origin — which lands on that live message — and drops the rest, even when that error cannot be sent (review).

One conversation, runs one at a time: a message queued behind a running one is shown from that run, through the same live message, until its own begins.

**The trace is the model's thinking, shown in a room**: redacted like any text the agent sends and replaced by the reply within seconds — but anyone in the room can read it while it streams, and a process killed mid-turn leaves the last of it as an ordinary message.

### Durable delivery

**Delivery is durable** (`src/forward.ts`, since 2026-12-16; the gap it closed: a watch-mode self-restart killed two answered messages mid-delivery — committed to the journal, never sent). The journal is the source of truth for what a chat is owed: a sweep (`Forwarder`) walks input submissions past a cursor (`data/profiles/<name>/delivery-cursor.json`, one number, written atomically after each send) and delivers each voice-first via `deliverReply` — audio synthesized at delivery time, the gate deterministic, so a re-delivery re-speaks.

`handle()` triggers the sweep right after `ask()` (the normal path, immediate); a 10 s interval (`SWEEP_MS`) catches answers that settle with nobody waiting — resumed runs, admissions after a restart.

Crash before the send → delivered next boot or tick; between send and cursor write → one duplicate (at-least-once).

The sweep **stops at the first queued/placed input** (runs are sequential: its answer and every later one are still owed) and on a send failure — retried next sweep, and given up on loudly after 5 failed sweeps (`GIVE_UP_AFTER_SWEEPS`, since 2026-12-17) so a permanently dead chat (deleted channel, kicked from the guild) cannot block every later reply forever; the budget is per process (memory only — a restart grants 5 fresh tries).

One sweep pass loops until the journal owes nothing new (2026-12-17): a pass fetches once and delivering a reply can outlast an input's settle, so the loop also covers a handler-triggered sweep that joined an in-flight pass — its own reply is not delayed to the next tick.

`chatIdOf` parses the chat out of the requestId and `messageIdOf` the message it answers; the key is `transport:chatId:messageId`, where a chat id may contain colons (Apron forbids only whitespace in one) and a message id never does. A reply naming another transport is marked delivered, never replayed.

`Agent.inputsSince()` backs the sweep with `storage.scanSubmissions` (the **Storage** level, not Session — kept on the Agent for the same reason OptChat's `SqliteStore` reads the connection directly); `Agent.entryText()` renders an answer.

First boot of the forwarder marks all prior replies delivered (cutover baseline — no stale flood); a corrupt cursor file fails the boot loudly rather than re-delivering everything.

**Redaction** (`src/redact.ts`, since 2026-12-18 — Apron alone did it before, for two tokens). The agent has a shell and every credential is a file on its disk, so every credential this process was given by environment variable — a name ending in `_TOKEN`, `_API_KEY` or `_PRIVATE_KEY`, 12 characters or more — is cut from an answer before anything is made of it (the voice would otherwise speak it), from a notice, from a failed turn's error and from a run's trace, on every channel. By name, so a new channel or provider needs no change here. What only a channel knows stays its own: Apron still cuts its own token, which the server may rotate at sign-in. Pinned by `src/redact.test.ts` and the sweep test beside it.

### pi-durable gotchas

`ConversationId` is a branded number; `settled.answer` is an already-committed `EntryId`, read with `conv.commit(tx => tx.entry(AssistantEntry, id))`; prompt sections render in registry install order and `agent.sections` ends with a keyed `instructions` section when `SYSTEM_PROMPT` is set; the coding tools add no prompt section, so the real order is persona → `optchat` → `instructions`.

### One process per profile database

- **One process per profile database, always.** Two agents on `data/profiles/default/agent.sqlite` both receive the same Discord messages and commit the same durable request ids — the loser fails `ID N already belongs to entry`, and its harness **latches** (`SessionFailed: Session failed after a storage error; close and reopen it`) for every later message. Committed history survives; the losing process just dies message by message. Fix: kill the extra process (SIGTERM is graceful), restart the survivor. Happened for real on 2026-12-15 when a terminal instance ran next to the boot-test instance. **Enforced since 2026-12-16:** boot takes a Unix-socket lock at `data/profiles/<name>/agent.lock` (`src/single-writer.ts`, acquired in `index.ts` just before `Agent.open`) and holds it for the process's life; a second process refuses to start and names the holder's pid, start time and command line. The kernel reclaims the hold on any death (SIGKILL included), so there are no stale locks: a leftover file is proven dead by two failed connects 50 ms apart and taken over, which keeps watch-mode restarts unaffected (the old child exits before the new one binds).
**Multiple checkouts on one box** (several instances, same user, different folders) are supported and deliberately **unguarded** beyond the per-checkout profile lock — the owner keeps Discord channel ids distinct by hand, and conflicts are loud by intent (duplicate replies, lock refusals, 429 storms), not prevented in code (owner call, 2026-12-16).

What's isolated per checkout: `data/` (databases, locks, delivery cursors), `.env`, `persona/`, `node_modules` — audited 2026-12-16: no shipped `src/` path is absolute, and the upstream packages' `~`/tmp writes (pi-optchat's import subsystem and `OPTCHAT_HOME`, pi-ai's auth files, pi-durable's `mkdtemp` scratch) are all dormant on this code path except uniquely-named tool temp dirs in `/tmp`.

What's shared: the Z.ai key's requests-per-minute budget (one machine-global secrets file ⇒ per-instance credentials need distinct org Secrets; a summary storm in one instance eats the others'), pocket-tts on 127.0.0.1:8000 plus its voice directory (capacity; a replaced voice file hits all instances), the journald `SystemMaxUse=1G` budget, the root disk, and — same uid — each other's files: PII separation needs different `User=` per instance or separate machines (README "Running it" has the concept; the details are this paragraph).

Keep checkout paths short: the lock socket refuses paths over 100 bytes, so a deep checkout fails every boot.

`deploy/pi-chatterbox@.service` is the template unit (its `User=` is a placeholder: set it to the account that owns the checkout before enabling it); it sets `PI_CHATTERBOX_UNIT=%n`, which `persona/ROLE.md`'s self-restart line uses (`systemctl restart "${PI_CHATTERBOX_UNIT:-pi-chatterbox}"`) so an instance restarts only its own unit — the old hardcoded `restart pi-chatterbox` from a second checkout would have restarted the *default* instance mid-run, silently; a terminal run of a non-default checkout still resolves the fallback to the default unit, so don't rely on the persona restart outside a unit.

## Providers

### Z.ai

The standard pair's provider: the GLM Coding Plan over the **Anthropic Messages** protocol (`src/providers.ts`).

- The model registry is `createAppModels()` (`src/providers.ts`): pi-ai's built-ins, minus `openai` and `anthropic`, with `zai` replaced by Z.ai's Coding Plan over the **Anthropic Messages** protocol at `https://api.z.ai/api/anthropic`. That URL is the one to use: on Z.ai it decides protocol and billing (`/api/coding/paas/v4` is the OpenAI-protocol plan endpoint, `/api/paas/v4` is pay-as-you-go), and `anthropic.z.ai` does not resolve. pi-ai's built-in `zai` is the OpenAI one, so it must stay replaced. `ZAI_ANTHROPIC_BASE_URL` overrides.
- `createProvider()` does **not** rewrite a model's own `baseUrl`, and the `zai` catalog bakes the OpenAI endpoint into every model. `zaiProvider()` sets the URL on each model itself; remove that and requests silently go to the wrong endpoint. It also drops the catalog's `compat` block, which means something else under the OpenAI protocol.
- Z.ai authenticates with a **Bearer** token. The provider's auth resolves to `{ headers: { Authorization } }`, not `apiKey`; pi-ai's exported `envApiKeyAuth()` would send `x-api-key` instead. Auth reads the real environment, so the tests set `process.env.ZAI_API_KEY` and restore it.
- Only the three models the Coding Plan serves are offered (`glm-5.4`, `glm-5.3`, `glm-5.3-flash`, per Z.ai's FAQ).

### Venice

The parallel provider (added 2026-12-16; API facts verified that day against docs.venice.ai and the client's own dist — re-verify after any bump):
- `venice_ai/<id>`, OpenAI protocol (`openai-completions`), `https://api.venice.ai/api/v1` (`VENICE_BASE_URL` overrides; the URL carries `/api/v1` — the SDK appends `/chat/completions`, so a `/v1`-less base URL 404s). **Static pinned catalog, offline boot**: `deepseek-v4-flash`, `deepseek-v4-pro`, `venice-uncensored-1-2`, `z-ai-glm-5-3-flash`, plus the private pair `olafangensan-glm-4.7-flash-heretic` (200K ctx, the conversation model of the private path) and `openai-gpt-oss-120b` (128K, its compactor) (ids, context windows, prices from docs.venice.ai, 2026-12-16). Venice adds and retires models often; refresh by hand. `compat` is only `maxTokensField: "max_tokens"` (Venice documents `max_tokens`); `reasoning: false` means we send no reasoning params — reasoning models still think server-side and their `reasoning_content` deltas map to thinking blocks inbound (pi-ai does that regardless of the flag).
- Two credential modes, one provider; the mode is boot-time env and the **API key wins** when both are set (`veniceMode()`). No credential: provider registers, first request fails `No API key for provider: venice`. A malformed wallet key (`VENICE_X402_PRIVATE_KEY` must be 0x + 64 hex) throws at provider construction, i.e. inside `resolveModels()`, before the DB opens.
- **Venice's x402 is wallet-as-identity + prepaid ledger, not per-request 402 payment.** Every call carries a fresh SIWX header (`X-Sign-In-With-X`, single-use, 5-minute validity) and debits Venice's internal USDC ledger keyed to the wallet; `X-Balance-Remaining` may ride responses (debug log; one warn below $1); **a 402 on a paid route means money, a 401 means a bad signature**. Top-up is the only x402 dance: `POST /api/v1/x402/top-up` unauthenticated → 402 → sign → `X-402-Payment` → credit. Venice self-settles; the payer needs USDC on Base only (no ETH, no allowance).
- Wallet mode rides pi-ai's per-request **`fetch` seam**: the provider wraps `openAICompletionsApi()`'s stream/streamSimple to inject `walletFetch`, which uses `venice-x402-client`'s `VeniceClient.fetch` (fresh SIWX per call, `apiUrl` = the origin of the base URL). The auth resolver returns a **placeholder `Authorization: "unused"` solely to pass pi-ai's `getClientApiKey` gate** (it demands a non-empty authorization header or an apiKey and throws `No API key for provider` otherwise); `withoutAuthorization()` strips it before the wire, because `createAuthFetch` preserves outgoing headers — without the strip a bogus Bearer would reach Venice. The zai flow proves defaultHeaders override the SDK's Bearer, but the strip does not depend on that precedence.
- On a 402, `handleLedger402` (unit-pinned, every branch): top-up `veniceTopUpUsd` (default $5, `0` disables, empty/garbage = default; the client refuses below the challenge's minimum) → **confirm funded via `getBalance().canConsume` (settlement lags seconds; retrying early burns money and fails)** → retry the original request once → still 402 = give up in plain words. Bound: at most 3 top-ups per process. Failures return a **synthetic 402 response carrying the plain sentence in its body** — a thrown Error would surface through the OpenAI SDK as "Connection error." and bury it, while a 402 body reaches the reply verbatim (the same grammar as a provider 401).
- `venice-x402-client` 0.2.0 (ethers + siwe + x402 v1) **loads on the first wallet request** (dynamic import) — key-mode boots never pay for it. Its CJS main imports fine from Node 26 ESM via namespace property access. `describeVenice()` prints the boot line (mode; wallet address derived locally via `VeniceSigner`; armed top-up); `index.ts` prints it when the model or compactor is venice, plus a warning when the **compactor** is venice in wallet mode — OptChat fires at least one paid call per message there.
- Verified: the e2e wallet dance end to end, and the real-endpoint dummy-key `401 "Authentication failed"`. NOT verified (needs a real funded wallet): a real completion in either mode, a real ledger debit/top-up, a live wallet stream.

## Persona

`src/persona.ts` and the `persona/` directory:

- `SOUL.md`, `IDENTITY.md`, `ROLE.md` become one untagged prompt section each (`persona/<file>`), included verbatim: what is in the file is what the model sees.
- Files are read on every request, so an edit applies on the next turn without a restart (the harness appends a `pi.system` patch holding only the changed section).
- Missing or empty file: the section is left out. Unreadable: the harness keeps the section's last shown text and reports `extension_error`; the request still goes out.
- Outside a section render use `Persona.status()`, never `text()`: `text()` throws on an unreadable file, and calling it at boot stopped the agent from starting (fixed).
- All layers are registered whether or not the files exist, so creating one later needs no restart.

## Voice

`src/tts.ts` and `src/audio.ts`:

- Voice is on only when `POCKET_TTS_URL` is set (`PocketTts.fromEnv()` → `undefined` = off). `TTS_VOICE` names the voice; unset, the service's default voice is used. The voice budget is the `VOICE_BUDGET_CHARS` constant in `src/tts.ts`: 1350 speakable chars ≈ 90 s at the measured ~15 chars/s. Three accepted forms, in precedence order:
  - An **identifier** (bare name, optional trailing `.safetensors` stripped), only when `TTS_VOICE_DIR` is set: it names a cloned-voice file `<dir>/<identifier>.safetensors` — a directory outside the repo (the clones left the repo's old `tensors/` directory on 2026-12-16). `*.safetensors` and `tensors/` are git-ignored since 2026-12-18: working-tree snapshots had captured the files while they sat in the repo — 115 MB of `.git`, shed on 2026-12-18 by deleting the snapshot refs and compacting (115 MB → 860 KB, `main` untouched, the voices on disk all along) — and the ignore rule is what keeps a snapshot from doing it again. The file is read and **uploaded fresh on every reply** as pocket-tts's `voice_wav` multipart field — adding or replacing a file needs no restart. A missing identifier warns at boot with the stems that exist (listing the stems that exist) and replies fall back to text until the file appears. With the dir set, a bare name is *always* an identifier: a missing one never silently becomes a built-in voice.
  - A **built-in name** (e.g. `alba`) or **http(s)/hf:// URL**, sent as the `/tts` `voice_url` field. Without `TTS_VOICE_DIR` this is the only bare-name form, with a hint line at boot; with the dir set, URLs still pass through. A local file *path* (separators or audio extensions) is warned about and dropped at startup — `voice_url` 400s on anything that isn't a built-in name or URL.
- Contract with `pocket-tts serve` (4.0.1 via uvx): `POST {url}/tts` multipart (`text`, optional `voice_url` = built-in name or http(s)/hf:// URL, optional `voice_wav` = uploaded audio or `.safetensors` file) → streaming `audio/wav`. The model stays warm between requests; first audio chunk in ~200 ms.
- **Why the cloned voices upload instead of using `voice_url` with a local HTTP file server** (the alternative we considered): the `voice_url` route accepts any http(s) URL, but pocket-tts **disk-caches downloads keyed by sha256 of the URL** (`download_if_necessary` in its utils), so replacing a voice file under the same URL would keep speaking the *old* voice until the cache is cleared — a silent-wrong-voice trap. The `voice_wav` upload reads the file fresh every request and measured the same (2026-12-16, live service: ~0.6–0.7 s per short reply incl. synthesis, valid RIFF — slightly faster than the default-voice baseline's ~1.0 s). No voices HTTP service was built.
- `speak()` never throws and returns `null` on failure. Delivery is **voice-first** (`src/deliver.ts`, `deliverReply` → `Transport.deliver`): the voice message carries the reply; the text goes out only as a fallback — when generation returns null, or when the channel's delivery throws with audio in play — never both. One accepted exception (2026-12-17): a voice send that throws *after* Discord accepted the upload (a lost ack) lands both shapes — the same at-least-once family as a repeated reply after a crash, with no honest fix short of reconciling channel history. The journal is unaffected: pi-durable commits the answer's text before delivery touches audio, and audio never enters it. Delivery is triggered by the durable sweep, not the handler (see the Wiring section) — a re-delivery after a crash re-synthesizes the voice from the journaled text.
- **When voice fails, text — on every channel** (verified 2026-12-17 by an e2e with the service URL on a dead port, and by unit tests for each rung). No `POCKET_TTS_URL`: text, and the model is not told voice is on. The service unreachable, erroring or **hanging**: text. The reply not speakable: text (the gate). A send the channel refuses (the ladder is the channel's, inside its `deliver`): on Discord a refused voice message goes out as the WAV, a regular attachment, and a refused attachment is answered with the text (its log names each failed step); on Apron a refused upload keeps the reply as text **on the same message** — the text is saved onto it — and only a server without `edit` gets the text as a separate message, posted *before* the empty one is removed, so a crash between the two cannot lose the reply. Each channel falls back on its own, so Discord can carry a bubble while Apron carries text. **The timeout** (`TTS_TIMEOUT_MS`, 60 s, on the `fetch` in `speak()`): a service that accepts the request and never answers — before the headers, or in a stalled body — is the one failure that would not surface on its own. Without it that reply never falls back, and every later reply on every channel waits behind it in the single delivery queue. 60 s is about three times the slowest synthesis-plus-delivery on record (18.5 s for 57 s of audio, the live bot's log), so a slow but working one is never cut off. Known and left alone: with the URL set and the service down, boot still says voice is on and the model is still told so — it is decided at boot from the URL, and cosmetic, since the replies arrive as text.
- `speakable()` strips Markdown (fenced code → ", code omitted,"; table rows dropped; inline code keeps content). A reply that only spoke to nothing is `null` and the service is never called. In practice structured replies rarely reach it: the voice gate runs first, on the raw reply.
- **The voice gate** (`voiceGate`, same module) sends structured replies as text instead of voice — all-or-nothing, reasons logged at debug (`[tts] reply gated from voice: …`): code fences, bullet or numbered lists (line-start markers; a dash mid-sentence is prose), markdown links and bare URLs, table rows, and anything over the voice budget (`VOICE_BUDGET_CHARS`, assessed on the speakable text). Inline code, emphasis and headings never gate. Built strict red-green-refactor, one cycle per rule, 2026-12-15.
- WAV → OGG/Opus conversion shells out to `ffmpeg` (apt since 2026-12; on a box without it, Discord attaches the plain WAV as a regular file). Tests cover both paths with a fake `ffmpeg` on a restricted PATH.
- PocketTTS **streams WAVs with a placeholder data size** (2,000,000,000) in the RIFF header. `wavDuration()` measures the bytes that arrived; trusting the header once produced a "41,667 s" voice bubble. It is pinned by a test. `wavWaveform()` parses the same way and builds the 256-bucket amplitude profile Discord's voice bubble renders; `deliver` sends `duration` and `waveform` (base64) with the OGG, both pinned by tests.
- `index.ts` gates voice on the transport's declared `voice`: on a channel that cannot deliver audio (the CLI) it logs that voice is off there and never calls the TTS service, and the model is not told voice replies are on. Install recipe and the systemd-over-pm2 decision: `runbooks/POCKET_TTS_SERVER.md`.
- Verified end to end on this box (2026-12-14, uvx Python in the systemd service): `POST /tts` returned a valid RIFF WAV (3.6 s) in ~1 s. Re-verified 2026-12-16 for the cloned-voice paths (`voice_url` with a localhost HTTP server, `voice_wav` upload, and the 400 a bare non-built-in identifier gets). A **live Discord voice message** was verified 2026-12-18: two replies (10 s and 35 s of audio) went out as voice bubbles through `deliver` — synthesis 3–9 s, the send about 1 s — with no fallback to text.

## Transports

`src/transport/`:

### Common to every transport

- `discord.ts` is real: discord.js 14.28.1 is a dependency, imported statically inside that module, which `index.ts` loads dynamically so the CLI doesn't pay for it. `telegram.ts` and `slack.ts` are real too (since 2026-12-18; the untested templates that lacked the allowlist were deleted the day before); `CHANNEL` is `cli | discord | apron | telegram | slack`. The design notes for the next transport live on in `FUTURE_CONSIDERATIONS_FOR_MESSAGING_ADAPTERS.md` — access policy first. Never add `declare module "discord.js"` anywhere: an ambient declaration would turn every discord.js import into `any`.
- **The user allowlist is mandatory.** The constructor throws without `DISCORD_ALLOWED_USER_IDS`, and `classify()` refuses everyone else. Keep it that way: whoever can message the agent can run shell commands here.
- **What every channel needs is written once.** `allowlist()` and `idList()` (`src/transport/allow.ts`): each constructor calls the first with its variable's name and where a person finds their id, so a new channel cannot forget the mandatory check. `chunk()` (`src/text.ts`): a reply longer than the channel takes is split at the best boundary, the limit passed per channel. `Typing` (`src/transport/typing.ts`): a chat's typing signal, on from the message's arrival, sent again while the platform forgets it, off when the last turn in that chat ends — Apron's; Discord keeps its own bookkeeping because its reply send still ends typing as a fallback (its claims, below). Redaction is the core's (see Durable delivery).

### Discord

- Least privilege by default: the privileged Message Content intent is requested only when `DISCORD_ALLOWED_CHANNEL_IDS` is set. Channel mode is the primary setup: the agent answers **every** message in those channels — a thread hanging off one counts too, `TextChannel.parentId` is its category and must not match — and ignores every other server channel, mentions included. Without a channel list it falls back to DMs + @mentions anywhere, which carry their content without the intent. Requested but not enabled in the Developer Portal, the gateway closes with 4014 and `login()` rejects with a **bare, uncoded** `Error("Used disallowed intents")` — `describe()` matches it by message (pinned by a test; verified end-to-end against a fake gateway that closes 4014) and turns it, like a bad token, into plain words.
- discord.js 14.28 facts that cost a round trip each: there is no `Util.splitMessage` (not exported at all), so `chunk()` is ours (`src/text.ts`) and pinned by tests; error codes are on `DiscordjsErrorCodes`, not `ErrorCodes`; permission flags are `BigInt`; after `isTextBased()` the channel union still contains `PartialGroupDMChannel`, which has no `send` or `sendTyping` in the types, so narrow with `"send" in channel`.
- Tests inject a `FakeClient` (an `EventEmitter` with `user`, `login`, `destroy`, `channels.fetch`) through `DiscordOptions.client`; the decision logic is in the pure `classify()`, `stripBotMention()` and `chunk()`.

The typing indicator is started on the **message's** channel and ends **once per turn, when the inference turn ends**: the handler calls `transport.endTyping(chatId)` right after `agent.ask()` returns (2026-12-17, POLA — voice synthesis and delivery then run silent, the same point where a text-only reply's typing would stop).

Each turn's claim is spent exactly once: `endTyping` leaves an expiring claim in the transport-level `claims` map (`CLAIM_TTL_MS` = 30 s), and the reply's `send()`/`deliver()` consume one claim instead of decrementing — so a second queued run in the same chat keeps typing until its own turn ends, and a message arriving between a turn's end and its reply keeps its own indicator (fixed 2026-12-17: the old per-state boolean could be stolen by exactly that message).

The claim must expire: a reply send carries no turn identity, and a stale claim that never expired could suppress a later fallback decrement and leak a forever-typing state.

The sends keep their decrement as the fallback for paths that never call `endTyping` (a failed turn's error send, redelivery sweeps), or the interval ticks forever and the test-file child never exits (the hang that masked a green suite on 2026-12-15; the parallel session's voice-reply-ends test pinned it).

A handler that throws ends it too (the error `send`).

Tests therefore need a fake message whose channel has both `sendTyping` and `isDMBased`, and the typing harness must mirror the real handler by calling `endTyping` after the answer resolves.

### Apron

`apron.ts` is real too (since 2026-12-17): Apron (apron.chat) is one WebSocket of JSON-RPC-shaped frames over Node's built-in `WebSocket` — no dependency.

**Config.** `APRON_URL` (`ws://host:port/ws`, the web client's address with `ws://` and `/ws`; the server's browser-origin check does not apply to programs, which send no `Origin`), `APRON_TOKEN` or `APRON_TOKEN_FILE` (the one line of `tokens/<id>` on the server; the file route survives the server re-minting it at each start), **`APRON_ALLOWED_USER_IDS` (mandatory, for Discord's reason)** and **`APRON_ROOM_IDS` (mandatory)** — the rooms the agent joins at sign-in (`room_join` is idempotent) and answers every message in; there is no DM mode and no mention mode, because Apron has no DMs. Roles are never consulted: on an aprond-tokens server the owner's own account carries `bot` too.

**Wire facts the code depends on,** each checked live against apron-go/11: a bot receives its own posts back (skipped by `from.user_id`); an edit re-broadcasts the same `message_id` with `log_id !== message_id`, so only a creation snapshot is a new message; ping every `server.ping` seconds, or a connection that fell silent is closed after ~100 s; request ids are random UUIDs because the server keeps each user's latest `(token scope, id)` **across connections** and refuses a reused id that names another operation (`invalid_params`); `history` with no `room_id` is one ascending log over every joined room, and `after` is **inclusive** — so a read starts one past where it means and keeps only the latest snapshot of each message; log ids are commit times in epoch milliseconds, which is what lets the replay window be a time bound; `retry_after` (-32002) is waited out and the same request re-sent under its id; a refused token (-32001) fails the boot in plain words and is never retried; audio is an `upload` embed — the post returns a one-time `write_url`, the bytes go by `PUT` (201), and the finished snapshot carries `og.audio`. Typing is `activity {typing: 8}`, refreshed every 6 s while a turn runs and `0` when it ends.

**Reactions (§4.7, since 2026-12-18):** every change of a user's set on a message is broadcast to the room as a `reactions` frame carrying that user's *complete* set, and the agent takes notice of exactly one kind — an allowed user's emoji, in a room it lives in, on a message of its **own** (`classifyReaction`). It is handed over as a **note** (`InboundMessage.note`: told at the agent's next turn, never answered — see Wiring), with `messageId: r<the agent's message id>`, so the set's later changes replace one another, and with no `position`: never replayed.

The words quoted are the agent's own, which the room does not always carry (checked live on apron-go/11: the echo of a voice post has no text, neither at creation nor once `og.audio` lands) — `deliver` remembers what it spoke, a text reply is known from its echo in `broadcast`, and a message posted before the last start is looked up in the room's newest 200 records (`snapshot()`, shared with `settled()`), which say whose it is but not what an audio reply said (`… to an earlier message of yours`).

An emptied set goes through as an empty note and takes the earlier one back.

Not the agent's: a reaction by anyone off the allowlist, and a reaction on anyone else's message. A note starts no typing (`handOver` skips it).

**Replay.** `missed()` is its half of the replay (see Wiring): after a dropped connection and after a restart alike, bounded and folded into a few turns; when the server's `history_log_id` shows it no longer keeps history back to the cursor (§4.3.3), it warns rather than answer as if nothing in between had gone missing.

**Redaction** is the core's since 2026-12-18 (see Durable delivery). `redact()` here stays for what only this transport knows — its own token, which the server may rotate at sign-in, and `DISCORD_BOT_TOKEN` as before — and replaces each with `[redacted]`, in a reply and in a run's trace alike (the Apron bot recipe's step 1).

**Delivery and request ids,** checked live against apron-go/11 (2026-12-17): a repeat of a post under its id with the same params returns the same `message_id` and is broadcast zero times; for an upload post it returns the same `write_url` until the audio is written and no `embeds` afterwards; the same id with other params is refused, so a retry must resend exactly the same request — and the server keeps those ids by **account**, across connections and across its own restarts.

So an id cannot be the bare key: a recreated profile's journal starts its keys again from `a11`, and its first voice post was refused as "already used for another operation", the reply going out as text (found 2026-12-18, fixed the same day).

`request()` finishes each named id with a twelve-character digest of what the request is for — method, params, and for an audio post the reply's words, which its params do not carry: without the words two different replies under one key are one request to the server, and the second is answered as already posted and never goes out.

A redelivered reply is the same request, so it keeps its id and still posts once; anything else under that key is a new operation with a new id, as §1.2 requires of one.

A refused write (413 past 20 MiB) leaves the message without its embed, and a save then puts the text on it with its `reply_to` intact; `reply_to` a deleted message is accepted.

So when a repeat arrives with no `write_url`, `deliver` reads the room's newest records to tell a settled message (its audio landed, its text was saved, or it was removed on purpose — the ladder removes one only after its text went out) from an upload that expired unwritten, and settles the latter with the text.

The same read settles a write whose answer was lost: if the connection drops after the server stored the audio, the room is asked before the reply is treated as failed, so the text never lands beside a voice message that is already there (both found in review, 2026-12-17).

The recipe (`recipes/bot.md` in shazow/apron, a draft that `llms.txt` does not link) otherwise matches this daemon point for point, including its request `id` made from what a post is for.

**A live message** (`liveReply`, since 2026-12-18; the server must advertise `embed:append` and `edit`, else it answers null and nothing changes): one post holding only an `append` embed (§4.8.5), quoting what it answers, with `Thinking…` as its text in `plain` format so the thinking shows verbatim; the reply's delivery then saves **that** message — the trace left out, and the voice added as a new `upload` whose write URL the save's result carries, or else the text put in its body — so the message that showed the run is the reply and nothing else is posted.

Checked on apron-go (b9ca7aa) on 2026-12-18, with a script and then the real `index.ts`: a save may end live text and add an upload, and the still-open writer is answered 204; a save must re-send `reply_to` or the quote is lost (§4.4 replaces every client field); a write URL expires unused after five minutes, which is why the upload is not created at turn start — a run with tools outlasts that; a form feed empties what readers see, but every byte the writer sends counts towards the live text's total (16 MiB, an hour; the kept edited text 64 KiB), so each write is the whole text after a `\f`, redacted whole, at most every 1.5 s.

**A stream that ends by itself publishes what it showed as ordinary text**, so a live message that cannot take its reply is *deleted* (a tombstone), never merely abandoned; with no connection at that moment the removal waits for the next sign-in, and the writer with it.

The association is exact — only a delivery under the key the run settled with settles the message (or, with no key, the error a failed turn sends); anything else posts as usual.

**A client too old for live text shows only the `Thinking…` line, then the reply** — it follows the message's snapshots but never reads the live URL (the owner's own client did this on 2026-12-18; the web client showed the thinking at the same time). Nothing is lost: the trace is only ever the message's live text, and the reply settles the message on every client.

- **Voice on Apron is MP3, not Discord's OGG/Opus** (`wavToMp3`: 64 kbps, 44.1 kHz). Apron has no voice bubble — the client plays the upload with whatever player it has — and MP3 is the one codec every browser engine and native player takes (WebKit will not play OGG/Opus), at about a fifth of the WAV (measured live: 148 KB → 25 KB). The Apron message is the audio alone, no transcript beside it, as on Discord. Without an MP3 encoder the WAV goes up as it is; a refused upload does not fail the reply — the text is saved onto the same message (see above).
- **Telegram takes Discord's OGG/Opus, as a voice note; Slack takes Apron's MP3, as a file** (each under [Transports](#transports)). On Slack the reply is the file alone, as Apron's is the upload alone.

### Telegram

`telegram.ts` is real too (since 2026-12-18): the Bot API over plain `fetch` — long polling, so no public address and no dependency.

**Config.** `TELEGRAM_BOT_TOKEN` (from @BotFather), **`TELEGRAM_ALLOWED_USER_IDS` (mandatory, for Discord's reason)**, `TELEGRAM_CHAT_IDS` (optional: the agent answers every message in these chats, and the first is the mirror target; without it, DMs and, in groups, only an @mention or a reply to the bot) and `TELEGRAM_API_BASE` (the e2e seam).

**Wire facts the code depends on** — read off the Bot API's own pages and off Pi Pocket's Telegram connector, which runs against the real service; none seen live here yet. The token is in the address of every call, so no error may carry an address. `getUpdates` holds each update until a later call passes a higher `offset`, keeps them 24 hours, and a poll without an `offset` returns every unconfirmed update and confirms none of them — which is how the boot probe checks for a second poller without taking anything, and how a start answers what is still in the store, each once: the journal knows what was already taken, and a turn a crash cut short is answered on the next boot (the owner's call, 2026-12-18 — the boot drop that answered nothing old fought the guarantee, and redelivery won). A second poller, or a webhook, is a 409 (in plain words at boot). A 429 carries `parameters.retry_after`. An object field is an object in a JSON body and a JSON string in multipart. Entity offsets count UTF-16 units, as JavaScript strings do. `getMe` says with `can_read_all_group_messages` whether the privacy mode is off; while it is on, a group delivers a bot only commands, @mentions and replies, and a start with listed chats says so.

**An update is confirmed only once its turn is over.** A batch's handlers are awaited before the next poll, so a crash mid-turn brings the message back and the journal answers it once. The price: a message that arrives during a long turn is fetched when that turn ends, and its typing starts then — runs are sequential anyway.

**Addressing.** `classify()`: a private chat always; a listed chat always; otherwise an @mention (a `mention` entity naming the bot's username, stripped) or a reply to the bot's own message. A forum topic's thread rides in the chat id as `<chat>:<thread>`, and `send` puts it back as `message_thread_id`. A refused stranger is logged by id, as on Discord.

**Outbound.** Plain text, no parse mode, link previews off, 4096 a message (`chunk`): the model writes Markdown for the channels that render it, and Telegram fails a whole message over one stray asterisk in a parse mode. The first part quotes the message answered (`reply_parameters`, allowed without the reply). A voice reply is `sendVoice` — the same OGG/Opus as Discord, with its duration — and the text when ffmpeg is missing or Telegram refuses it. Typing is `sendChatAction`, from the message's arrival and every 4 s while the turn runs.

**Not yet:** formatting (a Markdown → HTML map), replay through `missed()` (`update_id` would be its position), reactions as notes, a live trace (`sendMessageDraft` exists for it).

### Slack

`slack.ts` is real too (since 2026-12-18): Socket Mode over Node's built-in WebSocket and the Web API over `fetch` — no public address, no dependency. Read off Pi Pocket's Slack connector and the Slack adapter of `@aliou/pi-durable-channels` (raw Socket Mode, `ws` its only dependency); none seen live here yet.

**Config.** `SLACK_BOT_TOKEN` (`xoxb-…`), `SLACK_APP_TOKEN` (`xapp-…`, with `connections:write`) — the constructor refuses a swapped pair by its prefix — **`SLACK_ALLOWED_USER_IDS` (mandatory)**, `SLACK_CHANNEL_IDS` (optional, as Telegram's) and `SLACK_API_BASE` (the e2e seam). The app itself needs the scopes and event subscriptions listed in `.env.example`.

**Boot.** `auth.test` with the bot token — a refusal is plain words — then `apps.connections.open` with the app token, which returns the socket's address; the connection counts once Slack's `hello` has arrived (10 s). Either token refused, or `missing_scope`, after a reconnect ends the process, as a dead token does on Apron.

**Wire facts.** Every frame with an `envelope_id` is acknowledged with it at once: Slack resends what it hears nothing about within three seconds, and a repeat is harmless — the journal knows `channel:ts`. A `disconnect` frame means Slack is about to close the socket; the next one is opened and greeted before the old one is closed, so no event falls in the gap. A socket that drops is reopened with backoff, starting over when the last one lived 30 s. Most refusals come as HTTP 200 with `ok: false`; a rate limit is a 429 with `Retry-After`.

**Addressing.** `classify()`: `message` and `app_mention` events only; nothing with a `bot_id`, nor a subtype but `thread_broadcast`. A DM (`channel_type: "im"`) always; a listed channel always; otherwise a message carrying `<@bot>`, which is stripped. A thread's own `ts` rides in the chat id as `<channel>:<ts>` and `send` posts there with `thread_ts`; a top-level message is answered top-level.

**Outbound.** One `chat.postMessage` a part, 12,000 characters a part (`chunk`), as a `markdown` block — Slack translates standard Markdown, and the plain `text` beside it is the fallback — with link unfurls off. The block is built for AI apps and may be gated by the workspace: the first refusal turns it off for good, and the text goes alone from then on. A voice reply is Apron's MP3 in Slack's three steps — `files.getUploadURLExternal` (form fields), the bytes to that address with no token, `files.completeUploadExternal` — then one message naming the file, as Apron's message is the upload alone; the text when any step fails. Slack has no typing indicator for an app, so `endTyping` is absent and nothing runs while a turn does.

**Not yet:** reactions (`reaction_added`) as notes, something shown while a turn runs (a placeholder, or an assistant thread's status), history reads, inbound files.

## Running as a service

`deploy/pi-chatterbox@.service` is the template unit — one systemd instance per checkout, the instance name being the checkout's directory name — and the default checkout runs a hand-rolled `pi-chatterbox.service` of the same shape. That unit is **the** runner — never also start the bot in a terminal; two processes on one profile latch (see the one-process rule above), and since 2026-12-16 the profile lock makes such a second start refuse outright instead of latching.

- **Start command is the plain runner** (since 2026-12-16; before that `bun run start`/`tsx watch`, which turned the bot's own `src/` edits into a mid-run self-restart that killed its reply): `ExecStart=/bin/sh -c '. /run/instabox/secrets/env; exec /path/to/checkout/node_modules/.bin/tsx src/index.ts'`, plus `TimeoutStopSec=300` so the graceful stop (it waits for in-flight runs — the bot self-restarts this way after its own `src/` edits, persona policy) isn't cut off by the 90 s default. `src/` edits apply only on restart; `bun run start` (watch) stays for terminal use.
- **Secrets**: instabox writes the selected Secrets' **placeholders** (`ibsec_…`) plus proxy CAs to `/run/instabox/secrets/env` (`export KEY=…` lines). The proxy swaps a placeholder for the real value in HTTPS headers to the Secret's hosts, so the real key never touches the box — the wrapper sources that file instead of systemd's `EnvironmentFile=`, which cannot parse the `export ` prefix (verified: every assignment silently ignored, bot 401s). No file = no Secret selected = traffic not intercepted, nothing to source. After changing an org Secret: `instabox secrets push <sandbox>`, then `sudo systemctl restart pi-chatterbox`. The Apron token is like `DISCORD_BOT_TOKEN`: it travels in a WebSocket frame, so it stays out of the proxy — `APRON_TOKEN` in `.env`, or `APRON_TOKEN_FILE` naming the server's token file on this box.
- **All channels start together** (`index.ts`): a channel that cannot sign in at boot fails the whole process, and `Restart=on-failure` retries it every 5 s, the other channels included — at boot one channel's server is every other channel's availability too. After a first sign-in only a refused token stops the process; a lost connection reconnects with backoff and catches up.
- **Boot failures now fail the unit** (plain runner since 2026-12-16): an exit at boot (bad token, refused profile lock, config error) makes the unit `failed` and `Restart=on-failure` re-arms it — the old watcher outlived the app and left a dead unit looking `active`. When replies stop, check `journalctl -u pi-chatterbox -n 50`, not just `systemctl status`.
- **Logs**: `journalctl -u pi-chatterbox -f`. Retention is a journald drop-in, `/etc/systemd/journald.conf.d/retention.conf`: `MaxRetentionSec=7day`, `SystemMaxUse=1G`. Restart journald after edits; `sudo journalctl --vacuum-time=7day --vacuum-size=1G` applies immediately.
- Ops: `sudo systemctl restart|stop pi-chatterbox`, `systemctl status pi-chatterbox`. A stop ends processes; the next machine start boots systemd, which starts the unit (enabled). (`systemctl is-enabled pi-chatterbox` says whether it starts at boot.)
- Edits to `src/` no longer restart the service (plain runner since 2026-12-16): apply them with `sudo systemctl restart pi-chatterbox`. The bot restarts itself the same way after its own edits, per persona: detached and delayed (`systemd-run --on-active=…`), never mid-turn, so the tool call can't deadlock with the stop. A stop waits for an in-flight run up to `TimeoutStopSec` (300 s), then SIGKILLs. The unit itself and its Secret sourcing: above.

## References

- `README.md`: the concepts-level tour for a human reader (the mental model, costs, limits); technical depth lives in this file and the runbooks.
- `runbooks/DISCORD_BOT_TOKEN.md`: the exact Developer Portal walkthrough (toggles, intents, invite permissions incl. Attach Files for voice bubbles, id collection, verification, troubleshooting).
- `runbooks/POCKET_TTS_SERVER.md`: the voice server install (uvx CPU index, systemd unit, caches, verification) and why systemd over pm2.
- `runbooks/VENICE_X402.md`: the wallet-mode smoke test (free 401/402 stages, then the funded top-up dance on the live bot) and why the wallet key cannot be an instabox Secret.
- `node_modules/pi-optchat/docs/durable.md` and `core.md`: the integration contract. Canonical wiring example: `examples/durable-object/src/worker.ts` in github.com/jonaslsaa/pi-optchat.
- Both upstream packages are experimental and change API between releases; re-verify after a version bump.
- `TODO.md`: the done and the open work, and the verification gaps.
- `FUTURE_CONSIDERATIONS_FOR_MESSAGING_ADAPTERS.md`: what adopting a new chat platform would take, and in what order.
- **The pi ecosystem** (looked at 2026-12-18; nearly all of it published in the preceding two months — read it, depend on it only with a pin and a test): nothing installs into the `Transport` seam. Worth reading before a channel is built: [Pi Pocket](https://github.com/TannerMidd/pi-pocket)'s Relay connectors (`src/server/extensions/pocket-relay/connectors/`, MIT — Telegram, Slack, Discord and Matrix on raw APIs, outbound-only, an owner id list, a cursor saved only once the event is durably written); `@aliou/pi-durable-channels` (a durable messaging layer for pi-durable hosts: durable sends, inbound dedupe, address bindings, admission cursors — an alternative core with per-address conversations and no mandatory allowlist, and its Slack adapter, raw Socket Mode with `ws` only, is not published); `@llblab/pi-telegram` (Telegram for the interactive coding agent: a paired owner, per-user allowlists, guest mode). Installable and official, on this stack's version: `@earendil-works/pi-mcp` (a standalone MCP client, stdio and Streamable HTTP) and `@earendil-works/pi-env` (the agent's tools on another machine over SSH, storage and credentials staying here). Community, all 0.x: `@howaboua/pi-durable-mcp`, `@howaboua/pi-durable-skills`, `@ai-ecoverse/pi-durable-extras` (`idleWatch`, `dreams`), `mavam/pi-agents` (named subagents), `@rwjblue/pi-durable-ui` (an attach-only TUI). Whole apps that overlap with this one: `pi-pocket` and `pi-durable-bot` (still an app, now on `@chat-adapter/*`).
