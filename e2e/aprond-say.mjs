// Post one message to a private Apron server as its test user — the half of e2e/aprond.private.toml
// a terminal cannot do by hand:
//
//   cd /tmp/aprond-private                                   # where the server runs; its tokens/ is here
//   node /path/to/pi-chatterbox/e2e/aprond-say.mjs "hello"
//   node e2e/aprond-say.mjs --url ws://127.0.0.1:18080/ws --token-file tokens/tester --room general "hello"
//
// Prints the message's id. Exits 1 when the server cannot be reached or refuses the token.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const option = (name, fallback) => {
	const at = args.indexOf(name);
	return at === -1 ? fallback : args.splice(at, 2)[1];
};
const url = option("--url", "ws://127.0.0.1:18080/ws");
const tokenFile = option("--token-file", "tokens/tester");
const room = option("--room", "general");
const text = args.join(" ").trim();
if (!text) {
	console.error("usage: node e2e/aprond-say.mjs [--url WS] [--token-file FILE] [--room ROOM] text…");
	process.exit(2);
}
const token = readFileSync(tokenFile, "utf8").trim();

let done = false;
const socket = new WebSocket(url);
const timer = setTimeout(() => {
	console.error(`no answer from ${url} within 10 s`);
	process.exit(1);
}, 10_000);
const pending = new Map();
const request = (method, params) =>
	new Promise((resolve, reject) => {
		// Random, as the transport's are: the server keeps each account's latest request ids across connections, and refuses a reused one.
		const id = randomUUID();
		pending.set(id, { resolve, reject });
		socket.send(JSON.stringify({ method, id, params }));
	});
const greeted = Promise.withResolvers();
socket.addEventListener("message", (event) => {
	const frame = JSON.parse(event.data);
	if (frame.id !== undefined) {
		const waiter = pending.get(frame.id);
		if (!waiter) return;
		pending.delete(frame.id);
		if (frame.error) waiter.reject(new Error(`${frame.error.message} (${frame.error.code})`));
		else waiter.resolve(frame.result ?? {});
	} else if (frame.method === "server") greeted.resolve(frame.params);
});
socket.addEventListener("error", () => {
	console.error(`cannot reach ${url}`);
	process.exit(1);
});
socket.addEventListener("close", () => {
	if (!done) {
		console.error(`the connection to ${url} closed before the message was posted`);
		process.exit(1);
	}
});
try {
	await greeted.promise;
	await request("auth", { scheme: "token", token, agent: "pi-chatterbox e2e/aprond-say.mjs" });
	await request("room_join", { room_id: room });
	const posted = await request("message", { room_id: room, body: { text, format: "plain" } });
	console.log(posted.message_id);
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
} finally {
	done = true;
	clearTimeout(timer);
	socket.close();
}
