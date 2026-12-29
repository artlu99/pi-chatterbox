import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MessageFlags } from "discord.js";
import { APRON_ROOM, DM_CHANNEL_ID, OWNER_ID, STRANGER_ID, REPO_ROOT, FakeApron, FakeDiscord, FakeModelServer, FakeTts, rmProfile, spawnBot, until } from "./fakes.js";

/** Every inbound message is summarized after the turn (over 512 bytes, the tree builds from it). */
const longMessage = (topic: string) =>
	`${topic} — this is a long message so the memory pipeline has real work: it must be logged, summarized by the ` +
	`compactor model, and merged into the summary tree before the next turn's request is allowed to reach the model. ` +
	"The weather is lovely today, the meeting is at three, and the groceries are bread, milk, onions and coffee beans. " +
	"More filler to cross the five-hundred-twelve-byte line comfortably: the router firmware is old, the ssh key was rotated " +
	"last week, and the piano needs tuning before the end of the month. Please acknowledge all of this.";

const cursorFile = (profile: string) => join(REPO_ROOT, "data", "profiles", profile, "delivery-cursor.json");

/** The journal's status of one input submission — read-only, while the bot holds the database — which is what the sweep reads. */
function journalStatus(profile: string, requestId: string): string | undefined {
	try {
		const db = new DatabaseSync(join(REPO_ROOT, "data", "profiles", profile, "agent.sqlite"), { readOnly: true });
		try {
			return (db.prepare("SELECT status FROM submissions WHERE request_id = ?").get(requestId) as { status?: string } | undefined)?.status;
		} finally {
			db.close();
		}
	} catch {
		return undefined; // not there yet, or mid-checkpoint: the poll asks again
	}
}

interface Fakes {
	model: FakeModelServer;
	discord: FakeDiscord;
	tts?: FakeTts;
}

async function startFakes(withTts: boolean): Promise<Fakes> {
	const model = new FakeModelServer();
	const discord = new FakeDiscord();
	const tts = withTts ? new FakeTts() : undefined;
	await Promise.all([model.start(), discord.start(), tts?.start() ?? Promise.resolve()]);
	return { model, discord, tts };
}

async function closeFakes(fakes: Fakes): Promise<void> {
	await Promise.all([fakes.model.close(), fakes.discord.close(), fakes.tts?.close() ?? Promise.resolve()]);
}

test("e2e: a full turn over a fake Discord — allowlist, reply, memory pipeline, durable cursor, lock, shutdown", { timeout: 150_000 }, async () => {
	const profile = "e2e-text";
	rmProfile(profile);
	const { model, discord } = await startFakes(false);
	const bot = spawnBot({ profile, modelPort: model.port, discordPort: discord.port });
	try {
		await bot.waitUp();
		await until(() => discord.identifies >= 1, "the gateway IDENTIFY");
		assert.match(bot.output, /delivery: cutover — 0 prior repl(y|ies) marked delivered/);

		// A stranger's DM never reaches the agent: no typing, no model request, a named refusal.
		discord.sendDm(STRANGER_ID, "let me run something");
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.deepEqual(discord.typingCalls, []);
		assert.equal(model.chatRequests.length, 0);
		assert.match(bot.output, /not in DISCORD_ALLOWED_USER_IDS/);

		// Turn 1: the message goes through the real harness to the fake model, the reply comes
		// back through the durable journal and the delivery sweep, as a Discord message.
		model.chatReply = () => "REPLY-ONE";
		model.summaryReply = "MEM-ONE owner reported the meeting time and the grocery list";
		discord.sendDm(OWNER_ID, longMessage("Remember these errands"));
		await until(() => discord.textMessages.length === 1, "turn 1's reply");
		assert.deepEqual(discord.textMessages.map((m) => m.content), ["REPLY-ONE"]);
		assert.ok(discord.typingCalls.length >= 1, "typing while the agent worked");

		// What the model was asked: the real prompt, built by the real wiring.
		assert.equal(model.chatRequests.length, 1);
		const request = model.chatRequests[0]!;
		assert.equal(request.model, "glm-5.4");
		assert.match(JSON.stringify(request), /Channel: Discord/); // the transport's turn context
		assert.match(JSON.stringify(request.messages), /Remember these errands/); // the inbound text

		// The memory pipeline runs for real: the settled message is summarized by the compactor…
		await until(() => model.summaryRequests.length >= 1, "the summarizer request");

		// …and turn 2 is gated on it: its request only reaches the model once turn 1's summary
		// line is in the view, so the canned summary must appear in the prompt.
		model.chatReply = () => "REPLY-TWO";
		discord.sendDm(OWNER_ID, longMessage("Second errand"));
		await until(() => discord.textMessages.length === 2, "turn 2's reply");
		assert.equal(model.chatRequests.length, 2);
		assert.match(JSON.stringify(model.chatRequests[1]!), /MEM-ONE/);

		// The journal's cursor moved past both deliveries.
		const cursor = JSON.parse(readFileSync(cursorFile(profile), "utf8")) as { lastDelivered: number };
		assert.ok(cursor.lastDelivered >= 1, `cursor ${JSON.stringify(cursor)}`);

		// The one-process rule, live: a second boot on this profile refuses, naming the holder.
		const second = spawnBot({ profile, modelPort: model.port, discordPort: discord.port });
		const secondCode = await second.exited;
		assert.notEqual(secondCode, 0);
		assert.match(second.output, /refusing to start/);
		assert.match(second.output, /already held by pid/);

		// Graceful shutdown.
		const code = await bot.stop();
		assert.equal(code, 0);
		assert.match(bot.output, /stopping transport/);
	} finally {
		await bot.stop().catch(() => {}); // no-op when the test already stopped it
		await closeFakes({ model, discord });
		rmProfile(profile);
	}
});

test("e2e: voice replies — a spoken bubble when the gate allows it, text when it does not", { timeout: 120_000 }, async () => {
	const profile = "e2e-voice";
	rmProfile(profile);
	const { model, discord, tts } = await startFakes(true);
	const bot = spawnBot({ profile, modelPort: model.port, discordPort: discord.port, ttsUrl: `http://127.0.0.1:${tts!.port}` });
	try {
		await bot.waitUp();
		assert.match(bot.output, /voice replies: on/);
		await until(() => discord.identifies >= 1, "the gateway IDENTIFY");

		// A plain-prose reply passes the voice gate and ships as one OGG voice bubble.
		const spoken = "This reply is plain spoken prose, short and clean.";
		model.chatReply = () => spoken;
		discord.sendDm(OWNER_ID, longMessage("Say something for the record"));
		await until(() => discord.voiceMessages.length === 1, "the voice bubble");
		assert.match(JSON.stringify(model.chatRequests[0]!), /Voice replies are on/); // the TTS context reached the prompt
		const voice = discord.voiceMessages[0]!;
		assert.equal(voice.filename, "voice-message.ogg");
		assert.equal(voice.bytes.subarray(0, 4).toString(), "OggS"); // real ffmpeg output
		const flags = Number(voice.payload.flags ?? 0);
		assert.ok(flags & MessageFlags.IsVoiceMessage, `payload flags name a voice message: ${flags}`);
		const meta = (voice.payload.attachments as Array<Record<string, unknown>> | undefined)?.[0];
		// discord.js carries the duration/waveform the transport computed; it rounds the seconds itself.
		assert.ok(typeof meta?.duration_secs === "number", `attachment duration metadata: ${JSON.stringify(meta)}`);
		assert.ok(typeof meta?.waveform === "string" && meta.waveform.length > 100, "attachment waveform");
		assert.equal(discord.textMessages.length, 0, "voice-first: no text duplicate");
		assert.deepEqual(tts!.spoken, [spoken]); // exactly the reply, Markdown-stripped

		// A reply with a link is gated to text instead — the fallback, never both.
		model.chatReply = () => "See https://example.com/one for the details.";
		discord.sendDm(OWNER_ID, longMessage("Now give me a link"));
		await until(() => discord.textMessages.length === 1, "the gated text reply");
		assert.match(discord.textMessages[0]!.content, /https:\/\/example\.com\/one/);
		assert.equal(discord.voiceMessages.length, 1, "still only the one voice bubble");

		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await closeFakes({ model, discord, tts });
		rmProfile(profile);
	}
});

test("e2e: an answer committed but undelivered ships from the journal on the next boot", { timeout: 180_000 }, async () => {
	const profile = "e2e-restart";
	rmProfile(profile);
	const { model, discord } = await startFakes(false);
	discord.failSends = true; // Discord is down: sends fail with 500s
	const bot1 = spawnBot({ profile, modelPort: model.port, discordPort: discord.port });
	try {
		await bot1.waitUp();
		await until(() => discord.identifies >= 1, "the gateway IDENTIFY");
		model.chatReply = () => "RESTART-REPLY";
		discord.sendDm(OWNER_ID, longMessage("Tell me something I can keep"));
		await until(() => model.chatRequests.length >= 1, "the model request (the answer is committed)");
		await until(() => discord.failedMessagePosts.length >= 1, "the failed delivery attempt");

		const code1 = await bot1.stop();
		assert.equal(code1, 0);
		assert.equal(discord.textMessages.length, 0, "nothing was delivered while Discord was down");

		// Discord is back; the new boot's sweep walks the journal past the cursor and delivers.
		discord.failSends = false;
		const bot2 = spawnBot({ profile, modelPort: model.port, discordPort: discord.port });
		await bot2.waitUp();
		await until(() => discord.identifies >= 2, "the restart's gateway IDENTIFY");
		assert.ok(!/delivery: cutover/.test(bot2.output), "the restart must not re-baseline the cursor");
		await until(() => discord.textMessages.length >= 1, "the redelivered reply");
		assert.deepEqual(discord.textMessages.map((m) => m.content), ["RESTART-REPLY"]);

		// And the agent carries on normally after the restart.
		model.chatReply = () => "POST-RESTART-REPLY";
		discord.sendDm(OWNER_ID, longMessage("One more after the restart"));
		await until(() => discord.textMessages.length === 2, "the post-restart reply");
		assert.equal(discord.textMessages[1]!.content, "POST-RESTART-REPLY");

		const code2 = await bot2.stop();
		assert.equal(code2, 0);
	} finally {
		await bot1.stop().catch(() => {});
		await closeFakes({ model, discord });
		rmProfile(profile);
	}
});

test("e2e: two channels at once — a reply goes only to the channel it was asked on; the other sees nothing of it", { timeout: 150_000 }, async () => {
	const profile = "e2e-both";
	rmProfile(profile);
	const model = new FakeModelServer();
	const discord = new FakeDiscord();
	const apron = new FakeApron();
	const tts = new FakeTts();
	await Promise.all([model.start(), discord.start(), apron.start(), tts.start()]);
	const bot = spawnBot({
		profile,
		modelPort: model.port,
		discordPort: discord.port,
		apronPort: apron.port,
		ttsUrl: `http://127.0.0.1:${tts.port}`,
		extraEnv: { CHANNEL: "discord,apron" },
	});
	try {
		await bot.waitUp();
		assert.match(bot.output, /on channels "discord, apron"/);
		await until(() => discord.identifies >= 1 && apron.signIns >= 1, "both sign-ins");

		// Asked on Discord, answered on Discord alone. A link keeps the reply text: the voice gate sends links only as text.
		const discordReply = "Asked on Discord, answered there: https://example.com/discord";
		model.chatReply = () => discordReply;
		discord.sendDm(OWNER_ID, longMessage("Answer on Discord"));
		await until(() => discord.textMessages.length === 1, "the reply on Discord");
		assert.equal(discord.textMessages[0]!.content, discordReply);
		assert.equal(apron.posts.length, 0, "origin-only: Apron sees nothing of a Discord reply");

		// Asked on Apron, answered on Apron alone, quoting the message.
		const apronReply = "Asked on Apron: https://example.com/apron";
		model.chatReply = () => apronReply;
		const asked = apron.sendRoomMessage(OWNER_ID, longMessage("Answer on Apron"));
		await until(() => apron.posts.length === 1, "the reply on Apron");
		assert.equal(apron.posts[0]!.body.text, apronReply);
		assert.equal(apron.posts[0]!.replyTo, asked, "asked on Apron: the reply quotes that message");
		assert.match(apron.posts[0]!.requestId ?? "", /^a\d+\.[\w-]{12}$/, "the reply's key names it on the channel, finished with a digest of what it posts");
		assert.equal(discord.textMessages.length, 1, "nothing of an Apron reply reaches Discord");

		// Spoken prose asked on Discord: one synthesis, Discord's OGG/Opus bubble alone.
		const spoken = "This reply is spoken on its own channel.";
		model.chatReply = () => spoken;
		discord.sendDm(OWNER_ID, longMessage("Speak on Discord"));
		await until(() => discord.voiceMessages.length === 1, "the voice reply on Discord");
		assert.equal(discord.voiceMessages[0]!.bytes.subarray(0, 4).toString(), "OggS");
		assert.equal(apron.uploads.length, 0, "no audio anywhere but the origin");
		assert.equal(discord.textMessages.length, 1, "no text duplicate on Discord either");

		// Spoken prose asked on Apron: the reply's text at once, then Apron's MP3 upload as its own message — the audio's key, no transcript beside it.
		const apronSpoken = "This reply is spoken on Apron alone.";
		model.chatReply = () => apronSpoken;
		const askedSpoken = apron.sendRoomMessage(OWNER_ID, longMessage("Speak on Apron"));
		await until(() => apron.uploads.length === 1, "the voice reply on Apron");
		assert.equal(apron.uploads[0]!.contentType, "audio/mpeg");
		assert.ok(apron.uploads[0]!.bytes.subarray(0, 3).toString("latin1") === "ID3" || apron.uploads[0]!.bytes[0] === 0xff, "a real MP3 from ffmpeg");
		assert.equal(apron.posts.length, 3, "the settled text, then the voice note beside it");
		assert.equal(apron.posts[1]!.body.text, apronSpoken);
		const seq = apron.posts[1]!.body.pi?.seq;
		assert.ok(Number.isInteger(seq), "the text carries the reply's number");
		assert.deepEqual(apron.posts[1]!.body.pi, { seq, part: "text", voice: "pending" }, "and says a voice will follow");
		assert.match(apron.posts[1]!.requestId ?? "", /^a\d+\.[\w-]{12}$/, "the text settles at once, named by the reply's key");
		assert.deepEqual(apron.posts[2]!.body, { embeds: [{ kind: "upload", title: "reply.mp3" }], pi: { seq, part: "voice" } }, "the note: the audio alone, tagged as the voice under the same number");
		assert.equal(apron.posts[2]!.replyTo, apron.messageIds[1], "quoting its text, not the question");
		assert.match(apron.posts[2]!.requestId ?? "", /^audio-a\d+\.[\w-]{12}$/, "the same reply's key, finished with a digest of what it posts");
		assert.deepEqual(tts.spoken, [spoken, apronSpoken], "one synthesis per reply, for its origin");
		assert.equal(discord.voiceMessages.length, 1, "Discord keeps its own and gets none of Apron's");

		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await Promise.all([model.close(), discord.close(), apron.close(), tts.close()]);
		rmProfile(profile);
	}
});

test("e2e: a run is shown live on Apron — its thinking streams into one message, which the reply's text settles at once, a voice note following as its own message", { timeout: 150_000 }, async () => {
	const profile = "e2e-live-text";
	rmProfile(profile);
	const model = new FakeModelServer();
	model.chatPaceMs = 150; // the run is on while its reply streams, so its thinking is committed as it arrives
	const apron = new FakeApron({ liveText: true });
	const tts = new FakeTts();
	await Promise.all([model.start(), apron.start(), tts.start()]);
	const bot = spawnBot({ profile, modelPort: model.port, discordPort: 0, apronPort: apron.port, ttsUrl: `http://127.0.0.1:${tts.port}`, extraEnv: { CHANNEL: "apron" } });
	try {
		await bot.waitUp();
		await until(() => apron.signIns >= 1, "the sign-in");
		const spoken = "The run was shown while it was being made.";
		model.chatReply = () => spoken;
		const asked = apron.sendRoomMessage(OWNER_ID, longMessage("Show the run as it thinks"));
		// While the run is on, the room holds one message of the bot's: the question quoted, its thinking as live text.
		await until(() => apron.trace.some((text) => text.writes.join("").includes("canned e2e reasoning")), "the thinking in the live text");
		assert.deepEqual(
			apron.posts.map((post) => [post.roomId, post.replyTo, post.body.text, post.body.embeds?.[0]?.kind]),
			[[APRON_ROOM, asked, "Thinking…\n\n", "append"]],
			"the live message alone, quoting the question",
		);
		// The reply's text settles that message at once: one save leaves the trace out, and the voice
		// note follows as its own message beside the settled text.
		await until(() => apron.saves.length === 1, "the reply's text settling the live message");
		assert.equal(apron.saves[0]!.messageId, apron.messageIds[0]);
		const seq = apron.saves[0]!.body?.pi?.seq;
		assert.ok(Number.isInteger(seq), "the text carries the reply's number");
		assert.deepEqual(apron.saves[0]!.body, { text: spoken, format: "markdown", pi: { seq, part: "text", voice: "pending" } }, "and says a voice will follow");
		assert.match(apron.saves[0]!.requestId ?? "", /^text-a\d+\.[\w-]{12}$/, "the settle named by the reply's key");
		await until(() => apron.uploads.length === 1, "the voice note following as its own message");
		assert.equal(apron.posts.length, 2, "nothing between: the trace message, then the voice note");
		assert.deepEqual(apron.posts[1]!.body, { embeds: [{ kind: "upload", title: "reply.mp3" }], pi: { seq, part: "voice" } }, "the audio alone, tagged as the voice under the same number");
		assert.equal(apron.posts[1]!.replyTo, apron.messageIds[0], "quoting the message that became the text");
		assert.match(apron.posts[1]!.requestId ?? "", /^audio-a\d+\.[\w-]{12}$/, "the voice note named by the reply's key, as a post of it would be");
		assert.equal(apron.uploads[0]!.contentType, "audio/mpeg");
		assert.deepEqual(tts.spoken, [spoken], "synthesized once");
		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await Promise.all([model.close(), apron.close(), tts.close()]);
		rmProfile(profile);
	}
});

test("e2e: what arrived on Apron while the agent was down is answered in one turn on the next boot — and never twice", { timeout: 150_000 }, async () => {
	const profile = "e2e-replay";
	rmProfile(profile);
	const cursor = join(REPO_ROOT, "data", "profiles", profile, "apron-cursor.json");
	const model = new FakeModelServer();
	const apron = new FakeApron();
	await Promise.all([model.start(), apron.start()]);
	const spawn = () => spawnBot({ profile, modelPort: model.port, discordPort: 0, apronPort: apron.port, extraEnv: { CHANNEL: "apron" } });

	// First boot: a baseline only. Nothing older than it is ever replayed.
	const bot1 = spawn();
	try {
		await bot1.waitUp();
		await until(() => existsSync(cursor), "the baseline cursor");
		assert.equal(model.chatRequests.length, 0);
		assert.equal((await bot1.stop()), 0);

		// Three messages arrive while it is down: after the baseline, within the replay window.
		const base = Date.now() + 5;
		apron.history = [1, 2, 3].map((i) => ({
			message_id: `m${i}`,
			log_id: String(base + i),
			room_id: APRON_ROOM,
			from: { user_id: OWNER_ID, name: "owner" },
			body: { text: `missed number ${i}` },
		}));
		apron.latestLogId = base + 10;

		// The next boot folds them into one turn, and moves the cursor past them.
		model.chatReply = () => "CAUGHT-UP";
		const bot2 = spawn();
		try {
			await bot2.waitUp();
			await until(() => apron.posts.length === 1, "the one reply", 30_000, () => bot2.output);
			assert.match(bot2.output, /\[replay\] 3 message\(s\) arrived on apron while the agent was away — 1 turn\(s\)/);
			assert.equal(model.chatRequests.length, 1, "one turn, not three");
			assert.match(
				JSON.stringify(model.chatRequests[0]!.messages),
				/\(3 messages sent while you were away, oldest first\)[\s\S]*missed number 1[\s\S]*missed number 2[\s\S]*missed number 3/,
			);
			assert.deepEqual(apron.posts[0], { requestId: apron.posts[0]!.requestId, roomId: APRON_ROOM, replyTo: undefined, body: { text: "CAUGHT-UP", format: "markdown", pi: { seq: apron.posts[0]!.body.pi?.seq, part: "text", voice: "none" } } }); // a folded turn quotes nothing; voice is off, and the text says so
			assert.equal(JSON.parse(readFileSync(cursor, "utf8")).position, String(base + 10));
			assert.equal(await bot2.stop(), 0);
		} finally {
			await bot2.stop().catch(() => {});
		}

		// A third boot replays nothing: the cursor is past them.
		const bot3 = spawn();
		try {
			await bot3.waitUp();
			await new Promise((resolve) => setTimeout(resolve, 500));
			assert.equal(apron.posts.length, 1, "nothing replayed twice");
			assert.equal(model.chatRequests.length, 1);
		} finally {
			await bot3.stop().catch(() => {});
		}
	} finally {
		await bot1.stop().catch(() => {});
		await Promise.all([model.close(), apron.close()]);
		rmProfile(profile);
	}
});

test("e2e: a thumbs-up on the agent's own voice reply on Apron is registered, not answered — the agent is told at its next turn in that room, as the set ended up; a stranger's and one on the owner's own message are nothing", { timeout: 120_000 }, async () => {
	const profile = "e2e-reaction";
	rmProfile(profile);
	const model = new FakeModelServer();
	const apron = new FakeApron();
	const tts = new FakeTts();
	await Promise.all([model.start(), apron.start(), tts.start()]);
	const bot = spawnBot({ profile, modelPort: model.port, discordPort: 0, apronPort: apron.port, ttsUrl: `http://127.0.0.1:${tts.port}`, extraEnv: { CHANNEL: "apron" } });
	try {
		await bot.waitUp();
		await until(() => apron.signIns >= 1, "the sign-in");
		const answers = ["I'm Juno.", "Cold, and getting colder.", "Warmer, they say."];
		model.chatReply = () => answers.shift()!;
		const asked = apron.sendRoomMessage(OWNER_ID, "what is your name?");
		await until(() => apron.posts.length === 2 && apron.uploads.length === 1, "the voice answer");
		assert.equal(tts.spoken.at(-1), "I'm Juno.");
		assert.equal(apron.posts[0]!.body.text, "I'm Juno.", "the text lands first");
		assert.deepEqual(apron.posts[1]!.body, { embeds: [{ kind: "upload", title: "reply.mp3" }], pi: { seq: apron.posts[0]!.body.pi?.seq, part: "voice" } }, "the voice note carries the audio alone: no transcript of its own");
		const typing = apron.typing.length;
		const voice = apron.messageIds[1]!;

		// The owner's thumbs-up on that voice reply, then a second emoji on it: registered quietly. Nothing
		// runs, nothing is posted, nothing shows.
		apron.sendReaction(OWNER_ID, voice, ["👍️"]);
		apron.sendReaction(OWNER_ID, voice, ["👍️", "🎉"]);
		// Not the agent's to know: a stranger's, and a reaction on the owner's own message.
		apron.sendReaction(STRANGER_ID, voice, ["❤️"]);
		apron.sendReaction(OWNER_ID, asked, ["❤️"]);
		await new Promise((resolve) => setTimeout(resolve, 1500));
		assert.equal(model.chatRequests.length, 1, "a note starts no turn");
		assert.equal(apron.posts.length, 2, "and is owed no reply");
		assert.deepEqual(apron.typing.slice(typing), [], "and shows no typing");
		assert.match(bot.output, /\[apron\/general\] 900000000000000002: \(900000000000000002 reacted 👍 to your message: "I'm Juno\."\) — noted for the next turn, not answered\n/);

		// The owner's next message in that room is the turn that is told — once, as the set ended up. Its reply answers the message and quotes it, as any reply does.
		const next = apron.sendRoomMessage(OWNER_ID, "and the weather?");
		await until(() => apron.posts.length === 4 && apron.uploads.length === 2, "the answer to the message", 30_000, () => bot.output);
		assert.equal(model.chatRequests.length, 2);
		const told = JSON.stringify(model.chatRequests[1]!.messages);
		// In the request's JSON the quote marks inside the note are escaped; the note and the message are one input.
		// The request is JSON, so the note's quote marks are escaped there; the note and the message are one input.
		assert.match(told, /\(900000000000000002 reacted 👍 🎉 to your message: \\?"I'm Juno\\?\.\\?"\)\\nand the weather\?/, "the note in front of the message");
		assert.doesNotMatch(told, /reacted ❤/, "never a stranger's, nor one on the owner's own message");
		assert.equal(apron.posts[2]!.replyTo, next, "the reply's text quotes the message");
		assert.equal(tts.spoken.at(-1), "Cold, and getting colder.");

		// A thumbs-up given and taken back before the next turn is never told.
		apron.sendReaction(OWNER_ID, voice, ["❤️"]);
		apron.sendReaction(OWNER_ID, voice, []);
		apron.sendRoomMessage(OWNER_ID, "and tomorrow?");
		await until(() => apron.posts.length === 6, "the last answer", 30_000, () => bot.output);
		assert.equal(model.chatRequests.length, 3);
		assert.doesNotMatch(JSON.stringify(model.chatRequests[2]!.messages), /reacted ❤/, "the note was taken back");
		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await Promise.all([model.close(), apron.close(), tts.close()]);
		rmProfile(profile);
	}
});

test("e2e: a thumbs-up on the agent's own voice reply on Discord is registered, not answered — the agent is told at its next turn in that chat, as the set ended up and with the words it spoke; a stranger's and one on the owner's own message are nothing", { timeout: 120_000 }, async () => {
	const profile = "e2e-discord-reaction";
	rmProfile(profile);
	const model = new FakeModelServer();
	const discord = new FakeDiscord();
	const tts = new FakeTts();
	await Promise.all([model.start(), discord.start(), tts.start()]);
	const bot = spawnBot({ profile, modelPort: model.port, discordPort: discord.port, ttsUrl: `http://127.0.0.1:${tts.port}` });
	try {
		await bot.waitUp();
		await until(() => discord.identifies >= 1, "the gateway IDENTIFY");
		// A stranger has written before, so Discord knows them and would report their reaction too.
		discord.sendDm(STRANGER_ID, longMessage("Let me in"));
		model.chatReply = () => "I'm Juno.";
		const question = discord.sendDm(OWNER_ID, longMessage("what is your name?"));
		await until(() => discord.voiceMessages.length === 1, "the voice answer");
		assert.equal(tts.spoken.at(-1), "I'm Juno.");
		const voice = discord.voiceMessages[0]!.id;
		const typing = discord.typingCalls.length;
		const requests = model.chatRequests.length;

		// The owner's thumbs-up on that voice reply, then a second emoji on it: registered quietly. Nothing
		// runs, nothing is posted, nothing shows.
		discord.sendReaction(OWNER_ID, voice, "👍");
		discord.sendReaction(OWNER_ID, voice, "🎉");
		// Not the agent's to know: a stranger's, and a reaction on the owner's own message.
		discord.sendReaction(STRANGER_ID, voice, "❤️");
		discord.sendReaction(OWNER_ID, question, "❤️");
		await new Promise((resolve) => setTimeout(resolve, 1500));
		assert.equal(model.chatRequests.length, requests, "a note starts no turn");
		assert.equal(discord.voiceMessages.length + discord.textMessages.length, 1, "and is owed no reply");
		assert.equal(discord.typingCalls.length, typing, "and shows no typing");
		assert.match(bot.output, /\[discord\/900000000000000010\] owner-e2e: \(owner-e2e reacted 👍 to your message: "I'm Juno\."\) — noted for the next turn, not answered\n/);

		// The owner's next message in that chat is the turn that is told — once, as the set ended up, with the words that were spoken.
		model.chatReply = () => "Cold, and getting colder.";
		discord.sendDm(OWNER_ID, longMessage("and the weather?"));
		await until(() => discord.voiceMessages.length === 2, "the answer to the message", 30_000, () => bot.output);
		assert.equal(model.chatRequests.length, requests + 1);
		const told = JSON.stringify(model.chatRequests.at(-1)!.messages);
		// The request is JSON, so the note's quote marks are escaped there; the note and the message are one input.
		assert.match(told, /\(owner-e2e reacted 👍 🎉 to your message: \\?"I'm Juno\\?\.\\?"\)\\n/, "the note in front of the message");
		assert.doesNotMatch(told, /reacted ❤/, "never a stranger's, nor one on the owner's own message");

		// A reaction given and taken back before the next turn is never told.
		const second = discord.voiceMessages[1]!.id;
		discord.sendReaction(OWNER_ID, second, "❤️");
		discord.sendReaction(OWNER_ID, second, "❤️", true);
		model.chatReply = () => "Warmer, they say.";
		discord.sendDm(OWNER_ID, longMessage("and tomorrow?"));
		await until(() => discord.voiceMessages.length === 3, "the last answer", 30_000, () => bot.output);
		assert.doesNotMatch(JSON.stringify(model.chatRequests.at(-1)!.messages), /reacted ❤/, "the note was taken back");
		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await Promise.all([model.close(), discord.close(), tts.close()]);
		rmProfile(profile);
	}
});

test("e2e: voice service down — a speakable reply arrives as text, and nothing hangs", { timeout: 120_000 }, async () => {
	const profile = "e2e-voice-down";
	rmProfile(profile);
	const model = new FakeModelServer();
	const discord = new FakeDiscord();
	const apron = new FakeApron();
	await Promise.all([model.start(), discord.start(), apron.start()]);
	// A port nothing listens on: the bot believes voice is on, and must not hang waiting for it.
	const bot = spawnBot({ profile, modelPort: model.port, discordPort: discord.port, apronPort: apron.port, ttsUrl: "http://127.0.0.1:9", extraEnv: { CHANNEL: "discord,apron" } });
	try {
		await bot.waitUp();
		assert.match(bot.output, /voice replies: on → http:\/\/127\.0\.0\.1:9/);
		model.chatReply = () => "This reply is plain spoken prose, and would be voiced if the voice service were up.";
		discord.sendDm(OWNER_ID, longMessage("Speak to me"));
		await until(() => discord.textMessages.length === 1, "the reply as text", 30_000, () => bot.output);
		assert.equal(discord.voiceMessages.length, 0, "text on Discord, not a bubble");
		assert.equal(apron.posts.length, 0, "origin-only: Apron sees nothing of a Discord reply");
		assert.equal(apron.uploads.length, 0);
		assert.match(bot.output, /\[tts\] failed: fetch failed/);
		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await Promise.all([model.close(), discord.close(), apron.close()]);
		rmProfile(profile);
	}
});

test("e2e: a message queued behind a failed run gets its own turn at once — it is never left waiting for the next admission", { timeout: 120_000 }, async () => {
	const profile = "e2e-queued-behind-failure";
	rmProfile(profile);
	const { model, discord } = await startFakes(false);
	const bot = spawnBot({ profile, modelPort: model.port, discordPort: discord.port });
	try {
		await bot.waitUp();
		await until(() => discord.identifies >= 1, "the gateway IDENTIFY");
		// Run 1 is held at its request while a second message arrives, so that one queues behind it; run 1 then fails (a 400 is not retried).
		const hold = Promise.withResolvers<void>();
		model.chatHold = hold.promise;
		model.failChats = 1;
		discord.sendDm(OWNER_ID, "first message");
		await until(() => model.chatRequests.length === 1, "run 1's request, held", 30_000, () => bot.output);
		model.chatReply = () => "REPLY-SECOND";
		const second = discord.sendDm(OWNER_ID, "second message");
		// The journal, not the log line before the admission, is the proof that it queued behind run 1.
		await until(() => journalStatus(profile, `discord:${DM_CHANNEL_ID}:${second}`) === "queued", "the second message queued behind run 1", 30_000, () => bot.output);
		hold.resolve();
		// The failed run's chat is told in plain words…
		await until(() => discord.textMessages.some((m) => m.content.startsWith("run ended without an answer: model_error")), "the failure notice", 30_000, () => bot.output);
		// …and the message queued behind it runs at once, instead of waiting for someone to write again.
		await until(() => discord.textMessages.some((m) => m.content === "REPLY-SECOND"), "the queued message's reply", 30_000, () => bot.output);
		assert.equal(model.chatRequests.length, 2, "one request for each run");
		const code = await bot.stop();
		assert.equal(code, 0);
	} finally {
		await bot.stop().catch(() => {});
		await closeFakes({ model, discord });
		rmProfile(profile);
	}
});
