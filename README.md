# pi-chatterbox

A personal agent harness on two Earendil "Pi" building blocks:

- [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) (v1.10.0) keeps the **run**: conversations, model turns and tool calls are committed to SQLite before anything is shown, so the agent survives crashes and restarts and resumes from its last checkpoint.
- [`pi-optchat`](https://github.com/jonaslsaa/pi-optchat) (v0.12.13) keeps the **memory**, implementing [Victor Taelin's OptChat recipe](https://gist.github.com/VictorTaelin/91837951a5ce5b38f341ec1ba1df6449): one endless chat per profile, remembered through a summary tree instead of compaction.

Channels: a **CLI** transport for the terminal, and a **Discord** transport built on [`discord.js`](https://discord.js.org). Telegram and Slack are still templates; the core is transport-agnostic.

A three-layer persona (`SOUL.md` → `IDENTITY.md` → `ROLE.md`) leads every prompt.

## Persona

Three Markdown files in `persona/` are prepended to the system prompt, in this order:

| Layer | Holds | Changes |
| --- | --- | --- |
| `SOUL.md` | Character: temperament, values, boundaries | Rarely |
| `IDENTITY.md` | The ID card: name, what it is, how it presents itself | Rarely |
| `ROLE.md` | The job in this deployment: tools, memory, channel, rules | When the job does |

- **What you write is what the model sees.** Each file is one prompt section, included verbatim, ahead of OptChat's memory doc and any `SYSTEM_PROMPT`.
- **Edits apply on the next turn.** The files are read from disk on every request; no restart. (The agent can change them too, which is why `ROLE.md` tells it not to unless asked.)
- **A missing or empty file leaves that layer out.** An unreadable one keeps its last shown text and is reported; a persona problem degrades the prompt, it never stops the boot.
- `/prompt` in the CLI prints the sections in order with the persona spelled out. It needs no API key.

For a different persona per profile, point `PERSONA_DIR` elsewhere: `OPTCHAT_PROFILE=work PERSONA_DIR=persona/work bun run start`.

The shipped files are a starting point, not a verdict — especially the name in `IDENTITY.md`.

## How the memory works

- Every message is kept and becomes one line: a short one word for word, a longer one summarized by the **compactor** model to about 512 bytes.
- Pairs of lines merge into a binary tree of summaries, so recent lines cover one message each and older lines cover more.
- Each request starts from a fresh context: a bounded **view** of the tree (up to 128 KB), the previous exchange, and the new message. Pi's own compaction is off.
- The agent reads originals with `zoom` and `date`, and can `search` them (always on).

Summaries are extra model calls on the compactor model. They are written by our own plain-prompt summarizer (`src/summarize.ts`), not by pi-optchat's COMPACT prompt, which made glm-5.3-flash think for 4–9 minutes per merge; on the Coding Plan `zai/glm-5.3-flash` is fine for them (about 7–20 s and 500–2,700 tokens per summary).

## Layout

```
src/
├── index.ts               # entrypoint: loads .env, boots the profile + chosen channel
├── agent.ts               # durable core: one SQLite connection for Pi Durable AND OptChat memory
├── persona.ts             # SOUL.md / IDENTITY.md / ROLE.md as the leading prompt sections
├── model.ts               # the two privacy paths' model pairs from .env + the .private sentinel (+ model.test.ts)
├── providers.ts           # the model registry: Z.ai's Coding Plan (Anthropic protocol) + Venice.ai (OpenAI protocol, key or x402 wallet), no OpenAI or Anthropic (+ providers.test.ts)
├── tts.ts                 # PocketTTS client: voice replies (+ tts.test.ts)
├── audio.ts               # WAV duration + ffmpeg WAV → OGG/Opus (+ audio.test.ts)
└── transport/
    ├── types.ts           # the Transport seam (InboundMessage / start / send / stop)
    ├── cli.ts             # terminal transport
    ├── discord.ts         # Discord transport on discord.js (+ discord.test.ts, 22 tests)
    ├── telegram.ts        # template — needs `bun add telegraf` + TELEGRAM_BOT_TOKEN
    └── slack.ts           # template — needs `bun add @slack/bolt` + tokens, Socket Mode
e2e/                        # the e2e suite: the real entrypoint against fake Discord / Z.ai / PocketTTS / Venice
persona/
├── SOUL.md                # character
├── IDENTITY.md            # the ID card
└── ROLE.md                # the job
data/profiles/<name>/
├── agent.sqlite           # Pi Durable's tables AND OptChat's optchat_* tables, one database
├── agent.lock             # single-writer lock (a Unix socket; src/single-writer.ts) — a second boot refuses
└── workspace/             # the agent's bash/read/write/edit sandbox for this profile
```

Bun manages the packages (`bun.lock`); Node runs everything.

## Run

```bash
bun install
cp .env.example .env       # dummies for the secrets + config; real keys arrive out of band (see Secrets)
bun run start              # the example .env starts the Discord channel
```

`bun run start` runs under `tsx watch`: saving any file under `src/` restarts the process on the same profile (a reply still in flight at that moment is not delivered — see Known gaps), and Ctrl+C stops it. `persona/` files and `.env` are not watched; they don't need it, they are read on every turn or every start.

With no `CHANNEL` set at all, it starts on the terminal instead. Run that with the plain runner, `./node_modules/.bin/tsx src/index.ts`, because the watcher restarts on any terminal input and stays alive after the script exits. There, `/prompt` prints the persona and the system prompt's sections in order, and `/memory` prints the view the agent's next request starts from.

Profiles keep separate memories and instructions:

```bash
OPTCHAT_PROFILE=work bun run start
OPTCHAT_PROFILE=personal bun run start
```

Telegram and Slack remain templates: each file lists what to install and where to get credentials.

## Secrets

Credential values in `.env` are **dummies** — sentinels that keep the variable names present while the real keys arrive out of band. Real environment variables always win over `.env` (Node's `process.loadEnvFile()` fills only what is missing), and that one rule lets the same repo run under both delivery styles with no code difference:

**On an instabox sandbox — instabox Secrets.** Save the key scoped to its host and select it for the box:

```bash
printf %s "$KEY" | instabox secrets set ZAI_API_KEY --host api.z.ai
instabox secrets select box-b93b3c --secrets ZAI_API_KEY   # or --secrets all
instabox secrets push box-b93b3c   # refresh the selection in a running box
```

The box never sees the real value. The secret arrives as a **placeholder environment variable** named after it, and an outbound proxy swaps the placeholder for the real value inside HTTPS request headers to the secret's hosts. So the placeholder shadows the `.env` dummy, the Bearer header carries the placeholder only as far as the proxy, and Z.ai sees the real key. Keep the dummy in `.env` regardless — a real value there would be shadowed anyway, and would be plaintext on disk for nothing.

**Anywhere else — rewrite `.env` or export real vars.** On a plain machine (the prod server's OpenBao `.env` rewrite, CI, a laptop) there is no proxy: real values go into `.env` directly, or into the environment, which still wins.

Four footnotes:

- **`DISCORD_BOT_TOKEN` cannot ride the instabox proxy.** The gateway login carries the token inside the WebSocket identify payload, not in an HTTPS header, so there is nothing for the proxy to swap. Wherever the Discord channel actually runs, its real token goes in `.env` (or the environment) directly. (REST calls would work through the proxy; the gateway does not.)
- **`VENICE_X402_PRIVATE_KEY` cannot ride it either, for a deeper reason.** The wallet key signs every request *locally* (SIWX) before any header exists; the proxy swaps placeholders only inside HTTPS request headers and never delivers the real value into the process. A placeholder env var would fail the boot's key-format check outright. The real key goes in `.env` (git-ignored) or the environment. `VENICE_API_KEY`, by contrast, rides a Bearer header exactly like `ZAI_API_KEY` and is Secret-eligible with a dummy in `.env`.
- **A 401 on the first request means neither source delivered.** Check `instabox secrets show <box>` for the selection and proxy status (it never prints values), and restart the process from a fresh shell so the placeholder is in its environment.
- **Node rejects the proxy's certificate (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`) until it is told about it.** The proxy terminates HTTPS with its own CA, which is installed in the system trust store — but Node ignores that store and ships its own bundle. In the shell that starts the agent: `export NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/instabox-proxy.crt` (instabox machines; the `.bashrc` on this box already does). Until a Secret is selected for a host, its traffic isn't intercepted and plain Node works — a 401 from the model endpoint before the selection is not this failure.

## Discord

The agent answers **DMs**, and **every message** in the channels listed in `DISCORD_ALLOWED_CHANNEL_IDS` — no @mention needed; a thread hanging off one counts too. Every other server channel is ignored, mentions included, so it only listens where you told it to. With no channel list it falls back to answering @mentions anywhere (DM-only setups). Replies go back to the same channel or thread.

**Only listed users can talk to it.** The agent can run shell commands on this machine, so the transport refuses to start without `DISCORD_ALLOWED_USER_IDS`, and it ignores everyone else — in every channel.

A step-by-step runbook with the exact portal settings lives in [runbooks/DISCORD_BOT_TOKEN.md](runbooks/DISCORD_BOT_TOKEN.md).

### Setup

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
2. **Bot** → **Reset Token**, and put the token in `.env` as `DISCORD_BOT_TOKEN`.
3. Find your own user id: Discord → Settings → Advanced → **Developer Mode**, then right-click your name → **Copy User ID**. Put it in `DISCORD_ALLOWED_USER_IDS` (comma-separated for more people).
4. Copy the ids of the channels it should live in (Developer Mode → right-click a channel → **Copy Channel ID**) into `DISCORD_ALLOWED_CHANNEL_IDS`, and enable **Message Content Intent** under Privileged Gateway Intents on the portal's Bot page.
5. Set `CHANNEL=discord` in `.env` and run `bun run start`. It logs in and prints an **invite link** (View Channel, Send Messages, Embed Links, Read Message History, Attach Files). Open it to add the bot to a server; from then on it answers every message in its channels, and DMs.

The Message Content intent is requested automatically as soon as `DISCORD_ALLOWED_CHANNEL_IDS` is set — reading those messages without a mention needs it — and if it is not enabled on the portal, login fails with a message saying so. DMs and @mentions work without it.

| Variable | Required | What it does |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | yes | Bot token from the Developer Portal |
| `DISCORD_ALLOWED_USER_IDS` | yes | The only users the agent answers |
| `DISCORD_ALLOWED_CHANNEL_IDS` | no | The channels the agent answers every message in (DMs are always served); unset, it answers @mentions anywhere |
| `DISCORD_API_BASE` | no | Base URL of Discord's REST API — the e2e suite's seam for a fake Discord (the gateway follows wherever `/gateway/bot` answers); never set in production |

Replies longer than 2000 characters are split at paragraph, line or word boundaries, and a "typing" indicator shows while the agent works. The model is told it is answering on Discord and that replies render Markdown.

## Voice replies (PocketTTS)

Point `POCKET_TTS_URL` at a running [PocketTTS](https://github.com/kyutai-labs/pocket-tts) (`pocket-tts serve`, Kyutai's CPU-only TTS) and replies arrive as **voice messages**: the reply text is cleaned of Markdown, sent to `POST /tts`, and the returned WAV becomes an OGG/Opus voice bubble on Discord (`ffmpeg` converts; install it on the VPS), carrying duration and waveform metadata so the bubble renders its real shape. The text is the **fallback** — sent only when audio generation or delivery fails, never alongside the voice message — and the conversation journal always keeps the text; audio never enters it. Audio failures are logged, never reported as errors. Without ffmpeg, the WAV is attached as a plain file instead. Delivery itself is durable (see Durability model): a crash before the send only delays the reply to the next boot or sweep tick, and the voice is re-synthesized then.

| Variable | Default | What it does |
| --- | --- | --- |
| `POCKET_TTS_URL` | unset (voice off) | Base URL of `pocket-tts serve`, e.g. `http://localhost:8000`. Set it to turn voice on. |
| `TTS_VOICE` | the service's default | An http(s)/hf:// URL to an audio sample; a built-in voice name (`alba`, `marius`, …) while `TTS_VOICE_DIR` is unset; with `TTS_VOICE_DIR` set, a cloned voice's identifier — any bare name is then a file stem |
| `TTS_VOICE_DIR` | unset | Directory of cloned-voice `.safetensors` files; `TTS_VOICE` then takes a file stem (`<stem>` for `<stem>.safetensors`) |

The voice budget (replies over it arrive as text) is a code constant, not a variable.

A **voice gate** filters what gets spoken at all: replies with code fences, lists, links, or tables — or over the budget — arrive as text instead, with the reason in the agent log. Inline code, emphasis and headings are fine spoken, so they never gate. The budget is a code constant (`VOICE_BUDGET_CHARS`, 1350 ≈ 90 s of speech, `src/tts.ts`); longer replies always arrive as text.

The server install — systemd unit, caches, boot behavior, verification — has its own runbook: [runbooks/POCKET_TTS_SERVER.md](runbooks/POCKET_TTS_SERVER.md) (systemd, not pm2, and why).

### A cloned voice

PocketTTS clones a voice from an audio sample. Export the sample once — it becomes a voice embedding that loads very fast — and then either serve it as the service's default (every reply in that voice, no pi-chatterbox configuration) or put it in `TTS_VOICE_DIR` and select it by identifier:

```bash
uvx --index https://download.pytorch.org/whl/cpu pocket-tts export-voice sample.wav voice.safetensors   # the first 30 seconds are used

# Service-wide default (keep TTS_VOICE unset):
uvx --index https://download.pytorch.org/whl/cpu pocket-tts serve --default-voice voice.safetensors

# Or selectable per identifier from .env:
mv voice.safetensors /data/home/pocket-tts/voices/mine.safetensors
#   TTS_VOICE_DIR=/data/home/pocket-tts/voices
#   TTS_VOICE=mine
```

With `TTS_VOICE_DIR` set, `TTS_VOICE` takes the file stem — the identifier — and the bot uploads the file fresh on every reply (`voice_wav`), so adding or replacing a voice needs no restart of either side. A missing identifier is reported at startup along with the identifiers that do exist, and replies go out as text until the file appears. No HTTP server over the directory is needed — deliberately: the `voice_url` route does accept http(s) URLs, but pocket-tts caches downloads keyed by URL hash, so a replaced file would keep speaking the *old* voice until that cache is cleared. The upload path can't go stale.

Without `TTS_VOICE_DIR`, `TTS_VOICE` only takes what `pocket-tts serve`'s `voice_url` accepts — a built-in name or an http(s)/hf:// URL, not a local file; a local value is reported at startup and replaced by the service's default voice.

The sample and its embedding are biometric material: keep them out of git (treat them like secrets), and clone only voices you have consent to clone — pocket-tts's usage policy forbids impersonation.

PocketTTS itself is best run as its own service on the same machine — `uvx pocket-tts serve` (Python) or the standalone Rust binary from its releases (no Python, needs AVX2), kept on localhost. It loads the model once and streams WAV as it generates (~200 ms to the first chunk, faster than real time on a CPU).

Discord's voice bubble rendering is untested against a live bot; the audio path is verified against a real PocketTTS service (see Verified).

## Models and providers

Model choices live in `.env` — **two parallel paths, selected by a sentinel file**:

- **Standard (non-private):** `MODEL=zai/glm-5.4` for conversation, `COMPACTOR_MODEL=zai/glm-5.3-flash` for summaries — Z.ai's GLM Coding Plan over its Anthropic-compatible endpoint with pi-ai's Anthropic adapter (`src/providers.ts`).
- **Private:** `MODEL_PRIVATE=venice_ai/olafangensan-glm-4.7-flash-heretic` for conversation, `COMPACTOR_PRIVATE=venice_ai/openai-gpt-oss-120b` for summaries — Venice's private-tier models, so conversation and summaries never reach Z.ai.
- **The switch is the sentinel file `.private` next to `.env`** — existence only, `/.private` is git-ignored, so the privacy choice never lands in a commit. Present → the private pair (`MODEL_PRIVATE`/`COMPACTOR_PRIVATE`); absent → the standard pair. It is re-checked **before every turn**: `touch .private` flips the pair on the next message, delete it to flip back — no restart. The boot log names the mode and every flip is logged (`privacy flip: …`); a missing variable for the active path fails that turn with an actionable message. `PRIVATE_SENTINEL` overrides the file's path (the e2e suite's seam).
- **The one shared history — a known consideration.** All eras write one profile's memory tree, and every request carries the view (summaries of the whole history) to whichever provider serves the turn. So private-era summaries do reach Z.ai after a flip back, and `zoom`/`search` can pull private originals into a standard-era context. What the flip *does* guarantee: pending summaries drain under the old compactor before a swap, so a private message is never *summarized* by the other provider. For strict separation, run the private era as a **distinct OS user in a separate checkout** with `chmod 700` on its data — safe from other users, not from `root`.

| Variable | Default | What it does |
| --- | --- | --- |
| `MODEL` | — | Standard path: the conversation model, `provider/model-id` |
| `COMPACTOR_MODEL` | `MODEL` | Standard path: the summary model — deliberately the plan's cheapest |
| `MODEL_PRIVATE` | — | Private path: the conversation model |
| `COMPACTOR_PRIVATE` | `MODEL_PRIVATE` | Private path: the summary model |
| `ZAI_API_KEY` | — | Your Coding Plan key, sent as a Bearer token |
| `ZAI_ANTHROPIC_BASE_URL` | `https://api.z.ai/api/anthropic` | Only if Z.ai moves its endpoint |

- **The endpoint decides both the protocol and the billing.** Z.ai serves the plan at `https://api.z.ai/api/anthropic` (Anthropic Messages) and at `https://api.z.ai/api/coding/paas/v4` (OpenAI), both on plan quota. `https://api.z.ai/api/paas/v4` is pay-as-you-go and draws on your balance. This project uses the first. There is no `anthropic.z.ai`: that host does not resolve.
- **pi-ai's built-in `zai` provider is replaced**, because it speaks the OpenAI protocol against the second of those URLs.
- **Only the three models the plan serves are offered:** `glm-5.4`, `glm-5.3` and `glm-5.3-flash`. Anything else fails at boot and lists them, rather than failing at the first request.
- The boot log prints the endpoint that will answer, for example `model zai/glm-5.4 → https://api.z.ai/api/anthropic`.

OpenAI and Anthropic are removed from the registry. pi-ai's other built-in providers (OpenRouter, Google, Groq, xAI, DeepSeek, Mistral, Together, NVIDIA and the rest) remain available: set `MODEL` and the matching key. For the Chinese Coding Plan, point `ZAI_ANTHROPIC_BASE_URL` at `https://open.bigmodel.cn/api/anthropic`. That host answers, but it has not been tried with a key.

### Venice.ai — the parallel provider

`MODEL_PRIVATE=venice_ai/<id>` (or `MODEL=venice_ai/<id>`) switches the bot to [Venice.ai](https://venice.ai)'s OpenAI-compatible API (`src/providers.ts`), with either credential:

| Variable | Default | What it does |
| --- | --- | --- |
| `VENICE_API_KEY` | — | Key mode: a Venice API key, sent as a Bearer token |
| `VENICE_X402_PRIVATE_KEY` | — | Wallet mode: a 0x-prefixed EVM private key; signs every request locally (SIWX) and spends the wallet's prepaid USDC ledger on Base |
| `VENICE_X402_TOPUP_USD` | `5` | Assisted top-up when the ledger runs dry (0 disables); at most 3 per process |
| `VENICE_BASE_URL` | `https://api.venice.ai/api/v1` | Endpoint override — the e2e suite's seam |

- **The API key wins when both credentials are set** (logged at boot); with neither, the provider registers but the first request fails plainly.
- **Pinned catalog, offline boot:** exactly six models are offered — `deepseek-v4-flash`, `deepseek-v4-pro`, `venice-uncensored-1-2`, `z-ai-glm-5-3-flash`, plus the private pair `olafangensan-glm-4.7-flash-heretic` (200K context) and `openai-gpt-oss-120b` (128K) — with context windows and per-1M-token prices from docs.venice.ai (2026-12-16). The base URL carries `/api/v1` on purpose: the OpenAI SDK appends `/chat/completions` to it, so a `/v1`-less URL 404s. Venice adds and retires models often; a retired pin fails at boot listing what is offered, and the catalog is refreshed by hand.
- **Wallet mode is x402 with a twist:** completions are never paid per request. Every call carries a fresh `SIGN-IN-WITH-X` header (single-use, 5-minute validity) and debits Venice's internal USDC ledger — `X-Balance-Remaining` rides responses (debug log; one warn below $1). When the ledger runs dry, the wrapper confirms the balance, tops up through the actual x402 dance (402 challenge → signed payment → credit), **waits until the ledger can consume** (settlement can lag seconds), and retries the same request once — the conversation never notices. The per-process cap and the top-up amount bound the auto-spend; with top-up disabled or the cap spent, the run fails in plain words naming the wallet and the knob, and nothing is spent.
- **Wallet mode sends no Bearer:** pi-ai's auth gate is satisfied with a placeholder that the wallet fetch wrapper strips before the wire. The client library (`venice-x402-client`, ethers + x402) loads on the first wallet request, so key-mode boots never pay for it.
- Pointing `COMPACTOR_MODEL` at a venice model in wallet mode is real money per summary — boot warns. The x402 wallet smoke test — free stages first, then the funded dance on the live bot — has its own runbook: [runbooks/VENICE_X402.md](runbooks/VENICE_X402.md).

## Configuration

| Variable | Default | What it does |
| --- | --- | --- |
| `CHANNEL` | `cli` when unset | `discord` in `.env.example`; also `cli` \\| `telegram` \\| `slack` |
| `OPTCHAT_PROFILE` | `default` | Which memory database and instructions to open |
| `PERSONA_DIR` | `persona` | Directory holding `SOUL.md`, `IDENTITY.md`, `ROLE.md` |
| `SYSTEM_PROMPT` | none | Extra instructions, rendered after the persona and the memory docs |
| `DISCORD_*` | — | See [Discord](#discord) |
| `MODEL`, `COMPACTOR_MODEL`, `ZAI_*`, `VENICE_*` | — | See [Models and providers](#models-and-providers) |
| `POCKET_TTS_URL`, `TTS_VOICE`, `TTS_VOICE_DIR` | — | See [Voice replies](#voice-replies-pockettts) |

The rest is deliberately **code, not configuration** — tuned by running the bot, so `.env` carries only user settings:

| Constant | Where | Value |
| --- | --- | --- |
| `SETTLE_MS` | `src/index.ts` | 10 s — how long shutdown waits for pending summaries |
| `SUMMARY_JOBS` | `src/index.ts` | 4 — summary builds in flight at once (raised after the 2026-12-15 request-rate storm) |
| `SUMMARY_RETRY_MS` | `src/index.ts` | 60 s — wait before a failed summary retries |
| `READY_TIMEOUT_MS` | `src/index.ts` | 5 min — boot waits this long for the memory backlog before coming online anyway |
| `SEARCH` | `src/index.ts` | on — the `search` tool over original messages |
| `VOICE_BUDGET_CHARS` | `src/tts.ts` | 1350 — voice budget in chars of speakable text |

`MODEL`/`SYSTEM_PROMPT` are re-applied to an existing profile on every start (an unset `SYSTEM_PROMPT` clears it), so changing them in `.env` takes effect. `MODEL` and `COMPACTOR_MODEL` are checked at boot against what their provider serves; the error lists them.

## Durability model

- **One database, one connection.** Pi Durable and OptChat share a single SQLite connection, so memory writes never interleave with a Pi transaction.
- **Crash recovery.** On boot `harness.resume()` continues unfinished runs. Memory logging is idempotent through per-entry receipts, so a restart logs nothing twice and summarizes nothing again.
- **Idempotent intake.** Each inbound message becomes a durable `requestId` (`transport:chat:messageId`). A redelivered message returns the original answer instead of running twice.
- **Durable delivery.** The journal, not the message handler, is the source of truth for what a chat is owed: a sweep (`src/forward.ts`) walks settled input submissions past a cursor file (`delivery-cursor.json`, one number, written atomically after each send) and delivers every reply — voice-first, audio synthesized at delivery time from the journaled text. A crash anywhere between the answer's commit and its send only delays delivery to the next boot or the next 10 s sweep tick. Delivery is at-least-once: a crash in the sliver between send and cursor write re-delivers once.
- **Graceful shutdown.** Handlers already running finish first, then it waits for in-flight runs, lets OptChat reset the context and remember the last exchange, and gives pending summaries the settle window; anything left is redone on next start. A second Ctrl+C exits at once.
- **Tools are durable too.** `bash`/`read`/`write`/`edit` run as checkpointed tasks in the profile's `workspace/`. One killed mid-run comes back as an interrupted result rather than silently rerunning.

## Running more than one instance

Several checkouts can run on one machine under one user — one agent per checkout, each with its own `data/`, `.env`, `persona/` and profile lock (the lock lives under the checkout's `data/profiles/…`, so it guards within a checkout, and different checkouts don't collide). Give each checkout a distinct `OPTCHAT_PROFILE`, and distinct `DISCORD_ALLOWED_CHANNEL_IDS` (or its own bot token). Keep the checkout path short: the lock is a Unix socket and paths over 100 bytes refuse to bind (`src/single-writer.ts`), so a deeply nested checkout fails every boot. `deploy/pi-chatterbox@.service` runs one checkout as one systemd service: `sudo cp deploy/pi-chatterbox@.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now pi-chatterbox@<checkout-folder>` (the folder name under `/data/home`; `%n` is fed to the persona's self-restart as `PI_CHATTERBOX_UNIT`, so an instance restarts only itself — the default checkout's hand-rolled unit sets no such variable and falls back to `pi-chatterbox`; a checkout run in a terminal has no unit at all and must not rely on the persona's restart).

What the instances **share**, by design: the Z.ai plan's requests-per-minute limit when they source the same key — and the machine-global instabox secrets file delivers exactly one key, so per-instance credentials need distinct org Secrets or per-unit env (a summary storm in one instance then eats the others' budget; the 429 self-heal logs make it visible), the PocketTTS service on `127.0.0.1:8000` (one warm model serving all instances — capacity contention only) and its cloned-voice directory (a replaced voice file changes every instance pointing at `TTS_VOICE_DIR`; private voices mean a separate directory per instance), the journald budget (`SystemMaxUse=1G` across all units' logs — a verbose instance evicts the others' recent lines), and the disks. Conflicts between instances are loud by intent — duplicate replies, lock refusals, 429 storms — not guarded against in code.

**PII:** separation between checkouts is data hygiene, not a security boundary. Everything an instance owns sits inside its checkout (`data/`, `.env`, `persona/`), so deletion and backup are per-instance — but instances running as the same OS user can read each other's SQLite, and each instance's `bash` tool can reach any path that user can. When some instances handle PII that others must not see, run them as **different OS users** (`User=` in the template unit; then also `chown -R` the checkout and keep profile lock paths per-user) or on separate machines.

## Verified

- Typecheck clean against pi-durable 1.10.0, including pi-optchat's own declarations.
- Full request path with a dummy key: request built from the view and sent to the provider (401, as expected), exchange logged to `optchat_log`, clean shutdown.
- Restart on the same profile: the next request's view contains the previous exchange.
- Persona: leads the prompt (`SOUL.md`, `IDENTITY.md`, `ROLE.md`, then OptChat's doc, then `SYSTEM_PROMPT`); an edit mid-process reaches the next request as a minimal system-entry patch; an unreadable file keeps its last shown text and is reported, without stopping the boot or the request.
- Z.ai provider: 8 tests (`src/providers.test.ts`) pin the endpoint on the provider and on every model, the three plan models, the Bearer header and the absence of OpenAI and Anthropic. Against the real endpoint with a dummy key, Z.ai answers `401 token expired or incorrect`, which is its invalid-key reply rather than its no-credentials reply: the request reached `https://api.z.ai/api/anthropic` and the Bearer header was read.
- Venice provider: `src/providers.test.ts` pins the four-model catalog on the OpenAI protocol, the base-URL override, Bearer auth in key mode, the placeholder-auth strip and key-wins in wallet mode, a malformed wallet key failing at boot, the top-up amount parsing, and every branch of the 402 ledger handler (top-up → confirm-funded → retry-once; disabled; capped; failed top-up; a retry that still 402s). E2e (`e2e/venice.test.ts`) runs the real bot against a fake Venice: a key-mode turn with the Bearer on the wire; an empty ledger topped up over x402 mid-turn (fresh SIWX header on the retry, exactly one signed payment, the reply delivered); a disabled top-up failing in plain words with nothing spent. Against the real endpoint with a dummy key, Venice answers `401 "Authentication failed"` — the request reached `api.venice.ai` and the Bearer header was read.
- Discord transport: 22 tests against a fake client, with no token needed. They cover who is answered (allowlist, DMs vs. @mentions, bots ignored), mention stripping, splitting of long replies, the typing indicator and shutdown. Against the real Discord API, with an invalid token, login fails with a clear message and a non-zero exit.
- E2e, the live path without real Discord (`bun run test:e2e`, `e2e/`): the real `src/index.ts` runs as a child process against a fake Discord (gateway WebSocket + REST on one port, reached via `DISCORD_API_BASE` — the gateway connects wherever `/gateway/bot` answers), a fake Z.ai (Anthropic Messages SSE on `ZAI_ANTHROPIC_BASE_URL`), a fake PocketTTS and a fake Venice (OpenAI SSE + the SIWX/ledger front doors on `VENICE_BASE_URL`). Six scenarios: a full turn — allowlist refusal, the real prompt wiring, the reply delivered through journal and sweep, the summarizer's line gating the next turn's prompt, the delivery cursor, the profile lock refusing a second writer, graceful shutdown; voice-first delivery (real ffmpeg OGG, voice flags and waveform on the wire) with the gate falling back to text on a link; an answer committed while delivery failed, redelivered from the journal by the next boot's sweep; and the three Venice scenarios above.
- Voice path: a real PocketTTS service returns a valid RIFF WAV from `POST /tts` (2026-12-14); re-verified 2026-12-16 for the cloned-voice routes — `voice_url` with a localhost HTTP server, the `voice_wav` upload of a `.safetensors` file, and the 400 a bare non-built-in identifier gets. The boot log was exercised for a found and a missing identifier on the real voices directory.
- Node and Bun: with Bun installing the packages, typecheck, the 125 tests and the smoke test pass on Node 26.15.0 (the `engines` floor since 2026-12-16; before that 22.13–25 were verified with the hand-rolled loader). `bun run` executes the scripts with the real Node on the PATH.

Not verified here (needs a real key or bot token): a **real completion from Z.ai** (the e2e suite exercises the whole request path against a canned endpoint, not the real model's behavior), how the shipped persona shapes the model's behavior (only that it is in the prompt), a **live Discord session** (the e2e suite covers a full message-in → reply-out turn against a fake gateway + REST, not Discord's rate limits, reconnects or message edge cases), and the Telegram and Slack templates. **Venice's live wallet path**: a real completion in either mode, a real ledger debit or top-up on Base, and a live wallet-authenticated stream — the e2e wallet dance runs against a fake ledger; the only real-credential contact so far is the dummy-key 401.

## Known gaps

- **All chats share one profile's memory.** A profile is one endless chat, which suits a personal agent. For separate memories, run one process per profile. For a group chat, give the compactor a speaker-aware prompt (see `pi-optchat` `docs/durable.md`).
- **A message that arrives mid-run queues but is not re-admitted after a restart** — pi-durable places a submission only at admission time, so a queued input stays orphaned until the next admission; re-send it. Once it settles, its reply delivers through the durable sweep. (The older gap this one sat beside — resumed answers committed but never pushed — closed on 2026-12-16 with durable delivery, `src/forward.ts`.)
- **Text only.** Images aren't passed through `offloadImages`, so keep inputs to text for now. On Discord, a message with no text (only attachments) is ignored, and edited messages don't trigger a new run.
- **Telegram and Slack are untested stubs**; message length caps are noted in each file.
- **No encryption at rest.** Chats live in `data/profiles/<name>/agent.sqlite` in plaintext. A possible route forward is `better-sqlite3-multiple-ciphers` (better-sqlite3 with SQLCipher/wxsqlite3 compiled in — sync API, fits the shared `node:sqlite` connection in `src/agent.ts`); note that by current construction journald still holds chat plaintext for 7 days (`journalctl -u pi-chatterbox`, see the retention drop-in), so it covers the database only.

## Notes

- **Bun is the package manager, Node is the runtime.** `bun install` writes `bun.lock`; there is no `package-lock.json` and no `.npmrc` (Bun resolves pi-optchat's optional peer range of pi-durable `~1.5 || ~1.6` on its own, where npm needed `legacy-peer-deps`). The scripts call `tsx`, `tsc` and `node` directly, so they run on Node. Bun blocks `protobufjs`'s post-install notice; nothing needs it.
- Node **26 or later** (declared in `engines`): `node:sqlite` is stable on 26, so there is no ExperimentalWarning. The TypeScript target is ES2024; ES2025 stdlib (`Promise.try`, `RegExp.escape`) is available on 26 if wanted.
- **Z.ai says the Coding Plan is "strictly limited to use within officially supported tools and products."** A personal agent is your own call to make against that; `https://api.z.ai/api/paas/v4` is the pay-as-you-go endpoint if you'd rather bill a balance.
- **Why the Discord transport is hand-rolled.** Vercel's Chat SDK (`@chat-adapter/discord`) is the well-maintained package in this space and was evaluated: by default it drops a message that arrives while a handler is busy, truncates outgoing text at 2000 characters, requires the application's public key and a state adapter even for gateway-only use, and makes the privileged Message Content intent mandatory. It could be made to work, but every one of our needs was a workaround, so the transport uses `discord.js` directly (what Chat SDK uses underneath). `pi-durable-bot` ("Pots") is a complete alternative built on pi-durable with Discord and more; it's an app, not a library, and needs Node 24.
- Both upstream Pi packages are experimental and may change between releases.
