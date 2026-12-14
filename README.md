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
- The agent reads originals with `zoom` and `date` (plus `search` with `OPTCHAT_SEARCH=1`).

Summaries are extra model calls on the compactor model. Set `COMPACTOR_MODEL` to something cheap.

## Layout

```
src/
├── index.ts               # entrypoint: loads .env, boots the profile + chosen channel
├── agent.ts               # durable core: one SQLite connection for Pi Durable AND OptChat memory
├── persona.ts             # SOUL.md / IDENTITY.md / ROLE.md as the leading prompt sections
├── model.ts               # MODEL / COMPACTOR_MODEL resolution + key diagnostics
├── providers.ts           # the model registry: Z.ai's Coding Plan over the Anthropic protocol, no OpenAI or Anthropic (+ providers.test.ts)
├── tts.ts                 # PocketTTS client: voice replies (+ tts.test.ts)
├── audio.ts               # WAV duration + ffmpeg WAV → OGG/Opus (+ audio.test.ts)
├── env.ts                 # tiny .env loader
└── transport/
    ├── types.ts           # the Transport seam (InboundMessage / start / send / stop)
    ├── cli.ts             # terminal transport
    ├── discord.ts         # Discord transport on discord.js (+ discord.test.ts, 22 tests)
    ├── telegram.ts        # template — needs `bun add telegraf` + TELEGRAM_BOT_TOKEN
    └── slack.ts           # template — needs `bun add @slack/bolt` + tokens, Socket Mode
persona/
├── SOUL.md                # character
├── IDENTITY.md            # the ID card
└── ROLE.md                # the job
data/profiles/<name>/
├── agent.sqlite           # Pi Durable's tables AND OptChat's optchat_* tables, one database
└── workspace/             # the agent's bash/read/write/edit sandbox for this profile
```

Bun manages the packages (`bun.lock`); Node runs everything.

## Run

```bash
bun install
cp .env.example .env       # Discord bot token, your Discord user id, your Z.ai key
bun run start              # the example .env starts the Discord channel
```

With no `CHANNEL` set at all, it starts on the terminal instead. There, `/prompt` prints the persona and the system prompt's sections in order, and `/memory` prints the view the agent's next request starts from.

Profiles keep separate memories and instructions:

```bash
OPTCHAT_PROFILE=work bun run start
OPTCHAT_PROFILE=personal bun run start
```

Telegram and Slack remain templates: each file lists what to install and where to get credentials.

## Discord

The agent answers **DMs**, and in servers only the messages that **@mention** it. Replies go back to the same channel or thread.

**Only listed users can talk to it.** The agent can run shell commands on this machine, so the transport refuses to start without `DISCORD_ALLOWED_USER_IDS`, and it ignores everyone else.

### Setup

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
2. **Bot** → **Reset Token**, and put the token in `.env` as `DISCORD_BOT_TOKEN`.
3. Find your own user id: Discord → Settings → Advanced → **Developer Mode**, then right-click your name → **Copy User ID**. Put it in `DISCORD_ALLOWED_USER_IDS` (comma-separated for more people).
4. Set `CHANNEL=discord` in `.env` and run `bun run start`. It logs in and prints an **invite link** (View Channel, Send Messages, Embed Links, Read Message History). Open it to add the bot to a server you are in; you can then DM it, or @mention it in a channel.

No privileged intents are needed for that. To have it answer **every** message in certain channels, without a mention, set `DISCORD_ALLOWED_CHANNEL_IDS` and `DISCORD_MESSAGE_CONTENT=1`, and enable **Message Content Intent** under Privileged Gateway Intents on the portal's Bot page.

| Variable | Required | What it does |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | yes | Bot token from the Developer Portal |
| `DISCORD_ALLOWED_USER_IDS` | yes | The only users the agent answers |
| `DISCORD_ALLOWED_CHANNEL_IDS` | no | In servers, serve only these channel ids (DMs are always served) |
| `DISCORD_MESSAGE_CONTENT` | off | `1`: answer every message in the allowed channels, no @mention needed |

Replies longer than 2000 characters are split at paragraph, line or word boundaries, and a "typing" indicator shows while the agent works. The model is told it is answering on Discord and that replies render Markdown.

## Voice replies (PocketTTS)

Point `POCKET_TTS_URL` at a running [PocketTTS](https://github.com/kyutai-labs/pocket-tts) (`pocket-tts serve`, Kyutai's CPU-only TTS) and every text reply is followed by a **voice message**: the reply text is cleaned of Markdown, sent to `POST /tts`, and the returned WAV becomes an OGG/Opus voice bubble on Discord (`ffmpeg` converts; install it on the VPS). Without ffmpeg, the WAV is attached as a plain file instead. The text reply is always the source of truth — audio failures are logged, never reported as errors.

| Variable | Default | What it does |
| --- | --- | --- |
| `POCKET_TTS_URL` | unset (voice off) | Base URL of `pocket-tts serve`, e.g. `http://localhost:8000`. Set it to turn voice on. |
| `TTS_VOICE` | the service's default | A built-in voice name (`alba`, `marius`, …) or an http(s)/hf:// URL for cloning |
| `VOICE_MAX_CHARS` | no limit | Replies longer than this are not spoken |

PocketTTS itself is best run as its own service on the same machine — `uvx pocket-tts serve` (Python) or the standalone Rust binary from its releases (no Python, needs AVX2), kept on localhost. It loads the model once and streams WAV as it generates (~200 ms to the first chunk, faster than real time on a CPU).

Discord's voice bubble rendering is untested against a live bot; the audio path is verified against a real PocketTTS service (see Verified).

## Models and providers

The default is Z.ai's **GLM Coding Plan**, reached through Z.ai's Anthropic-compatible endpoint with pi-ai's Anthropic adapter (`src/providers.ts`).

| Variable | Default | What it does |
| --- | --- | --- |
| `MODEL` | — (required) | `zai/glm-5.4` in the example |
| `COMPACTOR_MODEL` | same as `MODEL` | `zai/glm-5.3-flash` in the example: the model that writes OptChat's summary lines |
| `ZAI_API_KEY` | — | Your Coding Plan key, sent as a Bearer token |
| `ZAI_ANTHROPIC_BASE_URL` | `https://api.z.ai/api/anthropic` | Only if Z.ai moves its endpoint |

- **The endpoint decides both the protocol and the billing.** Z.ai serves the plan at `https://api.z.ai/api/anthropic` (Anthropic Messages) and at `https://api.z.ai/api/coding/paas/v4` (OpenAI), both on plan quota. `https://api.z.ai/api/paas/v4` is pay-as-you-go and draws on your balance. This project uses the first. There is no `anthropic.z.ai`: that host does not resolve.
- **pi-ai's built-in `zai` provider is replaced**, because it speaks the OpenAI protocol against the second of those URLs.
- **Only the three models the plan serves are offered:** `glm-5.4`, `glm-5.3` and `glm-5.3-flash`. Anything else fails at boot and lists them, rather than failing at the first request.
- The boot log prints the endpoint that will answer, for example `model zai/glm-5.4 → https://api.z.ai/api/anthropic`.

OpenAI and Anthropic are removed from the registry. pi-ai's other built-in providers (OpenRouter, Google, Groq, xAI, DeepSeek, Mistral, Together, NVIDIA and the rest) remain available: set `MODEL` and the matching key. For the Chinese Coding Plan, point `ZAI_ANTHROPIC_BASE_URL` at `https://open.bigmodel.cn/api/anthropic`. That host answers, but it has not been tried with a key.

## Configuration

| Variable | Default | What it does |
| --- | --- | --- |
| `CHANNEL` | `cli` when unset | `discord` in `.env.example`; also `cli` \\| `telegram` \\| `slack` |
| `OPTCHAT_PROFILE` | `default` | Which memory database and instructions to open |
| `COMPACTOR_REASONING` | `medium` | Compactor thinking level (`minimal`…`max`) |
| `OPTCHAT_SEARCH` | off | `1` adds the `search` tool |
| `OPTCHAT_SETTLE_MS` | `10000` | How long shutdown waits for pending summaries |
| `PERSONA_DIR` | `persona` | Directory holding `SOUL.md`, `IDENTITY.md`, `ROLE.md` |
| `SYSTEM_PROMPT` | none | Extra instructions, rendered after the persona and the memory docs |
| `DISCORD_*` | — | See [Discord](#discord) |
| `MODEL`, `COMPACTOR_MODEL`, `ZAI_*` | — | See [Models and providers](#models-and-providers) |
| `POCKET_TTS_URL`, `TTS_VOICE`, `VOICE_MAX_CHARS` | — | See [Voice replies](#voice-replies-pockettts) |

`MODEL`/`SYSTEM_PROMPT` are re-applied to an existing profile on every start (an unset `SYSTEM_PROMPT` clears it), so changing them in `.env` takes effect. `MODEL` and `COMPACTOR_MODEL` are checked at boot against what their provider serves; the error lists them.

## Durability model

- **One database, one connection.** Pi Durable and OptChat share a single SQLite connection, so memory writes never interleave with a Pi transaction.
- **Crash recovery.** On boot `harness.resume()` continues unfinished runs. Memory logging is idempotent through per-entry receipts, so a restart logs nothing twice and summarizes nothing again.
- **Idempotent delivery.** Each inbound message becomes a durable `requestId` (`transport:chat:messageId`). A redelivered message returns the original answer instead of running twice.
- **Graceful shutdown.** Handlers already running finish first, then it waits for in-flight runs, lets OptChat reset the context and remember the last exchange, and gives pending summaries the settle window; anything left is redone on next start. A second Ctrl+C exits at once.
- **Tools are durable too.** `bash`/`read`/`write`/`edit` run as checkpointed tasks in the profile's `workspace/`. One killed mid-run comes back as an interrupted result rather than silently rerunning.

## Verified

- Typecheck clean against pi-durable 1.10.0, including pi-optchat's own declarations.
- Full request path with a dummy key: request built from the view and sent to the provider (401, as expected), exchange logged to `optchat_log`, clean shutdown.
- Restart on the same profile: the next request's view contains the previous exchange.
- Persona: leads the prompt (`SOUL.md`, `IDENTITY.md`, `ROLE.md`, then OptChat's doc, then `SYSTEM_PROMPT`); an edit mid-process reaches the next request as a minimal system-entry patch; an unreadable file keeps its last shown text and is reported, without stopping the boot or the request.
- Z.ai provider: 8 tests (`src/providers.test.ts`) pin the endpoint on the provider and on every model, the three plan models, the Bearer header and the absence of OpenAI and Anthropic. Against the real endpoint with a dummy key, Z.ai answers `401 token expired or incorrect`, which is its invalid-key reply rather than its no-credentials reply: the request reached `https://api.z.ai/api/anthropic` and the Bearer header was read.
- Discord transport: 22 tests against a fake client, with no token needed. They cover who is answered (allowlist, DMs vs. @mentions, bots ignored), mention stripping, splitting of long replies, the typing indicator and shutdown. Against the real Discord API, with an invalid token, login fails with a clear message and a non-zero exit.
- Node and Bun: with Bun installing the packages, typecheck, the 30 tests and the smoke test pass on Node 22.13.0, 22.23.3, 24.24.0 and 25.9.0. `bun run` executes the scripts with the real Node on the PATH.

Not verified here (needs a real key or bot token): a **real completion from Z.ai** (only that requests reach the endpoint and are rejected for the dummy key), a real summarization by the compactor, how the shipped persona shapes the model's behavior (only that it is in the prompt), a **live Discord session** (a real message received and a real reply delivered), and the Telegram and Slack templates.

## Known gaps

- **All chats share one profile's memory.** A profile is one endless chat, which suits a personal agent. For separate memories, run one process per profile. For a group chat, give the compactor a speaker-aware prompt (see `pi-optchat` `docs/durable.md`).
- **After a restart, answers of runs resumed by `resume()` land in the transcript but aren't pushed to the chat.** A `conversation.watch()` forwarder would close this.
- **Text only.** Images aren't passed through `offloadImages`, so keep inputs to text for now. On Discord, a message with no text (only attachments) is ignored, and edited messages don't trigger a new run.
- **Telegram and Slack are untested stubs**; message length caps are noted in each file.

## Notes

- **Bun is the package manager, Node is the runtime.** `bun install` writes `bun.lock`; there is no `package-lock.json` and no `.npmrc` (Bun resolves pi-optchat's optional peer range of pi-durable `~1.5 || ~1.6` on its own, where npm needed `legacy-peer-deps`). The scripts call `tsx`, `tsc` and `node` directly, so they run on Node. Bun blocks `protobufjs`'s post-install notice; nothing needs it.
- Node **22.13 or later** (declared in `engines`): `node:sqlite` only exists without a flag from 22.13. The TypeScript target is ES2024, which Node 22 supports in full. You'll see an ExperimentalWarning for `node:sqlite`.
- **Z.ai says the Coding Plan is "strictly limited to use within officially supported tools and products."** A personal agent is your own call to make against that; `https://api.z.ai/api/paas/v4` is the pay-as-you-go endpoint if you'd rather bill a balance.
- **Why the Discord transport is hand-rolled.** Vercel's Chat SDK (`@chat-adapter/discord`) is the well-maintained package in this space and was evaluated: by default it drops a message that arrives while a handler is busy, truncates outgoing text at 2000 characters, requires the application's public key and a state adapter even for gateway-only use, and makes the privileged Message Content intent mandatory. It could be made to work, but every one of our needs was a workaround, so the transport uses `discord.js` directly (what Chat SDK uses underneath). `pi-durable-bot` ("Pots") is a complete alternative built on pi-durable with Discord and more; it's an app, not a library, and needs Node 24.
- Both upstream Pi packages are experimental and may change between releases.
