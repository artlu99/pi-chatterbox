# Runbook: creating a Discord bot token for pi-chatterbox

Goal: a Developer Portal application with exactly the settings pi-chatterbox needs, a token
in `.env`, an invite, and a verified boot. Takes about ten minutes. Portal:
<https://discord.com/developers/applications>.

## What pi-chatterbox actually needs (and doesn't)

| Needs | Why |
| --- | --- |
| Bot token | The gateway login (`DISCORD_BOT_TOKEN`) |
| **Message Content Intent** enabled on the portal | Channel mode reads messages without a mention; the transport requests the intent automatically as soon as `DISCORD_ALLOWED_CHANNEL_IDS` is set |
| Invite with View Channel, Send Messages, Embed Links, Read Message History, **Attach Files** | Talking, plus voice bubbles (a voice message is a file attachment) |
| User ids in `DISCORD_ALLOWED_USER_IDS` | Mandatory allowlist: the agent runs shell commands, so only listed users may talk to it |

Does **not** need: Presence Intent, Server Members Intent, voice-channel permissions (voice
*messages* are files, not the voice gateway), `applications.commands` (no slash commands),
or OAuth2 flows. Least privilege: skip everything else.

Checked live on 2026-12-18 (read-only, through the API as the bot): its role on the owner's
server carries more than this recipe's invite — Create Invite, **Add Reactions**, Stream,
Connect, Speak, Use Voice Activity, Change Nickname, Use External Emoji, Use External
Stickers, Use Application Commands, Request to Speak, Create Public Threads, Create Private
Threads, Send Messages in Threads — pi-chatterbox puts no reactions on and uses none of these. It
*reads* reactions (2026-12-18), which is a matter of two standard gateway intents, not of a
permission. The table above is still everything it *needs*.

## 1. Create the application

1. Open <https://discord.com/developers/applications> → **New Application**.
2. Name it (this is the bot's display name on invites) → **Create**.

## 2. Bot page — the token and the one toggle that matters

1. Left sidebar → **Bot**.
2. **Reset Token** → **Copy** immediately. Discord shows the token **once**; if you lose it,
   Reset again — that invalidates the old one (any running bot with it drops offline), so
   update `.env` and restart.
3. Settings on that page:
   - [ ] **Public Bot: off** — only you can add it to servers.
   - [ ] **Requires OAuth2 Code Grant: off**.
   - [ ] **Privileged Gateway Intents → Message Content Intent: on**. Leave Presence Intent
         and Server Members Intent **off**; pi-chatterbox never requests them.
   - [ ] **Save Changes**.

Without the Message Content toggle, login fails loudly (pi-chatterbox turns Discord's error
into: `Discord refused the gateway intents: enable "Message Content Intent" …`).

## 3. Put the token where the agent reads it

`.env` in the repo (gitignored). The token rides the **gateway login**, which instabox's
secrets proxy cannot touch (it swaps HTTPS headers, not WebSocket identify payloads) — so it
goes into `.env` directly, never through Secrets:

```bash
DISCORD_BOT_TOKEN=<paste the token>
DISCORD_ALLOWED_USER_IDS=<your user id>            # step 4; comma-separated for more people
DISCORD_ALLOWED_CHANNEL_IDS=<channel ids>          # step 4; channel mode: every message there, nothing else
CHANNEL=discord
```

Leave `TTS_VOICE` unset (the service default is the voice); `POCKET_TTS_URL` is already set
on this box. Never paste the token into chat, logs, or git — a Reset Token is the fix for a
leaked one.

## 4. Collect your ids (in the Discord client, not the portal)

1. Discord client → **User Settings → Advanced → Developer Mode** → on.
2. Your **user id**: right-click your own name (member list or profile) → **Copy User ID**.
3. **Channel ids**: right-click each channel the agent should live in → **Copy Channel ID**.
   Comma-separate them in `DISCORD_ALLOWED_CHANNEL_IDS`. A thread inside an allowed channel
   counts as allowed; every other server channel is ignored, mentions included.

## 5. Invite the bot

Two ways, same result:

- **Easiest** — start the agent (`bun run start`): it prints an invite link at login with the
  exact permissions (`permissions=117760`: View Channel, Send Messages, Embed Links, Read
  Message History, Attach Files).
- **Manual** — Portal → **OAuth2 → URL Generator**: scope **`bot`**; in the permission
  checkboxes tick View Channels, Send Messages, Embed Links, Read Message History, Attach
  Files. Open the generated URL and pick your server.

No `applications.commands` scope, no voice-channel permissions, no administrator.

## 6. Boot and verify

```bash
bun run start
```

Expect, in order:

```
discord: logged in as <BotTag> (<bot id>)
discord: answering DMs and every message in N configured channel(s), ignoring the rest
discord: invite it to a server with https://discord.com/oauth2/authorize?client_id=…&permissions=117760
voice replies: on → http://localhost:8000, default voice
```

(`… and @mentions` instead of the channel line means `DISCORD_ALLOWED_CHANNEL_IDS` is unset —
the DM + mention fallback.)

Then, from Discord:

- DM the bot → it answers (allowed user).
- Type in an allowed channel, no mention → it answers, and a voice bubble follows the text.
- Send from a non-allowed user or channel → nothing, and `[discord] ignored …` in the log.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Discord rejected DISCORD_BOT_TOKEN` | Reset the token (step 2) and update `.env`. |
| Raw `Error: Used disallowed intents` at boot (older code), or `Discord refused the gateway intents…` | The Message Content Intent is not enabled on the portal — step 2.3. Or remove `DISCORD_ALLOWED_CHANNEL_IDS` from `.env` to run mention-only. |
| Bot silent in allowed channels, mentions work | The Message Content intent is requested but messages read empty — the portal toggle (step 2.3) is off. |
| `UNABLE_TO_VERIFY_LEAF_SIGNATURE` on the model call | Not a Discord problem: instabox secrets proxy + Node; `NODE_EXTRA_CA_CERTS` must be in the shell (`~/.bashrc` exports it). |
| `401 token expired or incorrect` from the model | Fresh shell so the instabox placeholder is in the environment; not a Discord problem. |
| Voice reply arrives as a plain WAV file, no bubble | ffmpeg missing on the box (this one has it); or the channel render doesn't support voice messages. |
| `storage_failed: ID N already belongs to entry`, then every message fails with `SessionFailed` | **Two agent processes are writing one profile database** (`pgrep -af "tsx src/index.ts"`). Kill the extra one (SIGTERM is graceful), restart the survivor (Ctrl+C → `bun start`). Committed history survives; the failed message was never committed — send it again. |
| Text reply but no voice at all | `systemctl status pocket-tts`; `POCKET_TTS_URL` set? The CLI channel never gets voice (no `sendVoice`). |

## Changing the token later

Reset on the portal → paste into `.env` → restart. Anything running with the old token drops
offline when the reset happens; pi-chatterbox logs the rejection and exits (the run resumes
on the next start — nothing durable is lost).
