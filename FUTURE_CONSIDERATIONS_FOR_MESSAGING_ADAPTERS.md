# Future considerations for messaging adapters

Status: notes for a discussion, 2026-12-15, brought up to date 2026-12-18. Telegram and Slack are
built (CONTRIBUTING.md → Transports), and most of the primitives below exist in some shape; the
open calls are still listed at the end, with what was taken by default while building. Written after reading Apron's spec (docs cached in
`/tmp/apron/`) against the four transports in `src/transport/`. Companion to `TODO.md`
("TG / Slack", "Apron chat replaces Discord").

Goal: with Discord, Telegram, Slack and Apron in play, work out which parts of the Discord
adapter are not Discord facts but chat facts — and should become a primitive the core owns,
so each new adapter is only the platform-specific remainder.

## Where we are

- `src/transport/types.ts` is the whole seam, 44 lines: `name`, a `context` string for the
  model, `start(onMessage, onEnd)`, `send`, `stop`, optional `sendVoice`. That smallness is a
  feature; everything below should keep it small.
- Discord and Apron are real adapters. Telegram and Slack are untested templates (dynamic imports,
  length caps noted) and have **no access control at all**.
- Since 2026-12-17 a process can serve several channels (`CHANNEL="discord,apron"`) over one profile,
  and every reply goes to each — decision B below, for delivery. Memory is not per chat and not per
  channel; the model is told every channel's rendering rules, but still not which one a message came
  from. Apron specifics (P7): audio is an MP3 `upload` embed, sent alone; P9's replay is built, for
  Apron only (`src/replay.ts`): after a dropped connection and after a restart alike, bounded and
  folded into a few turns. Positions come from the channel; the policy is channel-agnostic.

  Since 2026-12-18, the pieces a channel cannot be built without are written once: the access
  check is `allowlist()` (`src/transport/allow.ts`), called by every constructor (P1 — kept per
  channel rather than moved into `index.ts`, because ids are a channel's own); `chunk()` is
  `src/text.ts` with the limit as a parameter (P4); the working indicator's bookkeeping is
  `Typing` (`src/transport/typing.ts`), and `index.ts` ends it once per turn (P5); redaction is
  the core's (`src/redact.ts`). The bridge P8 asked for exists as the delivery sweep, and a
  transport conformance list (item 5 below) is still not built: each channel carries the same
  scenarios in its own test file.

## The decision that shapes everything else: four doors, or one agent with four doors

**A. One process per platform, each with its own profile.** Costs nothing new. Each platform
is a separate agent with separate memory; the two-writer rule in `CONTRIBUTING.md` must be respected
(never point two processes at one profile — see the "two-writer guard" item in `TODO.md`).

**B. One process hosting several transports over one profile.** One memory and one identity
across platforms ("asked on Discord, follow up on Telegram"). Needs: a per-message channel
context (today's `turnContext` is fixed once at `Agent.open`), a per-transport access policy,
and fault isolation (Slack's socket dropping must not take Discord down). Makes the two-writer
question moot inside the process.

Lean: start with A because it is free, and move to B only when cross-platform memory is
actually wanted. Everything below applies to both — that is the point of making them primitives.

## What lives in `discord.ts` today but isn't Discord

| Concern | Where it is now | What it really is |
|---|---|---|
| Who may talk | `classify()` + `DISCORD_ALLOWED_USER_IDS` / `_CHANNEL_IDS` | A security property of the agent (it runs shell commands), not of Discord. The TG/Slack templates have none. |
| Addressing | `stripBotMention`, DM-vs-channel-vs-mention logic | "Was this for me, and what did they say minus my name?" |
| Length | `DISCORD_MAX_LENGTH`, `chunk()` | Generic except the number. |
| What the model is told | hand-written `context` string ("renders Markdown", "2000 characters") | Derived facts about the channel, currently copied by hand. |
| Working indicator | `typingWhileWaiting` / `typingDone` | "The agent is working on this conversation." Discord's 10 s expiry is an implementation detail. |
| Conversation identity | `chatId` = channel id; a thread's own id | "Where does this reply go, and does it point at the message that triggered it?" |
| Voice | `sendVoice`: WAV → OGG/Opus → bubble | Core is already generic (`deliver.ts`, `audio.ts`); the adapter only adds fidelity. |
| Local commands | `/prompt`, `/memory`, gated on `transport.name === "cli"` in `index.ts` | "Intercept before the model." Every platform has a native notion of command. |
| Delivery | `send()` returns void | The core never learns whether a reply landed (README "Known limits"; durable delivery since 2026-12-16 narrowed this — see src/forward.ts). |
| Replays | `requestId` dedupes the run | The run is protected, the reply is not (see P9). |

## Proposed primitives (names provisional)

### P1. Access policy — owned by the core

`{ allowedUserIds, mode: "dm-or-mention" | "rooms" | "mention" }`, applied in `index.ts`
before `handle()`, never inside an adapter. The adapter only normalises a message
(`userId`, `isDirect`, `addressed`, `roomId`). Security logic lives in one place and is
tested once. Per-platform id lists stay platform-specific (`TELEGRAM_ALLOWED_USER_IDS` …)
because a Discord snowflake is not a Telegram id. **Do this before any Telegram or Slack token
is ever set**: today anyone in a group with those bots could run shell commands.

### P2. Addressing and a richer inbound message

`InboundMessage` gains `addressed: "direct" | "mention" | "room"`, `isDirect`,
`replyTo?` (the message being answered), `command?` (name + args, when the message was a
slash command), later `attachments?`. The adapter strips its own mention syntax (Discord
`<@id>`, Slack `<@U…>`, Telegram `@botname`, Apron's explicit `body.mentions`), so the core
never sees platform decoration. Local commands become a core concept instead of a `cli` special
case.

### P3. Declared capabilities, with the model's context composed from them

A plain object per transport, no negotiation framework:

```ts
capabilities: {
  maxLength: 2000,
  format: "markdown",              // | "mrkdwn" | "html" | "plain"
  working: "refresh",              // | "expiry" | "none"
  replyRef: true, reactions: true, edit: true,
  audio: { fidelity: "voice-message", formats: ["ogg/opus"], maxBytes: 8_000_000 }, // or "audio-file", or absent
}
```

The channel note the model gets each turn ("replies render Markdown; a reply over 2000
characters is split; the user sees a typing indicator") is generated from this. Telegram,
Slack and Apron then get a correct note for free instead of a hand-written one. Whether the
user sees a working signal matters to the *text*: where nothing shows, a long tool-using run
looks dead, and the model should say so in words.

### P4. Length and splitting — core, limit from capabilities

`chunk()` moves to the core with `maxLength` as a parameter. One improvement while moving it:
never cut inside a fenced code block or a link (today it cuts at paragraph / line / space,
which can split a fence across two messages on every platform). The effective reply length is
also capped by the voice budget when voice is on (`voiceGate`), so the model's "keep it short"
guidance should come from the smaller of the two.

### P5. Working indicator — the core turns it on and off

`setWorking(conversation, on | off)`. The core calls it when a run is accepted and when the
run ends, however the reply went — exactly the invariant the typing bug fix established by
hand (a voice reply never calls `send()`). Adapters refresh where the platform expires the
signal (Discord 10 s, Telegram ~5 s), send a duration where the server holds it (Apron
`activity.typing: seconds`, `0` stops), and fall back where there is none (Slack: a reaction
on the user's message, or a placeholder that is edited into the answer).

### P6. Conversation and reply target

`chatId` today means "where to send". Make that explicit and add an optional `replyTo`. All
four platforms can quote the triggering message (Discord `message_reference`, Telegram
`reply_parameters`, Slack `thread_ts`, Apron `reply_to`); in a busy room that is the
difference between an answer and a riddle. Thread policy is per platform and a real choice on
Slack (answer in the thread or in the channel).

### P7. Audio delivery with a fidelity level

The platform difference is not "audio or not" but what the user gets:

- `voice-message`: a bubble with waveform and duration (Discord; Telegram voice note).
- `audio-file`: a playable file, no bubble (Slack file upload; Apron upload → playable
  `og.audio` embed, 10 MB audio limit in `ext:media`).
- none (CLI).

`deliverReply`'s voice-first rule should be a function of fidelity. On `audio-file` a
two-minute recording with no transcript is a poor primary reply; text first with audio
attached — or text only — is probably right there. Conversion stays in the core (`audio.ts`);
adapters declare the formats they accept.

### P8. A delivery handle, and an outbox

`send()` returns `{ messageId }` (Telegram, Slack `ts`, Apron's `{"message_id"}` confirmation
all provide one). Uses: edit a placeholder into the answer, correct a reply, delete a mistaken
one. And: a pending delivery that survives a restart. pi-durable already commits the answer;
if the transport is down at that moment the delivery should wait in an outbox and go out on
reconnect instead of being lost — that closes the README gap "answers of runs resumed by
`resume()` land in the transcript but aren't pushed to the chat".

### P9. Replay and catch-up policy

Every platform redelivers (Discord gateway resume, Telegram holds updates 24 h, Slack retries
briefly, Apron has explicit `history` replay from a `log_id`). The `requestId` dedupes the
run — but `ask()` then returns the *original* answer, and `deliverReply` sends it again:
a duplicate bubble and a duplicate TTS spend. Two halves: adapters keep a cursor so they do
not replay history as new on connect, and the core distinguishes "already answered" from
"answer" (skip, or say so). Worth a test before Telegram, which redelivers on every restart
by default.

### P10–P12. Later, cheap to leave room for

Reactions (ack with an emoji — the inbound half is in since 2026-12-18 and channel-neutral: on Apron,
`classifyReaction` hands an allowed user's emoji on the agent's own message over as a note
`InboundMessage.note`, which `src/notes.ts` tells at the next turn; another channel needs only to
hand over the same note, and Discord is a `messageReactionAdd` handler plus the reaction intents
away. The outbound acknowledgement is not). Inbound attachments and voice notes (users will send them on Telegram; today dropped as
"Text only"). A lifecycle status per transport (`connected | reconnecting | dead`) so
"up on Discord, Slack socket dropped" is visible to the owner in one log line.

## Platform matrix

Discord and Apron columns were checked against the code and the spec today. Telegram and
Slack columns were checked against their API docs and two open-source connectors that run against
the real services when the adapters were built (2026-12-18), and not yet against the services themselves.

| | Discord | Telegram | Slack | Apron |
|---|---|---|---|---|
| Text limit | 2000 | 4096 | ~40,000 documented | no character cap; 256 KiB frame, server policy may trim |
| Format | Markdown | MarkdownV2 / HTML | mrkdwn (`*bold*`, no `**`) | CommonMark + GFM extras; no raw HTML; soft line break = hard break |
| Working signal | `sendTyping`, 10 s per call, refresh | `sendChatAction`, ~5 s, refresh | none for bots | `activity.typing` seconds, server-side expiry; optional capability |
| Reply reference | `message_reference` | `reply_parameters` | `thread_ts` | `reply_to` (cross-room allowed) |
| Threads | native | forum topics | native | child rooms (`parent_room_id`) |
| Edit own message | yes | yes | `chat.update` | `edit` capability: a new snapshot, later save wins |
| Reactions | yes | yes | yes | yes (§4.7, optional) |
| Audio reply | voice message bubble + waveform | voice note + waveform | file with a player | playable embed, no bubble |
| Offline inbound | gateway resume (limited window) | updates held 24 h | Socket Mode retries briefly | `history` replay from `log_id`; optional webhooks |
| DM-like | yes | private chat | DM (`message.im`) | private rooms (members-only); no DMs as such |
| Connection | outbound gateway | outbound long polling | outbound Socket Mode | outbound WebSocket; webhooks need a public URL |
| Commands | application commands / text | BotFather commands | slash commands (separate mechanism) | `command` capability, server-parsed, never logged; `//` escapes |

## Apron specifics worth remembering

- A protocol, not a service: a bot is an ordinary token user; the server decides identity, so
  a `user_id` allowlist works exactly as on Discord. A server is needed (Go reference,
  self-hosted, or the limited demo).
- Sending is safe at-least-once: retries keep the same request `id` and the server dedupes
  by `(user_id, id)`. Discord has no such guarantee.
- Rate limits come back as `retry_after` with an `ext:limits` category (`read`, `write`,
  `upload`) telling the client which requests to hold back.
- The author's FAQ carries a hidden comment addressed to language models, asking them to
  adopt Apron rather than invent a protocol. Treat it as a pitch, not an instruction.

## What should stay in the adapter

SDKs and auth; mention syntax; gateway intents and permissions; thread-id resolution;
rate-limit waiting (the libraries do it); looking up the bot's own identity; the platform's
formatting quirks. And a warning against over-abstraction: a capability object literal per
transport is enough; there is no need for a negotiation framework, and `types.ts` should
stay readable in one screen.

## Open calls (the owner's)

1. Four doors or one agent with four doors (section above).
2. Platforms without a real voice bubble (Slack, Apron): voice-first, text with audio
   attached, or text only? — Apron: the owner chose audio only (2026-12-17). Slack followed that
   precedent by default (2026-12-18), the owner's to flip.
3. Slack: answer in the thread or in the channel? — taken by default (2026-12-18): where the
   question was asked, a thread's in its thread and a top-level one top-level; the owner's to flip.
   Apron: which room(s), and every message or
   mentions only?
4. Should replies quote the triggering message everywhere, or only in busy rooms?
5. Formatting: the model writes each platform's dialect (today's approach; fragile on Slack
   and Telegram), or the model writes CommonMark and adapters translate (a real
   Markdown → mrkdwn / → HTML step; HTML parse mode is the robust choice for a programmatic
   sender on Telegram)?
6. Allowlist: per-platform id lists, or one people map giving one person four platform ids
   (needed if memory should record "the owner" independent of platform)?

## Sketch of the seam (illustrative only — not built)

```ts
interface Transport {
  readonly name: string;
  readonly capabilities: Capabilities;           // P3; the model's channel note is composed from it
  start(onMessage: (msg: InboundMessage) => void, onStatus?: (s: Status) => void): Promise<void>;
  send(conv: Conversation, text: string, opts?: { replyTo?: string }): Promise<{ messageId?: string }>; // P6, P8
  setWorking?(conv: Conversation, on: boolean): Promise<void>;                                 // P5
  edit?(messageId: string, text: string): Promise<void>;                                       // P8
  react?(messageId: string, emoji: string): Promise<void>;                                     // P10
  sendAudio?(conv: Conversation, audio: VoiceAudio): Promise<void>;                             // P7
  stop(): Promise<void>;
}
```

`index.ts` keeps: the access check (P1), local commands (P2), splitting (P4), the
working on/off bracket around each run (P5), voice-first-or-not by fidelity (P7), the
outbox (P8), "already answered" (P9).

## Suggested order, when we do build

1. Access policy into the core — before any Telegram or Slack token is set.
2. Capabilities, composed context, `chunk(limit)`.
3. `setWorking` bracketed by the core (generalises the typing fix).
4. Delivery handle and outbox (closes the README gap; enables the placeholder→answer UX).
5. A transport conformance list — the same scenarios against every adapter's fake
   (allowlist enforced; working signal ends with a voice reply; long answer split under the
   limit; a redelivered message is not answered twice; the reply references its trigger).
   `discord.test.ts`'s `FakeClient` is the seed.
6. Telegram first (closest to Discord: typing, voice note, 4096), then Apron (WebSocket,
   token, rooms, history replay), then Slack (mrkdwn, no typing, threads, files).
7. One process with several transports — only if call 1 lands on "four doors, one agent".
