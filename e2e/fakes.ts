/**
 * The e2e harness: the real `src/index.ts` run as a child process, pointed by env at three
 * in-process fakes — a fake Z.ai (Anthropic Messages SSE on `ZAI_ANTHROPIC_BASE_URL`), a fake
 * Discord (REST and gateway WebSocket on one port, reached via `DISCORD_API_BASE`; the
 * gateway URL comes from the fake's `/gateway/bot` answer), a fake Apron (the WebSocket at `/ws`
 * and the upload write URL, on one port, reached via `APRON_URL`), a fake Telegram (the Bot API on
 * one port, reached via `TELEGRAM_API_BASE`), a fake Slack (the Web API, the file host and Socket
 * Mode on one port, reached via `SLACK_API_BASE`), and a fake PocketTTS. Everything between them is
 * the production stack: discord.js, the durable journal, the memory pipeline, the delivery sweep.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { getAddress, verifyMessage, verifyTypedData } from "ethers";
import { WebSocketServer, type WebSocket } from "ws";

export const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const BOT_ID = "900000000000000001";
export const OWNER_ID = "900000000000000002";
export const STRANGER_ID = "900000000000000003";
export const DM_CHANNEL_ID = "900000000000000010";

const BOT_USER = { id: BOT_ID, username: "juno-e2e", discriminator: "0001", global_name: "juno-e2e", bot: true, avatar: null, public_flags: 0 };
const OWNER_USER = { id: OWNER_ID, username: "owner-e2e", discriminator: "0002", global_name: "owner-e2e", bot: false, avatar: null, public_flags: 0 };

export const SUMMARIZER_PROMPT_PREFIX = "You write summaries for an agent's memory.";

/** A minimal silent 16-bit mono PCM WAV of `seconds` at 24 kHz, as the TTS service would return. */
export function wavBytes(seconds: number): Buffer {
	const dataBytes = Math.round(24_000 * 2 * seconds);
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + dataBytes, 4);
	header.write("WAVE", 8);
	header.write("fmt ", 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(24_000, 24);
	header.writeUInt32LE(48_000, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(dataBytes, 40);
	return Buffer.concat([header, Buffer.alloc(dataBytes)]);
}

function readBody(req: IncomingMessage): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

/** Parse a multipart/form-data body via undici, exactly as the real senders (discord.js, fetch FormData) are parsed. */
async function readForm(req: IncomingMessage): Promise<FormData> {
	const request = new Request("http://e2e.local/", {
		method: "POST",
		headers: { "content-type": req.headers["content-type"] ?? "" },
		body: req as unknown as ReadableStream,
		// @ts-expect-error undici's streaming-body init, not in the DOM types
		duplex: "half",
	});
	return request.formData();
}

function json(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

/** Poll until `fn()` is true, with the process output attached to failures when given. */
export async function until(fn: () => boolean, what: string, timeoutMs = 30_000, output?: () => string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!fn()) {
		if (Date.now() > deadline) {
			throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}${output ? `\n--- process output ---\n${output()}` : ""}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/**
 * Fake Z.ai: POST /v1/messages (the one path the Anthropic SDK hits) answered with a canned
 * SSE stream — a thinking block and a text block, like the real endpoint's. Requests are
 * routed by their system prompt: pi-optchat's summarizer opens with its own sentence
 * (src/summarize.ts), everything else is a chat turn.
 */
export class FakeModelServer {
	readonly server: Server;
	readonly port!: number;
	/** Every chat request body, in arrival order. */
	readonly chatRequests: Array<Record<string, unknown>> = [];
	/** Every summarizer request body, in arrival order. */
	readonly summaryRequests: Array<Record<string, unknown>> = [];
	/** The reply text for a chat turn; defaults to echoing the last user message. */
	chatReply: (body: Record<string, unknown>) => string = (body) => `ack: ${lastUserText(body)}`;
	/** Pause between the events of a chat reply, so that a run is on while its reply streams; 0 sends it in one burst. */
	chatPaceMs = 0;
	/** The reply for a summarizer request (cut to 512 bytes by asLine in production). */
	summaryReply = "MEM-LINE user exchange noted";
	/** How many chat requests to answer with a 400 — which pi-ai does not retry, so the run fails at once — before answering normally again. */
	failChats = 0;
	/** While set, a chat request waits on it before it is answered: a run is held on while other messages arrive. */
	chatHold: Promise<void> | undefined;

	constructor(private readonly options: { refuseKey?: boolean } = {}) {
		this.server = createServer((req, res) => void this.handle(req, res));
	}

	start(): Promise<void> {
		return new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => {
			(this as { port: number }).port = (this.server.address() as { port: number }).port;
			resolve();
		}));
	}

	close(): Promise<void> {
		return new Promise((resolve) => this.server.close(() => resolve()));
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (this.options.refuseKey) return json(res, 401, { error: { message: "token expired or incorrect" } }); // the real endpoint's answer to a key it does not know (read off the wire, 2026-12-16)
		const body = JSON.parse((await readBody(req)).toString("utf8") || "{}") as {
			system?: Array<{ text?: string }>;
		};
		const summarizer = body.system?.[0]?.text?.startsWith(SUMMARIZER_PROMPT_PREFIX) ?? false;
		(summarizer ? this.summaryRequests : this.chatRequests).push(body as Record<string, unknown>);
		if (!summarizer) {
			if (this.chatHold) await this.chatHold;
			if (this.failChats > 0) {
				this.failChats--;
				return json(res, 400, { error: { type: "invalid_request_error", message: "e2e forced failure" } });
			}
		}
		const text = summarizer ? this.summaryReply : this.chatReply(body as Record<string, unknown>);
		res.writeHead(200, { "content-type": "text/event-stream" });
		if (summarizer || this.chatPaceMs <= 0) return void res.end(this.sse(text));
		// Paced, so that the run is on while it streams and its thinking is committed as it arrives.
		const events = this.sse(text).split("\n\n").filter(Boolean);
		const next = (): void => {
			const event = events.shift();
			if (event === undefined) return void res.end();
			res.write(`${event}\n\n`);
			setTimeout(next, this.chatPaceMs);
		};
		next();
	}

	private sse(text: string): string {
		const events: Array<{ name: string; data: Record<string, unknown> }> = [
			{ name: "message_start", data: { type: "message_start", message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model: "glm-5.4", content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } } },
			{ name: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
			{ name: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "canned e2e reasoning" } } },
			{ name: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
			{ name: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
			{ name: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text } } },
			{ name: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
			{ name: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 50 } } },
			{ name: "message_stop", data: { type: "message_stop" } },
		];
		return events.map((e) => `event: ${e.name}\ndata: ${JSON.stringify(e.data)}\n\n`).join("");
	}
}

function lastUserText(body: Record<string, unknown>): string {
	const messages = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
	const last = messages.filter((m) => m.role === "user").at(-1);
	const content = last?.content;
	if (typeof content === "string") return content;
	const blocks = (Array.isArray(content) ? content : []) as Array<{ type?: string; text?: string }>;
	return blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
}

export interface SentText {
	/** The id the fake answered the post with — the message the agent can be reacted on. */
	id: string;
	channelId: string;
	content: string;
}

export interface SentVoice {
	id: string;
	channelId: string;
	/** The multipart payload_json: flags, and the attachments' duration/waveform metadata. */
	payload: Record<string, unknown>;
	filename: string;
	bytes: Buffer;
}

/**
 * Fake Discord: one port serving both REST (`/v10/...`) and the gateway WebSocket (the URL
 * the REST `/gateway/bot` answer names). Speaks enough of the v10 gateway — HELLO, IDENTIFY,
 * READY, heartbeats — for the real discord.js client to come online, and dispatches
 * MESSAGE_CREATE payloads to it. The REST side records what the bot sends back.
 */
export class FakeDiscord {
	readonly server: Server;
	readonly port!: number;
	readonly requests: Array<{ method: string; path: string }> = [];
	readonly typingCalls: string[] = [];
	readonly textMessages: SentText[] = [];
	readonly voiceMessages: SentVoice[] = [];
	readonly failedMessagePosts: string[] = [];
	/** POST /channels/:id/messages answers 500 while true (the delivery-failure scenario). */
	failSends = false;
	/** How many gateway IDENTIFYs came in — 1 after the first boot, 2 after the restart. */
	identifies = 0;
	/** Every gateway payload the fake dispatched, for debugging. */
	readonly dispatched: string[] = [];

	private readonly wss = new WebSocketServer({ noServer: true });
	private sockets: Array<{ ws: WebSocket; seq: number }> = [];
	private messageCounter = 1_000_000;

	constructor(private readonly options: { refuseToken?: boolean } = {}) {
		this.server = createServer((req, res) => void this.handle(req, res));
		this.server.on("upgrade", (req, socket, head) => {
			this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit("connection", ws, req));
		});
		this.wss.on("connection", (ws) => {
			const entry = { ws, seq: 0 };
			this.sockets.push(entry);
			const send = (t: string, d: unknown) => ws.send(JSON.stringify({ t, s: ++entry.seq, op: 0, d }));
			// op 10 HELLO: the gateway's opening frame; discord.js answers with IDENTIFY (op 2).
			ws.send(JSON.stringify({ t: null, s: null, op: 10, d: { heartbeat_interval: 4_000, _trace: ["e2e"] } }));
			ws.on("message", (data) => {
				const packet = JSON.parse(String(data)) as { op: number };
				if (packet.op === 1) ws.send(JSON.stringify({ t: null, s: null, op: 11, d: null })); // heartbeat ACK
				if (packet.op !== 2) return; // IDENTIFY
				this.identifies++;
				send("READY", {
					v: 10,
					user: BOT_USER,
					guilds: [],
					session_id: `e2e-${this.identifies}`,
					resume_gateway_url: `ws://127.0.0.1:${this.port}`,
					application: { id: BOT_ID, flags: 0 },
				});
				send("CHANNEL_CREATE", { id: DM_CHANNEL_ID, type: 1, recipients: [OWNER_USER], last_message_id: null, flags: 0 });
			});
			ws.on("close", () => (this.sockets = this.sockets.filter((s) => s.ws !== ws)));
		});
	}

	start(): Promise<void> {
		return new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => {
			(this as { port: number }).port = (this.server.address() as { port: number }).port;
			resolve();
		}));
	}

	close(): Promise<void> {
		for (const s of this.sockets) s.ws.terminate();
		this.sockets = [];
		return new Promise((resolve) => this.server.close(() => resolve()));
	}

	/** Deliver an inbound DM from `authorId` over the gateway, as Discord would. */
	sendDm(authorId: string, content: string): string {
		const id = String(++this.messageCounter);
		this.dispatch("MESSAGE_CREATE", {
			id,
			type: 0,
			channel_id: DM_CHANNEL_ID,
			author: authorId === OWNER_ID ? OWNER_USER : { ...OWNER_USER, id: authorId, username: `user-${authorId}`, global_name: `user-${authorId}` },
			content,
			timestamp: new Date().toISOString(),
			edited_timestamp: null,
			tts: false,
			mention_everyone: false,
			mentions: [],
			mention_roles: [],
			attachments: [],
			embeds: [],
			pinned: false,
			flags: 0,
		});
		return id;
	}

	/**
	 * A reaction event over the gateway, as Discord sends it for a message the bot holds in memory
	 * (discord.js reports nothing for one it does not). The reactor must be a user the bot has seen.
	 */
	sendReaction(authorId: string, messageId: string, emoji: string, remove = false): void {
		this.dispatch(remove ? "MESSAGE_REACTION_REMOVE" : "MESSAGE_REACTION_ADD", {
			user_id: authorId,
			channel_id: DM_CHANNEL_ID,
			message_id: messageId,
			emoji: { id: null, name: emoji },
		});
	}

	private dispatch(t: string, d: unknown): void {
		const entry = this.sockets.at(-1);
		if (!entry) throw new Error(`fake gateway: no connection to dispatch ${t} on`);
		this.dispatched.push(t);
		entry.ws.send(JSON.stringify({ t, s: ++entry.seq, op: 0, d }));
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const path = new URL(req.url ?? "/", "http://localhost").pathname.replace(/^\/v\d+/, "");
		this.requests.push({ method: req.method ?? "", path });
		if (req.method === "GET" && path === "/gateway/bot") {
			if (this.options.refuseToken) return json(res, 401, { message: "401: Unauthorized", code: 0 }); // the real API's answer to a token it does not know
			return json(res, 200, {
				url: `ws://127.0.0.1:${this.port}`,
				shards: 1,
				session_start_limit: { total: 1000, remaining: 1000, reset_after: 1_800_000, max_concurrency: 1 },
			});
		}
		if (req.method === "GET" && path === "/users/@me") return json(res, 200, BOT_USER);
		if (req.method === "GET" && path === "/oauth2/applications/@me") return json(res, 200, { id: BOT_ID, name: "juno-e2e", bot_public: true, bot_require_code_grant: false });
		if (req.method === "GET" && path === `/channels/${DM_CHANNEL_ID}`) return json(res, 200, { id: DM_CHANNEL_ID, type: 1, recipients: [OWNER_USER], last_message_id: null, flags: 0 });
		if (req.method === "GET" && path.startsWith("/users/")) return json(res, 200, OWNER_USER);
		if (req.method === "POST" && path === `/channels/${DM_CHANNEL_ID}/typing`) {
			this.typingCalls.push(DM_CHANNEL_ID);
			return json(res, 200, {});
		}
		if (req.method === "POST" && path === `/channels/${DM_CHANNEL_ID}/messages`) {
			if (this.failSends) {
				this.failedMessagePosts.push("post");
				return json(res, 500, { message: "e2e forced failure", code: 0 });
			}
			const contentType = req.headers["content-type"] ?? "";
			if (contentType.includes("multipart/form-data")) {
				const form = await readForm(req);
				const payload = JSON.parse((form.get("payload_json") as string | null) ?? "{}") as Record<string, unknown>;
				const file = form.get("files[0]");
				if (file instanceof File) {
					// A voice bubble: one message, one attachment, no text content.
					const bytes = Buffer.from(await file.arrayBuffer());
					const echoed = this.echoMessage("", Number(payload.flags ?? 0), [{ filename: file.name }]);
					this.voiceMessages.push({ id: String(echoed.id), channelId: DM_CHANNEL_ID, payload, filename: file.name, bytes });
					return json(res, 200, echoed);
				}
			} else {
				const body = JSON.parse((await readBody(req)).toString("utf8") || "{}") as { content?: string };
				const echoed = this.echoMessage(body.content ?? "", 0, []);
				this.textMessages.push({ id: String(echoed.id), channelId: DM_CHANNEL_ID, content: body.content ?? "" });
				return json(res, 200, echoed);
			}
		}
		json(res, 404, { message: `e2e fake discord has no route for ${req.method} ${path}` });
	}

	private echoMessage(content: string, flags: number, attachments: Array<{ filename: string }>): Record<string, unknown> {
		return {
			id: String(++this.messageCounter),
			type: 0,
			channel_id: DM_CHANNEL_ID,
			author: BOT_USER,
			content,
			timestamp: new Date().toISOString(),
			edited_timestamp: null,
			tts: false,
			mention_everyone: false,
			mentions: [],
			mention_roles: [],
			attachments: attachments.map((a, i) => ({ id: String(i), filename: a.filename })),
			embeds: [],
			pinned: false,
			flags,
		};
	}
}

export const APRON_BOT_ID = "juno-e2e";
export const APRON_ROOM = "general";

/**
 * Fake Apron, bare essentials of protocol v11 on one port: the WebSocket at `/ws` (greeting, token
 * sign-in, room_join, an empty history page, message posts) and the one-time write URL that a post
 * with an `upload` embed returns. Records what the bot sends. With `liveText` it also takes live
 * text (§4.8.5): a post with an `append` embed gets a streaming write URL, which a save of that
 * message ends, and a save may add an `upload` (§4.8.2), as the real server does.
 */
/** A message body as the fake records it: what the bot sent, its unknown members included, as the real server keeps them. */
export interface ApronBody {
	text?: string;
	format?: string;
	embeds?: Array<{ kind: string; title?: string }>;
	/** A reply's tag (`OutboundReply.tag`): the text and the voice note of one reply share `seq`. */
	pi?: { seq: number; part: "text" | "voice"; voice?: "pending" | "none" };
}

export class FakeApron {
	readonly server: Server;
	readonly port!: number;
	readonly posts: Array<{ requestId?: string; roomId: string; replyTo?: string; body: ApronBody }> = [];
	/** The id the server gave each post, in the order of `posts`. */
	readonly messageIds: string[] = [];
	readonly uploads: Array<{ contentType: string; bytes: Buffer }> = [];
	/** Every `typing` value the bot sent, in order. */
	readonly typing: number[] = [];
	/** Saves and deletes the bot made of its own messages, in order: `message` requests that name one. */
	readonly saves: Array<{ requestId?: string; messageId: string; deleted?: boolean; body?: ApronBody }> = [];
	/** What each live text's writer sent, in order: its write URL, then one entry per write. */
	readonly trace: Array<{ url: string; writes: string[] }> = [];
	signIns = 0;
	/** The room's log, for `history`: what "arrived" before the bot connected. */
	history: Array<{ message_id: string; log_id: string; room_id: string; from: { user_id: string; name?: string }; body: { text?: string } }> = [];
	/** The log's newest position, as `latest_log_id` reports it. */
	latestLogId = Date.now();
	private readonly liveText: boolean;
	/** Whether sign-in is refused, as aprond refuses a token it does not know (seen live, 2026-12-17). */
	private readonly denyTokens: boolean;
	/** Each live text's open writer, by message id: a save or a delete of that message answers it. */
	private readonly liveWriters = new Map<string, () => void>();
	private readonly wss = new WebSocketServer({ noServer: true });
	private socket: WebSocket | null = null;
	private counter = 1_000;

	constructor(options: { liveText?: boolean; denyTokens?: boolean } = {}) {
		this.liveText = options.liveText ?? false;
		this.denyTokens = options.denyTokens ?? false;
		this.server = createServer((req, res) => void this.handle(req, res));
		this.server.on("upgrade", (req, socket, head) => this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit("connection", ws, req)));
		this.wss.on("connection", (ws) => {
			this.socket = ws;
			ws.send(JSON.stringify({ method: "server", params: { apron: 11, auth: ["token"], capabilities: [...(this.liveText ? ["edit", "embed:append"] : []), "embed:upload", "activity", "history", "rooms"], ping: 30 } }));
			ws.on("message", (data) => {
				const frame = JSON.parse(String(data)) as {
					id?: string;
					method?: string;
					params?: { room_id?: string; after?: string; message_id?: string; deleted?: boolean; reply_to?: { message_id: string }; body?: { text?: string; embeds?: Array<{ kind: string }> }; typing?: number };
				};
				const reply = (result: unknown) => ws.send(JSON.stringify({ id: frame.id, result }));
				if (frame.method === "auth") {
					if (this.denyTokens) return ws.send(JSON.stringify({ id: frame.id, error: { code: -32001, message: "Session expired; sign in again" } }));
					this.signIns++;
					reply({ you: { user_id: APRON_BOT_ID, name: "Juno" } });
				} else if (frame.method === "room_join") reply({});
				else if (frame.method === "history") {
					const after = Number(frame.params?.after ?? 0);
					const messages = this.history.filter((m) => Number(m.log_id) >= after); // `after` is inclusive, as on the real server
					const newest = Math.max(this.latestLogId, ...messages.map((m) => Number(m.log_id))); // the log's own newest position
					reply({ messages, last_log_id: messages.at(-1)?.log_id, latest_log_id: String(newest), more: false });
				}
				else if (frame.method === "activity") this.typing.push(frame.params!.typing!);
				else if (frame.method === "message") {
					const { room_id: roomId, body = {}, message_id: saved, reply_to: quoted, deleted } = frame.params ?? {};
					if (saved !== undefined) {
						// A save or a delete of a message the bot already made: it ends that message's live text, and an upload embed is new, with a write URL of its own.
						this.saves.push({ requestId: frame.id, messageId: saved, ...(deleted ? { deleted: true } : { body }) });
						this.liveWriters.get(saved)?.();
						this.liveWriters.delete(saved);
						if (this.liveText && (body.embeds ?? []).some((embed) => embed.kind === "upload")) {
							const n = this.saves.length;
							return reply({ message_id: saved, embeds: [{ embed_id: `${saved}-s${n}`, kind: "upload", write_url: `http://127.0.0.1:${this.port}/write/${saved}-s${n}` }] });
						}
						return reply({ message_id: saved });
					}
					const id = String(++this.counter);
					this.posts.push({ requestId: frame.id, roomId: roomId ?? APRON_ROOM, replyTo: quoted?.message_id, body });
				this.messageIds.push(id);
					const embeds = (body.embeds ?? []).flatMap((embed, i) => {
						if (embed.kind === "append" && this.liveText) return [{ embed_id: `${id}-${i}`, kind: embed.kind, write_url: `http://127.0.0.1:${this.port}/live/${id}` }];
						return embed.kind === "upload" ? [{ embed_id: `${id}-${i}`, kind: embed.kind, write_url: `http://127.0.0.1:${this.port}/write/${id}-${i}` }] : [];
					});
					reply({ message_id: id, embeds });
				}
			});
			ws.on("close", () => {
				if (this.socket === ws) this.socket = null;
			});
		});
	}

	start(): Promise<void> {
		return new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => {
			(this as { port: number }).port = (this.server.address() as { port: number }).port;
			resolve();
		}));
	}

	close(): Promise<void> {
		this.socket?.terminate();
		this.socket = null;
		return new Promise((resolve) => this.server.close(() => resolve()));
	}

	/** A message from `authorId` in the room, as the server broadcasts it to the bot. Returns its id. */
	sendRoomMessage(authorId: string, text: string): string {
		const id = String(++this.counter);
		this.socket?.send(
			JSON.stringify({ method: "message", params: { message_id: id, log_id: id, room_id: APRON_ROOM, from: { user_id: authorId, name: authorId }, body: { text } } }),
		);
		return id;
	}

	/** `authorId`'s complete set of emoji on `messageId`, as the server broadcasts it to the bot (§4.7). */
	sendReaction(authorId: string, messageId: string, emojis: string[]): void {
		const reactions = [{ from: { user_id: authorId, name: authorId }, emojis }];
		this.socket?.send(JSON.stringify({ method: "reactions", params: { log_id: String(++this.counter), message_id: messageId, room_id: APRON_ROOM, reactions } }));
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (req.method === "PUT" && (req.url ?? "").startsWith("/live/")) {
			// Live text: the body streams until it ends, or until a save or a delete of its message answers the writer (§4.8.5).
			const id = (req.url ?? "").slice("/live/".length);
			const record = { url: `http://127.0.0.1:${this.port}/live/${id}`, writes: [] as string[] };
			this.trace.push(record);
			await new Promise<void>((resolve) => {
				this.liveWriters.set(id, resolve);
				req.on("data", (chunk: Buffer) => record.writes.push(chunk.toString("utf8")));
				req.on("end", resolve);
				req.on("close", resolve); // the writer vanished
			});
			this.liveWriters.delete(id);
			res.writeHead(204);
			res.end();
			return;
		}
		if (req.method === "PUT" && /^\/write\/[\w-]+$/.test(req.url ?? "")) {
			this.uploads.push({ contentType: String(req.headers["content-type"]), bytes: await readBody(req) });
			res.writeHead(201, { "content-type": "application/json" });
			res.end(JSON.stringify({ url: `http://127.0.0.1:${this.port}/files/x` }));
			return;
		}
		json(res, 404, { message: `e2e fake apron has no route for ${req.method} ${req.url}` });
	}
}

export const TELEGRAM_BOT_ID = 700000001; // Telegram ids are small integers: ones past 2^53 could not be sent as numbers
export const TELEGRAM_OWNER_ID = "700000002";
export const TELEGRAM_STRANGER_ID = "700000003";
/** A group the bot is listed in: every message there is answered. */
export const TELEGRAM_CHAT = "-1009000000001";
export const SLACK_BOT_ID = "U900000000000000001";
/** A channel the bot is listed in: every message there is answered. */
export const SLACK_CHANNEL = "C9000000000000001";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A message, as Telegram delivers one to a bot. */
export interface TelegramUpdate {
	update_id: number;
	message: Record<string, unknown>;
}

/**
 * Fake Telegram: the Bot API on one port, as far as the transport goes. The token is in the address;
 * `getMe` answers; `getUpdates` is long polling over a store that behaves as Telegram's does — an
 * update is confirmed by the next call with a higher offset, `offset=-1` returns only the newest and
 * forgets the rest, and nothing is held longer than a poll waits; `sendMessage`, `sendChatAction` and
 * `sendVoice` (multipart) record what the bot sends and insist on what the real API insists on. The
 * test pushes updates in with `sendUpdate`. With `denyToken`, every call is answered 401, as Telegram
 * answers a token it does not know.
 */
export class FakeTelegram {
	readonly server: Server;
	readonly port!: number;
	readonly sent: Array<{ chat_id: string; text: string; reply_to?: number }> = [];
	readonly actions: Array<{ chat_id: string; action: string }> = [];
	readonly voices: Array<{ chat_id: string; reply_to?: number; duration?: string; contentType: string; filename: string; bytes: Buffer }> = [];
	signIns = 0;
	/** What Telegram holds for the bot, oldest first: unconfirmed updates. */
	pending: TelegramUpdate[] = [];
	private next = 1;
	private nextMessage = 500;
	private readonly denyToken: boolean;
	/** Long polls in flight, so a close ends them at once. */
	private readonly polls = new Set<() => void>();

	constructor(options: { denyToken?: boolean } = {}) {
		this.denyToken = options.denyToken ?? false;
		this.server = createServer((req, res) => void this.handle(req, res));
	}

	start(): Promise<void> {
		return new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => {
			(this as { port: number }).port = (this.server.address() as { port: number }).port;
			resolve();
		}));
	}

	close(): Promise<void> {
		for (const end of this.polls) end();
		return new Promise((resolve) => this.server.close(() => resolve()));
	}

	/** A message from `from` (a numeric user id) in `chat`, held for the bot. Returns its update id. */
	sendUpdate(
		from: string | number,
		text: string,
		chat: { id: string | number; type: string } = { id: TELEGRAM_OWNER_ID, type: "private" },
		extra: Record<string, unknown> = {},
	): number {
		const update_id = this.next++;
		this.pending.push({
			update_id,
			message: {
				message_id: 100 + update_id,
				from: { id: Number(from), is_bot: false, username: `user${from}`, first_name: "Owner" },
				chat: { id: Number(chat.id), type: chat.type },
				text,
				date: 1_700_000_000,
				...extra,
			},
		});
		return update_id;
	}

	/** For a person driving the bot by hand against `bun run fakes`: speak into the fake. */
	private said(res: ServerResponse, url: URL): void {
		const q = url.searchParams;
		const chat = q.get("chat") ? { id: q.get("chat")!, type: q.get("type") ?? "supergroup" } : undefined;
		json(res, 200, { ok: true, update_id: this.sendUpdate(q.get("from") ?? TELEGRAM_OWNER_ID, q.get("text") ?? "", chat ?? undefined) });
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://e2e.local");
		if (url.pathname === "/say") return this.said(res, url); // by hand: /say?text=hi[&from=<id>][&chat=<id>&type=supergroup]
		const match = /\/bot([^/]+)\/(\w+)$/.exec(url.pathname);
		if (!match) return json(res, 404, { ok: false, error_code: 404, description: "Not Found" });
		const method = match[2]!;
		if (this.denyToken) return json(res, 401, { ok: false, error_code: 401, description: "Unauthorized" });
		// A JSON body carries an object field as an object; multipart carries it as a JSON string.
		let params: Record<string, unknown> = {};
		const quotedOf = (): number | undefined => {
			const q = params.reply_parameters;
			return (typeof q === "string" ? (JSON.parse(q) as { message_id: number }) : (q as { message_id: number } | undefined))?.message_id;
		};
		let file: { contentType: string; filename: string; bytes: Buffer } | undefined;
		if (req.method === "POST") {
			if (String(req.headers["content-type"] ?? "").startsWith("multipart/form-data")) {
				for (const [key, value] of (await readForm(req)).entries()) {
					if (value instanceof File) file = { contentType: value.type, filename: value.name, bytes: Buffer.from(await value.arrayBuffer()) };
					else params[key] = value;
				}
			} else params = JSON.parse((await readBody(req)).toString("utf8") || "{}") as typeof params;
		} else params = Object.fromEntries(url.searchParams);
		switch (method) {
			case "getMe":
				this.signIns++;
				return json(res, 200, { ok: true, result: { id: TELEGRAM_BOT_ID, is_bot: true, username: "juno-e2e", first_name: "Juno", can_read_all_group_messages: true } });
			case "getUpdates": {
				const offset = Number(params.offset ?? 0);
				if (offset === -1) {
					const newest = this.pending.at(-1);
					this.pending = newest ? [newest] : [];
					return json(res, 200, { ok: true, result: newest ? [newest] : [] });
				}
				if (offset > 0) this.pending = this.pending.filter((update) => update.update_id >= offset);
				// Held updates answer at once; an empty store waits, about as long as asked (two seconds at most).
				const deadline = Date.now() + Math.min(2, Math.max(0, Number(params.timeout ?? 0))) * 1000;
				let end = () => {};
				const ended = new Promise<void>((resolve) => (end = resolve));
				this.polls.add(end);
				try {
					while (!this.pending.length && Date.now() < deadline) await Promise.race([sleep(10), ended]);
				} finally {
					this.polls.delete(end);
				}
				return json(res, 200, { ok: true, result: this.pending });
			}
			case "sendMessage": {
				const text = String(params.text ?? "");
				if (params.chat_id === undefined || !text.trim()) return json(res, 400, { ok: false, error_code: 400, description: "Bad Request: message text is empty" });
				if (text.length > 4096) return json(res, 400, { ok: false, error_code: 400, description: "Bad Request: message is too long" });
				const quoted = quotedOf();
				this.sent.push({ chat_id: String(params.chat_id), text, ...(quoted !== undefined ? { reply_to: quoted } : {}) });
				return json(res, 200, { ok: true, result: { message_id: ++this.nextMessage } });
			}
			case "sendChatAction":
				if (!params.action) return json(res, 400, { ok: false, error_code: 400, description: "Bad Request: action parameter is required" });
				this.actions.push({ chat_id: String(params.chat_id), action: String(params.action) });
				return json(res, 200, { ok: true, result: true });
			case "sendVoice": {
				if (!file || file.contentType !== "audio/ogg" || !file.bytes.subarray(0, 4).equals(Buffer.from("OggS"))) {
					return json(res, 400, { ok: false, error_code: 400, description: "Bad Request: voice must be an OGG file encoded with OPUS" });
				}
				const quoted = quotedOf();
				this.voices.push({
					chat_id: String(params.chat_id),
					...(quoted !== undefined ? { reply_to: quoted } : {}),
					...(params.duration ? { duration: String(params.duration) } : {}),
					contentType: file.contentType,
					filename: file.filename,
					bytes: file.bytes,
				});
				return json(res, 200, { ok: true, result: { message_id: ++this.nextMessage } });
			}
			default:
				return json(res, 404, { ok: false, error_code: 404, description: `Bad Request: method ${method} not found` });
		}
	}
}

/**
 * Fake Slack on one port: the Web API under `/api/` (a bot token for everything but
 * `apps.connections.open`, which takes the app-level token; the socket address it returns is this
 * server's own `/ws`), the file host at `/upload/<id>` (the bytes, with no token), and Socket Mode
 * itself — every connection is greeted with `hello`, and the test pushes Events API frames in with
 * `sendEvent`, each in an envelope the bot must acknowledge. With `denyTokens`, both tokens are
 * refused with `invalid_auth`.
 */
export class FakeSlack {
	readonly server: Server;
	readonly port!: number;
	readonly posted: Array<{ channel: string; thread_ts?: string; text?: string; blocks?: unknown; files?: Array<{ id: string }> }> = [];
	/** Each `files.completeUploadExternal`, as far as sharing goes: where the file was shared, if anywhere. */
	readonly completions: Array<{ channel_id?: string; thread_ts?: string; files: string[] }> = [];
	readonly uploads: Array<{ contentType: string; bytes: Buffer }> = [];
	/** The envelopes the bot acknowledged, in order. */
	readonly acked: string[] = [];
	signIns = 0;
	opens = 0;
	private readonly wss = new WebSocketServer({ noServer: true });
	private socket: WebSocket | null = null;
	private envelopes = 0;
	private stamps = 0;
	private files = 0;
	private readonly denyTokens: boolean;

	constructor(options: { denyTokens?: boolean } = {}) {
		this.denyTokens = options.denyTokens ?? false;
		this.server = createServer((req, res) => void this.handle(req, res));
		this.server.on("upgrade", (req, socket, head) => this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit("connection", ws, req)));
		this.wss.on("connection", (ws) => {
			this.socket = ws;
			this.opens++;
			ws.send(JSON.stringify({ type: "hello", connection_info: { app_id: "A-e2e", team_id: "T-e2e", user_id: SLACK_BOT_ID } }));
			ws.on("message", (data) => {
				const frame = JSON.parse(String(data)) as { envelope_id?: string; type?: string };
				if (frame.envelope_id) this.acked.push(frame.envelope_id);
			});
			ws.on("close", () => {
				if (this.socket === ws) this.socket = null;
			});
		});
	}

	start(): Promise<void> {
		return new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => {
			(this as { port: number }).port = (this.server.address() as { port: number }).port;
			resolve();
		}));
	}

	close(): Promise<void> {
		this.socket?.terminate();
		this.socket = null;
		return new Promise((resolve) => this.server.close(() => resolve()));
	}

	/** An Events API frame to the bot, as Slack sends one. Returns its envelope id. */
	sendEvent(event: Record<string, unknown>): string {
		const envelope_id = `ev-${++this.envelopes}`;
		this.socket?.send(JSON.stringify({ type: "events_api", envelope_id, payload: { type: "event_callback", event } }));
		return envelope_id;
	}

	/** Slack telling the bot its socket is about to close and a fresh one is wanted. */
	disconnect(reason = "refresh"): void {
		this.socket?.send(JSON.stringify({ type: "disconnect", reason }));
	}

	/** For a person driving the bot by hand against `bun run fakes`: speak into the fake. */
	private said(res: ServerResponse, url: URL): void {
		const q = url.searchParams;
		const channel = q.get("channel") ?? SLACK_CHANNEL;
		const envelope_id = this.sendEvent({
			type: "message",
			channel_type: channel.startsWith("D") ? "im" : "channel",
			user: q.get("user") ?? OWNER_ID,
			channel,
			text: q.get("text") ?? "",
			ts: String(Number(q.get("ts") ?? Date.now() / 1000)),
			...(q.get("thread_ts") ? { thread_ts: q.get("thread_ts")! } : {}),
		});
		json(res, 200, { ok: true, envelope_id });
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://e2e.local");
		if (url.pathname === "/say") return this.said(res, url); // by hand: /say?text=hi[&channel=D…|C…][&user=<id>][&thread_ts=<ts>]
		if (req.method === "POST" && url.pathname.startsWith("/upload/")) {
			// The file host: the address is signed for the one file and needs no token.
			this.uploads.push({ contentType: String(req.headers["content-type"]), bytes: await readBody(req) });
			res.writeHead(200);
			res.end("OK");
			return;
		}
		const method = url.pathname.replace(/^.*\/api\//, "");
		const token = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
		const tokenOk = method === "apps.connections.open" ? token.startsWith("xapp-") : token.startsWith("xoxb-");
		if (this.denyTokens || !tokenOk) return json(res, 200, { ok: false, error: "invalid_auth" });
		let body: { [key: string]: unknown } = {};
		if (req.method === "POST") {
			const raw = (await readBody(req)).toString("utf8");
			body = String(req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")
				? Object.fromEntries(new URLSearchParams(raw)) as Record<string, string>
				: (JSON.parse(raw || "{}") as Record<string, unknown>);
		}
		switch (method) {
			case "auth.test":
				this.signIns++;
				return json(res, 200, { ok: true, url: "https://e2e.slack.com/", team: "E2E", team_id: "T-e2e", user: "juno-e2e", user_id: SLACK_BOT_ID });
			case "apps.connections.open":
				return json(res, 200, { ok: true, url: `ws://127.0.0.1:${this.port}/ws`, team_id: "T-e2e" });
			case "chat.postMessage":
				if (!body.channel) return json(res, 200, { ok: false, error: "channel_not_found" });
				this.posted.push({ ...body } as (typeof this.posted)[number]);
				return json(res, 200, { ok: true, channel: body.channel, ts: `1700000000.${String(++this.stamps).padStart(6, "0")}` });
			case "files.getUploadURLExternal": {
				if (!body.filename || !/^\d+$/.test(String(body.length ?? ""))) return json(res, 200, { ok: false, error: "invalid_arguments" });
				const id = `F${String(++this.files).padStart(6, "0")}`;
				return json(res, 200, { ok: true, upload_url: `http://127.0.0.1:${this.port}/upload/${id}`, file_id: id });
			}
			case "files.completeUploadExternal": {
				const list = JSON.parse(String(body.files ?? "[]")) as Array<{ id: string }>;
				if (!list.length) return json(res, 200, { ok: false, error: "invalid_arguments" });
				this.completions.push({
					...(body.channel_id ? { channel_id: String(body.channel_id) } : {}),
					...(body.thread_ts ? { thread_ts: String(body.thread_ts) } : {}),
					files: list.map((file) => file.id),
				});
				return json(res, 200, { ok: true, files: list.map((file) => ({ id: file.id })) });
			}
			default:
				return json(res, 404, { ok: false, error: "unknown_method" });
		}
	}
}

/** Fake PocketTTS: POST /tts answered with a short WAV; the spoken text is recorded. */
export class FakeTts {
	readonly server: Server;
	readonly port!: number;
	readonly spoken: string[] = [];

	constructor() {
		this.server = createServer((req, res) => {
			void (async () => {
				if (req.method !== "POST" || !req.url?.startsWith("/tts")) {
					return json(res, 404, { message: "e2e fake tts has no other route" });
				}
				const form = await readForm(req);
				this.spoken.push((form.get("text") as string | null) ?? "");
				res.writeHead(200, { "content-type": "audio/wav" });
				res.end(wavBytes(0.4));
			})().catch((err) => json(res, 500, { message: String(err) }));
		});
	}

	start(): Promise<void> {
		return new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => {
			(this as { port: number }).port = (this.server.address() as { port: number }).port;
			resolve();
		}));
	}

	close(): Promise<void> {
		return new Promise((resolve) => this.server.close(() => resolve()));
	}
}

/**
 * Fake Venice: OpenAI-compatible `/api/v1/chat/completions` behind either an API-key front
 * door (Bearer) or the wallet one (a fresh `SIGN-IN-WITH-X` header per request), debiting a
 * prepaid ledger per served call, plus the `/api/v1/x402` balance and top-up routes. The
 * top-up 402 speaks the body shape venice-x402-client 0.2.0 parses (`{x402Version, accepts}`);
 * the paid retry carries `X-402-Payment`, which credits the ledger.
 */
export class FakeVenice {
	readonly server: Server;
	readonly port!: number;
	/** USD in the prepaid ledger — starts broke on purpose, so the wallet scenario lives off the top-up dance. */
	balanceUsd = 0;
	/** The reply text for a served chat turn. */
	chatReply = () => "VENICE-REPLY";
	/** Every chat request: which front door it used, and the parsed body. */
	readonly chatRequests: Array<{ authorization: string | undefined; siwx: string | undefined; body: Record<string, unknown> }> = [];
	/** The SIWX headers of every wallet-authenticated attempt, in arrival order (freshness = unequal). */
	readonly siwxHeaders: string[] = [];
	/** The `X-402-Payment` headers of top-ups the fake accepted. */
	readonly paymentHeaders: string[] = [];
	/** Balance-route addresses requested. */
	readonly balanceFetches: string[] = [];
	private topUpChallenges = 0;
	get topUpAttempts(): number {
		return this.topUpChallenges + this.paymentHeaders.length;
	}

	constructor() {
		this.server = createServer((req, res) => void this.handle(req, res));
	}

	start(): Promise<void> {
		return new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => {
			(this as { port: number }).port = (this.server.address() as { port: number }).port;
			resolve();
		}));
	}

	close(): Promise<void> {
		return new Promise((resolve) => this.server.close(() => resolve()));
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const path = new URL(req.url ?? "/", "http://localhost").pathname;
		const authorization = req.headers.authorization;
		const siwx = (req.headers["sign-in-with-x"] ?? req.headers["x-sign-in-with-x"]) as string | undefined;
		if (req.method === "POST" && path === "/api/v1/chat/completions") {
			const body = JSON.parse((await readBody(req)).toString("utf8") || "{}") as Record<string, unknown>;
			this.chatRequests.push({ authorization, siwx, body });
			if (authorization) return this.serve(res);
			if (siwx) {
				this.siwxHeaders.push(siwx);
				if (this.balanceUsd < 0.02) {
					return json(res, 402, { error: { message: "Authentication required" }, extensions: { nonce: `e2e-${Date.now()}` } });
				}
				this.balanceUsd -= 0.01;
				res.writeHead(200, { "content-type": "text/event-stream", "x-balance-remaining": this.balanceUsd.toFixed(2) });
				res.end(this.sseBody());
				return;
			}
			return json(res, 401, { error: { message: "Authentication failed" } });
		}
		if (req.method === "GET" && path.startsWith("/api/v1/x402/balance/")) {
			this.balanceFetches.push(path);
			return json(res, 200, {
				data: { balanceUsd: this.balanceUsd, diemBalanceUsd: 0, canConsume: this.balanceUsd >= 0.02, minimumTopUpUsd: 5, suggestedTopUpUsd: 5 },
			});
		}
		if (req.method === "POST" && path === "/api/v1/x402/top-up") {
			const payment = req.headers["x-402-payment"] as string | undefined;
			if (!payment) {
				this.topUpChallenges++;
				return json(res, 402, {
					x402Version: 1,
					error: "insufficient balance",
					accepts: [{
						scheme: "exact",
						network: "base",
						payTo: "0xE2e0000000000000000000000000000000000001",
						amount: "5000000", // $5.00 in USDC base units — the challenge's minimum
						maxAmountRequired: "5000000",
						asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
						resource: `http://127.0.0.1:${this.port}/api/v1/x402/top-up`,
						description: "Venice credit top-up",
						mimeType: "application/json",
						maxTimeoutSeconds: 60,
						extra: { name: "USD Coin", version: "2" },
					}],
				});
			}
			this.paymentHeaders.push(payment);
			this.balanceUsd += 5;
			return json(res, 200, { data: { newBalance: this.balanceUsd } });
		}
		json(res, 404, { message: `e2e fake venice has no route for ${req.method} ${path}` });
	}

	private serve(res: ServerResponse): void {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(this.sseBody());
	}

	/** OpenAI-style SSE: a reasoning delta, the text delta, the stop — like Venice's DeepSeek-style models. */
	private sseBody(): string {
		const chunk = (delta: Record<string, unknown>, finish: string | null) =>
			`data: ${JSON.stringify({ id: "chatcmpl-e2e", object: "chat.completion.chunk", created: 1, model: "deepseek-v4-flash", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
		return [
			chunk({ reasoning_content: "canned venice reasoning" }, null),
			chunk({ content: this.chatReply() }, null),
			chunk({}, "stop"),
			"data: [DONE]\n\n",
		].join("");
	}
}

const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

interface Accept {
	scheme: string;
	network: string;
	asset: string;
	payTo: string;
	amount: string;
	maxAmountRequired: string;
	resource: string;
	description?: string;
	mimeType: string;
	maxTimeoutSeconds: number;
	extra: { assetTransferMethod: string; name: string; version: string };
}

/**
 * Fake imgnAI Katana: the same front doors in Katana's dialect — `/v1/chat/completions` behind an
 * API-key Bearer or an imgnAI-format `X-Sign-In-With-X` proof (another format gets the real 401),
 * non-streaming on the wallet (a stream gets the real 400), the flat balance body, and a top-up
 * that takes `{"amount_usdc"}` and an x402 v2 `PAYMENT-SIGNATURE`, checked the way Katana says it
 * checks one: the envelope's `accepted` is the challenge's Base entry verbatim, and the signature
 * recovers the payer over the EIP-3009 authorization. The statuses and bodies are what
 * kat.imgnai.com answered anonymous calls on 2026-12-18.
 *
 * Every way the real wire can fail, or simply behave differently, is a switch below that puts the
 * fake in that state; the defaults are the happy path.
 */
export class FakeImgn {
	readonly server: Server;
	readonly port!: number;
	/** USD on the wallet's on-site balance — starts broke on purpose, so the wallet scenario lives off the top-up dance. */
	balanceUsd = 0;
	/** What a chat call reserves before it runs: Katana's floor, 10 credits. */
	reserveUsd = 0.052;
	/** The reply text for a served chat turn. */
	chatReply = () => "IMGNAI-REPLY";

	// — what the fake does, off by default —

	/** The only Bearer the key front door serves; another one gets the real 401. Unset: any Bearer is served. */
	apiKey: string | null = null;
	/** Every wallet proof is refused, as one of another format is on the real wire. */
	refuseProofs = false;
	/** A served wallet call answers 402 whatever the balance: a door that stays shut. */
	refuseChat = false;
	/** A served call answers 200 with a body that is not a completion. */
	replyWithoutChoices = false;
	/** A top-up challenge quotes this amount, whatever the request asked for. */
	quoteUsd: number | null = null;
	/**
	 * The paid retry of a top-up is refused — with `refusePayments`, in the words the live API
	 * answered a correctly shaped, signed top-up from an unfunded wallet on 2026-12-18
	 * (runbooks/IMGN_X402.md, Stage 0b).
	 */
	refusePayments = false;
	/** An accepted top-up shows on the balance only after this many more balance reads: a credit that lands late. */
	settleAfterPolls = 0;
	/** The next served wallet call answers with this one tool call instead of text. */
	toolCall: { name: string; arguments: string } | null = null;

	// — what the fake saw —

	/** Every chat request: which front door it used, and the parsed body. */
	readonly chatRequests: Array<{ authorization: string | undefined; siwx: string | undefined; body: Record<string, unknown> }> = [];
	/** The wallet proofs of wallet-authenticated attempts, in arrival order (freshness = unequal). */
	readonly siwxHeaders: string[] = [];
	/** Every top-up request's body, discovery and paid retry alike. */
	readonly topUpBodies: string[] = [];
	/** The payment headers of top-ups the fake accepted, and the header name each arrived under. */
	readonly payments: string[] = [];
	readonly paymentHeaderNames: string[] = [];
	/** The payment headers of top-ups the fake refused. */
	readonly refusedPayments: string[] = [];
	/** Balance-route addresses requested. */
	readonly balanceFetches: string[] = [];

	/** An accepted top-up not yet on the balance, for `settleAfterPolls`. */
	private unsettledUsd = 0;
	private pollsSinceTopUp = 0;

	constructor() {
		this.server = createServer((req, res) =>
			void this.handle(req, res).catch((error: unknown) => json(res, 500, { detail: `the fake imgnAI broke: ${String(error)}` })),
		);
	}

	start(): Promise<void> {
		return new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => {
			(this as { port: number }).port = (this.server.address() as { port: number }).port;
			resolve();
		}));
	}

	close(): Promise<void> {
		return new Promise((resolve) => this.server.close(() => resolve()));
	}

	/** The Base entry a challenge for `usd` carries; `describe` adds the one field the 402 body has over the header. */
	quote(usd: number, describe = false): Accept {
		const amount = String(Math.round(usd * 1e6));
		return {
			scheme: "exact",
			network: "eip155:8453",
			asset: USDC_BASE,
			payTo: "0xE2e0000000000000000000000000000000000002",
			amount,
			maxAmountRequired: amount,
			resource: "imgnai-api-request",
			...(describe ? { description: "via Base USDC" } : {}),
			mimeType: "application/json",
			maxTimeoutSeconds: 3600,
			extra: { assetTransferMethod: "eip3009", name: "USD Coin", version: "2" },
		};
	}

	/** A 402: the requirements in the body, and in `PAYMENT-REQUIRED` without the descriptions. */
	private challenge(res: ServerResponse, usd: number, url: string): void {
		const resource = { url, description: "Pay Katana", mimeType: "application/json" };
		const requirements = { x402Version: 2, resource, accepts: [this.quote(usd)], maxTimeoutSeconds: 3600, resourceUrl: url };
		res.writeHead(402, {
			"content-type": "application/json",
			"PAYMENT-REQUIRED": Buffer.from(JSON.stringify(requirements)).toString("base64"),
		});
		res.end(JSON.stringify({ ...requirements, error: "Payment required before Katana will start processing this request.", accepts: [this.quote(usd, true)] }));
	}

	/** Katana's check of a wallet proof: the message names the network and the wallet, and the signature recovers that wallet. */
	private walletOf(proof: string | undefined): string | undefined {
		try {
			const { address, message, signature } = JSON.parse(Buffer.from(proof ?? "", "base64").toString("utf8")) as {
				address?: string;
				message?: string;
				signature?: string;
			};
			if (!address || !signature || !message?.includes("Network: eip155:8453") || !message.includes(`Wallet: ${address}`)) return undefined;
			return getAddress(verifyMessage(message, signature)) === getAddress(address) ? getAddress(address) : undefined;
		} catch {
			return undefined;
		}
	}

	/** Katana's rule for a paid retry: x402 v2, the challenge's entry copied verbatim, the quoted amount and payee, and a signature that recovers the payer. */
	private pays(payment: string, accept: Accept): string | undefined {
		try {
			const envelope = JSON.parse(Buffer.from(payment, "base64").toString("utf8"));
			const authorization = envelope.payload.authorization;
			if (envelope.x402Version !== 2 || !isDeepStrictEqual(envelope.accepted, accept)) return undefined;
			if (authorization.to !== accept.payTo || authorization.value !== accept.amount || Number(authorization.validBefore) * 1000 < Date.now()) {
				return undefined;
			}
			// EIP-3009, spelled out here rather than imported, so the fake judges the client's signature on its own.
			const recovered = verifyTypedData(
				{ name: accept.extra.name, version: accept.extra.version, chainId: 8453, verifyingContract: accept.asset },
				{
					TransferWithAuthorization: [
						{ name: "from", type: "address" },
						{ name: "to", type: "address" },
						{ name: "value", type: "uint256" },
						{ name: "validAfter", type: "uint256" },
						{ name: "validBefore", type: "uint256" },
						{ name: "nonce", type: "bytes32" },
					],
				},
				authorization,
				envelope.payload.signature,
			);
			return recovered === getAddress(authorization.from) ? recovered : undefined;
		} catch {
			return undefined;
		}
	}

	/** A non-streaming completion as the wallet front door answers one; the balance the call left is in `usage.imgnai`. */
	private completion(message: Record<string, unknown>) {
		return {
			id: "chatcmpl-e2e",
			object: "chat.completion",
			created: 1,
			model: "glm-4-7-flash",
			choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
			usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8, imgnai: { wallet_balance_after_decimal: this.balanceUsd.toFixed(6) } },
		};
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const path = new URL(req.url ?? "/", "http://localhost").pathname;
		const raw = (await readBody(req)).toString("utf8");
		const url = `http://127.0.0.1:${this.port}${path}`;
		const proof = req.headers["x-sign-in-with-x"] as string | undefined;
		if (req.method === "POST" && path === "/v1/chat/completions") {
			const body = JSON.parse(raw || "{}") as Record<string, unknown>;
			this.chatRequests.push({ authorization: req.headers.authorization, siwx: proof, body });
			// Key mode streams. The wallet must not — and must prove itself first.
			if (req.headers.authorization) {
				if (this.apiKey !== null && req.headers.authorization !== `Bearer ${this.apiKey}`) return json(res, 401, { detail: "Invalid API credentials" });
				return this.serve(res, this.sse());
			}
			if (this.refuseProofs || !this.walletOf(proof)) return json(res, 401, { detail: "X-Sign-In-With-X message must include the network." });
			this.siwxHeaders.push(proof!);
			if (body.stream === true) {
				return json(res, 400, {
					error: {
						message: "Streaming text responses are not supported for x402 prepaid calls yet. Send stream=false or omit stream.",
						type: "invalid_request_error",
						code: "x402_streaming_not_supported",
					},
				});
			}
			if (this.refuseChat || this.balanceUsd < this.reserveUsd) return this.challenge(res, this.reserveUsd, url);
			this.balanceUsd -= 0.01;
			if (this.replyWithoutChoices) return this.serve(res, JSON.stringify({ object: "chat.completion", note: "nothing came back" }));
			const toolCall = this.toolCall;
			this.toolCall = null;
			return this.serve(
				res,
				JSON.stringify(
					toolCall
						? this.completion({ content: null, tool_calls: [{ id: "call_e2e_1", type: "function", function: toolCall }] })
						: this.completion({ content: this.chatReply(), reasoning_content: "canned imgnAI reasoning" }),
				),
			);
		}
		if (req.method === "GET" && path.startsWith("/v1/x402/balance/")) {
			if (this.refuseProofs || !this.walletOf(proof)) return json(res, 401, { detail: "X-Sign-In-With-X message must include the network." });
			this.balanceFetches.push(path);
			// A late credit lands once `settleAfterPolls` reads have gone past.
			if (this.unsettledUsd > 0 && ++this.pollsSinceTopUp > this.settleAfterPolls) {
				this.balanceUsd += this.unsettledUsd;
				this.unsettledUsd = 0;
			}
			const decimal = this.balanceUsd.toFixed(6);
			return json(res, 200, {
				wallet_address: path.slice("/v1/x402/balance/".length),
				network: "eip155:8453",
				asset: USDC_BASE,
				balance_amount: String(Math.round(this.balanceUsd * 1e6)),
				balance_usdc: decimal,
				balance_decimal: decimal,
				currency: "USDC",
				decimals: 6,
			});
		}
		if (req.method === "POST" && path === "/v1/x402/top-up") {
			this.topUpBodies.push(raw);
			// No body asks for $1, as the live discovery call does; `quoteUsd` overrides what is quoted.
			const usd = this.quoteUsd ?? Number((JSON.parse(raw || '{"amount_usdc":"1.00"}') as { amount_usdc: string }).amount_usdc);
			const name = req.headers["payment-signature"] ? "payment-signature" : "x-402-payment";
			const payment = req.headers[name] as string | undefined;
			if (!payment) return this.challenge(res, usd, url);
			// A refusal here leaves the balance untouched; a payment that does not check out is refused too.
			const payer = this.refusePayments ? undefined : this.pays(payment, this.quote(usd));
			if (!payer) {
				this.refusedPayments.push(payment);
				return json(
					res,
					402,
					this.refusePayments
						? {
								x402Version: 2,
								error:
									"Coinbase x402 facilitator POST /settle failed with HTTP 400: failed to unpack result: abi: attempting to unmarshal an empty string while arguments are expected",
								accepts: [],
							}
						: { detail: "The x402 payment did not match the requirements." },
				);
			}
			this.payments.push(payment);
			this.paymentHeaderNames.push(name);
			if (this.settleAfterPolls > 0) {
				this.unsettledUsd += usd;
				this.pollsSinceTopUp = 0;
			} else {
				this.balanceUsd += usd;
			}
			const decimal = usd.toFixed(6);
			return json(res, 200, {
				wallet_address: payer,
				network: "eip155:8453",
				asset: USDC_BASE,
				currency: "USDC",
				decimals: 6,
				credited_decimal: decimal,
				paid_decimal: decimal,
				balance_decimal: this.balanceUsd.toFixed(6),
			});
		}
		json(res, 404, { detail: `e2e fake imgnAI has no route for ${req.method} ${path}` });
	}

	/** OpenAI-style SSE for the key front door: a reasoning delta, the text delta, the stop. */
	private sse(): string {
		const chunk = (delta: unknown, finish_reason: string | null) =>
			`data: ${JSON.stringify({ id: "chatcmpl-e2e", object: "chat.completion.chunk", created: 1, model: "glm-4-7-flash", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
		return [chunk({ reasoning_content: "canned imgnAI reasoning" }, null), chunk({ content: this.chatReply() }, null), chunk({}, "stop"), "data: [DONE]\n\n"].join("");
	}

	private serve(res: ServerResponse, body: string): void {
		res.writeHead(200, { "content-type": body.startsWith("data: ") ? "text/event-stream" : "application/json" });
		res.end(body);
	}
}

export interface BotOptions {
	profile: string;
	/** Fake Z.ai port; unset only when the scenario keeps the compactor away from the network. */
	modelPort?: number;
	/** Fake Discord port; unset runs without Discord. */
	discordPort?: number;
	/** Fake Apron port; unset runs without Apron. */
	apronPort?: number;
	/** Fake Telegram port; unset runs without Telegram. */
	telegramPort?: number;
	/** Fake Slack port; unset runs without Slack. */
	slackPort?: number;
	/** Fake PocketTTS URL; unset or "" runs voice-off. */
	ttsUrl?: string;
	/** Extra env for the child, merged last — MODEL, COMPACTOR_MODEL, VENICE_*, … */
	extraEnv?: Record<string, string | undefined>;
}

export interface Bot {
	readonly output: string;
	waitUp(timeoutMs?: number): Promise<void>;
	stop(timeoutMs?: number): Promise<number>;
	exited: Promise<number>;
}

/** Spawn the real `src/index.ts` as the bot, over the fakes. */
export function spawnBot(options: BotOptions): Bot {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		CHANNEL: "discord",
		OPTCHAT_PROFILE: options.profile,
		MODEL: "zai/glm-5.4",
		COMPACTOR_MODEL: "", // unset: the compactor is the model, as every scenario expects — whatever the owner's .env says
		COMPACTOR_PRIVATE: "",
		PRIVATE_SENTINEL: "/nonexistent/pi-chatterbox-e2e/.private", // the repo's own sentinel — the owner's private pair — must not send a fake-model run to a real provider
		ZAI_ANTHROPIC_BASE_URL: options.modelPort ? `http://127.0.0.1:${options.modelPort}` : "",
		ZAI_API_KEY: "e2e-dummy-key",
		DISCORD_BOT_TOKEN: "e2e-fake-token",
		DISCORD_ALLOWED_USER_IDS: OWNER_ID,
		DISCORD_ALLOWED_CHANNEL_IDS: "", // DM mode: no privileged intent needed
		DISCORD_API_BASE: options.discordPort ? `http://127.0.0.1:${options.discordPort}` : "",
		APRON_URL: options.apronPort ? `ws://127.0.0.1:${options.apronPort}/ws` : "",
		APRON_TOKEN: options.apronPort ? "e2e-apron-token" : "",
		APRON_ALLOWED_USER_IDS: options.apronPort ? OWNER_ID : "",
		APRON_ROOM_IDS: options.apronPort ? "general" : "",
		TELEGRAM_API_BASE: options.telegramPort ? `http://127.0.0.1:${options.telegramPort}` : "",
		TELEGRAM_BOT_TOKEN: options.telegramPort ? "e2e-telegram-token" : "",
		TELEGRAM_ALLOWED_USER_IDS: options.telegramPort ? TELEGRAM_OWNER_ID : "",
		TELEGRAM_CHAT_IDS: options.telegramPort ? TELEGRAM_CHAT : "", // listed-chat mode
		SLACK_API_BASE: options.slackPort ? `http://127.0.0.1:${options.slackPort}/api` : "",
		SLACK_BOT_TOKEN: options.slackPort ? "xoxb-e2e" : "",
		SLACK_APP_TOKEN: options.slackPort ? "xapp-e2e" : "",
		SLACK_ALLOWED_USER_IDS: options.slackPort ? OWNER_ID : "",
		SLACK_CHANNEL_IDS: options.slackPort ? SLACK_CHANNEL : "", // listed-channel mode
		POCKET_TTS_URL: options.ttsUrl ?? "",
		TTS_VOICE: "",
		TTS_VOICE_DIR: "",
		SYSTEM_PROMPT: "",
		...options.extraEnv,
	};
	const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
		cwd: REPO_ROOT,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	child.stdout!.on("data", (chunk: Buffer) => (output += chunk));
	child.stderr!.on("data", (chunk: Buffer) => (output += chunk));
	const exited = new Promise<number>((resolve) => child.once("exit", (code) => resolve(code ?? 1)));
	const outputNow = () => output;
	return {
		get output() {
			return output;
		},
		async waitUp(timeoutMs = 45_000) {
			let early = false;
			void exited.then(() => (early = true));
			await until(() => {
				if (early) throw new Error(`bot exited before coming up (code ${child.exitCode ?? "signal"}):\n${output}`);
				return output.includes("agent up");
			}, `the bot to come online`, timeoutMs, outputNow);
		},
		async stop(timeoutMs = 45_000): Promise<number> {
			child.kill("SIGTERM");
			// The timer is cleared once the race settles: left behind, it kept the test process alive for its whole length.
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => resolve("timeout"), timeoutMs);
			});
			const result = await Promise.race([exited.then((code) => ({ code })), timeout]).finally(() => clearTimeout(timer));
			if (result === "timeout") {
				child.kill("SIGKILL");
				throw new Error(`bot did not exit within ${timeoutMs} ms of SIGTERM:\n${output}`);
			}
			return result.code;
		},
		exited,
	};
}

/** Remove one e2e profile's directory. Only ever `data/profiles/e2e-…` — never `data` itself. */
export function rmProfile(profile: string): void {
	rmSync(join(REPO_ROOT, "data", "profiles", profile), { recursive: true, force: true });
}
