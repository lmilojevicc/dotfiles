/**
 * Ranked tool search for scripts (`await searchTools("…")`).
 *
 * A small BM25 over each tool's name and description, the same ranking family
 * the description budget and Pi's `searchTools()` use. Tool names are weighted
 * by repeating their tokens, so "grep" finds `ffgrep` before a tool that merely
 * mentions grepping. No dependencies and no state: the caller passes the tools
 * the script may call.
 */
export interface ToolDocument {
	readonly name: string;
	readonly description: string;
}

/** Results a query returns when the script does not ask for a limit (Pi's default). */
export const DEFAULT_SEARCH_LIMIT = 8;
const NAME_WEIGHT = 3;
const K1 = 1.2;
const B = 0.75;

function tokenize(text: string): string[] {
	return text
		.toLowerCase()
		.split(/[^a-z0-9_$]+/)
		.filter((token) => token !== "");
}

/** Ranks `documents` for `query`; documents that match no query token are dropped. */
export function rankTools<T extends ToolDocument>(
	query: string,
	documents: readonly T[],
	limit: number = DEFAULT_SEARCH_LIMIT,
): T[] {
	const terms = [...new Set(tokenize(query))];
	if (terms.length === 0 || documents.length === 0 || limit <= 0) return [];
	const tokens = documents.map((document) => [
		...Array.from({ length: NAME_WEIGHT }, () => tokenize(document.name)).flat(),
		...tokenize(document.description),
	]);
	const lengths = tokens.map((list) => list.length);
	const averageLength = lengths.reduce((sum, length) => sum + length, 0) / lengths.length || 1;
	const frequencies = terms.map((term) =>
		tokens.map((list) => list.filter((t) => t === term).length),
	);
	const scored = documents.map((document, index) => {
		let score = 0;
		terms.forEach((_, termIndex) => {
			const frequency = frequencies[termIndex]![index]!;
			if (frequency === 0) return;
			const matching = frequencies[termIndex]!.filter((count) => count > 0).length;
			const idf = Math.log(1 + (documents.length - matching + 0.5) / (matching + 0.5));
			const norm = 1 - B + (B * lengths[index]!) / averageLength;
			score += idf * ((frequency * (K1 + 1)) / (frequency + K1 * norm));
		});
		return { document, score };
	});
	return scored
		.filter((entry) => entry.score > 0)
		.sort((a, b) => b.score - a.score || a.document.name.localeCompare(b.document.name))
		.slice(0, limit)
		.map((entry) => entry.document);
}
