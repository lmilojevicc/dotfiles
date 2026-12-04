import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	Input,
	KeybindingsManager,
	decodeKittyPrintable,
	getKeybindings,
	matchesKey,
	setKeybindings,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Focusable,
	type Keybinding,
} from "@earendil-works/pi-tui";
import {
	modelKey,
	modelLabel,
	orderModels,
	providerCounts,
	searchModels,
	searchTier,
	type PickerModel,
} from "./domain.ts";
import { favoriteIdentities, favoritesError } from "./favorites.ts";

type PickerScope = { kind: "all" } | { kind: "favorites" } | { kind: "provider"; provider: string };
const scopeLabel = (scope: PickerScope): string =>
	scope.kind === "provider" ? scope.provider : scope.kind === "favorites" ? "Favorites" : "All";

type Options = {
	models: readonly PickerModel[];
	current?: PickerModel;
	scoped: boolean;
	vimMode?: boolean;
	favorites?: readonly string[];
	favoriteError?: string;
	onToggleFavorite?: (model: PickerModel) => readonly string[];
	theme: Pick<Theme, "fg" | "bg" | "bold">;
	keybindings: KeybindingsManager;
	/** Available overlay height, after host insets/caps. render(width) owns layout width. */
	getHeight: () => number;
	/** Raw terminal dimensions, used only to reject input before a resize repaint. */
	getWidth?: () => number;
	getTerminalHeight?: () => number;
	onChange: () => void;
	onSelect: (model: PickerModel) => void;
	onCancel: () => void;
};

// Registry labels are data, never terminal control sequences or additional lines.
const text = (value: string): string => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
/** Compact context size for the row badge: 128000 → "128k", 1048576 → "1M". */
export const contextLabel = (tokens: number | undefined): string => {
	if (!tokens || tokens <= 0) return "";
	if (tokens >= 1e6) return `${Number((tokens / 1e6).toFixed(1))}M`;
	return `${Math.round(tokens / 1000)}k`;
};
// Retain the viewport, moving only enough to reveal selection or clamp a resized/tail page.
const windowStart = (offset: number, index: number, length: number, rows: number): number => {
	const start = Math.max(0, Math.min(offset, length - rows));
	return index < start ? index : index >= start + rows ? index - rows + 1 : start;
};

export class ModelPickerComponent implements Component, Focusable {
	private readonly options: Options;
	private readonly input = new Input({ prompt: "" });
	private matches: PickerModel[];
	private results: PickerModel[];
	private counts: Map<string, number>;
	private scope: PickerScope = { kind: "all" };
	private readonly scopes: PickerScope[];
	private pane: "providers" | "models" = "models";
	private selected = 0;
	private pageSize = 8;
	private disposed = false;
	private usable = false;
	private renderedTerminalWidth: number | undefined;
	private renderedTerminalHeight: number | undefined;
	private renderedHeight = 0;
	private resultOffset = 0;
	private providerOffset = 0;
	private visibleSelection: string | undefined;
	private _focused = false;
	private mode: "normal" | "search" = "normal";
	private paste: "search" | "ignore" | undefined;
	private pasteTail = "";
	private favorites: readonly string[];
	private favoriteIds: Map<string, number>;
	private favoriteError: string | undefined;

	constructor(options: Options) {
		this.options = options;
		this.favorites = options.favorites ?? [];
		this.favoriteIds = favoriteIdentities(this.favorites);
		this.favoriteError = options.favoriteError;
		this.matches = orderModels(options.models, this.favorites, options.current);
		this.results = this.matches;
		this.counts = providerCounts(options.models, this.matches);
		this.scopes = [
			this.scope,
			{ kind: "favorites" },
			...[...this.counts.keys()].map((provider): PickerScope => ({ kind: "provider", provider })),
		];
		const currentIndex = this.results.findIndex(
			(model) => options.current && modelKey(model) === modelKey(options.current),
		);
		const favoriteIndex = this.results.findIndex((model) => this.isFavorite(model));
		this.selected =
			currentIndex >= 0 && this.isFavorite(this.results[currentIndex])
				? currentIndex
				: favoriteIndex >= 0
					? favoriteIndex
					: Math.max(0, currentIndex);
	}

	private isFavorite(model: PickerModel): boolean {
		return this.favoriteIds.has(modelKey(model));
	}

	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value && (!this.options.vimMode || this.mode === "search");
	}
	private setMode(mode: "normal" | "search"): void {
		this.mode = mode;
		this.focused = this._focused;
	}
	getQuery(): string {
		return this.input.getValue();
	}
	getSelectedModel(): PickerModel | undefined {
		return this.results[this.selected];
	}
	getScope(): PickerScope {
		return this.scope;
	}
	getPane(): "providers" | "models" {
		return this.pane;
	}

	handleInput(data: string): void {
		if (this.disposed) return;
		const kb = this.options.keybindings;
		const usable =
			this.usable &&
			this.options.getHeight() === this.renderedHeight &&
			this.options.getWidth?.() === this.renderedTerminalWidth &&
			this.options.getTerminalHeight?.() === this.renderedTerminalHeight;
		// Pi's StdinBuffer delivers a complete start marker. Keep all subsequent paste
		// chunks (including split end markers and control keys) out of command routing.
		if (this.options.vimMode && (this.paste || data.includes("\x1b[200~"))) {
			if (!this.paste) this.paste = usable && this.mode === "search" ? "search" : "ignore";
			if (this.paste === "search" && !usable) {
				// Reset Input's pending paste without inserting it after a stale/tiny frame.
				this.input.handleInput("\x1b[200~\x1b[201~");
				this.paste = "ignore";
			}
			if (this.paste === "search") this.editQuery(data);
			const end = (this.pasteTail + data).includes("\x1b[201~");
			this.pasteTail = end ? "" : (this.pasteTail + data).slice(-5);
			if (end) this.paste = undefined;
			this.invalidate();
			this.options.onChange();
			return;
		}
		const decoded = decodeKittyPrintable(data) ?? data;
		// Pi's decoder also returns DEL/C1 controls and U+E046 for Kitty keypad Enter.
		// Reject that functional event, not arbitrary Unicode or literal private-use text.
		const keypadEnter =
			decoded === "\ue046" && (matchesKey(data, "enter") || matchesKey(data, "shift+enter"));
		const printable =
			!keypadEnter && /^[^\x00-\x1f\x7f-\x9f]+$/u.test(decoded) ? decoded : undefined;
		// Never navigate or save an invisible layout; Escape remains available to leave.
		if (!usable) {
			if (
				this.options.vimMode &&
				this.mode === "search" &&
				printable === undefined &&
				(matchesKey(data, "escape") ||
					matchesKey(data, "enter") ||
					kb.matches(data, "tui.select.cancel") ||
					kb.matches(data, "tui.select.confirm"))
			) {
				this.setMode("normal");
				this.invalidate();
				this.options.onChange();
			} else if (
				!(this.options.vimMode && this.mode === "search" && printable !== undefined) &&
				kb.matches(data, "tui.select.cancel")
			) {
				this.dispose();
				this.options.onCancel();
			}
			return;
		}
		if (this.options.vimMode && this.mode === "normal" && matchesKey(data, "/"))
			this.setMode("search");
		else if (this.options.vimMode && this.mode === "normal" && matchesKey(data, "j")) this.move(1);
		else if (this.options.vimMode && this.mode === "normal" && matchesKey(data, "k")) this.move(-1);
		else if (this.options.vimMode && this.mode === "normal" && matchesKey(data, "h"))
			this.pane = "providers";
		else if (this.options.vimMode && this.mode === "normal" && matchesKey(data, "l"))
			this.pane = "models";
		else if (this.options.vimMode && this.mode === "search" && printable !== undefined) {
			// Paste framing bypasses Input's own global printable cancel remaps too.
			this.editQuery(`\x1b[200~${printable}\x1b[201~`);
		} else if (
			this.options.vimMode &&
			this.mode === "search" &&
			(matchesKey(data, "left") || matchesKey(data, "right"))
		) {
			this.editSearchCursor(data);
		} else if (
			this.options.vimMode &&
			this.mode === "search" &&
			(matchesKey(data, "enter") ||
				matchesKey(data, "escape") ||
				kb.matches(data, "tui.select.confirm") ||
				kb.matches(data, "tui.select.cancel"))
		) {
			this.setMode("normal");
		} else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			this.pane = this.pane === "models" ? "providers" : "models";
		} else if (kb.matches(data, "tui.select.cancel")) {
			if (this.getQuery()) {
				this.input.setValue("");
				this.filter(true);
			} else {
				this.dispose();
				this.options.onCancel();
				return;
			}
		} else if (kb.matches(data, "tui.select.confirm")) {
			if (this.pane === "providers") this.pane = "models";
			else {
				const model = this.getSelectedModel();
				if (model && this.visibleSelection === modelKey(model)) {
					this.dispose();
					this.options.onSelect(model);
					return;
				}
			}
		} else if (kb.matches(data, "tui.select.up")) this.move(-1);
		else if (kb.matches(data, "tui.select.down")) this.move(1);
		else if (kb.matches(data, "tui.select.pageUp")) this.move(-this.pageSize, true);
		else if (kb.matches(data, "tui.select.pageDown")) this.move(this.pageSize, true);
		else if (matchesKey(data, "ctrl+f")) {
			const model = this.getSelectedModel();
			if (
				this.pane === "models" &&
				model &&
				this.visibleSelection === modelKey(model) &&
				this.options.onToggleFavorite
			) {
				try {
					this.favorites = this.options.onToggleFavorite(model);
					this.favoriteIds = favoriteIdentities(this.favorites);
					this.favoriteError = undefined;
					// Refresh membership only. Re-ranking is reserved for query/scope changes or reopen.
					if (this.scope.kind === "favorites") {
						this.results = this.matches.filter((item) => this.isFavorite(item));
						const index = this.results.findIndex((item) => modelKey(item) === modelKey(model));
						this.selected =
							index >= 0 ? index : Math.max(0, Math.min(this.selected, this.results.length - 1));
					}
					this.visibleSelection = undefined;
				} catch (error) {
					this.favoriteError = favoritesError(error);
				}
			}
		} else if (!this.options.vimMode || this.mode === "search") {
			// Left/right, home/end and deletion stay with Pi's Input while searching.
			this.editQuery(data);
		}
		this.invalidate();
		this.options.onChange();
	}

	private editSearchCursor(data: string): void {
		const original = getKeybindings();
		// Input checks global select.cancel before its editor bindings (not select.confirm).
		// Alternate cursor keys can also be remapped. Suppress only cancel, synchronously,
		// without changing the original manager or spanning filtering/render callbacks.
		const editing = new (class extends KeybindingsManager {
			override matches(event: string, action: Keybinding): boolean {
				return action !== "tui.select.cancel" && original.matches(event, action);
			}
		})({});
		const previous = this.getQuery();
		setKeybindings(editing);
		try {
			this.input.handleInput(data);
		} finally {
			setKeybindings(original);
		}
		if (previous !== this.getQuery()) this.filter(true);
	}

	private editQuery(data: string): void {
		const previous = this.getQuery();
		this.input.handleInput(data);
		if (previous !== this.getQuery()) this.filter(true);
	}

	private filter(queryChanged: boolean): void {
		const previous = this.getSelectedModel();
		this.matches = searchModels(
			orderModels(this.options.models, this.favorites, this.options.current),
			this.getQuery(),
			this.favorites,
		);
		this.counts = providerCounts(this.options.models, this.matches);
		const scope = this.scope;
		this.results =
			scope.kind === "all"
				? this.matches
				: this.matches.filter((model) =>
						scope.kind === "favorites" ? this.isFavorite(model) : model.provider === scope.provider,
					);
		const index = previous
			? this.results.findIndex((model) => modelKey(model) === modelKey(previous))
			: -1;
		// Keep identity while navigating scopes; a stronger search tier wins over a weak old highlight.
		this.selected =
			index >= 0 &&
			(!queryChanged ||
				searchTier(this.results[index], this.getQuery()) ===
					searchTier(this.results[0], this.getQuery()))
				? index
				: 0;
		this.resultOffset = 0;
		this.visibleSelection = undefined;
	}

	private move(delta: number, page = false): void {
		const providers = this.scopes;
		const length = this.pane === "providers" ? providers.length : this.results.length;
		if (!length) return;
		const current = this.pane === "providers" ? providers.indexOf(this.scope) : this.selected;
		const next = page
			? Math.max(0, Math.min(length - 1, current + delta))
			: (current + delta + length) % length;
		if (this.pane === "providers" && next !== current) {
			this.scope = providers[next];
			this.filter(false);
		} else if (this.pane === "models") this.selected = next;
	}

	render(width: number): string[] {
		this.usable = false;
		// Overlay width is not terminal width. Guard stale input against raw terminal dimensions.
		this.renderedTerminalWidth = this.options.getWidth?.();
		this.renderedTerminalHeight = this.options.getTerminalHeight?.();
		this.renderedHeight = this.options.getHeight();
		this.visibleSelection = undefined;
		if (width <= 0) return [];
		const height = Math.max(1, Math.min(22, Math.floor(this.renderedHeight)));
		const { theme, keybindings: kb } = this.options;
		const clip = (line: string, size = width) => truncateToWidth(line, Math.max(0, size), "");
		const fill = (line: string, size: number) => {
			const value = clip(line, size);
			return value + " ".repeat(Math.max(0, size - visibleWidth(value)));
		};
		const availableKey = (key: string) =>
			!this.options.vimMode || !["j", "k", "h", "l", "/"].includes(key);
		const confirmKey = kb.getKeys("tui.select.confirm").find(availableKey) ?? "unbound";
		const cancelKey = kb.getKeys("tui.select.cancel").find(availableKey) ?? "unbound";
		const cancelName = cancelKey === "escape" ? "Esc" : cancelKey;
		const confirmName = confirmKey === "enter" ? "Enter" : confirmKey;
		const cancelHint = `${cancelName} ${this.getQuery() ? "clear" : "close"}`;
		const confirmHint = `${confirmName} ${this.pane === "providers" ? "back" : "save"}`;
		const searching = this.options.vimMode && this.mode === "search";
		const framed = width >= 24 && height >= 9;
		const contentWidth = width - (framed ? 4 : 0);
		const twoPane = width >= 64 && height >= 8;
		const footerBudget = framed && height >= 10 ? 2 : 1;
		// Pack whole hints, with primary actions first; never truncate a binding or its action.
		const normalFooter =
			visibleWidth(`${confirmHint} · ${cancelHint}`) <= contentWidth
				? [`${confirmHint} · ${cancelHint}`]
				: visibleWidth(`${confirmHint} ${cancelHint}`) <= contentWidth
					? [`${confirmHint} ${cancelHint}`]
					: [confirmHint, cancelHint];
		const searchFooter = ["Enter/Esc navigate"];
		const footerLines = searching ? searchFooter : normalFooter;
		const vimFooterRows = Math.max(footerBudget, normalFooter.length, searchFooter.length);
		const hints =
			this.options.vimMode && !searching
				? ["/ search", "j/k move", "h/l pane", "Tab pane"]
				: ["Tab pane"];
		if (
			this.options.onToggleFavorite &&
			this.pane === "models" &&
			!(["up", "down", "pageUp", "pageDown", "confirm", "cancel"] as const).some((action) =>
				kb.matches("\x06", `tui.select.${action}`),
			)
		)
			hints.push("Ctrl+F favorite");
		for (const hint of hints) {
			const next = `${footerLines.at(-1)} · ${hint}`;
			if (visibleWidth(next) <= contentWidth) footerLines[footerLines.length - 1] = next;
			else if (footerLines.length < footerBudget && visibleWidth(hint) <= contentWidth)
				footerLines.push(hint);
		}
		// Mode transitions never change body capacity or the centered frame's height.
		if (this.options.vimMode) while (footerLines.length < vimFooterRows) footerLines.push("");
		// The header is just the search field after a chevron. A single pane names its scope first,
		// and a scoped catalogue or a favorites error is noted beside it.
		const compactError = !!this.favoriteError && (!framed || contentWidth < 60);
		const titleLine = [
			[
				!twoPane && this.pane === "models" ? theme.bold(text(scopeLabel(this.scope))) : "",
				this.options.scoped ? theme.fg("muted", "[session]") : "",
			]
				.filter(Boolean)
				.join(" "),
			this.favoriteError && !compactError ? theme.fg("warning", text(this.favoriteError)) : "",
		]
			.filter(Boolean)
			.join(theme.fg("dim", " · "));
		const searchLabel = compactError
			? theme.fg("warning", "Favorites error: ")
			: theme.fg("accent", "❯ ");
		// The title and the search field share one line when the field keeps room to type;
		// narrow pickers put the search on its own line.
		const inline =
			!titleLine || visibleWidth(titleLine) + 2 + visibleWidth(searchLabel) + 12 <= contentWidth;
		const lead = titleLine && inline ? `${titleLine}  ${searchLabel}` : searchLabel;
		const search = lead + this.input.render(Math.max(1, contentWidth - visibleWidth(lead)))[0];
		const header = inline ? [search] : [clip(titleLine, contentWidth), search];
		const overhead = header.length + footerLines.length + (framed ? 4 : 0);
		if (
			width < 20 ||
			height < overhead + 1 ||
			footerLines.some((line) => visibleWidth(line) > contentWidth)
		) {
			return [
				theme.fg("warning", clip("Resize required")),
				...(height > 1
					? [theme.fg("dim", clip(`${cancelKey === "escape" ? "Esc" : cancelKey} close`))]
					: []),
			];
		}
		this.usable = true;
		const bordered = (line: string) =>
			theme.fg("border", "│") + " " + fill(line, contentWidth) + " " + theme.fg("border", "│");
		const lines: string[] = [];
		if (framed) lines.push(theme.fg("border", `╭${"─".repeat(width - 2)}╮`));
		for (const line of header) lines.push(framed ? bordered(line) : clip(line));
		// Catalogue-based height is stable even when Favorites empties or counts change.
		const rows = Math.max(
			1,
			Math.min(12, height - overhead, Math.max(this.options.models.length, this.scopes.length)),
		);
		this.pageSize = rows;
		const providers = this.scopes;
		this.providerOffset = windowStart(
			this.providerOffset,
			providers.indexOf(this.scope),
			providers.length,
			rows,
		);
		this.resultOffset = windowStart(this.resultOffset, this.selected, this.results.length, rows);
		const providerWidth = twoPane ? Math.min(22, Math.floor(contentWidth / 3)) : contentWidth;
		const rule = (top: boolean) => {
			if (!twoPane) return theme.fg("border", `├${"─".repeat(width - 2)}┤`);
			const left = providerWidth + 2,
				right = width - left - 3;
			return (
				theme.fg("border", "├") +
				theme.fg(!top && this.pane === "providers" ? "borderAccent" : "border", "─".repeat(left)) +
				theme.fg("borderMuted", top ? "┬" : "┴") +
				theme.fg(!top && this.pane === "models" ? "borderAccent" : "border", "─".repeat(right)) +
				theme.fg("border", "┤")
			);
		};
		if (framed) lines.push(rule(true));
		const providerLine = (index: number): string => {
			if (index >= providers.length) return "";
			const provider = providers[index];
			const active = provider === this.scope;
			const count =
				provider.kind === "all"
					? this.matches.length
					: provider.kind === "favorites"
						? this.matches.filter((model) => this.isFavorite(model)).length
						: this.counts.get(provider.provider);
			const suffix = ` (${count})`;
			const name = truncateToWidth(
				`${active ? "› " : "  "}${text(scopeLabel(provider))}`,
				Math.max(0, providerWidth - visibleWidth(suffix)),
				"…",
			);
			return active
				? theme.fg("accent", theme.bold(name + suffix))
				: theme.fg("text", name) + theme.fg("dim", suffix);
		};
		const modelWidth = twoPane ? contentWidth - providerWidth - 3 : contentWidth;
		const rowLabel = (model: PickerModel) =>
			text(this.scope.kind === "provider" ? model.id : modelLabel(model));
		// Badges (context size, reasoning) take 13 columns; drop them rather than squeeze names
		// below 32 columns unless every visible name still fits beside them.
		const longest = Math.max(
			0,
			...this.results
				.slice(this.resultOffset, this.resultOffset + rows)
				.map((model) => visibleWidth(rowLabel(model))),
		);
		const badgeColumn = modelWidth - 5 - 13 >= Math.min(32, longest);
		const modelLine = (index: number, size: number): string => {
			const model = this.results[index];
			if (!model)
				return index === 0
					? clip(
							theme.fg(
								"warning",
								this.scope.kind === "favorites" &&
									!this.options.models.some((item) => this.isFavorite(item))
									? "No favorites yet"
									: this.options.models.length
										? "No matching models"
										: "No models available",
							),
							size,
						)
					: "";
			const current = this.options.current && modelKey(model) === modelKey(this.options.current);
			const active = index === this.selected && this.pane === "models";
			// Columns: marker, favorite, current, name (ellipsized), then right-aligned badges.
			const prefix =
				(active ? theme.fg("accent", "›") : " ") +
				` ${this.isFavorite(model) ? "★" : " "}${current ? "*" : " "} `;
			const badges = `${model.reasoning ? "think" : "     "} ${contextLabel(model.contextWindow).padStart(5)}`;
			const labelWidth = badgeColumn ? size - 5 - badges.length - 2 : size - 5;
			const label = truncateToWidth(rowLabel(model), Math.max(0, labelWidth), "…");
			const name = active
				? theme.bold(theme.fg("accent", label))
				: current
					? theme.fg("success", label)
					: theme.fg("text", label);
			return clip(
				prefix +
					(badgeColumn
						? name +
							" ".repeat(Math.max(0, labelWidth - visibleWidth(label) + 2)) +
							theme.fg(active ? "muted" : "dim", badges)
						: name),
				size,
			);
		};
		for (let row = 0; row < rows; row++) {
			const body = twoPane
				? fill(providerLine(this.providerOffset + row), providerWidth) +
					theme.fg("borderMuted", " │ ") +
					modelLine(this.resultOffset + row, modelWidth)
				: this.pane === "providers"
					? providerLine(this.providerOffset + row)
					: modelLine(this.resultOffset + row, contentWidth);
			lines.push(framed ? bordered(body) : clip(body));
		}
		if (framed) lines.push(rule(false));
		// Dim hints with the key in bold: "**Enter** save · **Esc** close".
		const footer = (line: string) =>
			theme.fg(
				"dim",
				line
					.split(" · ")
					.map((hint) => hint.replace(/^\S+/, (key) => theme.bold(key)))
					.join(" · "),
			);
		lines.push(...footerLines.map((line) => (framed ? bordered(footer(line)) : footer(line))));
		if (framed) lines.push(theme.fg("border", `╰${"─".repeat(width - 2)}╯`));
		if (this.pane === "models" && this.getSelectedModel())
			this.visibleSelection = modelKey(this.getSelectedModel()!);
		return lines.map((line) => clip(line));
	}

	invalidate(): void {
		this.input.invalidate();
	}
	dispose(): void {
		this.disposed = true;
		this.focused = false;
	}
}
