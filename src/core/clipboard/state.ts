import { computed, platform, signal } from "nsh";
import { displays, isAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import type { Bounds, Point, Size } from "nsh/types";
import type { ClipItem, ClipPreview } from "../../types";
import { hasImageThumbnail, parseClipMeta } from "../clipMeta";
import { isAccessibilityDenied, pasteFallbackNotice } from "../permissions";
import { findDisplayForPoint, type PickerPlacement } from "../positioning";
import { settingsValues } from "../preferences";

export { hasImageThumbnail };

const DEFAULT_PAGE_SIZE = 10;
export const SEARCH_DEBOUNCE_MS = 16;
export const CLIP_ROW_HEIGHT = 34;
export const CLIP_IMAGE_ROW_HEIGHT = 48;
export const MACOS_CLIP_IMAGE_ROW_HEIGHT = 44;
export const FOOTER_EXTRA_HEIGHT = 38;
export const SEARCH_BAR_CLEARANCE = 40;
const EMPTY_LIST_HEIGHT = 120;
const CONTEXT_MENU_MIN_LIST_HEIGHT = 160;
export const PICKER_SIZE = { width: 368, height: 388 } as const;
export const MACOS_PICKER_SIZE = { width: 368, height: 386 } as const;
export const PREVIEW_FOOTER_HEIGHT = 56;

export function clipImageRowHeight(): number {
	return platform.os === "macos"
		? MACOS_CLIP_IMAGE_ROW_HEIGHT
		: CLIP_IMAGE_ROW_HEIGHT;
}

export function clipRowHeight(item: ClipItem): number {
	return parseClipMeta(item).thumbUrl === null
		? CLIP_ROW_HEIGHT
		: clipImageRowHeight();
}

export const pickerPageSize = computed(() =>
	settingsValues().quickMenuPageSize === "5" ? 5 : DEFAULT_PAGE_SIZE,
);

export function pickerBaseSize(): Size {
	const base = platform.os === "macos" ? MACOS_PICKER_SIZE : PICKER_SIZE;
	return {
		width: base.width,
		height:
			base.height + (pickerPageSize() - DEFAULT_PAGE_SIZE) * CLIP_ROW_HEIGHT,
	};
}

function listVerticalPadding(): number {
	return platform.os === "macos" ? 10 : 12;
}

export function baseListHeight(): number {
	return pickerPageSize() * CLIP_ROW_HEIGHT + listVerticalPadding();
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
export const previewSmartOpen = signal(false);
export const targetAppName = signal<string | null>(null);
export const pickerPlacement = signal<PickerPlacement & { bodyHeight: number }>(
	{
		origin: { x: 0, y: 0 },
		anchor: "top",
		bodyHeight: 0,
	},
);
export const pickerActionErrorKind = signal<"paste" | "copy" | null>(null);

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

export interface RowMenuAction {
	id: string;
	label: string;
	separatorBefore?: boolean;
	run: () => void;
}

export const rowContextMenu = signal<{
	itemId: number;
	position: Point;
	actions: RowMenuAction[];
} | null>(null);
export const rowContextMenuIndex = signal(-1);
export const contextMenuOpen = computed(() => rowContextMenu() !== null);

export function closeRowContextMenu(): void {
	rowContextMenu.set(null);
}

export const pickerHovered = signal(false);
export const pickerFooterClosing = signal(false);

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
	Math.max(1, Math.ceil(totalClips() / pickerPageSize())),
);

export function selectedClip(): ClipItem | null {
	return clipItems()[selectedIndex()] ?? null;
}

export const hasSearchQuery = computed(() => searchQuery().trim().length > 0);

export const isSearchMode = computed(
	() => searchActive() || searchQuery().length > 0,
);

export const pickerFocusable = computed(() => platform.os !== "windows");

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

export const targetClipListHeight = computed(() => {
	const items = clipItems();
	if (items.length === 0) {
		return EMPTY_LIST_HEIGHT;
	}
	const gapExtra = Math.max(0, items.length - 1) * clipRowGap();
	const imageExtra =
		imageRowsCount() * (clipImageRowHeight() - CLIP_ROW_HEIGHT);
	const fullHeight = baseListHeight() + gapExtra + imageExtra;
	if (items.length >= pickerPageSize()) {
		return fullHeight;
	}
	const rowsHeight = items.length * CLIP_ROW_HEIGHT + gapExtra + imageExtra;
	const searchClearance = searchActive() ? SEARCH_BAR_CLEARANCE : 0;
	const compactHeight = Math.min(
		fullHeight,
		listVerticalPadding() + rowsHeight + searchClearance,
	);
	const menu = rowContextMenu();
	if (!menu) {
		return compactHeight;
	}
	let separators = 0;
	for (const action of menu.actions) {
		if (action.separatorBefore) {
			separators += 1;
		}
	}
	const minMenuListHeight = Math.max(
		CONTEXT_MENU_MIN_LIST_HEIGHT,
		menu.actions.length * 32 + separators * 9 + 16 - 34,
	);
	return Math.max(compactHeight, minMenuListHeight);
});

export const animatedClipListHeight = signal<number | null>(null);
export const clipListHeight = computed(
	() => animatedClipListHeight() ?? targetClipListHeight(),
);

export const pickerFooterHeight = computed(() =>
	pickerFooterVisible() ? FOOTER_EXTRA_HEIGHT : 0,
);

function pickerBodySize(listHeight: number): Size {
	const base = pickerBaseSize();
	return {
		width: base.width,
		height: base.height + listHeight - baseListHeight(),
	};
}

export const pickerSize = computed<Size>(() => {
	const body = pickerBodySize(clipListHeight());
	return { width: body.width, height: body.height + pickerFooterHeight() };
});

export function pickerBoundsForListHeight(listHeight: number): Bounds {
	const body = pickerBodySize(listHeight);
	const { origin, anchor, bodyHeight: referenceHeight } = pickerPlacement();
	const visible = isAvailable
		? findDisplayForPoint(origin, displays())?.visibleBounds
		: undefined;
	// Reserve space below the body so hovering cannot move the list near a screen edge.
	const bodyHeight = visible
		? Math.min(
				body.height,
				Math.max(
					pickerBaseSize().height,
					visible.size.height - 16 - FOOTER_EXTRA_HEIGHT,
				),
			)
		: body.height;
	const anchorFactor = anchor === "bottom" ? 1 : anchor === "center" ? 0.5 : 0;
	let y = Math.round(origin.y + (referenceHeight - bodyHeight) * anchorFactor);
	if (visible) {
		const maxY =
			visible.origin.y + visible.size.height - bodyHeight - FOOTER_EXTRA_HEIGHT;
		y = Math.max(visible.origin.y, Math.min(y, maxY));
	}
	return {
		origin: { x: origin.x, y },
		size: { width: body.width, height: bodyHeight + pickerFooterHeight() },
	};
}

export const pickerBounds = computed(() =>
	pickerBoundsForListHeight(clipListHeight()),
);

export const clipListOffsetY = signal(0);
export const clipListPointerScreenY = signal<number | null>(null);
const rowBoundsMap = new Map<number, { y: number; height: number }>();
export const clipRowBoundsVersion = signal(0);

export function getClipRowBounds(
	index: number,
): { y: number; height: number } | undefined {
	return rowBoundsMap.get(index);
}

export function clearClipRowBounds(): void {
	rowBoundsMap.clear();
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
