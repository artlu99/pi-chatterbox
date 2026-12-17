import fs from "node:fs";
import net from "node:net";
import path from "node:path";

/**
 * One writer per profile database.
 *
 * Two pi-chatterbox processes on one `agent.sqlite` both receive the same messages and
 * commit the same durable request ids; the loser fails `ID N already belongs to entry` and
 * its harness latches (`SessionFailed`) for every later message. Committed history survives;
 * the losing process just dies message by message (2026-12-15, a terminal instance next to
 * the boot-test instance). So boot takes this lock before the database is opened and holds
 * it for the life of the process.
 *
 * The lock is a Unix socket at `<profile>/agent.lock`. Death reclaims the hold — even on
 * SIGKILL — so there are no stale locks, only a leftover file. The next boot probes the
 * path by connecting: a live holder answers with its identity; a dead one yields
 * ECONNREFUSED and the file is removed and rebound. A `kill(pid, 0)` liveness check would
 * race PID reuse; a socket answer cannot lie. The hold is per host: two hosts sharing one
 * database file over a network filesystem is not a setup this guard addresses.
 */

/** The identity a lock holder answers a probe with. Absent fields mean unreadable, not alive. */
interface Holder {
	pid?: number;
	since?: string;
	argv?: string;
}

/** Thrown when another live process holds the profile lock. The message names the holder. */
export class ProfileLockError extends Error {
	constructor(readonly lockPath: string, readonly holder: Holder | null) {
		super(describeConflict(lockPath, holder));
		this.name = "ProfileLockError";
	}
}

export interface ProfileLock {
	readonly path: string;
	/** Removes the socket file. Tidy-up only: the kernel has already released the hold. */
	release(): void;
}

export interface ProfileLockOptions {
	/** How often the holder re-probes its own path; 0 disables the check. Default 15_000. */
	checkMs?: number;
	/** Called when the path stops answering with our pid — someone else owns the profile now. Default: log and exit(1). */
	onLost?: (note: string) => void;
}

export async function acquireProfileLock(lockPath: string, options: ProfileLockOptions = {}): Promise<ProfileLock> {
	if (lockPath.length > 100) {
		// Unix socket paths cap at 108 bytes; fail in plain words instead of uv's error.
		throw new Error(`profile lock path too long for a Unix socket (${lockPath.length} > 100): ${lockPath}`);
	}
	fs.mkdirSync(path.dirname(lockPath), { recursive: true });
	const since = new Date().toISOString();
	const argv = process.argv.slice(1).join(" ").replace(/\s+/g, " ").trim().slice(0, 80);
	const serveIdentity = (socket: net.Socket): void => {
		// The probe's whole purpose: a live answer proves a live holder.
		socket.end(`${process.pid} ${since} ${argv}\n`);
	};
	// Four attempts: bind, and on a taken path prove the holder dead twice (50 ms apart — the
	// second probe covers the microscopic bind-before-listen window) before removing the
	// leftover file. Bind is atomic, so two racers can never both win the path.
	for (let attempt = 0; attempt < 4; attempt++) {
		const server = net.createServer(serveIdentity);
		try {
			await listen(server, lockPath);
			// The stale-takeover rm below can, in a racing-boot window, delete a LIVE holder's
			// socket file; that holder then runs with an unlinked path and a later boot binds it
			// cleanly — two writers. The holder therefore keeps checking that the path still
			// answers with its own pid, and stops loudly when it does not.
			const checkMs = options.checkMs ?? 15_000;
			let watchdog: NodeJS.Timeout | undefined;
			if (checkMs > 0) {
				watchdog = setInterval(() => {
					void probe(lockPath).then((holder) => {
						if (holder?.pid === process.pid) return;
						// An identity we could not read is inconclusive here, not loss: client and
						// server share this process, so an event-loop stall can beat the probe's
						// socket data to its timeout. A boot refuses on unknown — the safe side —
						// but a healthy holder must not exit on one; only a vanished path or a
						// foreign pid proves loss.
						if (holder !== null && holder.pid === undefined) return;
						clearInterval(watchdog);
						const note = holder?.pid !== undefined ? `pid ${holder.pid} owns ${lockPath} now` : `${lockPath} no longer answers`;
						if (options.onLost) {
							options.onLost(note);
						} else {
							console.error(`profile lock lost: ${note} — stopping so two writers never share one database`);
							process.exit(1);
						}
					});
				}, checkMs);
				watchdog.unref();
			}
			return {
				path: lockPath,
				release: () => {
					if (watchdog) clearInterval(watchdog);
					server.close();
					try {
						fs.rmSync(lockPath, { force: true });
					} catch {
						// Already gone; the kernel released the hold either way.
					}
				},
			};
		} catch (err) {
			server.close();
			if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
			const holder = await probe(lockPath);
			if (holder !== null) throw new ProfileLockError(lockPath, holder);
			// Stale once; look again after 50 ms to cover the microscopic bind-before-listen window.
			await sleep(50);
			const stillStale = await probe(lockPath);
			if (stillStale !== null) throw new ProfileLockError(lockPath, stillStale);
			fs.rmSync(lockPath, { force: true });
		}
	}
	throw new Error(`could not acquire the profile lock after 4 attempts: ${lockPath}`);
}

function listen(server: net.Server, lockPath: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const onError = (err: Error): void => {
			cleanup();
			reject(err);
		};
		const onListening = (): void => {
			cleanup();
			resolve();
		};
		const cleanup = (): void => {
			server.off("error", onError);
			server.off("listening", onListening);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(lockPath);
	});
}

/**
 * Connect to the lock path and read the holder's identity. Returns `null` when nobody is
 * alive behind the path (a leftover file: connect refused, or the path vanished) — the
 * caller may remove it. Any other outcome, including a live holder that never speaks,
 * resolves to a holder: refusing to boot is the safe side.
 */
function probe(lockPath: string, timeoutMs = 500): Promise<Holder | null> {
	return new Promise((resolve) => {
		let data = "";
		let connected = false;
		let settled = false;
		const socket = net.connect({ path: lockPath });
		const finish = (holder: Holder | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(holder);
		};
		const timer = setTimeout(() => finish({}), timeoutMs);
		socket.on("connect", () => {
			connected = true;
		});
		socket.on("data", (chunk: Buffer) => {
			data += chunk.toString("utf8");
		});
		socket.on("close", () => finish(connected ? parseHolder(data) ?? {} : null));
		socket.on("error", (err: NodeJS.ErrnoException) => {
			const stale = err.code === "ECONNREFUSED" || err.code === "ENOENT" || err.code === "ENOTSOCK";
			finish(stale ? null : {});
		});
	});
}

/** The identity line a holder answers with: `pid since argv…` (argv may hold spaces). */
function parseHolder(data: string): Holder | null {
	const line = data.split("\n", 1)[0]?.trim();
	if (!line) return null;
	const [pidPart, sincePart, ...argvParts] = line.split(" ");
	const pid = Number.parseInt(pidPart ?? "", 10);
	return {
		pid: Number.isFinite(pid) ? pid : undefined,
		since: sincePart || undefined,
		argv: argvParts.join(" ") || undefined,
	};
}

function describeConflict(lockPath: string, holder: Holder | null): string {
	const why = 'One process per profile database: a second writer commits the same durable ids and latches every later message ("ID N already belongs to entry").';
	if (!holder || holder.pid === undefined) {
		return `refusing to start: ${lockPath} is held by another process that did not answer the identity probe. ${why} Find and stop the other process, then start again.`;
	}
	const since = holder.since ? `, up since ${holder.since}` : "";
	const argv = holder.argv ? ` (${holder.argv})` : "";
	return `refusing to start: ${lockPath} is already held by pid ${holder.pid}${since}${argv}. ${why} Stop that process first, then start again.`;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
