/**
 * A channel's "typing" signal, per chat: on from the moment a message is handed over until its
 * inference turn ends, and refreshed while the platform forgets it on its own (Discord shows one
 * call for 10 s, Telegram for about 5, Apron for 8). Several turns can wait in one chat — runs are
 * sequential — and the signal ends when the last of them does.
 *
 * Discord keeps a bookkeeping of its own (`src/transport/discord.ts`): its reply send still ends
 * typing as a fallback, so an ended turn leaves an expiring claim for its reply instead.
 */
export class Typing {
	private readonly chats = new Map<string, { waiting: number; timer: ReturnType<typeof setInterval> }>();

	/**
	 * `refreshMs` is how often the signal is sent again; 0 turns it off. `show` turns it on for a
	 * chat and `hide` — where the platform has a way to end it early (Apron: `typing: 0`) — off.
	 */
	constructor(
		private readonly refreshMs: number,
		private readonly show: (chatId: string) => void,
		private readonly hide?: (chatId: string) => void,
	) {}

	/** A turn is in flight in this chat. */
	start(chatId: string): void {
		if (this.refreshMs <= 0) return;
		const state = this.chats.get(chatId);
		if (state) {
			state.waiting++;
			return;
		}
		const tick = () => this.show(chatId);
		tick();
		const timer = setInterval(tick, this.refreshMs);
		timer.unref();
		this.chats.set(chatId, { waiting: 1, timer });
	}

	/** A turn ended in this chat: the signal stops once no turn is left there. */
	end(chatId: string): void {
		const state = this.chats.get(chatId);
		if (!state || --state.waiting > 0) return;
		clearInterval(state.timer);
		this.chats.delete(chatId);
		this.hide?.(chatId);
	}

	/** Every chat's signal ends: the connection is gone, or the transport stops. */
	endAll(): void {
		for (const chatId of [...this.chats.keys()]) this.end(chatId);
	}
}
