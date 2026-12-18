/**
 * The piece of a WebSocket a transport uses (Apron, Slack's Socket Mode); tests inject a fake.
 */
export interface Socket {
	send(data: string): void;
	close(): void;
	/** `data` is the frame's text for "message", empty for the other two. */
	on(event: "message" | "close" | "error", listener: (data: string) => void): void;
}

/** Node's built-in WebSocket, as the piece above. */
export const openSocket = (url: string): Socket => {
	const ws = new WebSocket(url);
	return {
		send: (data) => void ws.send(data),
		close: () => ws.close(),
		on: (event, listener) => ws.addEventListener(event, ((e: { data?: unknown }) => listener(String(e.data ?? ""))) as EventListener),
	};
};
