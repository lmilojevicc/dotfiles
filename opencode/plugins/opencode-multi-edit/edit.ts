/**
 * Pi's multi-edit core, ported from `@earendil-works/pi-coding-agent` 1.6.1 (`dist/core/tools/edit-diff.js`).
 *
 * Every edit is matched against the same original text (not incrementally), must match exactly once,
 * and must not overlap another edit. Matching runs on the LF view the model reads; an exact match is
 * tried first, then a fuzzy one that ignores trailing whitespace and typographic quote, dash and space
 * variants (OpenCode's two fallback tiers, applied together). Unlike Pi, the fuzzy view applies per
 * edit: only the lines a fuzzy-matched edit touches are rewritten from it. The result is spliced back
 * into the original text, so untouched lines keep their bytes and line endings (CRLF stays CRLF).
 *
 * Pure functions only: no file system, no OpenCode API.
 */

export interface Edit {
	readonly oldText: string;
	readonly newText: string;
}

interface Replacement {
	readonly editIndex?: number;
	readonly matchIndex: number;
	readonly matchLength: number;
	readonly newText: string;
}

export class EditError extends Error {}

export const BOM = "\uFEFF";

export function splitBom(text: string): { bom: string; text: string } {
	return text.startsWith(BOM) ? { bom: BOM, text: text.slice(1) } : { bom: "", text };
}

export function normalizeToLF(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * Normalize text for fuzzy matching: trailing whitespace per line, smart quotes, Unicode dashes and
 * special spaces. NFKC first, as Pi does.
 */
export function normalizeForFuzzyMatch(text: string): string {
	return text
		.normalize("NFKC")
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

/** Line ending of the line containing `offset` (lone CR only counts in files without any LF). */
function lineEndingAt(content: string, offset: number): string {
	let lineFeed = content.indexOf("\n", offset);
	if (lineFeed === -1) lineFeed = content.lastIndexOf("\n", offset);
	if (lineFeed === -1) return content.includes("\r") ? "\r" : "\n";
	return content[lineFeed - 1] === "\r" ? "\r\n" : "\n";
}

/**
 * Apply replacements matched in `normalizeToLF(original)` to `original` itself. Text outside the
 * replaced ranges keeps its bytes; line breaks in new text take the ending of the line where the
 * replaced range starts.
 */
export function applyReplacementsToOriginal(
	original: string,
	replacements: readonly Replacement[],
): string {
	let crlfBefore = 0;
	let nextCrlf = original.indexOf("\r\n");
	const toOriginal = (offset: number) => {
		while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
			crlfBefore++;
			nextCrlf = original.indexOf("\r\n", nextCrlf + 2);
		}
		return offset + crlfBefore;
	};
	const parts: string[] = [];
	let endsWithCr = false;
	const push = (part: string) => {
		if (part.length === 0) return;
		// A CR before a seam and an LF after it would merge into one CRLF; keep them two line breaks.
		if (endsWithCr && part[0] === "\n") parts.push("\n");
		parts.push(part);
		endsWithCr = part[part.length - 1] === "\r";
	};
	let position = 0;
	for (const replacement of replacements) {
		const start = toOriginal(replacement.matchIndex);
		push(original.slice(position, start));
		const ending = lineEndingAt(original, start);
		push(ending === "\n" ? replacement.newText : replacement.newText.replaceAll("\n", ending));
		position = toOriginal(replacement.matchIndex + replacement.matchLength);
	}
	push(original.slice(position));
	return parts.join("");
}

function lineSpans(content: string) {
	let offset = 0;
	return (content.match(/[^\n]*\n|[^\n]+/g) ?? []).map((line) => {
		const span = { start: offset, end: offset + line.length };
		offset = span.end;
		return span;
	});
}

function replacementLineRange(lines: { start: number; end: number }[], replacement: Replacement) {
	const start = replacement.matchIndex;
	const end = replacement.matchIndex + replacement.matchLength;
	const startLine = lines.findIndex((line) => start >= line.start && start < line.end);
	if (startLine === -1) throw new EditError("Replacement range is outside the base content.");
	let endLine = startLine;
	while (endLine < lines.length && lines[endLine]!.end < end) endLine++;
	if (endLine >= lines.length)
		throw new EditError("Replacement range is outside the base content.");
	return { startLine, endLine: endLine + 1 };
}

function applyReplacements(
	content: string,
	replacements: readonly Replacement[],
	offset = 0,
): string {
	let result = content;
	for (let i = replacements.length - 1; i >= 0; i--) {
		const replacement = replacements[i]!;
		const index = replacement.matchIndex - offset;
		result =
			result.substring(0, index) +
			replacement.newText +
			result.substring(index + replacement.matchLength);
	}
	return result;
}

/**
 * Turn replacements matched against the fuzzy-normalized `base` into replacements of `original`:
 * each one widens to the lines it touches, those lines are rewritten from the normalized base, and
 * every other line keeps its original text.
 */
function widenReplacementsToLines(
	original: string,
	base: string,
	replacements: readonly Replacement[],
): Replacement[] {
	const originalLines = lineSpans(original);
	const baseLines = lineSpans(base);
	if (originalLines.length !== baseLines.length)
		throw new EditError(
			"Cannot preserve unchanged lines because the base content has a different line count.",
		);
	const groups: { startLine: number; endLine: number; replacements: Replacement[] }[] = [];
	for (const replacement of [...replacements].sort((a, b) => a.matchIndex - b.matchIndex)) {
		const range = replacementLineRange(baseLines, replacement);
		const current = groups.at(-1);
		if (current && range.startLine < current.endLine) {
			current.endLine = Math.max(current.endLine, range.endLine);
			current.replacements.push(replacement);
			continue;
		}
		groups.push({ ...range, replacements: [replacement] });
	}
	return groups.map((group) => {
		const groupStart = baseLines[group.startLine]!.start;
		const groupEnd = baseLines[group.endLine - 1]!.end;
		const originalStart = originalLines[group.startLine]!.start;
		return {
			editIndex: group.replacements[0]!.editIndex,
			matchIndex: originalStart,
			matchLength: originalLines[group.endLine - 1]!.end - originalStart,
			newText: applyReplacements(base.slice(groupStart, groupEnd), group.replacements, groupStart),
		};
	});
}

/** Non-overlapping occurrences of `text` in `content` (`text` must not be empty). */
function count(content: string, text: string): number {
	let found = 0;
	for (let i = content.indexOf(text); i !== -1; i = content.indexOf(text, i + text.length)) found++;
	return found;
}

const which = (index: number, total: number, single: string) =>
	total === 1 ? single : `edits[${index}]`;

/** Throws when two replacements, sorted by start, overlap. */
function assertDisjoint(replacements: readonly Replacement[], path: string, verb = "overlap") {
	const sorted = [...replacements].sort((a, b) => a.matchIndex - b.matchIndex);
	for (let i = 1; i < sorted.length; i++) {
		const previous = sorted[i - 1]!;
		const current = sorted[i]!;
		if (previous.matchIndex + previous.matchLength > current.matchIndex)
			throw new EditError(
				`edits[${previous.editIndex}] and edits[${current.editIndex}] ${verb} in ${path}. Merge them into one edit or target disjoint regions.`,
			);
	}
	return sorted;
}

/**
 * Apply edits to LF-normalized content. Throws `EditError` when any edit is empty, missing,
 * ambiguous, overlapping, or when the result is unchanged.
 *
 * Each edit is matched exactly first. Only an edit with no exact match falls back to the fuzzy view
 * (trailing whitespace, NFKC, typographic quotes/dashes/spaces), and only the lines such an edit
 * touches are rewritten from that view; exact edits and all other lines keep their text.
 */
export function applyEditsToNormalizedContent(
	normalized: string,
	edits: readonly Edit[],
	path: string,
) {
	const all = edits.map((edit) => ({
		oldText: normalizeToLF(edit.oldText),
		newText: normalizeToLF(edit.newText),
	}));
	const total = all.length;
	all.forEach((edit, i) => {
		if (edit.oldText.length === 0)
			throw new EditError(
				total === 1
					? `oldText must not be empty in ${path}.`
					: `edits[${i}].oldText must not be empty in ${path}.`,
			);
	});
	let fuzzyBase: string | undefined;
	const exact: Replacement[] = [];
	const fuzzy: Replacement[] = [];
	const duplicate = (i: number, occurrences: number) =>
		new EditError(
			`Found ${occurrences} occurrences of ${which(i, total, "the text")} in ${path}. Each oldText must be unique. Add more surrounding context to make it unique.`,
		);
	all.forEach((edit, i) => {
		const exactCount = count(normalized, edit.oldText);
		if (exactCount > 1) throw duplicate(i, exactCount);
		if (exactCount === 1) {
			exact.push({
				editIndex: i,
				matchIndex: normalized.indexOf(edit.oldText),
				matchLength: edit.oldText.length,
				newText: edit.newText,
			});
			return;
		}
		fuzzyBase ??= normalizeForFuzzyMatch(normalized);
		const oldText = normalizeForFuzzyMatch(edit.oldText);
		const fuzzyCount = oldText.length === 0 ? 0 : count(fuzzyBase, oldText);
		if (fuzzyCount === 0)
			throw new EditError(
				`Could not find ${which(i, total, "the exact text")} in ${path}. The oldText must match exactly including all whitespace and newlines.`,
			);
		if (fuzzyCount > 1) throw duplicate(i, fuzzyCount);
		fuzzy.push({
			editIndex: i,
			matchIndex: fuzzyBase.indexOf(oldText),
			matchLength: oldText.length,
			newText: edit.newText,
		});
	});
	assertDisjoint(exact, path);
	assertDisjoint(fuzzy, path);
	// Fuzzy edits widen to whole lines of the LF text; an exact edit inside those lines would be lost.
	const widened =
		fuzzyBase === undefined ? [] : widenReplacementsToLines(normalized, fuzzyBase, fuzzy);
	const replacements = assertDisjoint(
		[...exact, ...widened],
		path,
		"touch the same lines (one needed fuzzy matching)",
	);
	const next = applyReplacements(normalized, replacements);
	if (next === normalized)
		throw new EditError(
			total === 1
				? `No changes made to ${path}. The replacement produced identical content.`
				: `No changes made to ${path}. The replacements produced identical content.`,
		);
	return { base: normalized, next, replacements };
}

/**
 * The whole edit on file text (BOM already stripped): returns the text to write. Untouched lines keep
 * their original line endings.
 */
export function applyEdits(content: string, edits: readonly Edit[], path: string) {
	const normalized = normalizeToLF(content);
	const { base, next, replacements } = applyEditsToNormalizedContent(normalized, edits, path);
	const final = content === normalized ? next : applyReplacementsToOriginal(content, replacements);
	return { base, next, final };
}

/**
 * Accept the shapes models send besides `{ path, edits: [...] }`: `edits` as a JSON string or a
 * single object, top-level `oldText`/`newText`, and OpenCode's own `oldString`/`newString`
 * (plus `filePath`). Returns a new object; unknown input is returned as is.
 */
export function prepareArguments(input: unknown): unknown {
	if (!input || typeof input !== "object" || Array.isArray(input)) return input;
	const args: Record<string, unknown> = { ...(input as Record<string, unknown>) };
	const single = (value: unknown): Edit | undefined => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
		const v = value as Record<string, unknown>;
		const oldText = v.oldText ?? v.oldString;
		const newText = v.newText ?? v.newString;
		return typeof oldText === "string" && typeof newText === "string"
			? { oldText, newText }
			: undefined;
	};
	if (typeof args.edits === "string") {
		try {
			const parsed = JSON.parse(args.edits);
			if (Array.isArray(parsed)) args.edits = parsed;
			else if (single(parsed)) args.edits = [single(parsed)];
		} catch {}
	} else if (single(args.edits)) args.edits = [single(args.edits)];
	if (Array.isArray(args.edits)) args.edits = args.edits.map((edit) => single(edit) ?? edit);
	if (typeof args.path !== "string" && typeof args.filePath === "string") {
		args.path = args.filePath;
		delete args.filePath;
	}
	const legacy = single(args);
	if (legacy) {
		args.edits = [...(Array.isArray(args.edits) ? args.edits : []), legacy];
		for (const key of ["oldText", "newText", "oldString", "newString", "replaceAll"])
			delete args[key];
	}
	return args;
}
