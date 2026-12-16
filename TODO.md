# TODO

- [x] sidecar for pocket-tts — done 2026-12-15: systemd `pocket-tts.service` (uvx CPU index, localhost:8000, auto-restart + boot); runbooks/POCKET_TTS_SERVER.md
- [x] custom Pocket voices — infra done 2026-12-15: `export-voice` + `serve --default-voice` recipe (README "A cloned voice"), TTS_VOICE local-file guard. Done 2026-12-16: 7 consented cloned voices live in `/data/home/pocket-tts/voices`, selectable per identifier via `TTS_VOICE` + `TTS_VOICE_DIR` (fresh `voice_wav` upload per reply; no restart on add/replace).
- [x] verify the live Discord voice bubble — the one unverified link; send a message in the allowed channel and confirm bubble + waveform (added 2026-12-15)
- [ ] two-writer guard — built and verified 2026-12-16: Unix-socket lock `data/profiles/<name>/agent.lock` (`src/single-writer.ts`, 5 tests; refusal naming the holder, SIGKILL leftover and takeover proven live; 96/96). Left: `git apply /tmp/two-writer-wiring.patch` — the 3-line `index.ts` wiring (restarts the bot) (incident 2026-12-15: `ID 7 already belongs to entry`) (added 2026-12-15)
- [ ] e2e test suite — live-path tests; the fake gateway from the 4014 diagnosis is a seed for a harness that drives full turns without real Discord
- [ ] x402 integration with Venice.ai
- [ ] TG / Slack — both transports are templates (dynamic imports, untested). Telegram first: Bot API + OGG voice messages via the existing sendVoice contract; Slack is the larger build
- [ ] Apron chat replaces Discord — Apron = the chat platform the bot has been studying (docs in /tmp/apron/): no native voice bubbles or DMs, but audio plays as playable `og.audio`/`og.video` embeds — so a transport can still deliver voice replies as playable embeds, just not the waveform bubble (corrected 2026-12-15)
