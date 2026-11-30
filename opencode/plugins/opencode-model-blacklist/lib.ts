/**
 * Config reading and rule compilation for opencode-model-blacklist.
 *
 * The glob semantics (`*`, `?`, `{a,b}`, `<5.5` comparisons, `3.8+`
 * thresholds, `!` negation gates) are not reimplemented: they are imported
 * from the Pi extension, so both harnesses read one list with one matcher.
 * Pi's own config.ts cannot be imported (it pulls in the Pi runtime for its
 * default path), so the validation below mirrors it.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { patternProblem } from "../../../pi/extensions/model-blacklist/patterns.ts";
import { compileRules, type CompiledRules } from "../../../pi/extensions/model-blacklist/rules.ts";

export type { CompiledRules };
export { compileRules };

/** Provider-scoped and cross-provider model-id patterns (same shape as Pi's). */
export interface BlacklistConfig {
	providers: Record<string, string[]>;
	global: string[];
}

export const EMPTY_CONFIG: BlacklistConfig = { providers: {}, global: [] };

/** The single source shared with Pi (`pi/model-blacklist.json` in the dotfiles repo). */
export function defaultConfigPath(home: string = homedir()): string {
	return join(home, "dotfiles", "pi", "model-blacklist.json");
}

export function expandHome(path: string, home: string = homedir()): string {
	return path.replace(/^~(?=\/|$)/, home);
}

/**
 * The blacklist path from `options.file`: absolute or `~`-relative. The plugin
 * context exposes no config directory (`ctx.location.directory` is the
 * project), so a relative path would resolve against the server's cwd and is
 * rejected instead. Unset or blank means the default path.
 */
export function resolveConfigFile(
	file: unknown,
	home: string = homedir(),
): { path: string } | { error: string } {
	if (file === undefined) return { path: defaultConfigPath(home) };
	if (typeof file !== "string")
		return { error: `options.file must be a string; got ${JSON.stringify(file)}` };
	const trimmed = file.trim();
	if (!trimmed) return { path: defaultConfigPath(home) };
	const path = expandHome(trimmed, home);
	if (!isAbsolute(path))
		return {
			error: `options.file must be absolute or start with ~ (relative paths would resolve against the server's cwd); got ${JSON.stringify(trimmed)}`,
		};
	return { path };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPatterns(
	value: unknown,
	where: string,
	report: (detail: string) => void,
): string[] | undefined {
	if (value === undefined) return [];
	if (!Array.isArray(value)) {
		report(`"${where}" must be an array of model-id patterns; ignored`);
		return undefined;
	}
	const patterns: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") {
			report(`"${where}" entries must be strings; skipped ${JSON.stringify(entry)}`);
			continue;
		}
		const pattern = entry.trim();
		if (!pattern) {
			report(`"${where}" contains an empty pattern; skipped`);
			continue;
		}
		const problem = patternProblem(pattern);
		if (problem) {
			report(`"${where}" contains ${problem}; skipped`);
			continue;
		}
		patterns.push(pattern);
	}
	return patterns;
}

/**
 * Read and validate the config. Never throws: a missing, unreadable or
 * malformed file warns and yields the empty config (hide nothing); invalid
 * entries warn and are skipped. Keys starting with "_" are inert.
 */
export function readBlacklistConfig(
	path: string,
	warn: (message: string) => void,
): BlacklistConfig {
	const report = (detail: string): void => warn(`config ${path}: ${detail}`);

	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		report(
			code === "ENOENT"
				? "not found; no models are hidden"
				: `${code ?? (error instanceof Error ? error.message : "cannot read")}; no models are hidden`,
		);
		return EMPTY_CONFIG;
	}

	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		report("invalid JSON; no models are hidden");
		return EMPTY_CONFIG;
	}
	if (!isRecord(value)) {
		report("expected a JSON object; no models are hidden");
		return EMPTY_CONFIG;
	}

	const global = readPatterns(value.global, "global", report) ?? [];
	const providers: Record<string, string[]> = {};
	const rawProviders = value.providers;
	if (rawProviders !== undefined) {
		if (!isRecord(rawProviders)) {
			report('"providers" must be an object; ignored');
		} else {
			for (const [providerId, patternsValue] of Object.entries(rawProviders)) {
				if (providerId.startsWith("_")) continue;
				const id = providerId.trim();
				if (!id) {
					report("empty provider id; skipped");
					continue;
				}
				const patterns = readPatterns(patternsValue, `providers.${id}`, report);
				if (patterns && patterns.length > 0) providers[id] = patterns;
			}
		}
	}
	return { providers, global };
}

/** Minimal slice of the plugin SDK's ModelEditor that filtering needs. */
export interface ModelListEditor {
	list(providerID?: string): readonly { id: string; providerID: string; enabled?: boolean }[];
	update(providerID: string, modelID: string, update: (model: { enabled: boolean }) => void): void;
}

/**
 * Disable every blocked model; returns the hidden `provider/model` refs.
 *
 * Disabling, not `editor.remove`: OpenCode's config-provider transform applies
 * `providers.<id>.models` entries with `editor.update`, which re-creates a
 * removed model, so a removal only sticks for models nothing touches later.
 * A disabled model is dropped from every listing (`model.list`, the picker,
 * the default-model fallback) and the config overlay leaves `enabled` alone
 * unless the config itself sets `disabled`.
 */
export function applyRules(editor: ModelListEditor, rules: CompiledRules): string[] {
	const hidden: string[] = [];
	for (const model of editor.list()) {
		if (!rules.isBlocked(model.providerID, model.id)) continue;
		editor.update(model.providerID, model.id, (draft) => {
			draft.enabled = false;
		});
		hidden.push(`${model.providerID}/${model.id}`);
	}
	return hidden;
}
