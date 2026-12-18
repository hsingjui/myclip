import { batch, computed, keymap, platform, signal } from "nsh";
import { displays, isAvailable, Window } from "nsh/desktop";
import { t } from "nsh/i18n";
import type { Bounds, KeyEvent, Point, Size } from "nsh/types";
import type { ClipFilter, ClipItem, ClipPreview } from "../types";
import {
	type CapturedKeyEvent,
	captureBrowseKeys,
	onOutsidePickerPress,
} from "./hotkey";
import {
	captureTarget,
	copyClip as nativeCopyClip,
	pasteClip as nativePasteClip,
} from "./paste";
import {
	clearPasteFallbackNotice,
	handleCopiedOnlyPaste,
	isAccessibilityDenied,
	pasteFallbackNotice,
	refreshAccessibilityStatus,
} from "./permissions";
import {
	computePickerPosition,
	computePickerPositionFromTray,
	computePreviewLayout,
	expandBoundsForShadow,
	findDisplayForPoint,
	insetBoundsFromShadow,
	type PickerFallbackPosition,
	type PickerPopupPosition,
	type PreviewLayout,
} from "./positioning";
import { isClipFilesMissing, refreshMissingFiles } from "./fileStatus";
import { createLogger } from "./logger";
import { settingsValues } from "./settings";
import {
	getClipPreview,
	listClips,
	onStoreChange,
	removeClip,
	setClipPinned,
	setStoreCleanupDeferred,
	setStorePaused,
} from "./store";

const log = createLogger("clipboard");

export const PAGE_SIZE = 10;
export const SEARCH_DEBOUNCE_MS = 16;
const PREVIEW_CACHE_MAX = 32;
export const CLIP_ROW_HEIGHT = 34;
export const CLIP_IMAGE_ROW_HEIGHT = 48;
export const MACOS_CLIP_IMAGE_ROW_HEIGHT = 44;
const FOOTER_EXTRA_HEIGHT = 38;
const HOVER_LEAVE_DELAY_MS = 80;
const WARM_REFRESH_DEBOUNCE_MS = 100;
const FOOTER_COLLAPSE_SETTLE_MS = 200;
export const PICKER_SIZE = { width: 368, height: 388 } as const;
export const MACOS_PICKER_SIZE = { width: 368, height: 386 } as const;
export const PREVIEW_FOOTER_HEIGHT = 56;

export function clipImageRowHeight(): number {
	return platform.os === "macos"
		? MACOS_CLIP_IMAGE_ROW_HEIGHT
		: CLIP_IMAGE_ROW_HEIGHT;
}

export function pickerBaseSize(): Size {
	return platform.os === "macos" ? MACOS_PICKER_SIZE : PICKER_SIZE;
}

function baseListHeight(): number {
	return PAGE_SIZE * CLIP_ROW_HEIGHT + (platform.os === "macos" ? 10 : 12);
}

export function rowIndexToDigit(index: number): number {
	return (index + 1) % 10;
}

export function digitToRowIndex(digit: number): number {
	return digit === 0 ? 9 : digit - 1;
}

export type PickerCategory = "all" | "pinned" | "text" | "image" | "files";

export interface PickerCategoryOption {
	id: PickerCategory;
	labelKey:
		| "clipboard.category.all"
		| "clipboard.category.pinned"
		| "clipboard.category.text"
		| "clipboard.category.image"
		| "clipboard.category.files";
}

export const PICKER_CATEGORIES: readonly PickerCategoryOption[] = [
	{ id: "all", labelKey: "clipboard.category.all" },
	{ id: "pinned", labelKey: "clipboard.category.pinned" },
	{ id: "text", labelKey: "clipboard.category.text" },
	{ id: "image", labelKey: "clipboard.category.image" },
	{ id: "files", labelKey: "clipboard.category.files" },
];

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
export const searchCursor = signal(0);
export const searchActive = signal(false);
export const searchInputFocused = signal(false);
export const previewItem = signal<ClipItem | null>(null);
export const previewDetail = signal<ClipPreview | null>(null);
export const targetAppName = signal<string | null>(null);
const pickerOrigin = signal<Point>({ x: 0, y: 0 });
export const recordingPaused = signal(false);
const pickerActionErrorKind = signal<"paste" | "copy" | null>(null);
export const pickerActionError = computed(() => {
	switch (pickerActionErrorKind()) {
		case "paste":
			return t("clipboard.pasteFailed");
		case "copy":
			return t("clipboard.copyFailed");
		default:
			return null;
	}
});
export function clearPickerActionError(): void {
	pickerActionErrorKind.set(null);
}
export const rowContextMenu = signal<{
	position: Point;
	actions: { id: string; label: string; run: () => void }[];
} | null>(null);
export const rowContextMenuIndex = signal(-1);
const contextMenuOpen = computed(() => rowContextMenu() !== null);
const pickerHovered = signal(false);
const pickerFooterClosing = signal(false);

export const pickerFooterExpanded = computed(
	() =>
		pickerHovered() ||
		pickerActionError() !== null ||
		pasteFallbackNotice() !== null ||
		isAccessibilityDenied(),
);

export const pickerFooterVisible = computed(
	() => pickerFooterExpanded() || pickerFooterClosing(),
);

export const totalPages = computed(() =>
	Math.max(1, Math.ceil(totalClips() / PAGE_SIZE)),
);

export function selectedClip(): ClipItem | null {
	return clipItems()[selectedIndex()] ?? null;
}

export const isSearchMode = computed(
	() => searchActive() || searchQuery().length > 0,
);

export const pickerFocusable = computed(() => platform.os !== "windows");

const imageThumbCache = new WeakMap<ClipItem, boolean>();

export function hasImageThumbnail(item: ClipItem): boolean {
	if (item.kind !== "image" || !item.meta) {
		return false;
	}
	const cached = imageThumbCache.get(item);
	if (cached !== undefined) {
		return cached;
	}
	let result = false;
	try {
		const parsed: unknown = JSON.parse(item.meta);
		if (parsed && typeof parsed === "object") {
			const record = parsed as Record<string, unknown>;
			const raw = record.thumbPath ?? record.thumb_path ?? record.thumbUrl;
			result = typeof raw === "string" && raw.length > 0;
		}
	} catch {
		result = false;
	}
	imageThumbCache.set(item, result);
	return result;
}

const imageRowsCount = computed(() => {
	let count = 0;
	for (const item of clipItems()) {
		if (hasImageThumbnail(item)) {
			count += 1;
		}
	}
	return count;
});

export const clipRowGap = computed(() =>
	Math.max(0, Math.min(5, Math.round(settingsValues().quickMenuRowSpacing))),
);

export const clipListHeight = computed(
	() =>
		baseListHeight() +
		Math.max(0, clipItems().length - 1) * clipRowGap() +
		imageRowsCount() * (clipImageRowHeight() - CLIP_ROW_HEIGHT),
);

export const pickerSize = computed<Size>(() => {
	const base = pickerBaseSize();
	const extra =
		clipListHeight() -
		baseListHeight() +
		(pickerFooterVisible() ? FOOTER_EXTRA_HEIGHT : 0);
	return {
		width: base.width,
		height: base.height + extra,
	};
});

export const pickerBounds = computed<Bounds>(() => {
	const size = pickerSize();
	const origin = pickerOrigin();
	if (!isAvailable || !pickerVisible()) {
		return { origin, size };
	}
	const display = findDisplayForPoint(origin, displays());
	if (!display) {
		return { origin, size };
	}
	const { origin: visOrigin, size: visSize } = display.visibleBounds;
	const maxHeight = Math.max(pickerBaseSize().height, visSize.height - 16);
	const height = Math.min(size.height, maxHeight);
	const maxY = visOrigin.y + visSize.height - height;
	const y = Math.max(visOrigin.y, Math.min(origin.y, maxY));
	return {
		origin: y !== origin.y ? { x: origin.x, y } : origin,
		size: { width: size.width, height },
	};
});

let requestSeq = 0;
/** Page that `clipItems` currently holds; `pageIndex` moves ahead of it while a fetch is in flight. */
let loadedPageIndex = 0;
let previewRequestSeq = 0;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let hoverPreviewTimer: ReturnType<typeof setTimeout> | null = null;
let pickerHoverLeaveTimer: ReturnType<typeof setTimeout> | null = null;
let pickerFooterShrinkTimer: ReturnType<typeof setTimeout> | null = null;
let lastAppliedPickerBounds: Bounds | null = null;
let previewWindowShown = false;
let stopOutsidePress: (() => void) | null = null;
let browseKeysCaptured = false;
let pendingClipboardActions = 0;
const clipListOffsetY = signal(0);
const rowBoundsMap = new Map<number, { y: number; height: number }>();
export const clipRowBoundsVersion = signal(0);

export function getClipRowBounds(
	index: number,
): { y: number; height: number } | undefined {
	return rowBoundsMap.get(index);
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
				// Multi-file clips keep their file list; only a single image file previews as an image.
				const canPreviewImage = item.kind !== "files" || record.fileCount === 1;
				if (
					canPreviewImage &&
					typeof rawThumb === "string" &&
					rawThumb.length > 0
				) {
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

const previewDetailCache = new Map<number, ClipPreview>();

function getCachedPreview(id: number): ClipPreview | undefined {
	const cached = previewDetailCache.get(id);
	if (cached !== undefined) {
		// Refresh LRU position.
		previewDetailCache.delete(id);
		previewDetailCache.set(id, cached);
	}
	return cached;
}

function cachePreview(detail: ClipPreview): void {
	if (previewDetailCache.has(detail.id)) {
		previewDetailCache.delete(detail.id);
	} else if (previewDetailCache.size >= PREVIEW_CACHE_MAX) {
		const oldest = previewDetailCache.keys().next().value;
		if (oldest !== undefined) {
			previewDetailCache.delete(oldest);
		}
	}
	previewDetailCache.set(detail.id, detail);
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
	const cached = getCachedPreview(item.id);
	if (cached) {
		batch(() => {
			previewItem.set(item);
			previewDetail.set(cached);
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
			if (detail) {
				cachePreview(detail);
			}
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
	if (selectedIndex() !== index) {
		selectedIndex.set(index);
	}
	const { quickMenuHoverPreview, quickMenuHoverPreviewDelay } =
		settingsValues();
	if (!quickMenuHoverPreview) {
		return;
	}
	if (previewItem() !== null) {
		if (previewItem()?.id !== item.id) {
			setActivePreview(item);
		}
		return;
	}
	const delayMs = Math.max(0, Math.round(quickMenuHoverPreviewDelay));
	hoverPreviewTimer = setTimeout(() => {
		hoverPreviewTimer = null;
		if (!pickerVisible() || contextMenuOpen()) {
			return;
		}
		const current = clipItems()[index];
		if (current?.id !== item.id || selectedIndex() !== index) {
			return;
		}
		setActivePreview(current);
	}, delayMs);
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

export function handlePickerBoundsChange(windowBounds: Bounds): void {
	const bounds = insetBoundsFromShadow(windowBounds);
	const applied = lastAppliedPickerBounds;
	if (
		applied &&
		Math.abs(applied.origin.x - bounds.origin.x) < 1 &&
		Math.abs(applied.origin.y - bounds.origin.y) < 1
	) {
		return;
	}
	lastAppliedPickerBounds = bounds;
	pickerOrigin.set(bounds.origin);
}

export function isImagePreview(detail: ClipPreview): boolean {
	return (
		detail.kind === "image" ||
		(detail.kind === "files" && Boolean(detail.imagePath))
	);
}

function estimatePreviewCardSize(detail: ClipPreview): Size {
	if (isImagePreview(detail)) {
		const maxW = 420;
		const maxH = 420;
		const w = detail.imageWidth ?? 360;
		const h = detail.imageHeight ?? 240;
		const scale = Math.min(1, maxW / Math.max(1, w), maxH / Math.max(1, h));
		const renderedW = Math.round(w * scale);
		const renderedH = Math.round(h * scale);
		return {
			width: Math.max(320, Math.min(444, renderedW + 24)),
			height: Math.max(140, renderedH + 18) + PREVIEW_FOOTER_HEIGHT,
		};
	}

	if (detail.kind === "files") {
		const count = Math.max(1, detail.files.length);
		const contentH = Math.max(68, Math.min(300, count * 48 + 16));
		return {
			width: 384,
			height: contentH + PREVIEW_FOOTER_HEIGHT,
		};
	}

	const text = detail.text ?? "";
	const rawLines = text.split(/\r\n|\r|\n/);
	let wrappedLines = 0;
	for (const line of rawLines) {
		let width = 0;
		for (const ch of line) {
			width += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 14 : 7;
		}
		wrappedLines += Math.max(1, Math.ceil(width / 334));
		if (wrappedLines >= 16) {
			break;
		}
	}
	const contentH = Math.max(42, Math.min(320, wrappedLines * 22 + 20));
	return {
		width: 368,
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
	const gap = clipRowGap();
	const imageRowH = clipImageRowHeight();
	let y = platform.os === "macos" ? 6 : 8;
	for (let i = 0; i < resolvedIdx && i < items.length; i += 1) {
		y += (hasImageThumbnail(items[i]) ? imageRowH : CLIP_ROW_HEIGHT) + gap;
	}
	const rowH =
		items[resolvedIdx] && hasImageThumbnail(items[resolvedIdx])
			? imageRowH
			: CLIP_ROW_HEIGHT;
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
	win.setBounds(expandBoundsForShadow(layout.windowBounds));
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
	options?: {
		animateMutation?: boolean;
		transition?: ListTransitionDirection;
	},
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
		const maxPage = Math.max(0, Math.ceil(result.total / PAGE_SIZE) - 1);
		if (currentPage > maxPage && result.total > 0) {
			pageIndex.set(maxPage);
			await fetchPickerPage(select, options);
			return;
		}
		batch(() => {
			if (result.total === 0) {
				pageIndex.set(0);
			}
			rowBoundsMap.clear();
			if (options?.animateMutation) {
				listMutationVersion.update((v) => v + 1);
			}
			if (options?.transition && options.transition !== "none") {
				listTransitionDirection.set(options.transition);
				listTransitionVersion.update((v) => v + 1);
			}
			loadedPageIndex = currentPage;
			clipItems.set(result.items);
			totalClips.set(result.total);
			// Hidden warm refreshes skip the file-existence check; showing the picker re-fetches.
			if (pickerVisible()) {
				void refreshMissingFiles(result.items);
			}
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
	} catch (error) {
		log.warn(`failed to load page ${currentPage}`, error);
		if (seq === requestSeq) {
			pageIndex.set(loadedPageIndex);
		}
	}
}

export function setSearchInput(value: string, cursor?: number): void {
	requestSeq += 1;
	clearSearchTimer();
	cancelHoverPreview();
	const charLen = Array.from(value).length;
	const nextCursor =
		cursor === undefined ? charLen : Math.max(0, Math.min(charLen, cursor));
	batch(() => {
		searchQuery.set(value);
		searchCursor.set(nextCursor);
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

export function insertSearchText(text: string): void {
	if (text.length === 0) {
		return;
	}
	const chars = Array.from(searchQuery());
	const pos = Math.max(0, Math.min(chars.length, searchCursor()));
	const inserted = Array.from(text);
	chars.splice(pos, 0, ...inserted);
	setSearchInput(chars.join(""), pos + inserted.length);
}

export function backspaceSearch(): void {
	if (!searchActive()) {
		return;
	}
	const chars = Array.from(searchQuery());
	const pos = Math.max(0, Math.min(chars.length, searchCursor()));
	if (pos === 0) {
		return;
	}
	chars.splice(pos - 1, 1);
	setSearchInput(chars.join(""), pos - 1);
}

export function deleteSearchForward(): void {
	if (!searchActive()) {
		return;
	}
	const chars = Array.from(searchQuery());
	const pos = Math.max(0, Math.min(chars.length, searchCursor()));
	if (pos >= chars.length) {
		return;
	}
	chars.splice(pos, 1);
	setSearchInput(chars.join(""), pos);
}

export function moveSearchCursor(delta: -1 | 1): void {
	const len = Array.from(searchQuery()).length;
	const next = Math.max(0, Math.min(len, searchCursor() + delta));
	searchCursor.set(next);
}

export function setSearchCursorTo(pos: number): void {
	const len = Array.from(searchQuery()).length;
	searchCursor.set(Math.max(0, Math.min(len, pos)));
}

export function openSearch(initialText?: string): void {
	cancelHoverPreview();
	const wasActive = searchActive();
	searchActive.set(true);
	setActivePreview(null);
	if (initialText !== undefined && initialText.length > 0) {
		if (wasActive) {
			insertSearchText(initialText);
		} else {
			setSearchInput(initialText);
		}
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
		searchCursor.set(0);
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
	const transition: ListTransitionDirection =
		nextIdx >= prevIdx ? "cat-right" : "cat-left";
	clearSearchTimer();
	cancelHoverPreview();
	batch(() => {
		activeCategory.set(category);
		setActivePreview(null);
		pageIndex.set(0);
	});
	void fetchPickerPage("first", { transition });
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
	const item = clipItems()[index];
	if (!item) {
		return;
	}
	selectedIndex.set(index);
	if (previewItem() !== null) {
		setActivePreview(item);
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
	const direction: ListTransitionDirection =
		clamped > pageIndex() ? "next" : "prev";
	clearSearchTimer();
	cancelHoverPreview();
	batch(() => {
		pageIndex.set(clamped);
		setActivePreview(null);
	});
	void fetchPickerPage(select, { transition: direction });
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

function clearPickerHoverLeaveTimer(): void {
	if (pickerHoverLeaveTimer !== null) {
		clearTimeout(pickerHoverLeaveTimer);
		pickerHoverLeaveTimer = null;
	}
}

function clearPickerFooterShrinkTimer(): void {
	if (pickerFooterShrinkTimer !== null) {
		clearTimeout(pickerFooterShrinkTimer);
		pickerFooterShrinkTimer = null;
	}
}

export function setPickerHovered(hovered: boolean): void {
	clearPickerHoverLeaveTimer();
	if (hovered) {
		clearPickerFooterShrinkTimer();
		batch(() => {
			pickerFooterClosing.set(false);
			pickerHovered.set(true);
		});
		return;
	}
	pickerHoverLeaveTimer = setTimeout(() => {
		pickerHoverLeaveTimer = null;
		if (!pickerHovered()) {
			return;
		}
		clearPickerFooterShrinkTimer();
		batch(() => {
			pickerFooterClosing.set(true);
			pickerHovered.set(false);
		});
		pickerFooterShrinkTimer = setTimeout(() => {
			pickerFooterShrinkTimer = null;
			pickerFooterClosing.set(false);
		}, FOOTER_COLLAPSE_SETTLE_MS);
	}, HOVER_LEAVE_DELAY_MS);
}

export function hidePicker(): void {
	requestSeq += 1;
	clearSearchTimer();
	cancelHoverPreview();
	clearPickerHoverLeaveTimer();
	clearPickerFooterShrinkTimer();
	lastAppliedPickerBounds = null;
	previewWindowShown = false;
	batch(() => {
		pickerVisible.set(false);
		closeRowContextMenu();
		pickerHovered.set(false);
		pickerFooterClosing.set(false);
		searchInputFocused.set(false);
		setActivePreview(null);
	});
	resumeCleanupWhenIdle();
	if (isAvailable) {
		Window.get("preview")?.hide();
		Window.get("picker")?.hide();
	}
}

function resumeCleanupWhenIdle(): void {
	// Hiding the picker must not let cleanup delete a clip before copy or paste reads it.
	if (pickerVisible() || pendingClipboardActions > 0) {
		return;
	}
	try {
		setStoreCleanupDeferred(false);
	} catch {
		// Ignore when store is unavailable.
	}
}

export function syncPickerWindowSize(): void {
	if (!isAvailable || !pickerVisible()) {
		return;
	}
	const bounds = pickerBounds();
	const last = lastAppliedPickerBounds;
	if (
		last &&
		Math.abs(last.origin.x - bounds.origin.x) < 0.5 &&
		Math.abs(last.origin.y - bounds.origin.y) < 0.5 &&
		Math.abs(last.size.width - bounds.size.width) < 0.5 &&
		Math.abs(last.size.height - bounds.size.height) < 0.5
	) {
		return;
	}
	const win = Window.get("picker");
	if (!win) {
		return;
	}
	lastAppliedPickerBounds = bounds;
	win.setBounds(expandBoundsForShadow(bounds));
}

export function showPicker(options?: { trayBounds?: Bounds | null }): void {
	clearSearchTimer();
	cancelHoverPreview();
	clearPickerHoverLeaveTimer();
	clearPickerFooterShrinkTimer();
	try {
		setStoreCleanupDeferred(true);
	} catch {
		// Ignore when store is unavailable.
	}

	batch(() => {
		closeRowContextMenu();
		searchQuery.set("");
		searchCursor.set(0);
		searchActive.set(false);
		searchInputFocused.set(false);
		pickerHovered.set(false);
		pickerFooterClosing.set(false);
		listTransitionDirection.set("none");
		setActivePreview(null);
		pageIndex.set(0);
		selectedIndex.set(0);
	});

	const size = pickerSize();
	const currentDisplays = displays();
	let origin = { x: 0, y: 0 };

	const { quickMenuPopupPosition, quickMenuFallbackPosition } =
		settingsValues();
	const position: PickerPopupPosition =
		quickMenuPopupPosition === "mouse" || quickMenuPopupPosition === "center"
			? quickMenuPopupPosition
			: "caret";
	const fallbackPosition: PickerFallbackPosition =
		quickMenuFallbackPosition === "center" ? "center" : "mouse";

	let target: ReturnType<typeof captureTarget> | null = null;
	try {
		target = captureTarget(!options?.trayBounds && position === "caret");
		targetAppName.set(
			target.appName ?? fallbackAppDisplayName(target.app) ?? null,
		);
	} catch (error) {
		log.warn("failed to capture paste target", error);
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
			position,
			fallbackPosition,
		});
	} else {
		origin = computePickerPosition({
			caret: null,
			cursor: { x: 0, y: 0 },
			windowSize: size,
			displays: currentDisplays,
			position,
			fallbackPosition,
		});
	}

	pickerOrigin.set(origin);
	lastAppliedPickerBounds = { origin, size };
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
			win.setBounds(expandBoundsForShadow({ origin, size }));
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
	if (!focused && pickerVisible()) {
		hidePicker();
	}
}

export function openRowContextMenu(
	item: ClipItem,
	position: Point,
	fromKeyboard: boolean,
): void {
	cancelHoverPreview();
	batch(() => {
		setActivePreview(null);
		rowContextMenuIndex.set(fromKeyboard ? 0 : -1);
		rowContextMenu.set({
			position,
			actions: [
				{
					id: "paste",
					label: t("clipboard.menu.paste"),
					run: () => void pasteClip(item, { plain: false }),
				},
				{
					id: "paste-plain",
					label:
						item.kind === "files"
							? t("clipboard.menu.pastePaths")
							: t("clipboard.menu.pastePlain"),
					run: () => void pasteClip(item, { plain: true }),
				},
				{
					id: "copy",
					label: t("clipboard.menu.copy"),
					run: () => void copyClip(item),
				},
				{
					id: "pin",
					label: item.pinned
						? t("clipboard.menu.unpin")
						: t("clipboard.menu.pin"),
					run: () => void togglePinClip(item),
				},
				{
					id: "delete",
					label: t("clipboard.menu.delete"),
					run: () => void deleteClip(item),
				},
			],
		});
	});
}

export function closeRowContextMenu(): void {
	rowContextMenu.set(null);
}

export function chooseRowContextMenuAction(index: number): void {
	const action = rowContextMenu()?.actions[index];
	if (action) {
		closeRowContextMenu();
		action.run();
	}
}

function handleRowContextMenuKey(key: string): boolean {
	const menu = rowContextMenu();
	if (!menu) {
		return false;
	}
	if (key === "Escape") {
		closeRowContextMenu();
	} else if (key === "Enter") {
		chooseRowContextMenuAction(rowContextMenuIndex());
	} else if (key === "ArrowUp" || key === "ArrowDown") {
		const index = rowContextMenuIndex();
		const count = menu.actions.length;
		const next =
			key === "ArrowUp" ? (index < 0 ? count - 1 : index - 1) : index + 1;
		rowContextMenuIndex.set((next + count) % count);
	}
	return true;
}

export async function pasteClip(
	item: ClipItem,
	opts?: { plain?: boolean },
): Promise<void> {
	if (!pickerVisible() || isClipFilesMissing(item)) {
		return;
	}
	const plain = opts?.plain ?? settingsValues().pasteAsPlainTextDefault;
	pickerActionErrorKind.set(null);
	clearPasteFallbackNotice();
	pendingClipboardActions += 1;
	try {
		hidePicker();
		const outcome = await nativePasteClip(item.id, {
			plain,
			restoreFocus: false,
		});
		if (outcome === "copiedOnly") {
			log.info(`clip ${item.id} copied only, paste shortcut not sent`);
			void handleCopiedOnlyPaste();
		}
	} catch (error) {
		log.error(`failed to paste clip ${item.id}`, error);
		// Native paste refuses clips it cannot write (e.g. all files missing); writing the
		// preview instead would paste the wrong content and record it as a new clip.
		pickerActionErrorKind.set("paste");
	} finally {
		pendingClipboardActions -= 1;
		resumeCleanupWhenIdle();
	}
}

export async function copyClip(
	item: ClipItem,
	opts?: { plain?: boolean },
): Promise<void> {
	if (!pickerVisible() || isClipFilesMissing(item)) {
		return;
	}
	const plain = opts?.plain ?? settingsValues().pasteAsPlainTextDefault;
	pickerActionErrorKind.set(null);
	clearPasteFallbackNotice();
	pendingClipboardActions += 1;
	try {
		hidePicker();
		await nativeCopyClip(
			item.id,
			opts?.plain !== undefined || plain ? { plain } : undefined,
		);
	} catch (error) {
		log.error(`failed to copy clip ${item.id}`, error);
		// See `pasteClip`: no preview-text fallback for clips native copy refuses.
		pickerActionErrorKind.set("copy");
	} finally {
		pendingClipboardActions -= 1;
		resumeCleanupWhenIdle();
	}
}

export async function activateClip(
	item: ClipItem,
	opts?: { plain?: boolean; invertPlain?: boolean },
): Promise<void> {
	const { quickMenuDefaultAction, pasteAsPlainTextDefault } = settingsValues();
	const plain =
		opts?.plain ??
		(opts?.invertPlain ? !pasteAsPlainTextDefault : pasteAsPlainTextDefault);
	if (quickMenuDefaultAction === "copy-only") {
		await copyClip(item, { plain });
	} else {
		await pasteClip(item, { plain });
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

let warmRefreshTimer: ReturnType<typeof setTimeout> | null = null;

function isWarmablePage(): boolean {
	return (
		activeCategory() === "all" &&
		pageIndex() === 0 &&
		searchQuery().trim().length === 0
	);
}

export function subscribePickerStoreChanges(): () => void {
	return onStoreChange((event) => {
		if (event.clipId != null) {
			previewDetailCache.delete(event.clipId);
		} else {
			previewDetailCache.clear();
		}
		if (pickerVisible()) {
			if (pageIndex() === 0 && searchQuery().trim().length === 0) {
				void fetchPickerPage("clamp");
			}
			return;
		}
		// Keep page 0 warm in the background while hidden so summoning shows fresh data immediately;
		// a trailing debounce folds bursts of clipboard changes into one fetch.
		if (isWarmablePage()) {
			if (warmRefreshTimer !== null) {
				clearTimeout(warmRefreshTimer);
			}
			warmRefreshTimer = setTimeout(() => {
				warmRefreshTimer = null;
				if (!pickerVisible() && isWarmablePage()) {
					void fetchPickerPage("first");
				}
			}, WARM_REFRESH_DEBOUNCE_MS);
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
	if (contextMenuOpen()) {
		if (event.kind === "navigation") {
			handleRowContextMenuKey(event.key);
		}
		return;
	}
	if (event.kind === "printable") {
		if (searchActive()) {
			insertSearchText(event.key);
		} else {
			openSearch(event.key);
		}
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
		if (!event.shift && lower === "f") {
			openSearch();
			return;
		}
		if (!event.shift && key === "Backspace") {
			if (searchActive() && searchQuery().length > 0) {
				setSearchInput("", 0);
			}
			return;
		}
		if (!event.shift && key.length === 1 && key >= "0" && key <= "9") {
			const item = clipItems()[digitToRowIndex(Number(key))];
			if (item) {
				void activateClip(item);
			}
			return;
		}
		return;
	}

	if (event.alt && !event.ctrl) {
		if (key.length === 1 && key >= "0" && key <= "9") {
			selectIndex(digitToRowIndex(Number(key)));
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
			if (searchActive() && searchQuery().length > 0) {
				moveSearchCursor(-1);
			} else {
				shiftCategory(-1);
			}
			break;
		case "ArrowRight":
			if (searchActive() && searchQuery().length > 0) {
				moveSearchCursor(1);
			} else {
				shiftCategory(1);
			}
			break;
		case "Home":
			if (searchActive()) {
				setSearchCursorTo(0);
			}
			break;
		case "End":
			if (searchActive()) {
				setSearchCursorTo(Array.from(searchQuery()).length);
			}
			break;
		case "Backspace":
			if (searchActive()) {
				backspaceSearch();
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
				void activateClip(item, { invertPlain: event.shift });
			}
			break;
		}
		case "Escape":
			if (searchActive()) {
				clearSearch();
			} else {
				hidePicker();
			}
			break;
		case " ":
			if (searchActive() && searchQuery().length > 0) {
				insertSearchText(" ");
			} else if (searchQuery().length === 0) {
				togglePreview();
			}
			break;
		case "Delete":
			if (searchActive()) {
				deleteSearchForward();
			} else {
				const item = selectedClip();
				if (item) {
					void deleteClip(item);
				}
			}
			break;
		default:
			if (!event.shift && key.length === 1 && key >= "0" && key <= "9") {
				if (searchActive()) {
					insertSearchText(key);
				} else {
					const item = clipItems()[digitToRowIndex(Number(key))];
					if (item) {
						void activateClip(item);
					}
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

	if (visible) {
		if (!stopOutsidePress) {
			try {
				stopOutsidePress = onOutsidePickerPress(() => {
					if (pickerVisible()) {
						hidePicker();
					}
				});
			} catch (error) {
				log.warn("failed to install outside-press hook", error);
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

	if (visible) {
		if (!browseKeysCaptured) {
			try {
				captureBrowseKeys(handleCapturedBrowseKey);
				browseKeysCaptured = true;
			} catch (error) {
				log.warn("failed to capture browse keys", error);
				browseKeysCaptured = false;
			}
		}
	} else if (browseKeysCaptured) {
		browseKeysCaptured = false;
		try {
			captureBrowseKeys(null);
		} catch {
			// Ignore hook teardown errors.
		}
	}
}

export function teardownWindowsPickerHooks(): void {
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
	if (!pickerVisible() || e.isComposing || contextMenuOpen()) {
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

function canBrowse(): boolean {
	return pickerVisible() && !contextMenuOpen();
}

export function bindPickerKeymap(): void {
	const alwaysBindings: Record<string, () => void> = {
		escape: () => {
			if (!pickerVisible() || handleRowContextMenuKey("Escape")) return;
			if (searchActive()) {
				clearSearch();
			} else {
				hidePicker();
			}
		},
		tab: () => {
			if (!canBrowse()) return;
			nextPage();
		},
		"shift+tab": () => {
			if (!canBrowse()) return;
			prevPage();
		},
		enter: () => {
			if (!pickerVisible() || handleRowContextMenuKey("Enter")) return;
			const item = selectedClip();
			if (item) {
				void activateClip(item);
			}
		},
		"shift+enter": () => {
			if (!canBrowse()) return;
			const item = selectedClip();
			if (item) {
				void activateClip(item, { invertPlain: true });
			}
		},
		"mod+f": () => {
			if (!canBrowse()) return;
			openSearch();
		},
	};

	for (let digit = 0; digit <= 9; digit += 1) {
		const rowIdx = digitToRowIndex(digit);
		alwaysBindings[`alt+${digit}`] = () => {
			if (!canBrowse()) return;
			selectIndex(rowIdx);
		};
		alwaysBindings[`mod+${digit}`] = () => {
			if (!canBrowse()) return;
			const item = clipItems()[rowIdx];
			if (item) {
				void activateClip(item);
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
				if (!pickerVisible() || handleRowContextMenuKey("ArrowUp")) return;
				moveSelection(-1);
			},
			down: () => {
				if (!pickerVisible() || handleRowContextMenuKey("ArrowDown")) return;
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
			if (!canBrowse()) return;
			const item = selectedClip();
			if (item) {
				void copyClip(item);
			}
		},
		"mod+p": () => {
			if (!canBrowse()) return;
			const item = selectedClip();
			if (item) {
				void togglePinClip(item);
			}
		},
		delete: () => {
			if (!canBrowse()) return;
			const item = selectedClip();
			if (item) {
				void deleteClip(item);
			}
		},
		space: () => {
			if (!canBrowse()) return;
			if (searchQuery().length === 0) {
				togglePreview();
			}
		},
		left: () => {
			if (!canBrowse()) return;
			if (searchQuery().length === 0) {
				shiftCategory(-1);
			}
		},
		right: () => {
			if (!canBrowse()) return;
			if (searchQuery().length === 0) {
				shiftCategory(1);
			}
		},
	};

	if (platform.os === "macos") {
		browseBindings["ctrl+f"] = () => {
			if (!canBrowse()) return;
			openSearch();
		};
	}

	for (let digit = 0; digit <= 9; digit += 1) {
		const rowIdx = digitToRowIndex(digit);
		browseBindings[String(digit)] = () => {
			if (!canBrowse() || searchActive()) return;
			const item = clipItems()[rowIdx];
			if (item) {
				void activateClip(item);
			}
		};
	}

	keymap.bind(browseBindings, {
		when: "notEditing",
		overFocused: "pointer",
		scope: "window",
	});
}
