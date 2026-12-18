/**
 * Nothing the agent says can carry a credential out: it has a shell, and every credential is a
 * file on its disk. The ones this process was given, by environment variable — each channel's
 * token, the model keys, the wallet key — are cut from everything it sends: a reply (before it is
 * spoken), a notice, an error and a run's trace, on every channel.
 *
 * By name is the one list that needs no upkeep when a channel or a provider is added. A token a
 * channel keeps to itself rather than reads from the environment (Apron's, which the server may
 * rotate at sign-in) is that channel's own to cut, and Apron does.
 */
const CREDENTIAL = /(_TOKEN|_API_KEY|_PRIVATE_KEY)$/;
/** Shorter values would be ordinary words: a credential is never that short. */
const SHORTEST = 12;

export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
	for (const [name, value] of Object.entries(env)) {
		if (value && value.length >= SHORTEST && CREDENTIAL.test(name)) text = text.split(value).join("[redacted]");
	}
	return text;
}
