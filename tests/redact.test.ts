import { test } from "node:test";
import assert from "node:assert/strict";
import { redact } from "../src/redact.js";

/** What a process is typically given: channel tokens, model keys, and values that are not credentials. */
const ENV = {
	DISCORD_BOT_TOKEN: "discord-token-0123456789",
	TELEGRAM_BOT_TOKEN: "telegram-token-9876543210",
	SLACK_APP_TOKEN: "xapp-1-abcdefghijklmnop",
	ZAI_API_KEY: "zai-key-abcdef0123456789",
	VENICE_X402_PRIVATE_KEY: "0x" + "ab".repeat(32),
	APRON_TOKEN_FILE: "/run/secrets/apron",
	SHORT_TOKEN: "short",
	PATH: "/usr/bin:/bin",
} satisfies NodeJS.ProcessEnv;

test("redact: every credential the process was given is cut out of what the agent says, wherever it appears", () => {
	const said = `the token is ${ENV.DISCORD_BOT_TOKEN} and again ${ENV.TELEGRAM_BOT_TOKEN}; key ${ENV.ZAI_API_KEY}; wallet ${ENV.VENICE_X402_PRIVATE_KEY}; app ${ENV.SLACK_APP_TOKEN}`;
	assert.equal(
		redact(said, ENV),
		"the token is [redacted] and again [redacted]; key [redacted]; wallet [redacted]; app [redacted]",
	);
	assert.equal(redact("nothing to cut", ENV), "nothing to cut");
});

test("redact: a value that is not a credential by name, or is too short to be one, stays — and so does ordinary prose", () => {
	assert.equal(redact("see /run/secrets/apron and short and /usr/bin", ENV), "see /run/secrets/apron and short and /usr/bin");
	assert.equal(redact("sort, shore, shorts", ENV), "sort, shore, shorts");
});
