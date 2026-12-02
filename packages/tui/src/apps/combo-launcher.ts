import { bottomBorder, divider, row, splitBodyWidth, splitRow, topBorder } from "../chrome/overlay-box";
import { fuzzyFilter } from "../fuzzy";
import { extractPrintableText, matchesKey } from "../keys";
import { padToWidth } from "../render/utils";
import { theme } from "../theme/index";
import type { Component } from "../tui";
import { replaceTabs, truncateToWidth, visibleWidth } from "../utils";

export type ComboLauncherSource = "global" | "project";
export type ComboMaxRetries = number | "unlimited";

export interface ComboModelChoice {
	readonly selector: string;
	readonly label: string;
	readonly provider: string;
	readonly active?: boolean;
}

export interface ComboCreateDraft {
	readonly name: string;
	readonly primary: string;
	readonly fallbacks: readonly string[];
	readonly scope: ComboLauncherSource;
	readonly maxRetries?: ComboMaxRetries;
}

export interface ComboLauncherItem {
	readonly name: string;
	readonly source: ComboLauncherSource;
	readonly description: string;
	readonly summary?: string;
	readonly primary?: string;
	readonly fallbacks?: readonly string[];
	readonly maxRetries?: ComboMaxRetries;
	readonly tags?: readonly string[];
	readonly previewLines: readonly string[];
}

export interface ComboLauncherOptions {
	readonly items: readonly ComboLauncherItem[];
	readonly title?: string;
	readonly maxVisible?: number;
	readonly availableModels?: readonly ComboModelChoice[];
	readonly initialMode?: "list" | "create" | "edit";
	readonly initialEditName?: string;
	readonly onRun: (item: ComboLauncherItem, options: { dryRun: boolean }) => void;
	readonly onTest?: (item: ComboLauncherItem) => Promise<string> | string;
	readonly onCreate?: (
		draft: ComboCreateDraft,
	) => Promise<ComboLauncherItem | null | void> | ComboLauncherItem | null | void;
	readonly onEdit?: (
		original: ComboLauncherItem,
		draft: ComboCreateDraft,
	) => Promise<ComboLauncherItem | null | void> | ComboLauncherItem | null | void;
	readonly onRename?: (
		item: ComboLauncherItem,
		newName: string,
	) => Promise<ComboLauncherItem | null | void> | ComboLauncherItem | null | void;
	readonly onDelete?: (item: ComboLauncherItem) => boolean | void;
	readonly onClose: () => void;
}

export type ComboRowAction = "activate" | "edit" | "test" | "rename" | "delete";

type LauncherMode = "list" | "create" | "edit" | "rename";
type CreateStep = 1 | 2 | 3;
type Step3Focus = "name" | "retries" | "scope";

const STEP3_FIELDS: readonly Step3Focus[] = ["name", "retries", "scope"];
const RETRY_PRESETS: readonly (ComboMaxRetries | undefined)[] = [undefined, 0, 3, 5, 10, 20, "unlimited"];

const DEFAULT_MAX_VISIBLE = 10;
const WIDE_SPLIT_MIN_COLS = 96;
const NARROW_PREVIEW_LINES = 5;
const COMBO_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function buildSearchText(item: ComboLauncherItem): string {
	const parts = [item.name, item.source, item.description];
	if (item.summary) parts.push(item.summary);
	if (item.tags && item.tags.length > 0) parts.push(...item.tags);
	return parts.join(" ");
}

function buildModelSearchText(model: ComboModelChoice): string {
	return `${model.selector} ${model.label} ${model.provider}`;
}

function shortModelName(selector: string): string {
	const slash = selector.indexOf("/");
	return slash >= 0 && slash < selector.length - 1 ? selector.slice(slash + 1) : selector;
}

/** Derive a valid default combo slug from a primary model selector. */
export function suggestComboSlug(selector: string): string {
	const raw = shortModelName(selector)
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^[^a-z0-9]+/, "")
		.replace(/-+/g, "-")
		.replace(/[-_]+$/, "");
	const base = (raw || "model").slice(0, 34).replace(/[-_]+$/, "") || "model";
	const slug = `${base}-combo`.slice(0, 40);
	return COMBO_NAME_RE.test(slug) ? slug : "my-combo";
}

/** Normalize typed printable text for combo slugs (lowercase, spaces -> '-', keep valid chars). */
function normalizeSlugChunk(text: string): string {
	return text
		.toLowerCase()
		.replace(/\s+/g, "-")
		.replace(/[^a-z0-9_-]/g, "");
}

/** Decode printable text from both plain UTF-8 input and Kitty CSI-u sequences. */
function decodePrintable(data: string): string | undefined {
	const kitty = extractPrintableText(data);
	if (kitty && kitty.length > 0) return kitty;
	if (!data || data.startsWith("\x1b")) return undefined;
	for (const ch of data) {
		const code = ch.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) return undefined;
	}
	return data;
}

/**
 * Interactive Mars Model Combos overlay — 100% arrow-key operable (`↑↓` select,
 * `←→` action/scope/fallback, `Enter` confirm, `Esc` back/close), with inline
 * 3-step creator wizard, inline rename, fuzzy search, and live preview.
 */
export class ComboLauncherComponent implements Component {
	#items: ComboLauncherItem[];
	#filtered: ComboLauncherItem[] = [];
	#query = "";
	/** Index in the combined list (0 = `+ New Model Combo` when creatable, else saved combos). */
	#rowIndex = 0;
	#scrollOffset = 0;
	#actionIndex = 0;
	#statusNotice: string | undefined;

	// Inline 3-step creator wizard state
	#mode: LauncherMode = "list";
	#createStep: CreateStep = 1;
	#step3Focus: Step3Focus = "name";
	#modelQuery = "";
	#filteredModels: ComboModelChoice[] = [];
	#modelSelectedIndex = 0;
	#modelScrollOffset = 0;
	#draftPrimary = "";
	#draftFallbacks: string[] = [];
	#draftName = "";
	#draftScope: ComboLauncherSource = "global";
	#draftMaxRetries: ComboMaxRetries | undefined = undefined;
	#wizardError: string | undefined;
	#saving = false;

	// Inline edit / rename state
	#editTarget: ComboLauncherItem | undefined;
	#renameTarget: ComboLauncherItem | undefined;
	#renameInput = "";
	#renameError: string | undefined;

	readonly #title: string;
	readonly #maxVisible: number;
	readonly #availableModels: readonly ComboModelChoice[];
	readonly #startedInWizard: boolean;
	readonly #onRun: (item: ComboLauncherItem, options: { dryRun: boolean }) => void;
	readonly #onTest?: (item: ComboLauncherItem) => Promise<string> | string;
	readonly #onCreate?: (
		draft: ComboCreateDraft,
	) => Promise<ComboLauncherItem | null | void> | ComboLauncherItem | null | void;
	readonly #onEdit?: (
		original: ComboLauncherItem,
		draft: ComboCreateDraft,
	) => Promise<ComboLauncherItem | null | void> | ComboLauncherItem | null | void;
	readonly #onRename?: (
		item: ComboLauncherItem,
		newName: string,
	) => Promise<ComboLauncherItem | null | void> | ComboLauncherItem | null | void;
	readonly #onDelete?: (item: ComboLauncherItem) => boolean | void;
	readonly #onClose: () => void;

	constructor(options: ComboLauncherOptions) {
		this.#items = [...options.items];
		this.#title = options.title ?? "Model Combos";
		this.#maxVisible = Math.max(1, options.maxVisible ?? DEFAULT_MAX_VISIBLE);
		this.#availableModels = options.availableModels ?? [];
		this.#onRun = options.onRun;
		this.#onTest = options.onTest;
		this.#onCreate = options.onCreate;
		this.#onEdit = options.onEdit;
		this.#onRename = options.onRename;
		this.#onDelete = options.onDelete;
		this.#onClose = options.onClose;
		this.#refilter();

		let startedInWizard = false;
		if (options.initialMode === "create" && this.#canCreate()) {
			startedInWizard = true;
			this.#enterCreateMode();
		} else if (options.initialMode === "edit" && this.#canEdit()) {
			const target = options.initialEditName
				? this.#items.find(item => item.name === options.initialEditName)
				: this.#items[0];
			if (target) {
				startedInWizard = true;
				this.#enterEditMode(target);
			}
		}
		this.#startedInWizard = startedInWizard;
	}

	get mode(): LauncherMode {
		return this.#mode;
	}

	get createStep(): CreateStep {
		return this.#createStep;
	}

	get query(): string {
		return this.#query;
	}

	get filteredItems(): readonly ComboLauncherItem[] {
		return this.#filtered;
	}

	/** True when the `+ New Model Combo` action row is currently highlighted in list mode. */
	get isNewRowSelected(): boolean {
		return this.#hasNewRow() && this.#rowIndex === 0;
	}

	/** Currently highlighted saved combo (undefined when `+ New Model Combo` is selected). */
	get selectedItem(): ComboLauncherItem | undefined {
		if (this.isNewRowSelected) return undefined;
		const itemIndex = this.#hasNewRow() ? this.#rowIndex - 1 : this.#rowIndex;
		return this.#filtered[itemIndex];
	}

	get selectedAction(): ComboRowAction {
		const actions = this.#availableActions();
		return actions[this.#actionIndex % actions.length] ?? "activate";
	}

	get statusNotice(): string | undefined {
		return this.#statusNotice;
	}

	get draftName(): string {
		return this.#draftName;
	}

	get draftScope(): ComboLauncherSource {
		return this.#draftScope;
	}

	get draftMaxRetries(): ComboMaxRetries | undefined {
		return this.#draftMaxRetries;
	}

	get draftFallbacks(): readonly string[] {
		return this.#draftFallbacks;
	}

	get renameInput(): string {
		return this.#renameInput;
	}

	#canCreate(): boolean {
		return this.#onCreate !== undefined && this.#availableModels.length > 0;
	}

	#canEdit(): boolean {
		return (this.#onEdit !== undefined || this.#onCreate !== undefined) && this.#availableModels.length > 0;
	}

	#hasNewRow(): boolean {
		return this.#canCreate() && this.#query.trim().length === 0;
	}

	#totalRows(): number {
		return (this.#hasNewRow() ? 1 : 0) + this.#filtered.length;
	}

	#availableActions(): ComboRowAction[] {
		const actions: ComboRowAction[] = ["activate"];
		if (this.#canEdit()) actions.push("edit");
		if (this.#onTest) actions.push("test");
		if (this.#onRename) actions.push("rename");
		if (this.#onDelete) actions.push("delete");
		return actions;
	}

	setQuery(query: string): void {
		this.#query = query;
		this.#statusNotice = undefined;
		this.#refilter();
	}

	#refilter(): void {
		const trimmed = this.#query.trim();
		this.#filtered = trimmed ? fuzzyFilter([...this.#items], trimmed, buildSearchText) : [...this.#items];
		// When saved combos exist and query is empty, default focus onto the first saved combo
		// so Enter activates right away; when no saved combos exist, focus `+ New Model Combo`.
		this.#rowIndex = this.#hasNewRow() && this.#filtered.length > 0 ? 1 : 0;
		this.#scrollOffset = 0;
		this.#actionIndex = 0;
	}

	#refilterModels(): void {
		const base =
			this.#createStep === 2
				? this.#availableModels.filter(m => m.selector !== this.#draftPrimary)
				: this.#availableModels;
		const trimmed = this.#modelQuery.trim();
		this.#filteredModels = trimmed ? fuzzyFilter([...base], trimmed, buildModelSearchText) : [...base];
		this.#modelSelectedIndex = 0;
		this.#modelScrollOffset = 0;
	}

	#enterCreateMode(): void {
		if (!this.#canCreate()) return;
		this.#mode = "create";
		this.#editTarget = undefined;
		this.#createStep = 1;
		this.#step3Focus = "name";
		this.#modelQuery = "";
		this.#draftPrimary = "";
		this.#draftFallbacks = [];
		this.#draftName = "";
		this.#draftScope = "global";
		this.#draftMaxRetries = undefined;
		this.#wizardError = undefined;
		this.#saving = false;
		this.#refilterModels();
	}

	#enterEditMode(item: ComboLauncherItem): void {
		if (!this.#canEdit()) return;
		this.#mode = "edit";
		this.#editTarget = item;
		this.#createStep = 1;
		this.#step3Focus = "name";
		this.#modelQuery = "";
		this.#draftPrimary = item.primary ?? "";
		this.#draftFallbacks = [...(item.fallbacks ?? [])];
		this.#draftName = item.name;
		this.#draftScope = item.source;
		this.#draftMaxRetries = item.maxRetries;
		this.#wizardError = undefined;
		this.#saving = false;
		this.#refilterModels();
		if (this.#draftPrimary) {
			const idx = this.#filteredModels.findIndex(m => m.selector === this.#draftPrimary);
			if (idx >= 0) {
				this.#modelSelectedIndex = idx;
				if (idx >= this.#maxVisible) {
					this.#modelScrollOffset = idx - this.#maxVisible + 1;
				}
			}
		}
	}

	#enterRenameMode(item: ComboLauncherItem): void {
		if (!this.#onRename) return;
		this.#mode = "rename";
		this.#renameTarget = item;
		this.#renameInput = item.name;
		this.#renameError = undefined;
		this.#saving = false;
	}

	#moveRowSelection(delta: number): void {
		const total = this.#totalRows();
		if (total === 0) return;
		this.#rowIndex = (((this.#rowIndex + delta) % total) + total) % total;
		if (this.#rowIndex < this.#scrollOffset) {
			this.#scrollOffset = this.#rowIndex;
		} else if (this.#rowIndex >= this.#scrollOffset + this.#maxVisible) {
			this.#scrollOffset = this.#rowIndex - this.#maxVisible + 1;
		}
		this.#actionIndex = 0;
		this.#statusNotice = undefined;
	}

	#cycleAction(delta: number): void {
		if (!this.selectedItem) return;
		const actions = this.#availableActions();
		this.#actionIndex = (((this.#actionIndex + delta) % actions.length) + actions.length) % actions.length;
		this.#statusNotice = undefined;
	}

	#moveModelSelection(delta: number): void {
		const count = this.#filteredModels.length;
		if (count === 0) return;
		this.#modelSelectedIndex = (((this.#modelSelectedIndex + delta) % count) + count) % count;
		if (this.#modelSelectedIndex < this.#modelScrollOffset) {
			this.#modelScrollOffset = this.#modelSelectedIndex;
		} else if (this.#modelSelectedIndex >= this.#modelScrollOffset + this.#maxVisible) {
			this.#modelScrollOffset = this.#modelSelectedIndex - this.#maxVisible + 1;
		}
		this.#wizardError = undefined;
	}

	#attemptDelete(selected: ComboLauncherItem): void {
		if (!this.#onDelete) return;
		const result = this.#onDelete(selected);
		if (result === false) return;
		this.#items = this.#items.filter(item => !(item.name === selected.name && item.source === selected.source));
		this.#statusNotice = `Deleted model combo "${selected.name}"`;
		this.#refilter();
	}

	#selectItemInList(name: string, source: ComboLauncherSource): void {
		const idx = this.#filtered.findIndex(item => item.name === name && item.source === source);
		if (idx >= 0) {
			this.#rowIndex = this.#hasNewRow() ? idx + 1 : idx;
		}
	}

	#finishCreate(created: ComboLauncherItem | null | void): void {
		this.#saving = false;
		if (!created) {
			this.#mode = "list";
			return;
		}
		this.#items = [
			created,
			...this.#items.filter(item => !(item.name === created.name && item.source === created.source)),
		];
		this.#query = "";
		this.#refilter();
		this.#selectItemInList(created.name, created.source);
		const check = theme.getSymbolPreset() === "ascii" ? "OK" : "✓";
		this.#statusNotice = `${check} Created combo ${created.name}`;
		this.#mode = "list";
	}

	#finishEdit(original: ComboLauncherItem, updated: ComboLauncherItem | null | void): void {
		this.#saving = false;
		if (!updated) {
			this.#mode = "list";
			this.#editTarget = undefined;
			return;
		}
		const replaced = this.#items.map(item =>
			item.name === original.name && item.source === original.source ? updated : item,
		);
		// Deduplicate if the edited combo was renamed/moved onto an existing key.
		const seen = new Set<string>();
		this.#items = replaced.filter(item => {
			const key = `${item.source}:${item.name}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
		this.#query = "";
		this.#refilter();
		this.#selectItemInList(updated.name, updated.source);
		const check = theme.getSymbolPreset() === "ascii" ? "OK" : "✓";
		this.#statusNotice = `${check} Updated combo ${updated.name}`;
		this.#mode = "list";
		this.#editTarget = undefined;
	}

	#finishRename(oldItem: ComboLauncherItem, renamed: ComboLauncherItem | null | void): void {
		this.#saving = false;
		if (!renamed) {
			this.#mode = "list";
			this.#renameTarget = undefined;
			return;
		}
		this.#items = this.#items.map(item =>
			item.name === oldItem.name && item.source === oldItem.source ? renamed : item,
		);
		this.#query = "";
		this.#refilter();
		this.#selectItemInList(renamed.name, renamed.source);
		const check = theme.getSymbolPreset() === "ascii" ? "OK" : "✓";
		this.#statusNotice = `${check} Renamed combo to ${renamed.name}`;
		this.#mode = "list";
		this.#renameTarget = undefined;
	}

	#submitCreate(): void {
		const isEdit = this.#mode === "edit" && this.#editTarget !== undefined;
		const editOriginal = this.#editTarget;
		const saveFn = isEdit
			? (draft: ComboCreateDraft) => (this.#onEdit ? this.#onEdit(editOriginal!, draft) : this.#onCreate?.(draft))
			: this.#onCreate;
		if (this.#saving || !saveFn) return;
		const name = this.#draftName.trim();
		if (!COMBO_NAME_RE.test(name)) {
			this.#wizardError = "Name must match /^[a-z0-9][a-z0-9_-]{0,39}$/ (lowercase letters, digits, -, _).";
			return;
		}
		const draft: ComboCreateDraft = {
			name,
			primary: this.#draftPrimary,
			fallbacks: [...this.#draftFallbacks],
			scope: this.#draftScope,
			...(this.#draftMaxRetries !== undefined ? { maxRetries: this.#draftMaxRetries } : {}),
		};
		this.#wizardError = undefined;
		this.#saving = true;
		const finish = (saved: ComboLauncherItem | null | void): void => {
			if (isEdit && editOriginal) this.#finishEdit(editOriginal, saved);
			else this.#finishCreate(saved);
		};
		try {
			const res = saveFn(draft);
			if (res && typeof (res as Promise<ComboLauncherItem | null | void>).then === "function") {
				void (res as Promise<ComboLauncherItem | null | void>).then(finish, err => {
					this.#saving = false;
					this.#wizardError = err instanceof Error ? err.message : String(err);
				});
			} else {
				finish(res as ComboLauncherItem | null | void);
			}
		} catch (err) {
			this.#saving = false;
			this.#wizardError = err instanceof Error ? err.message : String(err);
		}
	}

	#submitRename(): void {
		const target = this.#renameTarget;
		if (this.#saving || !this.#onRename || !target) return;
		const nextName = this.#renameInput.trim();
		if (!COMBO_NAME_RE.test(nextName)) {
			this.#renameError = "Name must match /^[a-z0-9][a-z0-9_-]{0,39}$/ (lowercase letters, digits, -, _).";
			return;
		}
		if (nextName === target.name) {
			this.#mode = "list";
			this.#renameTarget = undefined;
			return;
		}
		this.#renameError = undefined;
		this.#saving = true;
		try {
			const res = this.#onRename(target, nextName);
			if (res && typeof (res as Promise<ComboLauncherItem | null | void>).then === "function") {
				void (res as Promise<ComboLauncherItem | null | void>).then(
					renamed => this.#finishRename(target, renamed),
					err => {
						this.#saving = false;
						this.#renameError = err instanceof Error ? err.message : String(err);
					},
				);
			} else {
				this.#finishRename(target, res as ComboLauncherItem | null | void);
			}
		} catch (err) {
			this.#saving = false;
			this.#renameError = err instanceof Error ? err.message : String(err);
		}
	}

	#attemptTest(item: ComboLauncherItem): void {
		if (!this.#onTest) return;
		try {
			const res = this.#onTest(item);
			if (res && typeof (res as Promise<string>).then === "function") {
				this.#statusNotice = `Testing combo ${item.name}…`;
				void (res as Promise<string>).then(
					summary => {
						this.#statusNotice = replaceTabs(summary);
					},
					err => {
						const msg = err instanceof Error ? err.message : String(err);
						this.#statusNotice = `Test failed: ${replaceTabs(msg)}`;
					},
				);
			} else {
				this.#statusNotice = replaceTabs(res as string);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.#statusNotice = `Test failed: ${replaceTabs(msg)}`;
		}
	}

	#retryOptions(): readonly (ComboMaxRetries | undefined)[] {
		const initial = this.#editTarget?.maxRetries;
		if (initial === undefined || RETRY_PRESETS.includes(initial)) return RETRY_PRESETS;
		// Preserve any custom numeric maxRetries configured on an existing combo.
		const out: (ComboMaxRetries | undefined)[] = [...RETRY_PRESETS];
		const insertAt = out.findIndex(v => typeof v === "number" && typeof initial === "number" && v > initial);
		if (insertAt >= 0) out.splice(insertAt, 0, initial);
		else out.splice(out.length - 1, 0, initial);
		return out;
	}

	#cycleRetries(delta: -1 | 1): void {
		const options = this.#retryOptions();
		const idx = options.indexOf(this.#draftMaxRetries);
		const nextIdx = ((((idx < 0 ? 0 : idx) + delta) % options.length) + options.length) % options.length;
		this.#draftMaxRetries = options[nextIdx];
	}

	#formatRetryValue(value: ComboMaxRetries | undefined): string {
		if (value === undefined) return "Default";
		if (value === "unlimited") return "Unlimited";
		return String(value);
	}

	#handleRenameInput(data: string): void {
		if (matchesKey(data, "ctrl+c")) {
			this.#onClose();
			return;
		}
		if (matchesKey(data, "escape")) {
			this.#mode = "list";
			this.#renameTarget = undefined;
			this.#renameError = undefined;
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			this.#submitRename();
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.#renameInput = "";
			this.#renameError = undefined;
			return;
		}
		if (matchesKey(data, "backspace")) {
			if (this.#renameInput.length > 0) {
				const chars = [...this.#renameInput];
				chars.pop();
				this.#renameInput = chars.join("");
				this.#renameError = undefined;
			}
			return;
		}
		const typed = decodePrintable(data);
		if (typed) {
			const chunk = normalizeSlugChunk(typed);
			if (chunk) {
				this.#renameInput = (this.#renameInput + chunk).slice(0, 40);
				this.#renameError = undefined;
			}
		}
	}

	#handleCreateInput(data: string): void {
		if (matchesKey(data, "ctrl+c")) {
			this.#onClose();
			return;
		}
		if (matchesKey(data, "escape")) {
			if (this.#createStep === 1) {
				if (this.#startedInWizard) {
					this.#onClose();
				} else {
					this.#mode = "list";
					this.#editTarget = undefined;
				}
			} else if (this.#createStep === 2) {
				this.#createStep = 1;
				this.#modelQuery = "";
				this.#wizardError = undefined;
				this.#refilterModels();
			} else {
				this.#createStep = 2;
				this.#modelQuery = "";
				this.#wizardError = undefined;
				this.#refilterModels();
			}
			return;
		}

		if (this.#createStep === 1 || this.#createStep === 2) {
			if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
				this.#moveModelSelection(-1);
				return;
			}
			if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
				this.#moveModelSelection(1);
				return;
			}
			if (matchesKey(data, "pageUp")) {
				this.#moveModelSelection(-this.#maxVisible);
				return;
			}
			if (matchesKey(data, "pageDown")) {
				this.#moveModelSelection(this.#maxVisible);
				return;
			}
			if (matchesKey(data, "ctrl+u")) {
				if (this.#modelQuery.length > 0) {
					this.#modelQuery = "";
					this.#refilterModels();
				}
				return;
			}
			if (matchesKey(data, "backspace")) {
				if (this.#modelQuery.length > 0) {
					const chars = [...this.#modelQuery];
					chars.pop();
					this.#modelQuery = chars.join("");
					this.#refilterModels();
				}
				return;
			}
			if (this.#createStep === 2) {
				if (matchesKey(data, "right") || data === " ") {
					const picked = this.#filteredModels[this.#modelSelectedIndex];
					if (picked) {
						const existingIdx = this.#draftFallbacks.indexOf(picked.selector);
						if (existingIdx >= 0) this.#draftFallbacks.splice(existingIdx, 1);
						else this.#draftFallbacks.push(picked.selector);
					}
					return;
				}
				if (matchesKey(data, "left")) {
					const picked = this.#filteredModels[this.#modelSelectedIndex];
					if (picked) {
						const existingIdx = this.#draftFallbacks.indexOf(picked.selector);
						if (existingIdx >= 0) this.#draftFallbacks.splice(existingIdx, 1);
					}
					return;
				}
			}
			if (matchesKey(data, "enter") || matchesKey(data, "return")) {
				if (this.#createStep === 1) {
					const picked = this.#filteredModels[this.#modelSelectedIndex];
					if (!picked) return;
					this.#draftPrimary = picked.selector;
					this.#draftFallbacks = this.#draftFallbacks.filter(s => s !== picked.selector);
					if (this.#mode !== "edit") {
						this.#draftName = suggestComboSlug(picked.selector);
					}
					this.#createStep = 2;
					this.#modelQuery = "";
					this.#wizardError = undefined;
					this.#refilterModels();
				} else {
					this.#createStep = 3;
					this.#step3Focus = "name";
					this.#wizardError = undefined;
				}
				return;
			}
			const typed = decodePrintable(data);
			if (typed) {
				this.#modelQuery += typed;
				this.#refilterModels();
			}
			return;
		}

		// Step 3: Name, Retries & Scope (arrow-key + typing)
		if (matchesKey(data, "up") || matchesKey(data, "shift+tab")) {
			const idx = STEP3_FIELDS.indexOf(this.#step3Focus);
			this.#step3Focus = STEP3_FIELDS[(idx - 1 + STEP3_FIELDS.length) % STEP3_FIELDS.length]!;
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "tab")) {
			const idx = STEP3_FIELDS.indexOf(this.#step3Focus);
			this.#step3Focus = STEP3_FIELDS[(idx + 1) % STEP3_FIELDS.length]!;
			return;
		}
		if (matchesKey(data, "left") || matchesKey(data, "right")) {
			const delta: -1 | 1 = matchesKey(data, "left") ? -1 : 1;
			if (this.#step3Focus === "retries") {
				this.#cycleRetries(delta);
			} else if (this.#step3Focus === "scope") {
				this.#draftScope = this.#draftScope === "global" ? "project" : "global";
			}
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			this.#submitCreate();
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.#draftName = "";
			this.#wizardError = undefined;
			return;
		}
		if (matchesKey(data, "backspace")) {
			if (this.#draftName.length > 0) {
				const chars = [...this.#draftName];
				chars.pop();
				this.#draftName = chars.join("");
				this.#wizardError = undefined;
			}
			return;
		}
		const typed = decodePrintable(data);
		if (typed) {
			const chunk = normalizeSlugChunk(typed);
			if (chunk) {
				this.#draftName = (this.#draftName + chunk).slice(0, 40);
				this.#wizardError = undefined;
			}
		}
	}

	handleInput(data: string): void {
		if (this.#mode === "create" || this.#mode === "edit") {
			this.#handleCreateInput(data);
			return;
		}
		if (this.#mode === "rename") {
			this.#handleRenameInput(data);
			return;
		}
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.#onClose();
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
			this.#moveRowSelection(-1);
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
			this.#moveRowSelection(1);
			return;
		}
		if (matchesKey(data, "left")) {
			this.#cycleAction(-1);
			return;
		}
		if (matchesKey(data, "right")) {
			this.#cycleAction(1);
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.#moveRowSelection(-this.#maxVisible);
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.#moveRowSelection(this.#maxVisible);
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			if (this.isNewRowSelected) {
				this.#enterCreateMode();
				return;
			}
			const selected = this.selectedItem;
			if (!selected) return;
			const action = this.selectedAction;
			if (action === "activate") {
				this.#onRun(selected, { dryRun: false });
			} else if (action === "edit") {
				this.#enterEditMode(selected);
			} else if (action === "test") {
				this.#attemptTest(selected);
			} else if (action === "rename") {
				this.#enterRenameMode(selected);
			} else if (action === "delete") {
				this.#attemptDelete(selected);
			}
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
		// All printable keys in list mode strictly filter the search box (no single-letter hotkeys).
		const typed = decodePrintable(data);
		if (typed) {
			this.setQuery(this.#query + typed);
		}
	}

	#renderNewActionRow(selected: boolean, colWidth: number, ascii: boolean): string {
		const focusRail = selected ? theme.fg("accent", ascii ? "| " : "▎ ") : "  ";
		const label = selected
			? theme.bold(theme.fg("accent", "+ New Model Combo"))
			: theme.fg("accent", "+ New Model Combo");
		const composed = truncateToWidth(`${focusRail}${label}`, colWidth);
		return selected ? padToWidth(composed, colWidth, s => theme.bg("selectedBg", s)) : padToWidth(composed, colWidth);
	}

	#renderListRow(item: ComboLauncherItem, selected: boolean, colWidth: number, ascii: boolean): string {
		const focusRail = selected ? theme.fg("accent", ascii ? "| " : "▎ ") : "  ";
		const nameText = selected
			? theme.bold(theme.fg("accent", replaceTabs(item.name)))
			: theme.fg("text", replaceTabs(item.name));
		const summaryText = item.summary ? ` ${theme.fg("dim", replaceTabs(item.summary))}` : "";
		const sourceTag = theme.fg(item.source === "project" ? "accent" : "dim", item.source);
		const left = `${focusRail}${nameText}${summaryText}`;
		const rightWidth = visibleWidth(sourceTag);
		const leftBudget = Math.max(1, colWidth - rightWidth - 1);
		const fittedLeft = truncateToWidth(left, leftBudget);
		const gap = Math.max(1, colWidth - visibleWidth(fittedLeft) - rightWidth);
		const composed = truncateToWidth(`${fittedLeft}${" ".repeat(gap)}${sourceTag}`, colWidth);
		return selected ? padToWidth(composed, colWidth, s => theme.bg("selectedBg", s)) : padToWidth(composed, colWidth);
	}

	#renderActionBar(innerWidth: number, ascii: boolean): string {
		const actions = this.#availableActions();
		const active = this.selectedAction;
		const labels: Readonly<Record<ComboRowAction, string>> = {
			activate: "Use",
			edit: "Edit",
			test: "Test",
			rename: "Rename",
			delete: "Delete",
		};
		const sep = theme.fg("borderMuted", ascii ? " | " : " · ");
		const pills = actions
			.map(action => {
				const label = labels[action];
				if (action === active) {
					const tone = action === "delete" ? "error" : "accent";
					return ascii
						? theme.bold(theme.fg(tone, `[${label}]`))
						: theme.bg("selectedBg", theme.bold(theme.fg(tone, ` ${label} `)));
				}
				return theme.fg("dim", label);
			})
			.join(sep);
		return truncateToWidth(`${theme.fg("dim", "Action: ")}${pills}`, innerWidth);
	}

	#renderModelRow(model: ComboModelChoice, selected: boolean, colWidth: number, ascii: boolean): string {
		const focusRail = selected ? theme.fg("accent", ascii ? "| " : "▎ ") : "  ";
		const fallbackPos = this.#createStep === 2 ? this.#draftFallbacks.indexOf(model.selector) : -1;
		const orderBadge = fallbackPos >= 0 ? `${theme.bold(theme.fg("accent", `[${fallbackPos + 1}]`))} ` : "";
		const labelText = selected
			? theme.bold(theme.fg("accent", replaceTabs(model.label)))
			: theme.fg("text", replaceTabs(model.label));
		const activeBadge = model.active ? ` ${theme.fg("success", ascii ? "* active" : "● active")}` : "";
		const providerTag = theme.fg("dim", replaceTabs(model.provider));
		const left = `${focusRail}${orderBadge}${labelText}${activeBadge}`;
		const rightWidth = visibleWidth(providerTag);
		const leftBudget = Math.max(1, colWidth - rightWidth - 1);
		const fittedLeft = truncateToWidth(left, leftBudget);
		const gap = Math.max(1, colWidth - visibleWidth(fittedLeft) - rightWidth);
		const composed = truncateToWidth(`${fittedLeft}${" ".repeat(gap)}${providerTag}`, colWidth);
		return selected ? padToWidth(composed, colWidth, s => theme.bg("selectedBg", s)) : padToWidth(composed, colWidth);
	}

	#renderChainBanner(innerWidth: number, ascii: boolean): string {
		const arrow = theme.fg("borderMuted", ascii ? " -> " : " → ");
		const parts = [
			theme.bold(theme.fg("accent", replaceTabs(shortModelName(this.#draftPrimary)))),
			...this.#draftFallbacks.map((fb, idx) => theme.fg("muted", `[${idx + 1}] ${replaceTabs(shortModelName(fb))}`)),
		];
		return truncateToWidth(`${theme.fg("dim", "Chain: ")}${parts.join(arrow)}`, innerWidth);
	}

	#buildPreviewLines(
		item: ComboLauncherItem | undefined,
		bodyWidth: number,
		maxLines: number,
		ascii: boolean,
	): string[] {
		if (this.isNewRowSelected) {
			return [
				truncateToWidth(theme.bold(theme.fg("accent", "+ New Model Combo")), bodyWidth),
				truncateToWidth(theme.fg("muted", "Press Enter to pick primary model, fallbacks, and name."), bodyWidth),
			];
		}
		if (!item) {
			return [truncateToWidth(theme.fg("dim", "Select a model combo to inspect roles and fallbacks."), bodyWidth)];
		}
		const out: string[] = [];
		const header = `${theme.bold(theme.fg("accent", replaceTabs(item.name)))} ${theme.fg("dim", `(${item.source})`)}`;
		out.push(truncateToWidth(header, bodyWidth));
		if (item.description) {
			out.push(truncateToWidth(theme.fg("muted", replaceTabs(item.description)), bodyWidth));
		}
		if (item.maxRetries !== undefined && !item.previewLines.some(l => l.startsWith("retries:"))) {
			const retryText = item.maxRetries === "unlimited" ? "unlimited" : String(item.maxRetries);
			out.push(truncateToWidth(theme.fg("dim", `retries: ${retryText}`), bodyWidth));
		}
		if (item.tags && item.tags.length > 0) {
			const tagsLine = item.tags.map(tag => `#${replaceTabs(tag)}`).join(" ");
			out.push(truncateToWidth(theme.fg("dim", tagsLine), bodyWidth));
		}
		out.push(theme.fg("borderMuted", (ascii ? "-" : "─").repeat(Math.max(1, Math.min(bodyWidth, 36)))));
		for (const line of item.previewLines) {
			if (out.length >= maxLines) break;
			out.push(truncateToWidth(theme.fg("text", replaceTabs(line)), bodyWidth));
		}
		return out.slice(0, maxLines);
	}

	#formatFooter(entries: ReadonlyArray<readonly [string, string]>, innerWidth: number, ascii: boolean): string {
		const sep = theme.fg("borderMuted", ascii ? " | " : " · ");
		const text = entries
			.map(([key, action]) => `${theme.bold(theme.fg("text", key))} ${theme.fg("dim", action)}`)
			.join(sep);
		return truncateToWidth(text, innerWidth);
	}

	#renderRenameModal(safeWidth: number, innerWidth: number, ascii: boolean): string[] {
		const target = this.#renameTarget;
		const lines: string[] = [];
		lines.push(topBorder(safeWidth, "Rename Combo", "borderAccent"));
		if (target) {
			lines.push(
				row(
					truncateToWidth(
						`${theme.fg("dim", "Current: ")}${theme.fg("muted", replaceTabs(target.name))}`,
						innerWidth,
					),
					safeWidth,
				),
			);
		}
		const cursor = theme.fg("accent", ascii ? "_" : "▏");
		lines.push(
			row(
				truncateToWidth(
					`${theme.fg("dim", "New name: ")}${theme.bold(theme.fg("accent", replaceTabs(this.#renameInput)))}${cursor}`,
					innerWidth,
				),
				safeWidth,
				"borderAccent",
			),
		);
		if (this.#renameError) {
			lines.push(row(truncateToWidth(theme.fg("error", replaceTabs(this.#renameError)), innerWidth), safeWidth));
		}
		lines.push(divider(safeWidth));
		lines.push(
			row(
				this.#formatFooter(
					[
						["Ctrl+U", "clear"],
						["Enter", this.#saving ? "renaming…" : "save name"],
						["Esc", "cancel"],
					],
					innerWidth,
					ascii,
				),
				safeWidth,
				"borderAccent",
			),
		);
		lines.push(bottomBorder(safeWidth, "borderAccent"));
		return lines;
	}

	#renderCreateWizard(safeWidth: number, innerWidth: number, ascii: boolean): string[] {
		const stepLabel =
			this.#createStep === 1
				? "Step 1/3 · Primary"
				: this.#createStep === 2
					? "Step 2/3 · Fallbacks"
					: "Step 3/3 · Name, Retries & Scope";
		const wizardTitle =
			this.#mode === "edit" && this.#editTarget
				? `Edit Combo · ${replaceTabs(this.#editTarget.name)} · ${stepLabel}`
				: `New Combo · ${stepLabel}`;
		const lines: string[] = [];
		lines.push(topBorder(safeWidth, wizardTitle, "borderAccent"));

		if (this.#createStep === 1 || this.#createStep === 2) {
			if (this.#createStep === 2) {
				lines.push(row(this.#renderChainBanner(innerWidth, ascii), safeWidth, "borderAccent"));
			}
			const promptPrefix = theme.bold(theme.fg("accent", ascii ? "> " : "› "));
			const placeholder =
				this.#createStep === 1
					? "Filter primary model by provider or name…"
					: "Filter optional fallbacks (→ to toggle, Enter to continue)…";
			const queryText = this.#modelQuery
				? theme.fg("text", replaceTabs(this.#modelQuery))
				: theme.fg("dim", placeholder);
			lines.push(row(truncateToWidth(`${promptPrefix}${queryText}`, innerWidth), safeWidth, "borderAccent"));
			lines.push(divider(safeWidth));

			const visible = this.#filteredModels.slice(
				this.#modelScrollOffset,
				this.#modelScrollOffset + this.#maxVisible,
			);
			if (visible.length === 0) {
				lines.push(row(truncateToWidth(theme.fg("dim", "  No matching models."), innerWidth), safeWidth));
			} else {
				for (let i = 0; i < visible.length; i++) {
					lines.push(
						row(
							this.#renderModelRow(
								visible[i]!,
								this.#modelScrollOffset + i === this.#modelSelectedIndex,
								innerWidth,
								ascii,
							),
							safeWidth,
						),
					);
				}
			}

			lines.push(divider(safeWidth));
			const footerEntries: ReadonlyArray<readonly [string, string]> =
				this.#createStep === 1
					? [
							[ascii ? "Up/Dn" : "↑↓", "select"],
							["Enter", "next"],
							["Esc", this.#startedInWizard ? "close" : "back"],
						]
					: [
							[ascii ? "Up/Dn" : "↑↓", "select"],
							[ascii ? "Lt/Rt" : "←→", "toggle fallback"],
							["Enter", "next"],
							["Esc", "back"],
						];
			lines.push(row(this.#formatFooter(footerEntries, innerWidth, ascii), safeWidth, "borderAccent"));
			lines.push(bottomBorder(safeWidth, "borderAccent"));
			return lines;
		}

		// Step 3: Name, Retries & Scope
		lines.push(row(this.#renderChainBanner(innerWidth, ascii), safeWidth, "borderAccent"));
		lines.push(divider(safeWidth));

		const nameRail = this.#step3Focus === "name" ? theme.fg("accent", ascii ? "| " : "▎ ") : "  ";
		const retriesRail = this.#step3Focus === "retries" ? theme.fg("accent", ascii ? "| " : "▎ ") : "  ";
		const scopeRail = this.#step3Focus === "scope" ? theme.fg("accent", ascii ? "| " : "▎ ") : "  ";
		const cursor = this.#step3Focus === "name" ? theme.fg("accent", ascii ? "_" : "▏") : "";
		const namePrompt = `${nameRail}${theme.fg("dim", "Name:    ")}${theme.bold(theme.fg("accent", replaceTabs(this.#draftName)))}${cursor}`;
		lines.push(row(truncateToWidth(namePrompt, innerWidth), safeWidth));

		const retryValue = this.#formatRetryValue(this.#draftMaxRetries);
		const retryArrows = this.#step3Focus === "retries" ? theme.fg("dim", ascii ? " (Lt/Rt)" : " (←→)") : "";
		const retryPill =
			this.#step3Focus === "retries"
				? ascii
					? theme.bold(theme.fg("accent", `[${retryValue}]`))
					: theme.bg("selectedBg", theme.bold(theme.fg("accent", ` ${retryValue} `)))
				: theme.fg("text", retryValue);
		const retriesLine = `${retriesRail}${theme.fg("dim", "Retries: ")}${retryPill}${retryArrows}`;
		lines.push(row(truncateToWidth(retriesLine, innerWidth), safeWidth));

		const scopeOption = (scope: ComboLauncherSource, label: string): string =>
			this.#draftScope === scope
				? ascii
					? theme.bold(theme.fg("accent", `[${label}]`))
					: theme.bg("selectedBg", theme.bold(theme.fg("accent", ` ${label} `)))
				: theme.fg("dim", label);
		const scopeLine = `${scopeRail}${theme.fg("dim", "Scope:   ")}${scopeOption("global", "global")}  ${scopeOption("project", "project")}`;
		lines.push(row(truncateToWidth(scopeLine, innerWidth), safeWidth));

		lines.push(
			row(
				truncateToWidth(
					`  ${theme.fg("dim", "Primary:   ")}${theme.fg("text", replaceTabs(this.#draftPrimary))}`,
					innerWidth,
				),
				safeWidth,
			),
		);
		const fallbacksLabel =
			this.#draftFallbacks.length > 0 ? this.#draftFallbacks.map(replaceTabs).join(", ") : "none (primary only)";
		lines.push(
			row(
				truncateToWidth(`  ${theme.fg("dim", "Fallbacks: ")}${theme.fg("muted", fallbacksLabel)}`, innerWidth),
				safeWidth,
			),
		);

		if (this.#wizardError) {
			lines.push(row(truncateToWidth(theme.fg("error", replaceTabs(this.#wizardError)), innerWidth), safeWidth));
		}

		lines.push(divider(safeWidth));
		lines.push(
			row(
				this.#formatFooter(
					[
						[ascii ? "Up/Dn" : "↑↓", "field"],
						[ascii ? "Lt/Rt" : "←→", "change"],
						["Ctrl+U", "clear"],
						["Enter", this.#saving ? "saving…" : "save combo"],
						["Esc", "back"],
					],
					innerWidth,
					ascii,
				),
				safeWidth,
				"borderAccent",
			),
		);
		lines.push(bottomBorder(safeWidth, "borderAccent"));
		return lines;
	}

	render(width: number): string[] {
		const safeWidth = Math.max(24, Math.trunc(width));
		const innerWidth = Math.max(1, safeWidth - 4);
		const ascii = theme.getSymbolPreset() === "ascii";

		if (this.#mode === "create" || this.#mode === "edit") {
			return this.#renderCreateWizard(safeWidth, innerWidth, ascii);
		}
		if (this.#mode === "rename") {
			return this.#renderRenameModal(safeWidth, innerWidth, ascii);
		}

		const lines: string[] = [];

		const countWord = this.#filtered.length === 1 ? "combo" : "combos";
		lines.push(topBorder(safeWidth, `${this.#title} · ${this.#filtered.length} ${countWord}`, "borderAccent"));

		const promptPrefix = theme.bold(theme.fg("accent", ascii ? "> " : "› "));
		const queryText = this.#query
			? theme.fg("text", replaceTabs(this.#query))
			: theme.fg("dim", "Type to filter model combos…");
		lines.push(row(truncateToWidth(`${promptPrefix}${queryText}`, innerWidth), safeWidth, "borderAccent"));
		lines.push(divider(safeWidth));

		const hasNew = this.#hasNewRow();
		const totalRows = this.#totalRows();
		const renderRowAt = (rowIdx: number, colWidth: number): string => {
			const selected = rowIdx === this.#rowIndex;
			if (hasNew && rowIdx === 0) return this.#renderNewActionRow(selected, colWidth, ascii);
			const item = this.#filtered[hasNew ? rowIdx - 1 : rowIdx]!;
			return this.#renderListRow(item, selected, colWidth, ascii);
		};

		const selected = this.selectedItem;
		const endIdx = Math.min(totalRows, this.#scrollOffset + this.#maxVisible);

		if (safeWidth >= WIDE_SPLIT_MIN_COLS) {
			const sidebarWidth = Math.max(28, Math.min(44, Math.floor(safeWidth * 0.44)));
			const bodyWidth = splitBodyWidth(safeWidth, sidebarWidth);
			const listRows: string[] = [];
			if (totalRows === 0) {
				listRows.push(truncateToWidth(theme.fg("dim", "  No matching model combos."), sidebarWidth));
			} else {
				for (let i = this.#scrollOffset; i < endIdx; i++) {
					listRows.push(renderRowAt(i, sidebarWidth));
				}
			}
			const paneHeight = Math.max(listRows.length, 6);
			const previewRows = this.#buildPreviewLines(selected, bodyWidth, paneHeight, ascii);
			for (let i = 0; i < paneHeight; i++) {
				lines.push(splitRow(listRows[i] ?? "", previewRows[i] ?? "", safeWidth, sidebarWidth));
			}
		} else {
			if (totalRows === 0) {
				lines.push(row(truncateToWidth(theme.fg("dim", "  No matching model combos."), innerWidth), safeWidth));
			} else {
				for (let i = this.#scrollOffset; i < endIdx; i++) {
					lines.push(row(renderRowAt(i, innerWidth), safeWidth));
				}
			}
			lines.push(divider(safeWidth));
			for (const previewLine of this.#buildPreviewLines(selected, innerWidth, NARROW_PREVIEW_LINES, ascii)) {
				lines.push(row(previewLine, safeWidth));
			}
		}

		if (selected) {
			lines.push(divider(safeWidth));
			lines.push(row(this.#renderActionBar(innerWidth, ascii), safeWidth));
		}

		if (this.#statusNotice) {
			const tone = this.#statusNotice.startsWith("Deleted") ? "warning" : "success";
			lines.push(row(truncateToWidth(theme.fg(tone, replaceTabs(this.#statusNotice)), innerWidth), safeWidth));
		}

		lines.push(divider(safeWidth));
		lines.push(
			row(
				this.#formatFooter(
					[
						[ascii ? "Up/Dn" : "↑↓", "select"],
						[ascii ? "Lt/Rt" : "←→", "action"],
						["Enter", "confirm"],
						["Esc", "close"],
					],
					innerWidth,
					ascii,
				),
				safeWidth,
				"borderAccent",
			),
		);
		lines.push(bottomBorder(safeWidth, "borderAccent"));
		return lines;
	}

	invalidate(): void {}
}
