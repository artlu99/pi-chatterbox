/** A list out of the environment: comma- or whitespace-separated ids, blanks dropped. */
export const idList = (value: string | undefined): string[] => (value ?? "").split(/[,\s]+/).filter(Boolean);

/**
 * The users a channel lets through — and a channel that names none does not start. The agent can
 * run shell commands on this machine, so whoever can message it can use them: every transport's
 * constructor calls this, before the profile database is opened. `who` and `how` say what kind of
 * id the channel wants and where a person finds their own.
 */
export function allowlist(ids: readonly string[], channel: string, variable: string, who: string, how: string): ReadonlySet<string> {
	const allowed = new Set(ids.map((id) => id.trim()).filter(Boolean));
	if (allowed.size === 0) {
		throw new Error(`${channel}: ${variable} is empty. The agent can run shell commands on this machine, so only the ${who} listed there may talk to it. ${how}`);
	}
	return allowed;
}
