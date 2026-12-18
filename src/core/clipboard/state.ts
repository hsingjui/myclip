import { computed, platform, signal } from "nsh";
import { displays, isAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import type { Bounds, Point, Size } from "nsh/types";
import type { ClipItem, ClipPreview } from "../../types";
import { hasImageThumbnail } from "../clipMeta";
import { isAccessibilityDenied, pasteFallbackNotice } from "../permissions";
import { findDisplayForPoint } from "../positioning";
import { settingsValues } from "../preferences";

export { hasImageThumbnail };

const DEFAULT_PAGE_SIZE = 10;
export const SEARCH_DEBOUNCE_MS = 16;
export const CLIP_ROW_HEIGHT = 34;
export const CLIP_IMAGE_ROW_HEIGHT = 48;
export const MACOS_CLIP_IMAGE_ROW_HEIGHT = 44;
export const FOOTER_EXTRA_HEIGHT = 38;
export const PICKER_SIZE = { width: 368, height: 388 } as const;
export const MACOS_PICKER_SIZE = { width: 368, height: 386 } as const;
export const PREVIEW_FOOTER_HEIGHT = 56;

export function clipImageRowHeight(): number {
	return platform.os === "macos"
		? MACOS_CLIP_IMAGE_ROW_HEIGHT
		: CLIP_IMAGE_ROW_HEIGHT;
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
export const targetAppName = signal<string | null>(null);
export const pickerOrigin = signal<Point>({ x: 0, y: 0 });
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

export const rowContextMenu = signal<{
	position: Point;
	actions: { id: string; label: string; run: () => void }[];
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

export const clipListOffsetY = signal(0);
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
