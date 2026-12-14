import { readFile } from "node:fs/promises";
import path from "node:path";
import { defineExtension, section, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";

/** The three layers, in prompt order. */
export const PERSONA_LAYERS = ["SOUL.md", "IDENTITY.md", "ROLE.md"] as const;
export type PersonaLayer = (typeof PERSONA_LAYERS)[number];

export type LayerStatus =
	| { readonly layer: PersonaLayer; readonly status: "present"; readonly text: string }
	| { readonly layer: PersonaLayer; readonly status: "missing" }
	| { readonly layer: PersonaLayer; readonly status: "unreadable"; readonly code: string };

/**
 * Three layers of persona, prepended to the prompt in this order:
 *
 *   SOUL.md      character: temperament, values, boundaries. Changes rarely.
 *   IDENTITY.md  the ID card: name, what it is, how it presents itself.
 *   ROLE.md      the job in this deployment: tools, memory, channel, rules.
 *
 * Each file is one prompt section, included verbatim (no tags or wrappers), and read
 * from disk on every request: an edit applies on the next turn, without a restart.
 */
export class Persona {
	readonly dir: string;

	constructor(dir: string) {
		this.dir = dir;
	}

	/**
	 * The file's text as the model sees it: verbatim, `undefined` when the file is
	 * missing or empty (the section is then left out of the prompt).
	 */
	async text(layer: PersonaLayer): Promise<string | undefined> {
		try {
			const text = (await readFile(path.join(this.dir, layer), "utf8")).trim();
			return text || undefined;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			// Unreadable for another reason: let it throw. When a prompt section renders, the
			// harness keeps that section's last shown text and reports the error, so the prompt
			// never silently degrades. Callers that must not throw use `status()`.
			throw error;
		}
	}

	/** Whether a layer is there (with its text), missing, or unreadable. Never throws. */
	async status(layer: PersonaLayer): Promise<LayerStatus> {
		try {
			const text = await this.text(layer);
			return text === undefined ? { layer, status: "missing" } : { layer, status: "present", text };
		} catch (error) {
			return { layer, status: "unreadable", code: (error as NodeJS.ErrnoException).code ?? String(error) };
		}
	}

	/** All three layers, in prompt order. Never throws. */
	async statusOfAll(): Promise<LayerStatus[]> {
		const out: LayerStatus[] = [];
		for (const layer of PERSONA_LAYERS) out.push(await this.status(layer));
		return out;
	}

	/** Prompt sections, one per layer, in order. Install this extension first so it leads the prompt. */
	extension(): Extension<ToolRegistration> {
		return defineExtension({
			name: "persona",
			sections: PERSONA_LAYERS.map((layer) => section(`persona/${layer}`, () => this.text(layer), { tag: false })),
		});
	}
}
