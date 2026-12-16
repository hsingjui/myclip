import { Paste } from "myclip-core";
import { batch, Clipboard, computed, keymap, platform, signal } from "nsh";
import { displays, isAvailable, Window } from "nsh/desktop";
import type { Bounds, KeyEvent } from "nsh/types";
import type { ClipFilter, ClipItem } from "../types";
import {
	type CapturedKeyEvent,
	captureBrowseKeys,
	onOutsidePickerPress,
	replayPendingSearchKeys,
} from "./hotkey";
import {
	copyClip as nativeCopyClip,
	pasteClip as nativePasteClip,
	restoreTargetFocus as nativeRestoreTargetFocus,
} from "./paste";
import {
	clearPasteFallbackNotice,
	handleCopiedOnlyPaste,
	isAccessibilityDenied,
	refreshAccessibilityStatus,
} from "./permissions";
import {
	computePickerPosition,
	computePickerPositionFromTray,
} from "./positioning";
import {
	listClips,
	onStoreChange,
	removeClip,
	setClipPinned,
	setStoreCleanupDeferred,
	setStorePaused,
} from "./store";

export const PAGE_SIZE = 10;
export const SEARCH_DEBOUNCE_MS = 80;
export const DEFAULT_SUMMON_SHORTCUT = "mod+shift+v";
export const PICKER_SIZE = { width: 384, height: 528 } as const;

export type PickerCategory = "all" | "pinned" | "text" | "image" | "files";

export interface PickerCategoryOption {
	id: PickerCategory;
	label: string;
}

export const PICKER_CATEGORIES: readonly PickerCategoryOption[] = [
	{ id: "all", label: "全部" },
	{ id: "pinned", label: "收藏" },
	{ id: "text", label: "文本" },
	{ id: "image", label: "图片" },
	{ id: "files", label: "文件" },
];

export interface PickerActionRecord {
	type: "paste" | "copy";
	id: number;
	plain?: boolean;
}

export const pickerVisible = signal(false);
export const clipItems = signal<ClipItem[]>([]);
export const totalClips = signal(0);
export const pageIndex = signal(0);
export const selectedIndex = signal(0);
export const activeCategory = signal<PickerCategory>("all");
export const searchQuery = signal("");
export const searchActive = signal(false);
export const searchInputFocused = signal(false);
export const previewItem = signal<ClipItem | null>(null);
export const recordingPaused = signal(false);
export const shortcutConflict = signal<string | null>(null);
export const contextMenuOpen = signal(false);
export const lastPickerAction = signal<PickerActionRecord | null>(null);

export const totalPages = computed(() =>
	Math.max(1, Math.ceil(totalClips() / PAGE_SIZE)),
);

export const selectedClip = computed<ClipItem | null>(
	() => clipItems()[selectedIndex()] ?? null,
);

export const isSearchMode = computed(
	() => searchActive() || searchQuery().length > 0,
);

export const pickerFocusable = computed(() =>
	platform.os === "windows" ? isSearchMode() : true,
);

let requestSeq = 0;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let lastCapturedApp: string | null = null;
let stopOutsidePress: (() => void) | null = null;
let browseKeysCaptured = false;
let pendingWindowsSearchReplay = false;

export function getLastCapturedApp(): string | null {
	return lastCapturedApp;
}

function categoryToFilter(category: PickerCategory): ClipFilter | undefined {
	return category === "all" ? undefined : category;
}

function clearSearchTimer() {
	if (searchTimer !== null) {
		clearTimeout(searchTimer);
		searchTimer = null;
	}
}

export async function fetchPickerPage(
	select: "first" | "last" | "clamp" = "clamp",
): Promise<void> {
	const seq = ++requestSeq;
	const currentPage = pageIndex();
	const trimmedQuery = searchQuery().trim();
	const filter = categoryToFilter(activeCategory());

	try {
		const result = await listClips({
			query: trimmedQuery.length > 0 ? trimmedQuery : undefined,
			filter,
			limit: PAGE_SIZE,
			offset: currentPage * PAGE_SIZE,
		});
		if (seq !== requestSeq) {
			return;
		}
		if (currentPage > 0 && result.items.length === 0 && result.total > 0) {
			const maxPage = Math.max(0, Math.ceil(result.total / PAGE_SIZE) - 1);
			pageIndex.set(maxPage);
			await fetchPickerPage(select);
			return;
		}
		batch(() => {
			clipItems.set(result.items);
			totalClips.set(result.total);
			const maxIdx = Math.max(0, result.items.length - 1);
			if (select === "first") {
				selectedIndex.set(0);
			} else if (select === "last") {
				selectedIndex.set(maxIdx);
			} else {
				selectedIndex.set(Math.min(selectedIndex(), maxIdx));
			}
			const preview = previewItem();
			if (preview && !result.items.some((item) => item.id === preview.id)) {
				previewItem.set(null);
			}
		});
	} catch {
		if (seq !== requestSeq) {
			return;
		}
	}
}

export function setSearchInput(value: string): void {
	clearSearchTimer();
	batch(() => {
		searchQuery.set(value);
		if (value.length > 0) {
			searchActive.set(true);
		}
		previewItem.set(null);
		pageIndex.set(0);
		selectedIndex.set(0);
	});
	if (value.trim().length === 0) {
		void fetchPickerPage("first");
		return;
	}
	searchTimer = setTimeout(() => {
		searchTimer = null;
		void fetchPickerPage("first");
	}, SEARCH_DEBOUNCE_MS);
}

export function openSearch(initialText?: string): void {
	searchActive.set(true);
	previewItem.set(null);
	if (initialText !== undefined && initialText.length > 0) {
		setSearchInput(initialText);
	}
	if (isAvailable && platform.os === "windows") {
		Window.get("picker")?.focus();
		setTimeout(() => {
			if (pickerVisible() && isSearchMode()) {
				Window.get("picker")?.focus();
			}
		}, 0);
	}
}

export function setSearchInputFocused(focused: boolean): void {
	searchInputFocused.set(focused);
}

export function clearSearch(): void {
	clearSearchTimer();
	batch(() => {
		searchQuery.set("");
		searchActive.set(false);
		searchInputFocused.set(false);
		previewItem.set(null);
		pageIndex.set(0);
		selectedIndex.set(0);
	});
	void fetchPickerPage("first");
}

export function selectCategory(category: PickerCategory): void {
	if (category === activeCategory()) {
		return;
	}
	clearSearchTimer();
	batch(() => {
		activeCategory.set(category);
		previewItem.set(null);
		pageIndex.set(0);
		selectedIndex.set(0);
	});
	void fetchPickerPage("first");
}

export function shiftCategory(delta: -1 | 1): void {
	const currentIdx = PICKER_CATEGORIES.findIndex(
		(cat) => cat.id === activeCategory(),
	);
	const nextIdx = Math.max(
		0,
		Math.min(PICKER_CATEGORIES.length - 1, currentIdx + delta),
	);
	if (nextIdx !== currentIdx) {
		selectCategory(PICKER_CATEGORIES[nextIdx].id);
	}
}

export function selectIndex(index: number): void {
	const items = clipItems();
	if (items.length === 0) {
		selectedIndex.set(0);
		return;
	}
	const clamped = Math.max(0, Math.min(items.length - 1, index));
	selectedIndex.set(clamped);
	if (previewItem() !== null) {
		previewItem.set(items[clamped] ?? null);
	}
}

export function goToPage(
	targetPage: number,
	select: "first" | "last" = "first",
): void {
	const clamped = Math.max(0, Math.min(totalPages() - 1, targetPage));
	if (clamped === pageIndex()) {
		return;
	}
	clearSearchTimer();
	batch(() => {
		pageIndex.set(clamped);
		previewItem.set(null);
		selectedIndex.set(0);
	});
	void fetchPickerPage(select);
}

export function nextPage(): void {
	if (pageIndex() < totalPages() - 1) {
		goToPage(pageIndex() + 1, "first");
	}
}

export function prevPage(): void {
	if (pageIndex() > 0) {
		goToPage(pageIndex() - 1, "first");
	}
}

export function moveSelection(delta: -1 | 1): void {
	const items = clipItems();
	if (items.length === 0) {
		return;
	}
	const current = selectedIndex();
	if (delta > 0) {
		if (current < items.length - 1) {
			selectIndex(current + 1);
		} else if (pageIndex() < totalPages() - 1) {
			goToPage(pageIndex() + 1, "first");
		}
	} else if (current > 0) {
		selectIndex(current - 1);
	} else if (pageIndex() > 0) {
		goToPage(pageIndex() - 1, "last");
	}
}

export function togglePreview(): void {
	if (previewItem() !== null) {
		previewItem.set(null);
		return;
	}
	const item = selectedClip();
	if (item) {
		previewItem.set(item);
	}
}

export function hidePicker(): void {
	clearSearchTimer();
	batch(() => {
		pickerVisible.set(false);
		searchInputFocused.set(false);
		previewItem.set(null);
	});
	try {
		setStoreCleanupDeferred(false);
	} catch {
		// Ignore when store is unavailable.
	}
	if (isAvailable) {
		Window.get("picker")?.hide();
	}
}

export function showPicker(options?: { trayBounds?: Bounds | null }): void {
	clearSearchTimer();
	try {
		setStoreCleanupDeferred(true);
	} catch {
		// Ignore when store is unavailable.
	}
	const currentDisplays = displays();
	let origin = { x: 0, y: 0 };

	if (options?.trayBounds) {
		origin = computePickerPositionFromTray(
			options.trayBounds,
			PICKER_SIZE,
			currentDisplays,
		);
	} else {
		try {
			const target = Paste.captureTarget();
			lastCapturedApp = target.app ?? null;
			origin = computePickerPosition({
				caret: target.caret ?? null,
				cursor: target.cursor,
				windowSize: PICKER_SIZE,
				displays: currentDisplays,
			});
		} catch {
			lastCapturedApp = null;
			origin = computePickerPosition({
				caret: null,
				cursor: { x: 0, y: 0 },
				windowSize: PICKER_SIZE,
				displays: currentDisplays,
			});
		}
	}

	batch(() => {
		searchQuery.set("");
		searchActive.set(false);
		searchInputFocused.set(false);
		previewItem.set(null);
		pageIndex.set(0);
		selectedIndex.set(0);
		pickerVisible.set(true);
	});

	void fetchPickerPage("first");
	if (isAccessibilityDenied()) {
		void refreshAccessibilityStatus();
	}

	if (isAvailable) {
		const win = Window.get("picker");
		if (win) {
			win.setBounds({ origin, size: PICKER_SIZE });
			win.show();
			// Per Stage 0 macOS V1/V2: non-activating NSPanel must be focused after show()
			// to become key window and receive keyboard/IME input without activating the app.
			if (platform.os === "macos") {
				win.focus();
			}
		}
	}
}

export function togglePicker(options?: { trayBounds?: Bounds | null }): void {
	if (pickerVisible()) {
		hidePicker();
	} else {
		showPicker(options);
	}
}

export function handlePickerFocusChange(focused: boolean): void {
	if (!focused && pickerVisible() && !contextMenuOpen()) {
		hidePicker();
	}
}

export async function pasteClip(
	item: ClipItem,
	opts?: { plain?: boolean },
): Promise<void> {
	if (!pickerVisible()) {
		return;
	}
	const plain = Boolean(opts?.plain);
	lastPickerAction.set({ type: "paste", id: item.id, plain });
	if (platform.os === "windows") {
		try {
			nativeRestoreTargetFocus();
		} catch {
			// Ignore focus restore failures when native Paste module is unavailable.
		}
	}
	hidePicker();
	try {
		const outcome = await nativePasteClip(item.id, {
			plain,
			restoreFocus: false,
		});
		if (outcome === "copiedOnly") {
			void handleCopiedOnlyPaste();
		} else {
			clearPasteFallbackNotice();
		}
	} catch {
		try {
			await Clipboard.writeText(item.preview);
		} catch {
			// Ignore clipboard errors in environments without clipboard capability.
		}
	}
}

export async function copyClip(item: ClipItem): Promise<void> {
	if (!pickerVisible()) {
		return;
	}
	lastPickerAction.set({ type: "copy", id: item.id });
	hidePicker();
	try {
		await nativeCopyClip(item.id);
	} catch {
		try {
			await Clipboard.writeText(item.preview);
		} catch {
			// Ignore clipboard errors in environments without clipboard capability.
		}
	}
}

export async function togglePinClip(item: ClipItem): Promise<void> {
	await setClipPinned(item.id, !item.pinned);
	await fetchPickerPage("clamp");
}

export async function deleteClip(item: ClipItem): Promise<void> {
	await removeClip(item.id);
	await fetchPickerPage("clamp");
}

export function toggleRecordingPaused(): void {
	const next = !recordingPaused();
	recordingPaused.set(next);
	try {
		setStorePaused(next);
	} catch {
		// Ignore when store is unavailable.
	}
}

export function subscribePickerStoreChanges(): () => void {
	return onStoreChange(() => {
		if (
			pickerVisible() &&
			pageIndex() === 0 &&
			searchQuery().trim().length === 0
		) {
			void fetchPickerPage("clamp");
		}
	});
}

function isPrintableSearchKey(e: KeyEvent): boolean {
	if (e.modifiers.control || e.modifiers.alt || e.modifiers.platform) {
		return false;
	}
	return e.key.length === 1;
}

function isPrintableTriggerKey(e: KeyEvent): boolean {
	if (!isPrintableSearchKey(e)) {
		return false;
	}
	if (e.key === " " || (e.key >= "0" && e.key <= "9")) {
		return false;
	}
	return true;
}

export function handleCapturedBrowseKey(event: CapturedKeyEvent): void {
	if (!pickerVisible()) {
		return;
	}
	if (event.kind === "printable") {
		pendingWindowsSearchReplay = true;
		openSearch();
		return;
	}

	const key = event.key;
	if (event.ctrl && !event.alt) {
		const lower = key.toLowerCase();
		if (lower === "c") {
			const item = selectedClip();
			if (item) {
				void copyClip(item);
			}
			return;
		}
		if (!event.shift && lower === "p") {
			const item = selectedClip();
			if (item) {
				void togglePinClip(item);
			}
			return;
		}
		if (!event.shift && key.length === 1 && key >= "0" && key <= "9") {
			const item = clipItems()[Number(key)];
			if (item) {
				void pasteClip(item, { plain: false });
			}
			return;
		}
		return;
	}

	if (event.alt && !event.ctrl) {
		if (key.length === 1 && key >= "0" && key <= "9") {
			selectIndex(Number(key));
		}
		return;
	}

	switch (key) {
		case "ArrowUp":
			moveSelection(-1);
			break;
		case "ArrowDown":
			moveSelection(1);
			break;
		case "ArrowLeft":
			if (searchQuery().length === 0) {
				shiftCategory(-1);
			}
			break;
		case "ArrowRight":
			if (searchQuery().length === 0) {
				shiftCategory(1);
			}
			break;
		case "Tab":
			if (event.shift) {
				prevPage();
			} else {
				nextPage();
			}
			break;
		case "Enter": {
			const item = selectedClip();
			if (item) {
				void pasteClip(item, { plain: event.shift });
			}
			break;
		}
		case "Escape":
			if (previewItem() !== null) {
				previewItem.set(null);
			} else if (searchActive()) {
				clearSearch();
			} else {
				hidePicker();
			}
			break;
		case " ":
			if (searchQuery().length === 0) {
				togglePreview();
			}
			break;
		case "Delete": {
			const item = selectedClip();
			if (item) {
				void deleteClip(item);
			}
			break;
		}
		default:
			if (!event.shift && key.length === 1 && key >= "0" && key <= "9") {
				const item = clipItems()[Number(key)];
				if (item) {
					void pasteClip(item, { plain: false });
				}
			}
			break;
	}
}

export function syncWindowsPickerHooks(os: string = platform.os): void {
	if (os !== "windows") {
		return;
	}
	const visible = pickerVisible();
	const searching = isSearchMode();
	const menuOpen = contextMenuOpen();

	if (visible) {
		if (!stopOutsidePress) {
			try {
				stopOutsidePress = onOutsidePickerPress(() => {
					if (pickerVisible() && !contextMenuOpen()) {
						hidePicker();
					}
				});
			} catch {
				stopOutsidePress = null;
			}
		}
	} else if (stopOutsidePress) {
		const stop = stopOutsidePress;
		stopOutsidePress = null;
		try {
			stop();
		} catch {
			// Ignore hook teardown errors.
		}
	}

	const shouldCaptureBrowse = visible && !searching && !menuOpen;
	if (shouldCaptureBrowse) {
		if (!browseKeysCaptured || pendingWindowsSearchReplay) {
			pendingWindowsSearchReplay = false;
			try {
				captureBrowseKeys(handleCapturedBrowseKey);
				browseKeysCaptured = true;
			} catch {
				browseKeysCaptured = false;
			}
		}
	} else if (browseKeysCaptured) {
		// Keep the Rust pending_replay buffer alive during browse->search transition
		// until flushPendingWindowsSearchKeys() replays the queued scan codes.
		if (!(visible && searching && pendingWindowsSearchReplay)) {
			pendingWindowsSearchReplay = false;
			browseKeysCaptured = false;
			try {
				captureBrowseKeys(null);
			} catch {
				// Ignore hook teardown errors.
			}
		}
	}
}

export function flushPendingWindowsSearchKeys(os: string = platform.os): void {
	if (os !== "windows" || !pendingWindowsSearchReplay) {
		return;
	}
	pendingWindowsSearchReplay = false;
	try {
		replayPendingSearchKeys();
	} catch {
		// Ignore replay errors when native hook module is unavailable.
	}
	if (browseKeysCaptured) {
		browseKeysCaptured = false;
		try {
			captureBrowseKeys(null);
		} catch {
			// Ignore hook teardown errors.
		}
	}
}

export function teardownWindowsPickerHooks(): void {
	pendingWindowsSearchReplay = false;
	if (browseKeysCaptured) {
		browseKeysCaptured = false;
		try {
			captureBrowseKeys(null);
		} catch {
			// Ignore hook teardown errors.
		}
	}
	if (stopOutsidePress) {
		const stop = stopOutsidePress;
		stopOutsidePress = null;
		try {
			stop();
		} catch {
			// Ignore hook teardown errors.
		}
	}
}

/**
 * Activates search mode immediately when a printable non-digit key is pressed
 * while browsing the picker, and buffers subsequent keystrokes until the search
 * `<Input>` actually receives focus (structured shortcuts are bound via `bindPickerKeymap`).
 */
export function handlePickerKeyDown(e: KeyEvent): boolean {
	if (!pickerVisible() || e.isComposing) {
		return false;
	}
	if (!searchActive()) {
		if (isPrintableTriggerKey(e)) {
			openSearch(e.key);
			return true;
		}
		return false;
	}
	if (searchInputFocused()) {
		return false;
	}
	if (isPrintableSearchKey(e)) {
		setSearchInput(searchQuery() + e.key);
		return true;
	}
	if (
		e.key === "Backspace" &&
		!e.modifiers.control &&
		!e.modifiers.alt &&
		!e.modifiers.platform
	) {
		const current = searchQuery();
		if (current.length > 0) {
			setSearchInput(Array.from(current).slice(0, -1).join(""));
			return true;
		}
	}
	return false;
}

export function bindPickerKeymap(): void {
	const alwaysBindings: Record<string, () => void> = {
		escape: () => {
			if (!pickerVisible()) return;
			if (previewItem() !== null) {
				previewItem.set(null);
			} else if (searchActive()) {
				clearSearch();
			} else {
				hidePicker();
			}
		},
		tab: () => {
			if (!pickerVisible()) return;
			nextPage();
		},
		"shift+tab": () => {
			if (!pickerVisible()) return;
			prevPage();
		},
		enter: () => {
			if (!pickerVisible()) return;
			const item = selectedClip();
			if (item) {
				void pasteClip(item, { plain: false });
			}
		},
		"shift+enter": () => {
			if (!pickerVisible()) return;
			const item = selectedClip();
			if (item) {
				void pasteClip(item, { plain: true });
			}
		},
	};

	for (let digit = 0; digit <= 9; digit += 1) {
		alwaysBindings[`alt+${digit}`] = () => {
			if (!pickerVisible()) return;
			selectIndex(digit);
		};
		alwaysBindings[`mod+${digit}`] = () => {
			if (!pickerVisible()) return;
			const item = clipItems()[digit];
			if (item) {
				void pasteClip(item, { plain: false });
			}
		};
	}

	keymap.bind(alwaysBindings, {
		when: "always",
		overFocused: true,
		scope: "window",
	});

	keymap.bind(
		{
			up: () => {
				if (!pickerVisible()) return;
				moveSelection(-1);
			},
			down: () => {
				if (!pickerVisible()) return;
				moveSelection(1);
			},
		},
		{
			when: "always",
			repeat: true,
			overFocused: true,
			scope: "window",
		},
	);

	const browseBindings: Record<string, () => void> = {
		"mod+c": () => {
			if (!pickerVisible()) return;
			const item = selectedClip();
			if (item) {
				void copyClip(item);
			}
		},
		"mod+p": () => {
			if (!pickerVisible()) return;
			const item = selectedClip();
			if (item) {
				void togglePinClip(item);
			}
		},
		delete: () => {
			if (!pickerVisible()) return;
			const item = selectedClip();
			if (item) {
				void deleteClip(item);
			}
		},
		space: () => {
			if (!pickerVisible()) return;
			if (searchQuery().length === 0) {
				togglePreview();
			}
		},
		left: () => {
			if (!pickerVisible()) return;
			if (searchQuery().length === 0) {
				shiftCategory(-1);
			}
		},
		right: () => {
			if (!pickerVisible()) return;
			if (searchQuery().length === 0) {
				shiftCategory(1);
			}
		},
	};

	for (let digit = 0; digit <= 9; digit += 1) {
		browseBindings[String(digit)] = () => {
			if (!pickerVisible() || searchActive()) return;
			const item = clipItems()[digit];
			if (item) {
				void pasteClip(item, { plain: false });
			}
		};
	}

	keymap.bind(browseBindings, {
		when: "notEditing",
		overFocused: "pointer",
		scope: "window",
	});
}
