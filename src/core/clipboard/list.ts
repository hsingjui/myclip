import { batch, effect, untracked } from "nsh";
import type { ClipFilter, ClipItem } from "../../types";
import { refreshMissingFiles } from "../fileStatus";
import { createLogger } from "../logger";
import { listClips, onStoreChange } from "../store";
import {
	cancelHoverPreview,
	invalidatePreviewCache,
	setActivePreview,
} from "./preview";
import {
	activeCategory,
	clearClipRowBounds,
	clipItems,
	clipListOffsetY,
	clipListPointerScreenY,
	clipRowGap,
	clipRowHeight,
	type ListTransitionDirection,
	listMutationVersion,
	listTransitionDirection,
	listTransitionVersion,
	PICKER_CATEGORIES,
	type PickerCategory,
	pageIndex,
	pickerBoundsForListHeight,
	pickerPageSize,
	pickerVisible,
	previewItem,
	SEARCH_DEBOUNCE_MS,
	searchActive,
	searchCursor,
	searchInputFocused,
	searchQuery,
	selectedIndex,
	targetClipListHeight,
	totalClips,
	totalPages,
} from "./state";

const log = createLogger("clipboard");

const WARM_REFRESH_DEBOUNCE_MS = 100;

let requestSeq = 0;
/** Page that `clipItems` currently holds; `pageIndex` moves ahead of it while a fetch is in flight. */
let loadedPageIndex = 0;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let warmRefreshTimer: ReturnType<typeof setTimeout> | null = null;

function categoryToFilter(category: PickerCategory): ClipFilter | undefined {
	return category === "all" ? undefined : category;
}

export function bumpFetchRequestSeq(): void {
	requestSeq += 1;
}

export function clearSearchTimer(): void {
	if (searchTimer !== null) {
		clearTimeout(searchTimer);
		searchTimer = null;
	}
}

function rowUnderPointer(items: readonly ClipItem[]): number | null {
	const screenY = clipListPointerScreenY();
	if (screenY === null) {
		return null;
	}
	// The picker can move as it resizes to fit the new page.
	const { origin } = pickerBoundsForListHeight(targetClipListHeight());
	const pointerY = screenY - origin.y - clipListOffsetY();
	const gap = clipRowGap();
	let top = 0;
	for (const [index, item] of items.entries()) {
		const bottom = top + clipRowHeight(item);
		if (pointerY >= top && pointerY < bottom) {
			return index;
		}
		top = bottom + gap;
	}
	return null;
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
	const pageSize = pickerPageSize();
	const trimmedQuery = searchQuery().trim();
	const filter = categoryToFilter(activeCategory());

	try {
		const result = await listClips({
			query: trimmedQuery.length > 0 ? trimmedQuery : undefined,
			filter,
			limit: pageSize,
			offset: currentPage * pageSize,
		});
		if (seq !== requestSeq) {
			return;
		}
		const maxPage = Math.max(0, Math.ceil(result.total / pageSize) - 1);
		if (currentPage > maxPage && result.total > 0) {
			pageIndex.set(maxPage);
			await fetchPickerPage(select, options);
			return;
		}
		batch(() => {
			if (result.total === 0) {
				pageIndex.set(0);
			}
			clearClipRowBounds();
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
			const hoveredIndex =
				options?.transition === "next" || options?.transition === "prev"
					? rowUnderPointer(result.items)
					: null;
			if (hoveredIndex !== null) {
				selectedIndex.set(hoveredIndex);
			} else if (select === "first") {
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

export function watchPickerPageSize(): void {
	effect(() => {
		const pageSize = pickerPageSize();
		untracked(() => {
			batch(() => {
				pageIndex.set(0);
				selectedIndex.set(0);
				if (loadedPageIndex !== 0) {
					loadedPageIndex = 0;
					clipItems.set([]);
				} else if (clipItems().length > pageSize) {
					clipItems.set(clipItems().slice(0, pageSize));
				}
			});
			void fetchPickerPage("first");
		});
	});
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

function isWarmablePage(): boolean {
	return (
		activeCategory() === "all" &&
		pageIndex() === 0 &&
		searchQuery().trim().length === 0
	);
}

export function subscribePickerStoreChanges(): () => void {
	return onStoreChange((event) => {
		invalidatePreviewCache(event.clipId);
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
