# pi-chatterbox

A personal agent that lives in your Discord, Apron, Telegram or Slack. You message, it answers with
its own voice and remembers everything you have ever told it.

It runs on your machine, under your API keys. There is no service in the middle:
your conversations leave the box only as model requests, and nothing about the
setup depends on anyone else's servers. If the process dies mid-reply — crash,
restart, power cut — it finishes the job the next time it starts.

Under the hood it is two small libraries — pi-durable (the journalled run
harness) and pi-optchat (the memory) — glued together by this repo's few
thousand lines of TypeScript. How they work is `CONTRIBUTING.md`'s business;
this file is about what the thing *is* and how to live with it.

## The ideas

### One endless conversation

A profile is a single conversation that never ends. Nothing is discarded:
recent messages stay verbatim, older ones are folded into terse summaries, and
those summaries fold into broader ones — a tree that grows wider the longer you
know each other. When it needs detail it once knew, it zooms back into the
originals. That is why "I told you this last week" works: it did read it, and
it can go look again.

### Everything is written down before it happens

Every inbound message is committed to a journal before the agent thinks about
it, and every reply is committed before it is sent. A cursor tracks what has
actually been delivered. So an interruption costs nothing: on the next start,
the agent delivers whatever it owed you. The one honest price of this
guarantee: in a narrow crash window you may see the same reply twice.

### Voice first

With a TTS service running, replies arrive as Discord voice messages, spoken in
a voice you chose — a built-in one, or a clone trained on a consented recording
(a `.safetensors` file; replacing it applies on the very next reply). If a
reply is not speakable — code, links, tables, or simply too long — it arrives
as text instead. Never both: the voice bubble is the reply, not a teaser.

### A persona, not a system prompt

The character lives in three ordinary Markdown files: `SOUL.md` (temperament
and values), `IDENTITY.md` (who it presents as), `ROLE.md` (the job in this
deployment — tools, rules, how to restart itself), in `persona/` unless
`PERSONA_DIR` points elsewhere — an untracked directory, for a persona that
stays out of the repo. They are read fresh on
every message: edit one mid-conversation and the very next reply already
reflects it. The files are yours to write; the agent treats them as who to be,
not as configuration to optimize.

### Two model pairs, and a privacy switch

There is a **standard pair** (conversation model + summary model, on Z.ai's
flat-rate Coding Plan) and a **private pair** (on Venice.ai or imgnAI, paid per use from
a prepaid crypto wallet). Which pair answers the next message is decided by the
existence of one file, `.private`, next to the config: touch it, and the next
conversation turn already runs privately (a message queued behind a long
answer may join that answer's turn); remove it to switch back — no restart, no
downtime. The memory is one shared history across both. That is a deliberate
trade-off: this is a personal agent, one relationship; hard separation between
eras needs a separate machine or OS user, not a flag.

### One process per memory

The profile database admits exactly one writer. A second process on the same
memory refuses to start and names whoever holds it; a crashed process's lock is
proven dead automatically. Two writers on one memory is the one failure mode
that corrupts the conversation, so the guard here is deliberately paranoid.

## What you need

- **Discord** — a bot token and your Discord user id. The Developer Portal
  walkthrough (toggles, intents, invite link) is `runbooks/DISCORD_BOT_TOKEN.md`.
- **A model** — a Z.ai Coding Plan key for the standard pair, and/or a
  Venice.ai or imgnAI API key or funded wallet for the private pair. Both live in `.env`
  (start from `.env.example`; every variable it mentions is documented there).
- **Node 26+** to run, **Bun** to install packages.
- **Voice (optional)** — the PocketTTS service and ffmpeg; setup in
  `runbooks/POCKET_TTS_SERVER.md`. Without it, every reply is text and nothing
  else changes.

## Running it

    bun install
    cp .env.example .env      # then fill in keys and your Discord user id
    ./node_modules/.bin/tsx src/index.ts

`.env` is read by Node itself at start, and a real environment variable always
wins over the file. A ` # comment` after an unquoted value is a comment, a
quoted value keeps its `#`, and a repeated key takes its last value.

For a terminal try-out without Discord: `CHANNEL=cli` — you get the same agent
in your shell, plus two inspection commands: `/prompt` (what the model is
told) and `/memory` (what it currently remembers).

`CHANNEL` names one channel (`discord`, `apron`, `telegram`, `slack`, `cli`) or several
(`"discord,apron"`); unset, it is `cli`.

`bun run start` is the same command in watch mode — a change under `src/`
restarts the bot — for an interactive terminal only: its watcher also restarts
on anything typed into it and outlives the script, so it fits neither
`CHANNEL=cli` nor a piped one-shot. The files in `persona/` need no restart at
all: they are read on every request.

### As a service

A user unit: no sudo to run, stop or restart it. Starting at boot is what
lingering is for — once, from a sudo shell: `sudo loginctl enable-linger "$(id -un)"`.

    mkdir -p ~/.config/systemd/user
    cp deploy/pi-chatterbox@.service ~/.config/systemd/user/
    systemctl --user daemon-reload
    systemctl --user enable --now pi-chatterbox@mybot    # one instance per checkout

The unit runs the plain command above, never the watcher: a watcher restart on
the bot's own `src/` edit once killed a reply mid-delivery. It starts at boot,
restarts after crashes, and waits out an in-flight reply before stopping
(`TimeoutStopSec=300`). A boot failure — bad token, refused profile lock, a
config error — fails the unit, so a dead bot never looks `active`.

- Logs: `journalctl --user -u pi-chatterbox -f`. When replies stop, read
  `journalctl --user -u pi-chatterbox -n 50`, not only `systemctl --user status`.
- An edit under `src/` applies on the next restart (`systemctl --user restart
  pi-chatterbox`); the bot restarts itself that way after its own edits.
- At boot it shows *offline* until its memory view is ready (`memory: catching
  up (N pending)…`, then `memory: ready in X s`). A silent boot means it
  already was.
- Secrets: on instabox the unit sources `/run/instabox/secrets/env` —
  placeholder values that the outbound proxy swaps in transit — through a
  shell, because systemd's `EnvironmentFile=` cannot parse its `export `
  lines. Tokens that travel in a WebSocket frame or a call's address
  (`DISCORD_BOT_TOKEN`, `APRON_TOKEN`, `TELEGRAM_BOT_TOKEN`,
  `SLACK_APP_TOKEN`) cannot ride that proxy and stay in `.env`.

Multiple independent copies on one machine are supported — one systemd instance
per checkout — but each must keep its own Discord channels, Apron rooms,
Telegram chats, Slack channels and user lists; two agents answering the same
chat is loud and wrong, and Telegram refuses a bot token polled by two
processes outright.
`CONTRIBUTING.md` says what else is and is not isolated between copies.

## How to talk to it

- Give it channels (`DISCORD_ALLOWED_CHANNEL_IDS`) and it answers **every**
  message in those channels — mention it or not; threads included. DMs always
  work. Every other channel in the server is ignored.
- With channels configured the bot asks Discord for the privileged Message
  Content intent; without them it needs only standard ones. Enable it in the
  Developer Portal (the runbook shows where) or the bot exits at start and
  says so in plain words. Reading reactions needs no Portal toggle and no
  role permission.
- **Apron, alongside Discord or instead of it.** The same agent answers in an
  [Apron](https://apron.chat) room: `CHANNEL=apron`, or `CHANNEL=discord,apron`
  for both at once. Set `APRON_URL`, the bot's `APRON_TOKEN` (or
  `APRON_TOKEN_FILE`), your `APRON_ALLOWED_USER_IDS` and the `APRON_ROOM_IDS` it
  lives in. A reply goes **only where it was asked** — ask on Discord,
  answered on Discord; ask in Apron, answered in Apron (2026-12-18; it used
  to go to both). A voice reply is a voice bubble on Discord and an MP3 the
  Apron client plays.
  On Apron a reply quotes the message it answers, and one redelivered after
  a crash never appears twice. A reaction you put on **its** message — a
  thumbs-up, say — is noticed without being answered: the agent is told at
  your next message in that room, so it knows, and nothing is posted.
  Reactions on anyone else's message are not for it. Discord works the
  same way, with one limit: Discord only reports reactions on messages
  the bot still has in memory, so one on a reply from before its last
  restart is not seen.
- **Telegram and Slack, the same way.** `CHANNEL=telegram`, `CHANNEL=slack`,
  or any of them together. Telegram needs a bot token from @BotFather and
  `TELEGRAM_ALLOWED_USER_IDS`; Slack needs the app's bot token, an
  app-level token (Socket Mode, so no public address) and
  `SLACK_ALLOWED_USER_IDS`. Both answer your DMs and, in groups and
  channels, only a message that @mentions them — unless you list the chats
  or channels they live in (`TELEGRAM_CHAT_IDS`, `SLACK_CHANNEL_IDS`),
  where every message is answered. A voice reply is a voice note on
  Telegram and an MP3 file on Slack. Slack renders Markdown and answers a
  thread in that thread; Telegram shows text exactly as written, so
  Markdown is visible there. Neither notices reactions or shows a running
  trace, and Slack has no typing indicator to show.
- On Apron you can watch it think: while a turn runs, one message from the bot
  quotes yours and streams the model's reasoning, then becomes the reply —
  voice included — with nothing of the reasoning left behind. A client too
  old for live text shows only that message's first line, then the reply.
  The reasoning is redacted like any reply, but anyone in the room can read
  it while it streams.
- The user allowlist is not a courtesy. The agent can run shell commands on the
  machine it lives on; whoever can message it can use the machine. Keep the
  list to yourself.
- It says plainly what it did ("found the file, moved it to …") and asks
  before anything destructive — deleting, posting on your behalf, spending.

## What it costs

- The **standard pair** rides a Z.ai Coding Plan subscription: flat rate,
  memory summaries included.
- The **private pair** debits Venice.ai's prepaid USDC ledger — cents per
  turn. The wallet can refill itself when it runs dry ($5 at a time, a few
  times per process at most); set `VENICE_X402_TOPUP_USD=0` to forbid that.

## Known limits

- **A reply can arrive twice, in one rare way or another.** After a crash
  between sending a reply and recording it, the same reply may be delivered
  again; and if the voice upload fails *after* Discord accepted it (a lost
  acknowledgement), the text goes out alongside the voice bubble. Both are the
  honest price of never silently losing a reply.
- **Messages sent while it is down never reach it.** Discord, Telegram and
  Slack do not replay history to a bot that was offline (Telegram keeps what
  arrived for a day, and the bot drops it when it starts, on purpose), and
  after a restart the bot deliberately
  shows *offline* until its memory has caught up — it would rather be honestly
  unavailable than reachable and slow. If you wrote during a restart and got
  no answer, send it again. Apron is the exception: it keeps a log, so after
  a restart the bot answers what was sent while it was down — but only the
  last quarter-hour, at most the ten most recent messages, five to a turn —
  so coming back costs it a turn or two and never a flood of stale answers.
  Reactions are never replayed at all: one given while it is down, or still
  waiting when it restarts, is never told — and on Discord one on a reply
  from before the restart is not even seen.
- **One memory shared by every chat.** Your DM and your channel are the same
  ongoing relationship, by design. Truly separate memories mean separate
  profiles (and processes).
- **Text in.** It does not look at pictures yet.
- **Plaintext at rest.** Chats live in a local SQLite file; anyone with the
  machine's disk can read them.
- **Best verified against fakes.** The whole live path is tested end to end,
  but against fake Discord/Apron/Telegram/Slack/model/TTS servers. The
  Apron transport was also exercised live against apron-go/11 (sign-in,
  posts, an MP3 voice upload, catch-up after a drop, a reaction on its own
  message); a long-lived real Discord session and a real wallet purchase
  remain the least-exercised paths. Telegram and Slack are both live since
  2026-12-18 — Telegram with voice notes, Slack answering @mentions as text
  while its voice shape is re-tested after a real-API refusal.
- **A reply waits for its own channel.** With several channels, a reply
  belongs to the channel it was asked on; if that channel is down, the reply
  stays in the journal and ships when it returns (given up after five failed
  sweeps, so a dead chat cannot block the others).
- **Voice that fails is text.** If the TTS service is down, erroring or
  hanging, or the reply is not speakable, you get the text on every channel.
  With `POCKET_TTS_URL` set and the service down, the bot still says at boot
  that voice is on.
- **The reasoning shown while it thinks is not private.** It is redacted like
  any reply and replaced within seconds, but anyone in the room can read it
  while it streams — and if the process is killed mid-turn, the last of it
  stays behind as an ordinary message and the reply is posted separately
  after the restart.

## Going deeper

- `CONTRIBUTING.md` — the manual for anyone changing the code: commands, the
  test suites and their fakes, every subsystem's wiring, and the measured
  decisions and traps behind them. Read it before changing code.
- `TODO.md` — what is done, what is open, and what is not verified yet.
- `runbooks/` — the Discord token walkthrough, the voice server install, the
  wallet smoke test, and the Apron client spec for text-then-voice replies
  (`APRON_TEXT_THEN_VOICE_CLIENT.md`).
- `FUTURE_CONSIDERATIONS_FOR_MESSAGING_ADAPTERS.md` — what adopting a second
  chat platform would take, and in what order.
- `bun run test` (unit), `bun run test:e2e` (the live path against fakes), `bun run fakes` (those fakes on their own, to run the bot with no real server);
  `e2e/aprond.private.toml` runs the real Apron server privately, with throwaway
  accounts, for what a fake cannot show.
  `bun run typecheck`.
