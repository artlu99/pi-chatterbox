# Apron client spec: text first, then the voice note (`pi` tag)

**Audience:** an agent implementing an Apron client that plays the bot's voice on receipt and shows the text as the backup modality.
**Status:** live since 2026-12-29. Applies to messages of the `pi-chatterbox` bot on Apron only.
**Normative words:** MUST / SHOULD / MAY as in RFC 2119.

---

## 1. What the bot sends

Each turn of the bot produces **exactly one text message** and **at most one voice note**, both carrying the same number in a `pi` member of the message body. Apron stores and rebroadcasts unknown body members, so the tag survives history, reconnects and edits. No server support is needed.

The tag is written only by this bot. Treat `pi` as **optional everywhere**: absent on every other message, on the bot's older messages, and on the bot's live trace message.

```ts
type PiTag =
  | { seq: number; part: "text"; voice: "pending" | "none" } // the reply's text, or a failed turn's notice
  | { seq: number; part: "voice" };                          // the reply's voice note

interface BotMessage {
  message_id: string;            // digits: the room log position of the message's creation
  log_id: string;                // the position of this snapshot; equals message_id on a creation
  room_id: string;
  from: { user_id: string; name?: string };
  reply_to?: { message_id: string };
  deleted?: boolean;
  body: { text?: string; format?: string; embeds?: Embed[]; pi?: PiTag };
}
```

Ignore members of `pi` you do not know, and ignore a message whose `pi.part` you do not know.

### 1.1 The reply's text

The reply's text. Created as a fresh post, or produced by **editing the live trace message** (§3) — in both cases the body is the same:

```json
{
  "message_id": "1798501536001",
  "reply_to": { "message_id": "1798501535078" },
  "body": {
    "text": "The capital of France is **Paris**.",
    "format": "markdown",
    "pi": { "seq": 1278, "part": "text", "voice": "pending" }
  }
}
```

- `text` is Markdown (`format: "markdown"`).
- `reply_to` quotes the user's message when the reply answers exactly one; it is absent otherwise.
- `voice`:
  - `"pending"` — a voice note with the same `seq` is intended and SHOULD follow. The decision was made **before the text left**, so `"pending"` means the voice passed the bot's gate.
  - `"none"` — no voice note will ever come for this `seq`. Final.

### 1.2 The voice note

Its own message, created after the text, carrying the audio and **no text of its own**:

```json
{
  "message_id": "1798501536900",
  "reply_to": { "message_id": "1798501536001" },
  "body": {
    "embeds": [{ "kind": "upload", "embed_id": "embed_41", "title": "reply.mp3",
                 "url": "https://<apron>/files/<id>/<secret>",
                 "og": { "title": "reply.mp3", "audio": { "type": "audio/mpeg", "url": "https://<apron>/files/<id>/<secret>" } } }],
    "pi": { "seq": 1278, "part": "voice" }
  }
}
```

- `reply_to.message_id` is **the text message** (`"1798501536001"` above), not the user's question. It is a second, independent way to pair.
- **Readiness.** The creation snapshot may arrive with the upload embed still `kind: "upload"` but **without `url` and `og`** — the audio is being written. When the write lands, the server rebroadcasts the same `message_id` under a new `log_id` with `url` and `og` set. The note is playable once `embeds[0].og.audio.url` (or `embeds[0].url`) is present.
- **Source:** play `embeds[0].og.audio.url`. The served type is normally `audio/mpeg`; the bot uploads `audio/wav` (title `reply.wav`) only when it has no MP3 encoder. Use the served Content-Type; do not branch on `title`.
- **Transcript:** none on the note. Take it from the paired text.

### 1.3 A failed turn's notice

When a turn ends without an answer, the room gets one text message and no note:

```json
{ "body": { "text": "run ended without an answer: model_error", "format": "markdown",
            "pi": { "seq": 1277, "part": "text", "voice": "none" } } }
```

Treat it as a text reply with no voice.

## 2. `seq` — pairing and order

`seq` is the bot's journal submission id for the turn.

- **Pair** a note with a text by `seq`. Exactly one `part: "text"` exists per `seq`, and at most one `part: "voice"`.
- **Order** the bot's messages in a room by `seq`. It is strictly increasing with the order the bot delivered them.
- **Gaps are normal.** Entries and background tasks draw from the same id space, so consecutive replies may be `1235`, `1242`, `1278`. Never infer a missing reply from a gap.
- **Unique per bot profile.** Key items by `(from.user_id, seq)`. A bot profile reset restarts the numbers — rare. Heuristic for it: a **text** whose `seq` is lower than the newest text `seq` already seen from that bot, and that pairs with nothing known, starts a new series. (A **note** with a lower `seq` is ordinary — it is a late voice for a reply already on screen.)
- **Not room-scoped.** The bot's replies in one room are a subsequence; ordering still holds within the room.
- **At-least-once.** After a crash between a send and its bookkeeping, the bot can post one duplicate of a text or a note with the same `seq`. Dedupe by `(seq, part)`, keeping the first complete one (for a note: the first whose audio landed).

## 3. The live trace message (untagged)

While a turn runs, the room holds one bot message showing the run's thinking as live text. It is **not tagged**; recognise it by its embed:

```json
{ "body": { "text": "Thinking…\n\n", "format": "plain", "embeds": [{ "kind": "append", "embed_id": "embed_40", "url": "…" }] } }
```

- The trace streams into that message; the client MAY render it as a "thinking" affordance.
- When the answer is ready the bot **edits this same `message_id`**, replacing the whole body with the tagged text of §1.1. So the reply's text usually arrives as an **edit** (`log_id` > `message_id`), not a creation.
- A client that joined mid-run sees only the trace until the edit lands.
- If the bot cannot edit, the trace message is deleted and the text is posted as a fresh message instead — pair and render exactly the same way.

**Rule:** a message becomes "the reply's text" the moment a snapshot of it carries `pi.part === "text"`, whether that snapshot is a creation or an edit. Swap the trace view for the text item on that snapshot.

## 4. Lifecycle and timing

Typical turn:

```
t+0.0 s   trace message appears (untagged, kind "append"), thinking streams
t+6  s    trace message edited → text, pi { seq: N, part: "text", voice: "pending" }
t+6…12 s  voice note created, pi { seq: N, part: "voice" }, upload embed without url
t+12 s    note rebroadcast with og.audio.url  → playable
```

There is **no upper bound** on the note's delay, and it may never come:

| Situation | What the room sees |
|---|---|
| Normal | Note within seconds of the text. |
| Voice send failed, bot alive | The bot retries about every 10 s, up to 5 attempts (roughly a minute). The note's `message_id` is stable across attempts; its audio lands on one of them. Newer replies' texts keep arriving meanwhile. |
| Bot crashed between text and note | The note comes on the bot's next boot — minutes or hours later. The text may be posted once more beside the original (dedupe by `seq`); the note quotes the newer copy. |
| All attempts failed | The note is abandoned. Its message **stays in the room with an upload embed that never gets a `url`**. The text **stays `"pending"` forever** — there is no `"failed"` value, by design. |
| Synthesis failed (TTS down) | No note is ever created. Text stays `"pending"`. |
| Gate or voice off | Text says `"none"` from the start. Nothing follows. |

**Consequences for the client:**

- The text MUST be shown as soon as it arrives; it is the answer.
- While `voice === "pending"`, the client MAY show a "voice incoming" affordance.
- The client MUST time a pending voice out on its own. **Recommended: 90 s** with no playable note → treat the text as final (drop the affordance), but keep the item pairable: a late note still attaches and stays available for manual playback.
- A note whose embed has no `url` after that timeout is residue: do not render a player for it; collapse or hide it.

## 5. Playback policy

The owner's decision for this client: **voice is the primary modality, text is the backup; a note plays on receipt, except a late one.**

1. **Play on receipt** when the note's `seq` is the greatest bot `seq` received so far in that room (text or note) and its audio has landed.
2. **Attach silently** when any bot message with a greater `seq` has already been received — the reply it belongs to is no longer the newest. Attach it to its text item; do not auto-play it. It remains playable on user action.
3. **Backlog** (several notes ready at once, e.g. after a reconnect): auto-play only the one with the greatest `seq`; attach the rest.
4. **Never reorder speech across replies.** If a note for an older `seq` becomes ready while a newer one is playing or queued, it attaches silently (rule 2).
5. Manual playback from a text item is always allowed, whatever the `seq`.

Rendering, as the owner wants it:

| State of the reply item | Primary | Backup |
|---|---|---|
| text `pending`, no playable note yet | the text (e.g. "voice incoming…" affordance) | — |
| note landed | the audio player (auto-play per rules above) | the text, collapsible, as transcript |
| text `none`, or pending timed out | the text | — |

## 6. History and reconnect

- Tags are stored with the message. On (re)connect, read the room's history and rebuild items from it: group by `pi.seq`, resolve each note's text by `seq` or by `reply_to.message_id`.
- A later snapshot of a message re-broadcasts under the same `message_id` with a new `log_id`; keep the newest `log_id` per `message_id`. (The server's `history.after` is **inclusive**: you will see the position you resumed from again — dedupe on `(message_id, log_id)`.)
- In history, a note may appear **before** you have processed its text (for example the text was edited in place and you only kept the newest snapshot). Resolve by `seq` first, `reply_to.message_id` second.
- After a reconnect, apply §5 to everything that became ready in the gap: at most the newest reply auto-plays.

## 7. Do not rely on

- `pi.voice` ever becoming `"failed"` — it never does; time out instead.
- Contiguous `seq` values, or `seq` starting at 1.
- A voice note carrying any text, or a voice note arriving before the next reply's text.
- `embeds[0].title` for the codec — use the served Content-Type.
- The note quoting the user's question — it quotes the **text**.
- `pi` being present on anything but this bot's text, notice and note messages.
- The note's creation snapshot being playable — wait for `og.audio.url`.

## 8. Acceptance scenarios

A correct client passes all of these:

1. **Normal:** trace appears → edit brings text (`pending`) → text renders at once → note lands → audio auto-plays; text collapses to transcript.
2. **Gated:** text arrives `voice: "none"` (a reply with a link) → text-only item, no affordance, nothing times out.
3. **Delayed note, newer text:** text N (`pending`), text N+9 (`pending`) with its note landed and played; then note N lands → attaches to text N silently, no playback.
4. **Never arrives:** text N (`pending`), no note → after the timeout the item is final text; a later note N (bot was down) still attaches.
5. **Residue:** note N exists with an upload embed but no `url` after the timeout → no player rendered.
6. **Backlog:** reconnect finds notes for N, N+9, N+14 ready → only N+14 auto-plays.
7. **Duplicate:** two identical texts with `seq` N → one item.
8. **Orphan note:** a note whose text is not yet in state → resolved by `reply_to.message_id` from history.
9. **Two rooms:** replies interleave across rooms; each room orders and pairs correctly on its own.
10. **Trace only:** client joins mid-run → renders the trace; swaps to the text item on the tagged edit.

---

Implementation on the bot side: `src/forward.ts` (tags, the gate before the text), `src/transport/apron.ts` (the `pi` member, the note quoting its text, retries). Design notes in `CONTRIBUTING.md` under **Apron, `textFirstThenVoice`**.
