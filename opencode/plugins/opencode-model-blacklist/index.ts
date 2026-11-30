/**
 * opencode-model-blacklist — hide configured model ids from OpenCode (v2).
 *
 * The OpenCode counterpart of the pi `model-blacklist` extension, reading the
 * same file (`~/dotfiles/pi/model-blacklist.json`, override with
 * `options.file`) with the same glob semantics (imported from the Pi
 * extension). Every model a rule blocks is disabled through
 * `ctx.model.transform` (see applyRules for why not removed), which OpenCode
 * replays whenever the model catalogue is rebuilt, so models a provider
 * plugin adds later are filtered too.
 *
 * The file is read once at startup; edits apply after a server restart.
 * A missing or invalid file logs once and hides nothing; the plugin never
 * throws into the server.
 *
 * Not inert: OpenCode (2.4.2) auto-loads every directory under
 * `<config dir>/plugins/`, so this runs with default options in any profile
 * whose plugins/ contains it. Configure or turn it off per profile:
 *   "plugins": [{ "package": "./plugins/opencode-model-blacklist", "options": { "enabled": false } }]
 *   "plugins": ["-opencode-model-blacklist"]   // removes it by plugin id
 */

import { Plugin } from "@opencode/plugin";
import { applyRules, compileRules, readBlacklistConfig, resolveConfigFile } from "./lib.ts";

export interface Options {
	/** Master switch; false skips the plugin entirely. Default true. */
	enabled?: boolean;
	/**
	 * Blacklist JSON path, absolute or starting with `~`; a relative path is
	 * rejected (warns, hides nothing). Default `~/dotfiles/pi/model-blacklist.json`.
	 */
	file?: string;
}

const PREFIX = "[opencode-model-blacklist]";
const warn = (message: string) => console.warn(`${PREFIX} ${message}`);

export default Plugin.define({
	id: "opencode-model-blacklist",
	async setup(ctx) {
		const o = (ctx.options ?? {}) as Options;
		if (o.enabled === false) return;
		const resolved = resolveConfigFile(o.file);
		if ("error" in resolved) {
			warn(`${resolved.error}; no models are hidden`);
			return;
		}
		const file = resolved.path;

		let rules;
		try {
			rules = compileRules(readBlacklistConfig(file, warn));
		} catch (error) {
			warn(
				`cannot compile ${file}: ${error instanceof Error ? error.message : String(error)}; no models are hidden`,
			);
			return;
		}
		if (rules.patternCount === 0) return;

		// Log the hidden set only when it changes: the transform replays on every catalogue rebuild.
		let lastReport = "";
		await ctx.model.transform((editor) => {
			try {
				const hidden = applyRules(editor, rules);
				const report = hidden.length > 0 ? `hid ${hidden.length} model(s) per ${file}` : "";
				if (report && report !== lastReport) console.log(`${PREFIX} ${report}`);
				lastReport = report;
			} catch (error) {
				warn(`filtering failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		});
	},
});
