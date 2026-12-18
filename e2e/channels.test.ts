import { test } from "node:test";
import assert from "node:assert/strict";
import {
	OWNER_ID,
	SLACK_CHANNEL,
	TELEGRAM_CHAT,
	TELEGRAM_OWNER_ID,
	TELEGRAM_STRANGER_ID,
	FakeModelServer,
	FakeSlack,
	FakeTelegram,
	FakeTts,
	rmProfile,
	spawnBot,
	until,
} from "./fakes.js";

/** Every inbound message is summarized after the turn (over 512 bytes, the tree builds from it). */
const longMessage = (topic: string) =>
	`${topic} — this is a long message so the memory pipeline has real work: it must be logged, summarized by the ` +
	`compactor model, and merged into the summary tree before the next turn's request is allowed to reach the model. ` +
	"The weather is lovely today, the meeting is at three, and the groceries are bread, milk, onions and coffee beans. " +
	"More filler to cross the five-hundred-twelve-byte line comfortably: the router firmware is old, the ssh key was rotated " +
	"last week, and the piano needs tuning before the end of the month. Please acknowledge all of this.";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The bot's exit code, or an error naming what it printed when it does not exit in time — leaving no timer behind. */
async function exitCode(bot: ReturnType<typeof spawnBot>, ms: number): Promise<number> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const tooSlow = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`the bot did not exit within ${ms} ms:\n${bot.output}`)), ms);
	});
	try {
		return await Promise.race([bot.exited, tooSlow]);
	} finally {
		clearTimeout(timer);
	}
}

const link = "See https://example.com/one for the details."; // a link keeps a reply text: the voice gate sends links only as text

test("e2e: Telegram and Slack at once — a stranger is refused; a message is answered only on its own channel; one synthesis is Telegram's voice note and Slack's MP3 file", { timeout: 150_000 }, async () => {
	const profile = "e2e-telegram-slack";
	rmProfile(profile);
	const model = new FakeModelServer();
	const telegram = new FakeTelegram();
	const slack = new FakeSlack();
	const tts = new FakeTts();
	await Promise.all([model.start(), telegram.start(), slack.start(), tts.start()]);
	// Sent while the bot was down: Telegram holds it, and this start answers it once — a crash mid-turn brings a message back.
	const held = "Held over the restart — https://example.com/held";
	model.chatReply = () => held;
	telegram.sendUpdate(TELEGRAM_OWNER_ID, longMessage("Sent while you were down"));
	const bot = spawnBot({
		profile,
		modelPort: model.port,
		telegramPort: telegram.port,
		slackPort: slack.port,
		ttsUrl: `http://127.0.0.1:${tts.port}`,
		extraEnv: { CHANNEL: "telegram,slack" },
	});
	try {
		await bot.waitUp();
		assert.match(bot.output, /voice replies: on .* \(on telegram, slack\)/);
		assert.match(bot.output, /on channels "telegram, slack"/);
		await until(() => telegram.signIns >= 1 && slack.opens >= 1, "both sign-ins");

		// The held message is answered once, on Telegram alone (a link keeps it text).
		await until(() => telegram.sent.length === 1, "the held message answered", 30_000, () => bot.output);
		assert.deepEqual(telegram.sent[0], { chat_id: TELEGRAM_OWNER_ID, text: held, reply_to: 101 });
		assert.equal(slack.posted.length, 0, "origin-only: Slack sees nothing of a Telegram reply");
		assert.deepEqual(slack.completions, [], "and no voice of it either");
		assert.equal(model.chatRequests.length, 1);

		// A stranger's DM on Telegram is refused by the allowlist — no turn.
		telegram.sendUpdate(TELEGRAM_STRANGER_ID, longMessage("Let me in"));
		await until(() => /not in TELEGRAM_ALLOWED_USER_IDS/.test(bot.output), "the refusal in the log");
		await sleep(500);
		assert.equal(model.chatRequests.length, 1, "and still only the held one");
		assert.equal(telegram.sent.length, 1);

		// Asked in the listed Telegram group, answered in voice: Telegram's voice note, Slack's MP3 file, one synthesis, no text anywhere.
		const spoken = "This reply is plain spoken prose, short and clean.";
		model.chatReply = () => spoken;
		telegram.sendUpdate(TELEGRAM_OWNER_ID, longMessage("Say something for the record"), { id: TELEGRAM_CHAT, type: "supergroup" });
		await until(() => telegram.voices.length === 1, "the voice reply on Telegram", 30_000, () => bot.output);
		const note = telegram.voices[0]!;
		assert.equal(note.bytes.subarray(0, 4).toString(), "OggS", "real ffmpeg output");
		assert.deepEqual(
			[note.filename, note.contentType, note.chat_id, note.reply_to, note.duration],
			["voice-message.ogg", "audio/ogg", TELEGRAM_CHAT, 103, "0"],
			"the note quotes the message it answers (the third update), with its duration in whole seconds",
		);
		// Origin-only: Slack sees nothing of a Telegram reply — no post, no upload, no completion.
		assert.equal(slack.posted.length, 0);
		assert.equal(slack.uploads.length, 0);
		assert.deepEqual(slack.completions, []);
		assert.deepEqual(tts.spoken, [spoken], "one synthesis, for its origin alone");
		assert.match(JSON.stringify(model.chatRequests[0]), /plain text — Markdown shows literally/, "Telegram's rendering note reached the prompt");
		assert.match(JSON.stringify(model.chatRequests[0]), /stay one message of up to 12000 characters/, "and Slack's");

		// Asked in a Slack DM: answered there as a markdown block with the text beside it — and Telegram sees nothing of it.
		model.chatReply = () => link;
		const dm = slack.sendEvent({ type: "message", channel_type: "im", user: OWNER_ID, channel: "D-e2e-dm", text: longMessage("Now give me a link"), ts: "1700000000.000001" });
		await until(() => slack.posted.length === 1, "the text reply on Slack", 30_000, () => bot.output);
		assert.deepEqual(slack.posted[0], { channel: "D-e2e-dm", text: link, unfurl_links: false, blocks: [{ type: "markdown", text: link }] });
		assert.ok(slack.acked.includes(dm), "the event was acknowledged");
		assert.equal(telegram.sent.length, 1, "origin-only: Telegram sees nothing of a Slack reply");
		assert.equal(telegram.voices.length, 1, "a link is text: still one voice note");

		// A stranger on Slack is refused too — and still acknowledged, so Slack stops asking.
		slack.sendEvent({ type: "message", channel_type: "im", user: "900000000000000003", channel: "D-e2e-stranger", text: longMessage("Let me in too"), ts: "1700000000.000002" });
		await until(() => /not in SLACK_ALLOWED_USER_IDS/.test(bot.output), "Slack's refusal in the log");
		assert.equal(slack.posted.length, 1);

		// A Slack thread is answered in its thread — spoken prose, so the reply is the MP3 shared there.
		const inThread = "In the thread, spoken plainly.";
		model.chatReply = () => inThread;
		slack.sendEvent({
			type: "message",
			channel_type: "channel",
			user: OWNER_ID,
			channel: SLACK_CHANNEL,
			thread_ts: "1700000000.000005",
			ts: "1700000000.000006",
			text: longMessage("And in the thread"),
		});
		await until(() => slack.completions.length === 1, "the threaded voice reply", 30_000, () => bot.output);
		assert.deepEqual(slack.completions[0], { channel_id: SLACK_CHANNEL, thread_ts: "1700000000.000005", files: ["F000001"] }, "the file is shared into its thread");
		assert.equal(slack.posted.length, 1, "the DM reply is still the only text post: the file alone carries no transcript");

		// Two Telegram DMs that arrive together are answered in order, each quoting its message (a link keeps them text).
		const first = "First — https://example.com/first";
		const second = "Second — https://example.com/second";
		const before = model.chatRequests.length;
		model.chatReply = () => ((model.chatRequests.length - before) % 2 ? first : second);
		telegram.sendUpdate(TELEGRAM_OWNER_ID, longMessage("First of two"));
		telegram.sendUpdate(TELEGRAM_OWNER_ID, longMessage("Second of two"));
		// Behind the held reply.
		await until(() => telegram.sent.length === 3, "both answers", 30_000, () => bot.output);
		assert.deepEqual(
			telegram.sent.slice(1).map((m) => [m.chat_id, m.text, m.reply_to]),
			[
				[TELEGRAM_OWNER_ID, first, 104],
				[TELEGRAM_OWNER_ID, second, 105],
			],
		);

		// Typing was shown for the Telegram turns — one per chat, however many waited there — and nothing is sent once the
		// last turn is over (a leaked indicator would come back every 4 s).
		assert.deepEqual(
			[...new Set(telegram.actions.map((a) => a.chat_id))].sort(),
			[TELEGRAM_CHAT, TELEGRAM_OWNER_ID].sort(),
		);
		assert.ok(telegram.actions.every((a) => a.action === "typing"));
		await sleep(4_500);
		const actions = telegram.actions.length;
		await sleep(4_500);
		assert.equal(telegram.actions.length, actions, "typing ended with the last turn");

		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await Promise.all([model.close(), telegram.close(), slack.close(), tts.close()]);
		rmProfile(profile);
	}
});

test("e2e: a refused credential on Telegram or on Slack fails the boot in plain words — the unit fails, and no token is printed", { timeout: 150_000 }, async () => {
	const model = new FakeModelServer();
	await model.start();
	const cases = [
		{
			channel: "telegram",
			fake: () => new FakeTelegram({ denyToken: true }),
			words: /Error: Telegram rejected TELEGRAM_BOT_TOKEN\. Make a new one with @BotFather/,
			secret: /e2e-telegram-token/,
		},
		{
			channel: "slack",
			fake: () => new FakeSlack({ denyTokens: true }),
			words: /Error: Slack rejected SLACK_BOT_TOKEN\. Reinstall the app to its workspace/,
			secret: /xoxb-e2e/,
		},
	];
	try {
		for (const { channel, fake, words, secret } of cases) {
			const server = fake();
			await server.start();
			const profile = `e2e-refused-${channel}`;
			rmProfile(profile);
			const bot = spawnBot({
				profile,
				modelPort: model.port,
				telegramPort: channel === "telegram" ? server.port : undefined,
				slackPort: channel === "slack" ? server.port : undefined,
				extraEnv: { CHANNEL: channel },
			});
			try {
				const code = await exitCode(bot, 45_000);
				assert.equal(code, 1, `${channel}: the boot failed`);
				assert.match(bot.output, words);
				assert.doesNotMatch(bot.output, secret);
			} finally {
				await bot.stop().catch(() => {});
				await server.close();
				rmProfile(profile);
			}
		}
	} finally {
		await model.close();
	}
});
