import { batch, Clipboard, computed, keymap, platform, signal } from "nsh";
import { displays, isAvailable, Window } from "nsh/desktop";
import type { Bounds, KeyEvent, Point, Size } from "nsh/types";
import type { ClipFilter, ClipItem, ClipPreview } from "../types";
import {
	type CapturedKeyEvent,
	captureBrowseKeys,
	onOutsidePickerPress,
	replayPendingSearchKeys,
} from "./hotkey";
import {
	captureTarget,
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
	computePreviewLayout,
	findDisplayForPoint,
	type PreviewLayout,
} from "./positioning";
import {
	getClipPreview,
	listClips,
	onStoreChange,
	removeClip,
	setClipPinned,
	setStoreCleanupDeferred,
	setStorePaused,
} from "./store";

export const PAGE_SIZE = 10;
export const SEARCH_DEBOUNCE_MS = 80;
export const HOVER_PREVIEW_DELAY_MS = 350;
export const DEFAULT_SUMMON_SHORTCUT = "mod+shift+v";
export const PICKER_SIZE = { width: 360, height: 375 } as const;
const IMAGE_ROW_EXTRA_HEIGHT = 14;
const SEARCH_BAR_EXTRA_HEIGHT = 32;
const PREVIEW_FOOTER_HEIGHT = 42;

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

export type ListTransitionDirection =
	| "none"
	| "next"
	| "prev"
	| "cat-left"
	| "cat-right";

export const pickerVisible = signal(false);
export const pickerShowVersion = signal(0);
export const listTransitionDirection = signal<ListTransitionDirection>("none");
export const listTransitionVersion = signal(0);
export const listMutationVersion = signal(0);
export const clipItems = signal<ClipItem[]>([]);
export const totalClips = signal(0);
export const pageIndex = signal(0);
export const selectedIndex = signal(0);
export const activeCategory = signal<PickerCategory>("all");
export const searchQuery = signal("");
export const searchActive = signal(false);
export const searchInputFocused = signal(false);
export const previewItem = signal<ClipItem | null>(null);
export const previewDetail = signal<ClipPreview | null>(null);
export const targetAppName = signal<string | null>(null);
export const pickerBounds = signal<Bounds>({
	origin: { x: 0, y: 0 },
	size: { ...PICKER_SIZE },
});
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

function hasImageThumbnail(item: ClipItem): boolean {
	if (item.kind !== "image" || !item.meta) {
		return false;
	}
	try {
		const parsed: unknown = JSON.parse(item.meta);
		if (parsed && typeof parsed === "object") {
			const record = parsed as Record<string, unknown>;
			const raw = record.thumbPath ?? record.thumb_path ?? record.thumbUrl;
			return typeof raw === "string" && raw.length > 0;
		}
	} catch {
		return false;
	}
	return false;
}

export const pickerSize = computed<Size>(() => {
	let imageRows = 0;
	for (const item of clipItems()) {
		if (hasImageThumbnail(item)) {
			imageRows += 1;
		}
	}
	const extra =
		imageRows * IMAGE_ROW_EXTRA_HEIGHT +
		(searchActive() ? SEARCH_BAR_EXTRA_HEIGHT : 0);
	return {
		width: PICKER_SIZE.width,
		height: PICKER_SIZE.height + extra,
	};
});

let requestSeq = 0;
let previewRequestSeq = 0;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let hoverPreviewTimer: ReturnType<typeof setTimeout> | null = null;
let lastCapturedApp: string | null = null;
let lastPickerOrigin: Point | null = null;
let lastAppliedPickerHeight: number | null = null;
let previewWindowShown = false;
let stopOutsidePress: (() => void) | null = null;
let browseKeysCaptured = false;
let pendingWindowsSearchReplay = false;
const clipListOffsetY = signal(0);
const rowBoundsMap = new Map<number, { y: number; height: number }>();
export const clipRowBoundsVersion = signal(0);

export function getClipRowBounds(
	index: number,
): { y: number; height: number } | undefined {
	return rowBoundsMap.get(index);
}

export function getLastCapturedApp(): string | null {
	return lastCapturedApp;
}

export function fallbackAppDisplayName(
	appId: string | null | undefined,
): string | null {
	if (!appId) {
		return null;
	}
	const trimmed = appId.trim();
	if (trimmed.length === 0) {
		return null;
	}
	if (trimmed.toLowerCase().endsWith(".exe") && trimmed.length > 4) {
		return trimmed.slice(0, -4);
	}
	if (trimmed.includes(".")) {
		const parts = trimmed.split(".").filter(Boolean);
		const last = parts[parts.length - 1];
		if (last) {
			return last;
		}
	}
	return trimmed;
}

function buildFallbackPreview(item: ClipItem): ClipPreview {
	let imagePath: string | null = null;
	let imageWidth: number | null = null;
	let imageHeight: number | null = null;
	if (item.meta) {
		try {
			const parsed: unknown = JSON.parse(item.meta);
			if (parsed && typeof parsed === "object") {
				const record = parsed as Record<string, unknown>;
				const rawThumb =
					record.thumbPath ?? record.thumb_path ?? record.thumbUrl;
				if (typeof rawThumb === "string" && rawThumb.length > 0) {
					imagePath = rawThumb;
				}
				if (typeof record.width === "number" && record.width > 0) {
					imageWidth = record.width;
				}
				if (typeof record.height === "number" && record.height > 0) {
					imageHeight = record.height;
				}
			}
		} catch {
			// Ignore malformed metadata JSON.
		}
	}

	const isText = item.kind === "text" || item.kind === "rich";
	const text = isText ? item.preview : null;
	const lineCount =
		text !== null ? Math.max(1, text.split(/\r\n|\r|\n/).length) : null;
	const charCount = text !== null ? Array.from(text).length : null;

	return {
		id: item.id,
		kind: item.kind,
		byteSize: item.byteSize,
		text,
		textTruncated: false,
		lineCount,
		charCount,
		imagePath,
		imageWidth,
		imageHeight,
		files: [],
		sourceApp: item.sourceApp ?? null,
		sourceAppName: fallbackAppDisplayName(item.sourceApp),
		sourceAppIconPath: null,
	};
}

function setActivePreview(item: ClipItem | null): void {
	const seq = ++previewRequestSeq;
	if (!item) {
		batch(() => {
			previewItem.set(null);
			previewDetail.set(null);
		});
		return;
	}
	const fallback = buildFallbackPreview(item);
	batch(() => {
		previewItem.set(item);
		previewDetail.set(fallback);
	});
	void getClipPreview(item.id)
		.then((detail) => {
			if (seq !== previewRequestSeq || previewItem()?.id !== item.id) {
				return;
			}
			if (detail) {
				previewDetail.set(detail);
			}
		})
		.catch(() => {
			// Keep fallback preview when native Store.getPreview is unavailable.
		});
}

export function cancelHoverPreview(): void {
	if (hoverPreviewTimer !== null) {
		clearTimeout(hoverPreviewTimer);
		hoverPreviewTimer = null;
	}
}

export function scheduleHoverPreview(index: number): void {
	cancelHoverPreview();
	if (!pickerVisible() || contextMenuOpen()) {
		return;
	}
	const item = clipItems()[index];
	if (!item) {
		return;
	}
	if (previewItem() !== null) {
		if (selectedIndex() !== index) {
			selectedIndex.set(index);
		}
		if (previewItem()?.id !== item.id) {
			setActivePreview(item);
		}
		return;
	}
	hoverPreviewTimer = setTimeout(() => {
		hoverPreviewTimer = null;
		if (!pickerVisible() || contextMenuOpen()) {
			return;
		}
		const current = clipItems()[index];
		if (!current) {
			return;
		}
		selectedIndex.set(index);
		setActivePreview(current);
	}, HOVER_PREVIEW_DELAY_MS);
}

export function setClipListOffsetY(y: number): void {
	if (Math.abs(clipListOffsetY() - y) >= 0.5) {
		clipListOffsetY.set(y);
	}
}

export function setClipRowBounds(
	index: number,
	y: number,
	height: number,
): void {
	const prev = rowBoundsMap.get(index);
	if (
		prev &&
		Math.abs(prev.y - y) < 0.5 &&
		Math.abs(prev.height - height) < 0.5
	) {
		return;
	}
	rowBoundsMap.set(index, { y, height });
	clipRowBoundsVersion.update((v) => v + 1);
}

export function handlePickerBoundsChange(bounds: Bounds): void {
	lastPickerOrigin = bounds.origin;
	pickerBounds.set(bounds);
}

function estimatePreviewCardSize(detail: ClipPreview): Size {
	if (detail.kind === "image") {
		const maxW = 420;
		const maxH = 420;
		const w = detail.imageWidth ?? 360;
		const h = detail.imageHeight ?? 240;
		const scale = Math.min(1, maxW / Math.max(1, w), maxH / Math.max(1, h));
		const renderedW = Math.round(w * scale);
		const renderedH = Math.round(h * scale);
		return {
			width: Math.max(320, Math.min(444, renderedW + 24)),
			height: Math.max(140, renderedH + 20) + PREVIEW_FOOTER_HEIGHT,
		};
	}

	if (detail.kind === "files") {
		const count = Math.max(1, detail.files.length);
		const contentH = Math.max(76, Math.min(300, count * 38 + 20));
		return {
			width: 380,
			height: contentH + PREVIEW_FOOTER_HEIGHT,
		};
	}

	const text = detail.text ?? "";
	const rawLines = text.split(/\r\n|\r|\n/);
	let wrappedLines = 0;
	for (const line of rawLines) {
		wrappedLines += Math.max(1, Math.ceil(Array.from(line).length / 36));
		if (wrappedLines >= 16) {
			break;
		}
	}
	const contentH = Math.max(64, Math.min(320, wrappedLines * 21 + 28));
	return {
		width: 360,
		height: contentH + PREVIEW_FOOTER_HEIGHT,
	};
}

const previewAnchorRowCenterY = computed<number>(() => {
	clipRowBoundsVersion();
	const items = clipItems();
	const preview = previewItem();
	const idx = preview
		? items.findIndex((item) => item.id === preview.id)
		: selectedIndex();
	const resolvedIdx = idx >= 0 ? idx : selectedIndex();
	const measured = rowBoundsMap.get(resolvedIdx);
	if (measured) {
		return clipListOffsetY() + measured.y + measured.height / 2;
	}
	let y = searchActive() ? SEARCH_BAR_EXTRA_HEIGHT + 4 : 6;
	for (let i = 0; i < resolvedIdx && i < items.length; i += 1) {
		y += hasImageThumbnail(items[i]) ? 44 : 30;
	}
	const rowH =
		items[resolvedIdx] && hasImageThumbnail(items[resolvedIdx]) ? 44 : 30;
	return y + rowH / 2;
});

export const previewLayout = computed<PreviewLayout | null>(() => {
	if (!pickerVisible()) {
		return null;
	}
	const detail = previewDetail();
	if (!previewItem() || !detail) {
		return null;
	}
	return computePreviewLayout({
		pickerBounds: pickerBounds(),
		rowCenterY: previewAnchorRowCenterY(),
		cardSize: estimatePreviewCardSize(detail),
		displays: displays(),
	});
});

export function syncPreviewWindow(): void {
	const layout = previewLayout();
	if (!isAvailable) {
		return;
	}
	const win = Window.get("preview");
	if (!win) {
		return;
	}
	if (!layout) {
		if (previewWindowShown) {
			previewWindowShown = false;
			win.hide();
		}
		return;
	}
	win.setBounds(layout.windowBounds);
	if (!previewWindowShown) {
		previewWindowShown = true;
		win.show();
	}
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
	options?: { animateMutation?: boolean },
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
			await fetchPickerPage(select, options);
			return;
		}
		batch(() => {
			if (options?.animateMutation) {
				listMutationVersion.update((v) => v + 1);
			}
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
				setActivePreview(null);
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
	cancelHoverPreview();
	batch(() => {
		searchQuery.set(value);
		if (value.length > 0) {
			searchActive.set(true);
		}
		setActivePreview(null);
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
	cancelHoverPreview();
	searchActive.set(true);
	setActivePreview(null);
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
	cancelHoverPreview();
	batch(() => {
		searchQuery.set("");
		searchActive.set(false);
		searchInputFocused.set(false);
		setActivePreview(null);
		pageIndex.set(0);
		selectedIndex.set(0);
	});
	void fetchPickerPage("first");
}

export function selectCategory(category: PickerCategory): void {
	if (category === activeCategory()) {
		return;
	}
	const prevIdx = PICKER_CATEGORIES.findIndex(
		(cat) => cat.id === activeCategory(),
	);
	const nextIdx = PICKER_CATEGORIES.findIndex((cat) => cat.id === category);
	clearSearchTimer();
	cancelHoverPreview();
	batch(() => {
		listTransitionDirection.set(nextIdx >= prevIdx ? "cat-right" : "cat-left");
		listTransitionVersion.update((v) => v + 1);
		activeCategory.set(category);
		setActivePreview(null);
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
		setActivePreview(items[clamped] ?? null);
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
	const direction = clamped > pageIndex() ? "next" : "prev";
	clearSearchTimer();
	cancelHoverPreview();
	batch(() => {
		listTransitionDirection.set(direction);
		listTransitionVersion.update((v) => v + 1);
		pageIndex.set(clamped);
		setActivePreview(null);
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
	cancelHoverPreview();
	if (previewItem() !== null) {
		setActivePreview(null);
		return;
	}
	const item = selectedClip();
	if (item) {
		setActivePreview(item);
	}
}

export function closePreview(): void {
	cancelHoverPreview();
	setActivePreview(null);
}

export function hidePicker(): void {
	clearSearchTimer();
	cancelHoverPreview();
	lastAppliedPickerHeight = null;
	previewWindowShown = false;
	batch(() => {
		pickerVisible.set(false);
		searchInputFocused.set(false);
		setActivePreview(null);
	});
	try {
		setStoreCleanupDeferred(false);
	} catch {
		// Ignore when store is unavailable.
	}
	if (isAvailable) {
		Window.get("preview")?.hide();
		Window.get("picker")?.hide();
	}
}

export function syncPickerWindowSize(): void {
	if (!isAvailable || !pickerVisible()) {
		return;
	}
	const size = pickerSize();
	if (size.height === lastAppliedPickerHeight) {
		return;
	}
	const win = Window.get("picker");
	if (!win) {
		return;
	}
	lastAppliedPickerHeight = size.height;
	if (lastPickerOrigin) {
		const display = findDisplayForPoint(lastPickerOrigin, displays());
		if (display) {
			const { origin: visOrigin, size: visSize } = display.visibleBounds;
			const maxHeight = Math.max(PICKER_SIZE.height, visSize.height - 16);
			const clampedHeight = Math.min(size.height, maxHeight);
			const maxY = visOrigin.y + visSize.height - clampedHeight;
			const nextY = Math.max(visOrigin.y, Math.min(lastPickerOrigin.y, maxY));
			const nextOrigin =
				nextY !== lastPickerOrigin.y
					? { x: lastPickerOrigin.x, y: nextY }
					: lastPickerOrigin;
			const originChanged = nextY !== lastPickerOrigin.y;
			lastPickerOrigin = nextOrigin;
			const nextSize = { width: size.width, height: clampedHeight };
			pickerBounds.set({ origin: nextOrigin, size: nextSize });
			if (originChanged) {
				win.setBounds({ origin: { y: nextY }, size: nextSize });
			} else {
				win.setBounds({ size: nextSize });
			}
			return;
		}
	}
	pickerBounds.set({
		origin: lastPickerOrigin ?? pickerBounds().origin,
		size,
	});
	win.setBounds({ size });
}

export function showPicker(options?: { trayBounds?: Bounds | null }): void {
	clearSearchTimer();
	cancelHoverPreview();
	try {
		setStoreCleanupDeferred(true);
	} catch {
		// Ignore when store is unavailable.
	}

	batch(() => {
		searchQuery.set("");
		searchActive.set(false);
		searchInputFocused.set(false);
		listTransitionDirection.set("none");
		setActivePreview(null);
		pageIndex.set(0);
		selectedIndex.set(0);
	});

	const size = pickerSize();
	const currentDisplays = displays();
	let origin = { x: 0, y: 0 };

	let target: ReturnType<typeof captureTarget> | null = null;
	try {
		target = captureTarget();
		lastCapturedApp = target.app ?? null;
		targetAppName.set(
			target.appName ?? fallbackAppDisplayName(target.app) ?? null,
		);
	} catch {
		lastCapturedApp = null;
		targetAppName.set(null);
	}

	if (options?.trayBounds) {
		origin = computePickerPositionFromTray(
			options.trayBounds,
			size,
			currentDisplays,
		);
	} else if (target) {
		origin = computePickerPosition({
			caret: target.caret ?? null,
			focusedInput: target.focusedInput,
			cursor: target.cursor,
			windowSize: size,
			displays: currentDisplays,
		});
	} else {
		origin = computePickerPosition({
			caret: null,
			cursor: { x: 0, y: 0 },
			windowSize: size,
			displays: currentDisplays,
		});
	}

	lastPickerOrigin = origin;
	lastAppliedPickerHeight = size.height;
	pickerBounds.set({ origin, size });
	batch(() => {
		pickerShowVersion.update((v) => v + 1);
		pickerVisible.set(true);
	});

	void fetchPickerPage("first");
	if (isAccessibilityDenied()) {
		void refreshAccessibilityStatus();
	}

	if (isAvailable) {
		const win = Window.get("picker");
		if (win) {
			win.setBounds({ origin, size });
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
	await fetchPickerPage("clamp", { animateMutation: true });
}

export async function deleteClip(item: ClipItem): Promise<void> {
	await removeClip(item.id);
	await fetchPickerPage("clamp", { animateMutation: true });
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
				closePreview();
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
				closePreview();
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
