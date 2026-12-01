import { type SelectItem, SelectList, type SgrMouseEvent } from "../index";
import { getSelectListTheme, theme } from "../theme/theme";
import { OverlayPanel, PanelDivider, PanelRows } from "../chrome/overlay-box";
import { routeSelectListMouseWithTopBorder } from "../chrome/select-list-mouse-routing";
import type { DescribeContext, NativeNode, NativeUiEvent } from "../native/node";
import { type SelectPickerOptions, SelectListSheet } from "../native/picker";

/**
 * Picker options for a theme list (this selector and the settings theme
 * submenu): a swatch `mark` seeded by the theme id, the current theme dotted,
 * `Apply ⏎`. Moving the selection previews through the list's `onSelectionChange`.
 */
export function themePickerOptions(title: string, current: string): SelectPickerOptions {
	return {
		title,
		icon: "ink",
		noun: "themes",
		searchable: true,
		current: [current],
		confirm: "Apply",
		decorate: item => ({ mark: { text: item.value.slice(0, 2), seed: item.value } }),
	};
}

/**
 * Component that renders a theme selector.
 * Themes must be pre-loaded and passed to the constructor.
 */
export class ThemeSelectorComponent extends OverlayPanel {
	#selectList: SelectList;
	#sheet: SelectListSheet;
	#onPreview: (themeName: string) => void;

	constructor(
		currentTheme: string,
		themes: string[],
		onSelect: (themeName: string) => void,
		onCancel: () => void,
		onPreview: (themeName: string) => void,
	) {
		const ascii = theme.getSymbolPreset() === "ascii";
		const marsMark = ascii ? "*" : theme.symbol("icon.mars") || "◉";
		super(`${marsMark} Theme`, "omp.overlay.theme");
		this.#onPreview = onPreview;

		const marsPriority: Record<string, number> = {
			"mars-obsidian": 0,
			"mars-alabaster": 1,
			dark: 2,
			light: 3,
		};
		const orderedThemes = [...themes].sort((a, b) => {
			const pa = marsPriority[a];
			const pb = marsPriority[b];
			if (pa !== undefined && pb !== undefined) return pa - pb;
			if (pa !== undefined) return -1;
			if (pb !== undefined) return 1;
			return 0;
		});

		// Create select items from provided themes with Mars brand themes pinned first
		const themeItems: SelectItem[] = orderedThemes.map(name => {
			const marsTag =
				name === "mars-obsidian" || name === "dark"
					? `${marsMark} Mars dark · Obsidian`
					: name === "mars-alabaster" || name === "light"
						? `${marsMark} Mars light · Alabaster`
						: undefined;
			const description =
				name === currentTheme
					? marsTag
						? `(current · ${marsTag})`
						: "(current)"
					: marsTag
						? `(${marsTag})`
						: undefined;
			return {
				value: name,
				label: name,
				description,
			};
		});

		// Create selector with Mars terracotta left focus rail on the selected row
		const baseTheme = getSelectListTheme();
		const focusRail = ascii ? "| " : "▎ ";
		this.#selectList = new SelectList(themeItems, 10, {
			...baseTheme,
			selectedPrefix: () => theme.bold(theme.fg("accent", focusRail)),
		});

		// Preselect current theme
		const currentIndex = orderedThemes.indexOf(currentTheme);
		if (currentIndex !== -1) {
			this.#selectList.setSelectedIndex(currentIndex);
		}

		this.#selectList.onSelect = item => {
			onSelect(item.value);
		};

		this.#selectList.onCancel = () => {
			onCancel();
		};

		this.#selectList.onSelectionChange = item => {
			this.#onPreview(item.value);
		};

		this.addChild(this.#selectList);
		this.addChild(new PanelDivider());
		const footer = new PanelRows();
		footer.setHeight(1);
		const sep = theme.fg("borderMuted", ascii ? " | " : " · ");
		const hint = [
			`${theme.bold(theme.fg("text", ascii ? "Up/Dn" : "↑↓"))} ${theme.fg("dim", "preview")}`,
			`${theme.bold(theme.fg("text", "Enter"))} ${theme.fg("dim", "apply")}`,
			`${theme.bold(theme.fg("text", "Esc"))} ${theme.fg("dim", "cancel")}`,
		].join(sep);
		footer.setLines([hint]);
		this.addChild(footer);
		// The picker checks the current theme, so its "(current)" text stays in the terminal list.
		const options = themePickerOptions("Theme", currentTheme);
		this.#sheet = new SelectListSheet(this.#selectList, {
			...options,
			decorate: item => ({ ...options.decorate?.(item), detail: "" }),
		});
	}

	override describe(cx: DescribeContext): NativeNode | null {
		return cx.supports("picker") ? this.#sheet.describe() : super.describe(cx);
	}

	/** Picker pointer events drive the list exactly as its keys do. */
	handleNativeEvent(event: NativeUiEvent): void {
		this.#sheet.handle(event);
	}

	getSelectList(): SelectList {
		return this.#selectList;
	}

	routeMouse(event: SgrMouseEvent, line: number, col: number): void {
		routeSelectListMouseWithTopBorder(this.#selectList, event, line, col);
	}
}
