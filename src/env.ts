import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Minimal .env loader (KEY=VALUE lines, # comments); real env wins. */
export function loadEnvFile(dir: string = process.cwd()): void {
	const file = path.join(dir, ".env");
	if (!existsSync(file)) return;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const t = line.trim();
		if (!t || t.startsWith("#")) continue;
		const eq = t.indexOf("=");
		if (eq <= 0) continue;
		const key = t.slice(0, eq).trim();
		let value = t.slice(eq + 1).trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		if (!(key in process.env)) process.env[key] = value;
	}
}
