/**
 * Split a reply into messages a channel takes, cutting at the best boundary inside the limit: a
 * paragraph break, then a line break, then a space; a hard cut when there is none. Only the
 * separators between parts are dropped, nothing else. Each channel passes its own limit
 * (Discord 2000, Telegram 4096, Slack's markdown block 12,000).
 */
export function chunk(text: string, maxLength: number): string[] {
	const parts: string[] = [];
	let rest = text;
	while (rest.length > maxLength) {
		const head = rest.slice(0, maxLength);
		let cut = Math.max(head.lastIndexOf("\n\n"), head.lastIndexOf("\n"), head.lastIndexOf(" "));
		if (cut <= 0) cut = maxLength;
		// Never split a surrogate pair (an emoji) in half.
		if (cut < rest.length && /[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
		parts.push(rest.slice(0, cut));
		rest = rest.slice(cut).replace(/^\s+/, "");
	}
	if (rest) parts.push(rest);
	return parts;
}
