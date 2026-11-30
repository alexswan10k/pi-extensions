// jev-search: pure helpers for semantic_search (see ask-jev.ts). It partitions the
// session history and/or workspace files into chunks that fit one decisions pass,
// and ranks the per-chunk scores. No network and no ask-jev import here, so the
// tests can drive it directly.
//
// BATCH SIZE: /v1/decisions scores each input in ONE pass and refuses anything over
// the model's *physical* batch size (the error names it: "current batch size: N").
// The live value is in /api/v1/models under loaded_instances[].config.physical_batch_size,
// so we read it instead of hard-coding it. Models differ (d1-2b 512, d1-omni-600m 2048 on
// the machine this was written on), so each model gets its own limit.

export const CHARS_PER_TOKEN = 4; // conservative for English prose; ask-jev's refusal retry is the backstop
const FALLBACK_BATCH = 512; // smallest batch seen on this server; used only if the API is unreachable
const BATCH_HEADROOM = 0.85; // leave room for the question's own tokens and tokenizer variance

export type Unit = { source: "history" | "file"; label: string; text: string };
export type Chunk = Unit & { where: string };
export type Scored = Chunk & { probability: number };

const batchCache = new Map<string, number>();

/** Physical batch size for a model, from the server. Cached on success only. */
export async function physicalBatchSize(base: string, model: string): Promise<number> {
	const hit = batchCache.get(model);
	if (hit) return hit;
	try {
		const root = base.replace(/\/v1\/?$/, "");
		const res = await fetch(`${root}/api/v1/models`, { signal: AbortSignal.timeout(3000) });
		const json: any = await res.json();
		const list: any[] = json.models ?? json.data ?? [];
		const m = list.find((x) => x.key === model || x.id === model);
		const n = Number(m?.loaded_instances?.[0]?.config?.physical_batch_size);
		if (Number.isFinite(n) && n > 0) {
			batchCache.set(model, n);
			return n;
		}
	} catch {
		/* server unreachable or unexpected shape: fall through to the safe default */
	}
	return FALLBACK_BATCH;
}

/** Chars that fit one pass once the question's own tokens are reserved. */
export function chunkCharsFor(physicalTokens: number, questionText: string): number {
	const overheadTokens = Math.ceil(questionText.length / CHARS_PER_TOKEN) + 32;
	const tokens = Math.max(64, Math.floor(physicalTokens * BATCH_HEADROOM) - overheadTokens);
	return tokens * CHARS_PER_TOKEN;
}

/** Fixed windows with overlap, so a sentence cut at one edge is whole in the next chunk. */
export function chunkText(text: string, maxChars: number): { start: number; end: number; text: string }[] {
	const overlap = Math.min(200, Math.floor(maxChars / 5));
	const step = Math.max(1, maxChars - overlap);
	const out: { start: number; end: number; text: string }[] = [];
	for (let start = 0; start < text.length; start += step) {
		const end = Math.min(text.length, start + maxChars);
		out.push({ start, end, text: text.slice(start, end) });
		if (end >= text.length) break;
	}
	return out;
}

/**
 * The current branch of a pi session file (JSON Lines, entries linked by parentId),
 * root first. The leaf is the last entry with an id: a forked or rewound session has
 * several paths, and the file keeps all of them. Malformed lines (a partial write
 * while the session is live) are skipped.
 */
export function branchFromSessionLines(lines: string[]): any[] {
	const byId = new Map<string, any>();
	let leaf: any = null;
	for (const line of lines) {
		if (!line.trim()) continue;
		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (!entry?.id) continue;
		byId.set(entry.id, entry);
		leaf = entry;
	}
	const branch: any[] = [];
	const seen = new Set<string>();
	for (let cur = leaf; cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
		seen.add(cur.id);
		branch.push(cur);
	}
	return branch.reverse();
}

/** One unit per message in the session branch, labelled by user turn. */
export function historyUnits(branch: any[]): Unit[] {
	const units: Unit[] = [];
	let userTurns = 0;
	for (const entry of branch) {
		if (entry?.type !== "message" || !entry.message) continue;
		const role = entry.message.role;
		if (role !== "user" && role !== "assistant") continue;
		if (role === "user") userTurns++;
		const content = entry.message.content;
		const text =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n")
					: "";
		if (text.trim()) units.push({ source: "history", label: `turn ${userTurns} ${role}`, text });
	}
	return units;
}

/** Unit-by-unit chunking; each chunk remembers where it came from. */
export function partition(units: Unit[], maxChars: number): Chunk[] {
	const chunks: Chunk[] = [];
	for (const u of units) {
		const pieces = chunkText(u.text, maxChars);
		pieces.forEach((p, i) => {
			const where = pieces.length > 1 ? `${u.label} (part ${i + 1}/${pieces.length})` : u.label;
			chunks.push({ source: u.source, label: u.label, where, text: p.text });
		});
	}
	return chunks;
}

/** Highest probability first; drops failed chunks; top-N with a short excerpt. */
export function rankMatches(scored: Scored[], top: number, excerptChars = 240) {
	return [...scored]
		.sort((a, b) => b.probability - a.probability)
		.slice(0, top)
		.map((s) => ({
			source: s.source,
			where: s.where,
			probability: Number(s.probability.toFixed(4)),
			excerpt: s.text.slice(0, excerptChars).replace(/\s+/g, " ").trim(),
		}));
}

/** The one predicate asked of every chunk. */
export function matchQuestion(query: string) {
	return {
		name: "match",
		type: "predicate" as const,
		instructions: `Is this text about: ${query}? Answer yes if it discusses that topic, even if it uses different words.`,
	};
}
