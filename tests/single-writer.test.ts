import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { acquireProfileLock, ProfileLockError } from "../src/single-writer.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A fresh temp "profile" dir torn down with the test, and the lock path inside it. */
function tmpLockPath(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "single-writer-"));
	test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return path.join(dir, "agent.lock");
}

test("a second boot on a held lock refuses, naming the live holder", async () => {
	const lockPath = tmpLockPath();
	const lock = await acquireProfileLock(lockPath);
	await assert.rejects(acquireProfileLock(lockPath), (err: unknown) => {
		assert.ok(err instanceof ProfileLockError, `expected a ProfileLockError, got ${err}`);
		assert.match(err.message, new RegExp(`pid ${process.pid}\\b`));
		assert.match(err.message, /up since \d{4}-\d{2}-\d{2}T/);
		assert.match(err.message, /ID N already belongs to entry/);
		assert.equal(err.lockPath, lockPath);
		return true;
	});
	// The loser leaves the winner untouched: still held, still releasable.
	assert.equal(fs.existsSync(lockPath), true);
	lock.release();
	assert.equal(fs.existsSync(lockPath), false);
});

test("release is tidy-up: it may run twice and the lock is acquirable again afterwards", async () => {
	const lockPath = tmpLockPath();
	const lock = await acquireProfileLock(lockPath);
	lock.release();
	lock.release();
	const again = await acquireProfileLock(lockPath);
	assert.equal(fs.existsSync(lockPath), true, "re-acquired lock holds the path again");
	again.release();
	assert.equal(fs.existsSync(lockPath), false);
});

test("the profile directory need not exist — acquiring creates it", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "single-writer-"));
	test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const lockPath = path.join(dir, "profiles", "smoke-test", "agent.lock");
	const lock = await acquireProfileLock(lockPath);
	assert.equal(fs.existsSync(path.dirname(lockPath)), true);
	lock.release();
});

test("a lock file left behind by a SIGKILLed holder is proven dead and taken over", { timeout: 5_000 }, async () => {
	const lockPath = tmpLockPath();
	// A real holder in a real process, killed hard: exactly the leftover the guard must recover from.
	const child = spawn(
		process.execPath,
		[
			"-e",
			'const net = require("node:net");' +
				'const server = net.createServer((socket) => socket.end(process.pid + " 2026-12-16T00:00:00.000Z child.js\\n"));' +
				"server.listen(process.argv[1], () => { setTimeout(() => process.kill(process.pid, \"SIGKILL\"), 20); });",
			lockPath,
		],
		{ stdio: "ignore" },
	);
	await once(child, "exit");
	await sleep(100); // let the kernel reclaim the hold; the socket file remains on disk
	assert.equal(fs.existsSync(lockPath), true, "the killed holder left its socket file behind");
	const lock = await acquireProfileLock(lockPath); // must take over, not refuse
	assert.equal(fs.existsSync(lockPath), true);
	lock.release();
});

test("a junk file at the lock path is not a live holder: it is removed and rebound", async () => {
	const lockPath = tmpLockPath();
	fs.writeFileSync(lockPath, "not a socket at all\n");
	const lock = await acquireProfileLock(lockPath);
	assert.equal(fs.existsSync(lockPath), true, "our own socket now sits at the path");
	lock.release();
	assert.equal(fs.existsSync(lockPath), false);
});

test("the holder notices when its lock path is taken over, and reports it exactly once", { timeout: 5_000 }, async () => {
	const lockPath = tmpLockPath();
	const lost: string[] = [];
	const lock = await acquireProfileLock(lockPath, { checkMs: 20, onLost: (note) => lost.push(note) });
	assert.deepEqual(lost, [], "quiet while the path answers with our pid");

	// The takeover the guard cannot prevent: our socket file is deleted and another server
	// binds the now-free path (a racing boot's stale takeover can do this to a live holder).
	fs.rmSync(lockPath, { force: true });
	const impostor = net.createServer((socket) => socket.end("424242 2026-12-17T00:00:00.000Z other-process.js\n"));
	await new Promise<void>((resolve) => impostor.listen(lockPath, resolve));

	await sleep(200);
	assert.equal(lost.length, 1, `exactly one loss report: ${lost.join(" | ")}`);
	// Which report depends on whether the watchdog probed in the instant the path was empty
	// (between the delete and the impostor's bind) or after the impostor answered.
	assert.match(lost[0]!, /pid 424242 owns|no longer answers/);
	lock.release(); // must not throw even after the watchdog fired
	impostor.close();
});

test("the watchdog ignores an inconclusive probe — a holder that answers nothing is not loss", { timeout: 5_000 }, async () => {
	const lockPath = tmpLockPath();
	const lost: string[] = [];
	const lock = await acquireProfileLock(lockPath, { checkMs: 20, onLost: (note) => lost.push(note) });
	// A server that accepts connections but never speaks: the probe resolves "unknown holder".
	// Client and server share the process, so an event-loop stall can produce the same answer —
	// a healthy holder must wait, unlike a boot, which refuses on unknown.
	fs.rmSync(lockPath, { force: true }); // free the path, as the takeover race does
	const mute = net.createServer((socket) => socket.end());
	await new Promise<void>((resolve, reject) => {
		mute.once("error", reject);
		mute.listen(lockPath, () => {
			mute.off("error", reject);
			resolve();
		});
	});
	await sleep(200);
	assert.deepEqual(lost, [], "an unreadable identity is inconclusive, not loss");
	mute.close();
	lock.release();
});
