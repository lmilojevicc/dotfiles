/** Pi multi-edit semantics on plain strings. */
import { expect, test } from "bun:test";
import { applyEdits, EditError, prepareArguments } from "../edit.ts";

const file = "a.ts";

test("applies several edits, each matched against the original", () => {
	const { final } = applyEdits(
		"one\ntwo\nthree\n",
		[
			{ oldText: "one", newText: "two" },
			{ oldText: "two", newText: "TWO" },
		],
		file,
	);
	// Not incremental: the second edit targets the original "two", not the one the first edit produced.
	expect(final).toBe("two\nTWO\nthree\n");
});

test("duplicate match fails", () => {
	expect(() => applyEdits("x\nx\n", [{ oldText: "x", newText: "y" }], file)).toThrow(
		/Found 2 occurrences/,
	);
});

test("not found fails with the edit index when there are several", () => {
	expect(() =>
		applyEdits(
			"a\nb\n",
			[
				{ oldText: "a", newText: "A" },
				{ oldText: "zzz", newText: "Z" },
			],
			file,
		),
	).toThrow(/Could not find edits\[1\]/);
});

test("overlapping edits fail", () => {
	expect(() =>
		applyEdits(
			"abcdef\n",
			[
				{ oldText: "abcd", newText: "1" },
				{ oldText: "cdef", newText: "2" },
			],
			file,
		),
	).toThrow(/edits\[0\] and edits\[1\] overlap/);
});

test("empty oldText and no-op edits fail", () => {
	expect(() => applyEdits("a\n", [{ oldText: "", newText: "b" }], file)).toThrow(EditError);
	expect(() => applyEdits("a\n", [{ oldText: "a", newText: "a" }], file)).toThrow(
		/No changes made/,
	);
});

test("CRLF stays CRLF, including inserted lines, and untouched lines keep their bytes", () => {
	const source = "one\r\ntwo\r\nthree\r\n";
	const { final } = applyEdits(source, [{ oldText: "two\n", newText: "2\nmore\n" }], file);
	expect(final).toBe("one\r\n2\r\nmore\r\nthree\r\n");
});

test("CRLF in oldText from the model still matches", () => {
	const { final } = applyEdits("a\r\nb\r\n", [{ oldText: "a\r\nb", newText: "c" }], file);
	expect(final).toBe("c\r\n");
});

test("fuzzy fallback: typographic quotes and trailing whitespace", () => {
	const { final } = applyEdits(
		"say(“hi”)   \nkeep  \n",
		[{ oldText: 'say("hi")', newText: "say('hi')" }],
		file,
	);
	// Only the touched line is rewritten; the other keeps its trailing spaces.
	expect(final).toBe("say('hi')\nkeep  \n");
});

test("prepareArguments accepts single objects, JSON strings and OpenCode's oldString/newString", () => {
	expect(prepareArguments({ path: "p", edits: '[{"oldText":"a","newText":"b"}]' })).toEqual({
		path: "p",
		edits: [{ oldText: "a", newText: "b" }],
	});
	expect(prepareArguments({ path: "p", edits: { oldText: "a", newText: "b" } })).toEqual({
		path: "p",
		edits: [{ oldText: "a", newText: "b" }],
	});
	expect(
		prepareArguments({ filePath: "p", oldString: "a", newString: "b", replaceAll: false }),
	).toEqual({
		path: "p",
		edits: [{ oldText: "a", newText: "b" }],
	});
	const canonical = { path: "p", edits: [{ oldText: "a", newText: "b" }] };
	expect(prepareArguments(canonical)).toEqual(canonical);
});

test("fuzzy matching applies only to the edit that needed it", () => {
	const source = "const a = “x”;   \nconst b = 1;\nconst c = “y”;   \n";
	const { final } = applyEdits(
		source,
		[
			// Exact: its line keeps the smart quotes and trailing spaces it did not touch.
			{ oldText: "const a = “x”;", newText: "const a = “X”;" },
			// Fuzzy (ASCII quotes, no trailing spaces): only its own line is rewritten from the fuzzy view.
			{ oldText: 'const c = "y";', newText: 'const c = "Y";' },
		],
		file,
	);
	expect(final).toBe('const a = “X”;   \nconst b = 1;\nconst c = "Y";\n');
});

test("an exact edit on a line a fuzzy edit rewrites is rejected, not lost", () => {
	expect(() =>
		applyEdits(
			"left “q” right   \n",
			[
				{ oldText: "left", newText: "LEFT" },
				{ oldText: '"q" right', newText: "Q" },
			],
			file,
		),
	).toThrow(/touch the same lines/);
});

test("NFKC-only differences are folded just on the fuzzy edit's lines", () => {
	const source = "ﬁrst ﬁ\nkeep ﬁ\n";
	const { final } = applyEdits(source, [{ oldText: "first fi", newText: "done" }], file);
	expect(final).toBe("done\nkeep ﬁ\n");
});
