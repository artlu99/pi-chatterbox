import { hexlify, randomBytes, Wallet } from "ethers";

/**
 * The imgnAI Katana client, written here: to `imgn_ai` what `venice-x402-client` is to `venice_ai`.
 * Wire facts are from Katana's own `llms.txt` and from anonymous calls to the live API on
 * 2026-12-18 (a wallet proof, a balance read, a 402 challenge). The paid retry was not sent from
 * this machine — `runbooks/IMGN_X402.md` is its first run.
 *
 * Katana differs from Venice at every step the bot uses. Its x402 routes are under `/v1`; its
 * wallet proof is a fixed message that names the network (a Venice-format one is refused with a
 * 401); its balance is a flat body; a top-up names its amount in a JSON body and must pay the
 * challenge's exact `amount`; its payment envelope is x402 v2 (a v1 one is rejected); and x402
 * text is refused when streamed.
 */

/** The API deployment. Agents and bots use only this host. */
export const DEFAULT_IMGN_ORIGIN = "https://kat.imgnai.com";
/** Base is listed first and is the default client choice. The other networks sign differently. */
export const IMGN_NETWORK = "eip155:8453";
const CHAIN_ID = 8453;
/** Katana accepts x402 version 2 only. */
const X402_VERSION = 2;
/** How long a signed top-up stays payable: the documented five to ten minutes. */
export const PAYMENT_VALID_SECONDS = 600;

/** One `accepts[]` entry of a challenge. Copied verbatim into the payment envelope, `extra` included. */
export type PaymentAccept = {
	network: string;
	asset: string;
	payTo: string;
	/** Atomic token units, as a decimal string. */
	amount: string;
	/** The USDC token's EIP-712 name and version. */
	extra: { name: string; version: string } & Record<string, unknown>;
} & Record<string, unknown>;

interface PaymentRequirements {
	x402Version: number;
	accepts: PaymentAccept[];
}

/** EIP-3009 `transferWithAuthorization`: the typed data a Base USDC payment is signed over. */
const TRANSFER_WITH_AUTHORIZATION = [
	{ name: "from", type: "address" },
	{ name: "to", type: "address" },
	{ name: "value", type: "uint256" },
	{ name: "validAfter", type: "uint256" },
	{ name: "validBefore", type: "uint256" },
	{ name: "nonce", type: "bytes32" },
];

const unixNow = () => Math.floor(Date.now() / 1000);
const encodeHeader = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");

/**
 * A fresh `X-Sign-In-With-X`: EIP-191 over a fixed message. The proof is not bound to a route —
 * it is a short-lived bearer for the wallet — so every call takes a new one, and none is logged.
 */
export async function imgnProof(wallet: Wallet): Promise<string> {
	const now = unixNow();
	const nonce = hexlify(randomBytes(16)).slice(2);
	const message = `imgnAI X-Sign-In-With-X\nWallet: ${wallet.address}\nNetwork: ${IMGN_NETWORK}\nNonce: ${nonce}\nIssued At: ${now}`;
	const signature = await wallet.signMessage(message);
	return encodeHeader({ network: IMGN_NETWORK, address: wallet.address, message, signature, issued_at: now });
}

/** The challenge of a 402, read from the `PAYMENT-REQUIRED` header — the documented source, not the body beside it. */
export function decodePaymentRequired(res: Response): PaymentRequirements {
	const encoded = res.headers.get("payment-required");
	if (!encoded) throw new Error("imgnAI's 402 carries no PAYMENT-REQUIRED header");
	const parsed = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as PaymentRequirements;
	if (parsed?.x402Version !== X402_VERSION || !Array.isArray(parsed.accepts)) {
		throw new Error(`imgnAI asked for x402 version ${parsed?.x402Version}; this client signs version ${X402_VERSION} only`);
	}
	return parsed;
}

/** The Base USDC entry of a challenge: the one this client can sign. */
export function baseAccept(requirements: PaymentRequirements): PaymentAccept {
	const accept = requirements.accepts.find((entry) => entry.network === IMGN_NETWORK);
	if (!accept) throw new Error("imgnAI's 402 offers no Base USDC payment");
	return accept;
}

/**
 * The paid retry's `PAYMENT-SIGNATURE`: an x402 v2 envelope around an EIP-3009 authorization.
 * It signs the challenge's exact `amount`, and refuses one that differs from the top-up asked
 * for — the check that keeps a misquoted challenge from spending the wallet's money.
 *
 * Two things here are as the canonical client sends them, not as Katana's doc example shows
 * them. Both were learned from the live API on 2026-12-18, with an unfunded wallet, so that
 * nothing could be spent:
 *
 * - The authorization's numbers are decimal strings. Sent as numbers (Katana's example), the
 *   facilitator answers `input does not contain the discriminator property "type"`: that is its
 *   union of payload shapes failing to match the exact-EIP-3009 one and reporting the
 *   batch-settlement member's complaint. An exact-EVM payload carries no `type`; it is told
 *   apart by its signature.
 * - The window opens at 0, not at now, so that a facilitator whose clock runs behind ours
 *   cannot read it as starting in the future.
 *
 * With both as above, the facilitator behind Katana takes the envelope past its payload
 * validation and fails only at the transfer — the step the published facilitator code reaches
 * after it has accepted the signature, and all an unfunded wallet can show. Whether a funded
 * one settles is runbooks/IMGN_X402.md, Stage 1.
 */
export async function signTopUp(
	wallet: Wallet,
	accept: PaymentAccept,
	expectedUsd: number,
	{ validForSeconds = PAYMENT_VALID_SECONDS }: { validForSeconds?: number } = {},
): Promise<string> {
	if (Number(accept.amount) !== Math.round(expectedUsd * 1e6)) {
		throw new Error(`imgnAI quoted ${(Number(accept.amount) / 1e6).toFixed(6)} USDC for a $${expectedUsd.toFixed(2)} top-up — not signing`);
	}
	const authorization = {
		from: wallet.address,
		to: accept.payTo,
		value: accept.amount,
		validAfter: "0",
		validBefore: String(unixNow() + validForSeconds),
		nonce: hexlify(randomBytes(32)),
	};
	const signature = await wallet.signTypedData(
		{ name: accept.extra.name, version: accept.extra.version, chainId: CHAIN_ID, verifyingContract: accept.asset },
		{ TransferWithAuthorization: TRANSFER_WITH_AUTHORIZATION },
		authorization,
	);
	return encodeHeader({ x402Version: X402_VERSION, accepted: accept, payload: { authorization, signature } });
}

/**
 * One wallet against one Katana deployment: the members of `venice-x402-client` the app uses, in
 * Katana's dialect. `topUp` resolves once Katana has accepted the payment; the credit shows on
 * `balance()` some time after — Coinbase settles it on-chain — which is the caller's
 * confirm-funded step.
 */
export function imgnWallet(privateKey: string, origin = DEFAULT_IMGN_ORIGIN) {
	const wallet = new Wallet(privateKey);
	return {
		address: wallet.address,
		/** A fresh `X-Sign-In-With-X` value for one request. */
		proof: () => imgnProof(wallet),
		/** The on-site balance in atomic USDC; undefined when the read fails. */
		balance: async (): Promise<bigint | undefined> => {
			const res = await fetch(`${origin}/v1/x402/balance/${wallet.address}`, { headers: { "X-Sign-In-With-X": await imgnProof(wallet) } });
			const amount: unknown = res.ok ? (await res.json()).balance_amount : undefined;
			return typeof amount === "string" ? BigInt(amount) : undefined;
		},
		topUp: async (usd: number): Promise<void> => {
			const url = `${origin}/v1/x402/top-up`;
			const request: RequestInit = {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ amount_usdc: usd.toFixed(2) }),
			};
			const challenge = await fetch(url, request);
			if (challenge.status !== 402) {
				throw new Error(`imgnAI's top-up did not ask for payment (HTTP ${challenge.status}: ${await challenge.text()})`);
			}
			const payment = await signTopUp(wallet, baseAccept(decodePaymentRequired(challenge)), usd);
			// The same body on the paid retry: the payment is for exactly what the discovery asked.
			const paid = await fetch(url, { ...request, headers: { ...request.headers, "PAYMENT-SIGNATURE": payment } });
			if (!paid.ok) throw new Error(`imgnAI refused the top-up payment (HTTP ${paid.status}: ${await paid.text()})`);
		},
	};
}

/** The fields of a non-streaming chat completion the bridge reads. */
export interface Completion {
	id: string;
	created?: number;
	model: string;
	choices: Array<{
		message: {
			role?: string;
			content?: string | null;
			reasoning_content?: string;
			tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
		};
		finish_reason: string | null;
	}>;
	usage?: Record<string, unknown>;
}

/**
 * pi-ai only speaks streaming, and Katana's x402 text must not: the body of a streamed chat
 * request, rewritten as the non-streaming one Katana answers. Anything else passes untouched.
 * shortcut: the reply arrives whole; if long ones time out behind Cloudflare (a 5xx, which pi-ai retries), move to wait=false + polling.
 */
export function toNonStreaming(init: RequestInit | undefined): RequestInit | undefined {
	if (typeof init?.body !== "string") return init;
	let body: Record<string, unknown>;
	try {
		body = JSON.parse(init.body);
	} catch {
		return init;
	}
	if (body?.stream !== true) return init;
	// OpenAI refuses stream_options without a stream. Katana took it before payment; what its upstream does is unknown.
	delete body.stream_options;
	return { ...init, body: JSON.stringify({ ...body, stream: false }) };
}

/**
 * A non-streaming completion as the SSE a streaming one would have sent — the chunk shape of
 * e2e's FakeVenice — so pi-ai reads a de-streamed reply like any other stream.
 */
export function completionToSse(completion: Completion): string {
	const { id, created, model } = completion;
	const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
		`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
	const { message, finish_reason } = completion.choices[0]!;
	const chunks: string[] = [];
	// Thinking before text, as the streamed order goes.
	if (message.reasoning_content) chunks.push(chunk({ reasoning_content: message.reasoning_content }));
	if (message.content) chunks.push(chunk({ content: message.content }));
	(message.tool_calls ?? []).forEach((call, index) => chunks.push(chunk({ tool_calls: [{ index, ...call }] })));
	chunks.push(chunk({}, finish_reason));
	if (completion.usage) {
		chunks.push(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage: completion.usage })}\n\n`);
	}
	return [...chunks, "data: [DONE]\n\n"].join("");
}
