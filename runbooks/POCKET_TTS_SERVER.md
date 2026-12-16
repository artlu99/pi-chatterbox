# Runbook: installing the PocketTTS voice server

Goal: a `pocket-tts serve` process on the box, bound to localhost:8000, auto-started at boot
and auto-restarted on crash, verified to produce a real WAV — so pi-chatterbox voice replies
work (`POCKET_TTS_URL=http://localhost:8000` in `.env`). About ten minutes, most of it the
one-time torch download. Prereqs: a Linux box with systemd, the `uv`/`uvx` binary, outbound
internet, and sudo once (to install the unit — the service itself runs unprivileged).

On **this box** everything below is already installed; use the runbook to rebuild after a
fresh machine, or as the reference for what exists.

## Process monitor: systemd, not pm2

The service is a systemd unit (`/etc/systemd/system/pocket-tts.service`, `Restart=on-failure`,
`RestartSec=5`, `WantedBy=multi-user.target`). **Do not add pm2 on top.**

- Auto-restart and boot-start are exactly what the unit already does; pm2 would duplicate it.
- `pm2 startup` does not replace systemd — it *generates a systemd unit* to keep pm2 alive,
  so the result is systemd supervising pm2 supervising Python. Two supervisors, one job.
- pm2 is built around Node apps (cluster mode, `ecosystem.config.js`); our server is a uvx
  Python process — systemd's `journalctl` logs, `systemctl status`, and dependency ordering
  (`After=network-online.target`) already fit it.
- pm2's usual reason to exist — no root — doesn't apply here (passwordless sudo).

If you ever land on a box **without** sudo, the honest fallback is `systemctl --user` with
lingering enabled, not pm2. Only reach for pm2 if you're already running other Node services
under it and want one pane of glass.

**Why a resident service at all, instead of running pocket-tts per reply?** Measured on this
box (2026-12): warm `serve` answers in ~1.1 s for 3.6 s of audio at ~815 MB resident; a cold
`uvx pocket-tts generate` costs ~6.4 s per short sentence — torch import + model load +
voice load re-paid on every message, because the disk cache avoids the download, never the
load. Rule of thumb, already applied elsewhere in this repo: spawn per call when startup is
cheap and stateless (ffmpeg, `wavToOpusOgg`), keep a service when it is expensive and
stateful (a TTS model). If idle RAM ever matters on a smaller box, systemd **socket
activation** (start on first request, exit when idle) is the middle path — not needed here.

Supervision caveat for any monitor: a restart re-loads the model (weights are cached on disk,
so it's seconds, not the first-boot download). A *hang* is not a crash — `Restart=on-failure`
won't catch one; check `/health` if replies go quiet.

## 1. Prerequisites check

```bash
uvx --version                      # uv present (this box: /usr/local/bin/uvx)
systemctl is-system-running        # systemd running
grep -q avx2 /proc/cpuinfo && echo AVX2-ok   # not required for uvx, needed for the Rust binary
```

No `uvx`? Install uv (`curl -LsSf https://astral.sh/uv/install.sh | sh`), or prefer the
standalone Rust binary from pocket-tts releases (no Python; needs AVX2).

## 2. Pre-pull the environment (the big download, done once)

`pip install pocket-tts` on Linux pulls the **CUDA** torch (several GB) by default. Always
resolve through PyTorch's CPU index — ~200 MB instead:

```bash
uvx --index https://download.pytorch.org/whl/cpu pocket-tts --help
```

This caches the environment under `~/.cache/uv` (on this box: `/data/home/.cache/uv`, which
survives a stop). If the command prints usage, the cache is warm.

## 3. The systemd unit

```bash
sudo tee /etc/systemd/system/pocket-tts.service > /dev/null <<'EOF'
[Unit]
Description=PocketTTS voice service (localhost TTS for pi-chatterbox voice replies)
After=network-online.target
Wants=network-online.target

[Service]
User=YOUR_USER
Environment=HOME=/data/home
ExecStart=/usr/local/bin/uvx --index https://download.pytorch.org/whl/cpu pocket-tts serve --host 127.0.0.1 --port 8000
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now pocket-tts
```

Adjust `User=`, `HOME=` and the uvx path to the box. `HOME=/data/home` matters: it puts both
caches (uv environment, Hugging Face weights) on the persistent disk. `--host 127.0.0.1`
keeps the service off any published port — only local processes talk to it.

## 4. Verify: healthy, then a real WAV

```bash
systemctl is-active pocket-tts                       # active
curl -s http://localhost:8000/health                 # {"status":"healthy"}

# The first boot downloads model weights from Hugging Face before /health answers —
# give it a few minutes; later boots load from ~/.cache and are ready in seconds.
time curl -s -X POST http://localhost:8000/tts -F 'text=Hello, this is the voice pipeline.' -o /tmp/tts-test.wav
head -c 4 /tmp/tts-test.wav                          # RIFF
ffprobe -v error -show_entries format=duration -of csv=p=0 /tmp/tts-test.wav   # sane seconds
```

`ffprobe` needs ffmpeg (`sudo apt-get install ffmpeg`) — also required for Discord voice
bubbles, see [runbooks/DISCORD_BOT_TOKEN.md](DISCORD_BOT_TOKEN.md).

## 5. Wire it into pi-chatterbox

```bash
# .env
POCKET_TTS_URL=http://localhost:8000
```

Voice replies then follow every text reply **on channels that can deliver audio** (Discord,
Telegram, Slack). The CLI channel has no `sendVoice`: index.ts logs
`voice replies: POCKET_TTS_URL is set, but channel "cli" cannot deliver audio; voice off`
and never calls the service. Restart the agent to pick up `.env`.

Voice tuning lives in the README (Voice replies section): `TTS_VOICE` for built-in names or
hf:// URLs, and the **cloned voice** recipe (`pocket-tts export-voice` + `--default-voice`).
The voice budget is not a variable — it is the `VOICE_BUDGET_CHARS` constant in `src/tts.ts`.

## Cloned voices: per-identifier selection (`TTS_VOICE_DIR`)

Since 2026-12-16, pi-chatterbox selects a cloned voice by **identifier**: `TTS_VOICE_DIR`
points at a directory of `.safetensors` voice embeddings — on this box
`/data/home/pocket-tts/voices` (seven consented clones) — and
`TTS_VOICE` in `.env` takes the stem of one of those files (`<stem>` → `<stem>.safetensors`; a
trailing `.safetensors` is accepted too).

The file is read and uploaded fresh on **every** reply (pocket-tts's `voice_wav` multipart
field), so adding or replacing a voice needs no restart of either service — only of the bot
itself when `.env` changes:

```bash
uvx --index https://download.pytorch.org/whl/cpu pocket-tts export-voice sample.wav /data/home/pocket-tts/voices/newname.safetensors
# then in .env: TTS_VOICE=newname, and restart the bot to re-read .env
```

A missing identifier is logged at bot startup with the stems that exist
(`available: <stem>, <stem>, …`) and voice replies fall back to text until the file appears.

**Why not serve the directory over HTTP and use `voice_url`?** That route works — any
http(s) URL is accepted — but pocket-tts disk-caches downloads keyed by the URL hash
(`download_if_necessary`), so replacing the file under the same identifier would keep
speaking the *old* voice until the cache is cleared. The `voice_wav` upload reads fresh
every time. Both paths measured 2026-12-16 against the live service: ~0.6–0.7 s per short
reply, same valid RIFF audio (the default-voice baseline was ~1.0 s on a longer sample).

## Operations

- Logs: `journalctl -u pocket-tts -f` (uvicorn request log; useful for the first-weights
  download and per-request latency).
- Restart / stop: `sudo systemctl restart pocket-tts` / `stop`. Status: `systemctl status pocket-tts`.
- Boot behavior on an instabox box: a **stop** ends processes; the next start boots systemd,
  which starts the service (enabled). A **suspend** keeps it running untouched.
- Disk: caches live under `HOME` (`~/.cache/uv`, `~/.cache/huggingface`). Keep `HOME` on the
  persistent disk or every boot re-downloads. Voice messages themselves never touch this
  disk: pi-chatterbox holds the WAV and OGG in memory (conversion runs through ffmpeg pipes),
  uploads them, and forgets them — only the caches above are stored, and they do not grow
  with usage.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `/health` never answers, first boot | Weights still downloading — watch `journalctl -u pocket-tts -f`. |
| `address already in use` on 8000 | Something else owns the port (`ss -tlnp \| grep 8000`); change `--port` and `POCKET_TTS_URL` together. |
| Boots fine at install, slow/unhealthy after a stop | `HOME` not on the persistent disk → caches gone → re-download; fix `Environment=HOME=`. |
| `uvx` re-resolves or fails at boot | Network needed once per cache miss; warm it manually with the step-2 command, then restart the unit. |
| Service healthy, replies still text-only | `POCKET_TTS_URL` set? Agent restarted? Channel has `sendVoice` (CLI never does)? `[tts]` lines in the agent log tell why. |
| torch install pulls gigabytes of NVIDIA wheels | The CPU index flag is missing from `ExecStart` — copy the unit verbatim. |
