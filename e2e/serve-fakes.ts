/**
 * The e2e fakes on their own, so that a person can run the real bot with no real server, no key and
 * no network: the manual's smoke tests get an offline form, and a turn run against them completes.
 *
 *   bun run fakes            everything answers, as a healthy server does
 *   bun run fakes --refuse   every credential is refused, as a real server refuses one it does not know
 *
 * The bot's environment goes to stdout as `export` lines and nothing else does, so:
 *
 *   bun run fakes > /tmp/opencode/fakes.env &      # stays up until it is stopped
 *   . /tmp/opencode/fakes.env
 *
 * Every endpoint the bot can be pointed at is named here. A variable already in the environment
 * wins over `.env`, so nothing reaches a real server while these are set.
 *
 * To speak into Telegram or Slack without either's app (the bot running against these fakes with
 * `CHANNEL=telegram,slack`):
 *
 *   curl -s 'http://127.0.0.1:<port>/say?text=hi'                                  # Telegram: a DM from the owner
 *   curl -s 'http://127.0.0.1:<port>/say?text=hi&channel=D-any'                     # Slack: a DM from the owner
 */
import { FakeApron, FakeDiscord, FakeModelServer, FakeSlack, FakeTelegram, FakeTts, OWNER_ID, TELEGRAM_OWNER_ID } from "./fakes.js";

const refuse = process.argv.includes("--refuse");
const model = new FakeModelServer({ refuseKey: refuse });
const discord = new FakeDiscord({ refuseToken: refuse });
const apron = new FakeApron({ denyTokens: refuse });
const telegram = new FakeTelegram({ denyToken: refuse });
const slack = new FakeSlack({ denyTokens: refuse });
const tts = new FakeTts();
await Promise.all([model.start(), discord.start(), apron.start(), telegram.start(), slack.start(), tts.start()]);

const env: Record<string, string> = {
	MODEL: "zai/glm-5.4",
	COMPACTOR_MODEL: "zai/glm-5.4",
	ZAI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`,
	ZAI_API_KEY: "offline",
	DISCORD_API_BASE: `http://127.0.0.1:${discord.port}`,
	DISCORD_BOT_TOKEN: "offline",
	DISCORD_ALLOWED_USER_IDS: OWNER_ID,
	DISCORD_ALLOWED_CHANNEL_IDS: "", // DM mode: no privileged intent, and nothing of a real server to mirror to
	APRON_URL: `ws://127.0.0.1:${apron.port}/ws`,
	APRON_TOKEN: "offline",
	APRON_ALLOWED_USER_IDS: OWNER_ID,
	APRON_ROOM_IDS: "general",
	TELEGRAM_API_BASE: `http://127.0.0.1:${telegram.port}`,
	TELEGRAM_BOT_TOKEN: "offline",
	TELEGRAM_ALLOWED_USER_IDS: TELEGRAM_OWNER_ID,
	TELEGRAM_CHAT_IDS: "", // DM mode, and nothing of a real server to mirror to
	SLACK_API_BASE: `http://127.0.0.1:${slack.port}/api`,
	SLACK_BOT_TOKEN: "xoxb-offline",
	SLACK_APP_TOKEN: "xapp-offline",
	SLACK_ALLOWED_USER_IDS: OWNER_ID,
	SLACK_CHANNEL_IDS: "", // DM mode, and nothing of a real server to mirror to
	POCKET_TTS_URL: `http://127.0.0.1:${tts.port}`,
	TTS_VOICE: "",
	TTS_VOICE_DIR: "",
};
console.log(Object.entries(env).map(([key, value]) => `export ${key}=${JSON.stringify(value)}`).join("\n"));
console.error(`fakes up on 127.0.0.1${refuse ? ", refusing every credential" : ""}; Ctrl+C stops them`);
