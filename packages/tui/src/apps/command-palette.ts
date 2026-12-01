import { bottomBorder, divider, row, topBorder } from "../chrome/overlay-box";
import { fuzzyFilter } from "../fuzzy";
import { matchesKey } from "../keys";
import { padToWidth } from "../render/utils";
import { theme } from "../theme/index";
import type { Component } from "../tui";
import { replaceTabs, truncateToWidth, visibleWidth } from "../utils";

/** One selectable entry in the unified Mars command palette. */
export interface CommandPaletteItem {
	/** Stable identifier returned to the caller on selection. */
	id: string;
	/** Primary command or action label (e.g. "/doctor", "/theme"). */
	label: string;
	/** Grouping badge (e.g. "Session", "Modes", "Skill", "Shortcut"). */
	category: string;
	/** Short description or live dynamic status. */
	description?: string;
	/** Optional keybinding hint shown right-aligned. */
	shortcut?: string;
	/** Additional search terms (aliases, subcommands) matched during filtering. */
	keywords?: readonly string[];
}

export interface CommandPaletteOptions {
	title?: string;
	placeholder?: string;
	maxVisible?: number;
	onSelect: (item: CommandPaletteItem) => void;
	onCancel: () => void;
}

const DEFAULT_MAX_VISIBLE = 12;

function buildSearchText(item: CommandPaletteItem): string {
	const parts = [item.label, item.category];
	if (item.description) parts.push(item.description);
	if (item.shortcut) parts.push(item.shortcut);
	if (item.keywords && item.keywords.length > 0) parts.push(...item.keywords);
	return parts.join(" ");
}

function isPrintableInput(data: string): boolean {
	if (!data || data.startsWith("\x1b")) return false;
	for (const ch of data) {
		const code = ch.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) return false;
	}
	return true;
}

/**
 * Fuzzy-searchable command palette modal over slash commands, skills,
 * extensions, and keybinding actions.
 */
export class CommandPaletteComponent implements Component {
	#items: readonly CommandPaletteItem[];
	#filtered: CommandPaletteItem[];
	#query = "";
	#selectedIndex = 0;
	#scrollOffset = 0;
	#title: string;
	#placeholder: string;
	#maxVisible: number;
	#onSelect: (item: CommandPaletteItem) => void;
	#onCancel: () => void;

	constructor(items: readonly CommandPaletteItem[], options: CommandPaletteOptions) {
		this.#items = items;
		this.#filtered = [...items];
		this.#title = options.title ?? "Command Palette";
		this.#placeholder = options.placeholder ?? "Type to search commands, skills, or shortcuts…";
		this.#maxVisible = Math.max(1, options.maxVisible ?? DEFAULT_MAX_VISIBLE);
		this.#onSelect = options.onSelect;
		this.#onCancel = options.onCancel;
	}

	get query(): string {
		return this.#query;
	}

	get filteredItems(): readonly CommandPaletteItem[] {
		return this.#filtered;
	}

	get selectedItem(): CommandPaletteItem | undefined {
		return this.#filtered[this.#selectedIndex];
	}

	setQuery(query: string): void {
		this.#query = query;
		this.#refilter();
	}

	#refilter(): void {
		const trimmed = this.#query.trim();
		this.#filtered = trimmed ? fuzzyFilter([...this.#items], trimmed, buildSearchText) : [...this.#items];
		this.#selectedIndex = 0;
		this.#scrollOffset = 0;
	}

	#moveSelection(delta: number): void {
		if (this.#filtered.length === 0) return;
		const len = this.#filtered.length;
		this.#selectedIndex = (((this.#selectedIndex + delta) % len) + len) % len;
		if (this.#selectedIndex < this.#scrollOffset) {
			this.#scrollOffset = this.#selectedIndex;
		} else if (this.#selectedIndex >= this.#scrollOffset + this.#maxVisible) {
			this.#scrollOffset = this.#selectedIndex - this.#maxVisible + 1;
		}
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.#onCancel();
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			const selected = this.#filtered[this.#selectedIndex];
			if (selected) this.#onSelect(selected);
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
			this.#moveSelection(-1);
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
			this.#moveSelection(1);
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.#moveSelection(-this.#maxVisible);
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.#moveSelection(this.#maxVisible);
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			if (this.#query.length > 0) this.setQuery("");
			return;
		}
		if (matchesKey(data, "backspace")) {
			if (this.#query.length > 0) {
				const chars = [...this.#query];
				chars.pop();
				this.setQuery(chars.join(""));
			}
			return;
		}
		if (isPrintableInput(data)) {
			this.setQuery(this.#query + data);
		}
	}

	#formatKeycapHint(entries: ReadonlyArray<readonly [string, string]>, ascii: boolean): string {
		const sep = theme.fg("borderMuted", ascii ? " | " : " · ");
		return entries
			.map(([key, action]) => `${theme.bold(theme.fg("text", key))} ${theme.fg("dim", action)}`)
			.join(sep);
	}

	render(width: number): string[] {
		const safeWidth = Math.max(20, Math.trunc(width));
		const innerWidth = Math.max(1, safeWidth - 4);
		const ascii = theme.getSymbolPreset() === "ascii";
		const marsMark = ascii ? "*" : theme.symbol("icon.mars") || "◉";
		const focusRail = ascii ? "| " : "▎ ";
		const lines: string[] = [];

		const countLabel = `${this.#filtered.length}/${this.#items.length}`;
		const titleText =
			this.#title === "Command Palette" ? `${marsMark} COMMAND PALETTE` : `${marsMark} ${this.#title}`;
		lines.push(topBorder(safeWidth, `${titleText} · ${countLabel}`, "borderAccent"));

		const promptPrefix = theme.bold(theme.fg("accent", ascii ? "> " : "› "));
		const queryText = this.#query
			? theme.fg("text", replaceTabs(this.#query))
			: theme.fg("dim", replaceTabs(this.#placeholder));
		lines.push(row(truncateToWidth(`${promptPrefix}${queryText}`, innerWidth), safeWidth, "borderAccent"));
		lines.push(divider(safeWidth));

		if (this.#filtered.length === 0) {
			lines.push(row(theme.fg("muted", "No matching commands."), safeWidth));
		} else {
			const visibleEnd = Math.min(this.#filtered.length, this.#scrollOffset + this.#maxVisible);
			for (let i = this.#scrollOffset; i < visibleEnd; i++) {
				const item = this.#filtered[i]!;
				const isSelected = i === this.#selectedIndex;
				const pointer = isSelected ? theme.fg("accent", focusRail) : "  ";
				const labelRaw = replaceTabs(item.label);
				const labelText = isSelected ? theme.bold(theme.fg("accent", labelRaw)) : theme.fg("text", labelRaw);
				const categoryBadge = isSelected
					? theme.fg("accent", `[${replaceTabs(item.category)}]`)
					: theme.fg("muted", `[${replaceTabs(item.category)}]`);
				const shortcutText = item.shortcut ? theme.fg("dim", replaceTabs(item.shortcut)) : "";
				const descRaw = item.description ? replaceTabs(item.description) : "";

				const leftBase = `${pointer}${labelText} ${categoryBadge}`;
				const shortcutWidth = shortcutText ? visibleWidth(shortcutText) + 1 : 0;
				const remainingForDesc = innerWidth - visibleWidth(leftBase) - shortcutWidth - 2;

				let line = leftBase;
				if (descRaw && remainingForDesc > 4) {
					const descClipped = truncateToWidth(descRaw, remainingForDesc);
					line += `  ${theme.fg(isSelected ? "text" : "dim", descClipped)}`;
				}
				if (shortcutText) {
					const gap = Math.max(1, innerWidth - visibleWidth(line) - visibleWidth(shortcutText));
					line = `${line}${" ".repeat(gap)}${shortcutText}`;
				}
				const clipped = truncateToWidth(line, innerWidth);
				lines.push(row(isSelected ? theme.bg("selectedBg", padToWidth(clipped, innerWidth)) : clipped, safeWidth));
			}
		}

		lines.push(divider(safeWidth));
		const footer = this.#formatKeycapHint(
			[
				[ascii ? "Up/Dn" : "↑↓", "move"],
				["Enter", "run"],
				["Ctrl+U", "clear"],
				["Esc", "close"],
			],
			ascii,
		);
		lines.push(row(truncateToWidth(footer, innerWidth), safeWidth));
		lines.push(bottomBorder(safeWidth, "borderAccent"));

		return lines;
	}

	invalidate(): void {}
}
