import { batch, computed, platform, reduceMotion } from "nsh";
import { displays, isAvailable, Window } from "nsh/desktop";
import type { Bounds, Size } from "nsh/types";
import type { ClipItem, ClipPreview } from "../../types";
import {
	computePreviewLayout,
	expandBoundsForShadow,
	type PreviewLayout,
} from "../positioning";
import { settingsValues } from "../preferences";
import { resolveClipPreviewSmartContent } from "../smartContent";
import { getClipPreview } from "../store";
import {
	CLIP_ROW_HEIGHT,
	clipImageRowHeight,
	clipItems,
	clipListOffsetY,
	clipRowBoundsVersion,
	clipRowGap,
	contextMenuOpen,
	fallbackAppDisplayName,
	getClipRowBounds,
	hasImageThumbnail,
	PREVIEW_FOOTER_HEIGHT,
	pickerBounds,
	pickerVisible,
	previewDetail,
	previewItem,
	previewSmartOpen,
	selectedClip,
	selectedIndex,
} from "./state";

const PREVIEW_CACHE_MAX = 32;

let previewRequestSeq = 0;
let hoverPreviewTimer: ReturnType<typeof setTimeout> | null = null;
let previewWindowShown = false;
let lastAppliedPreviewBounds: Bounds | null = null;
let lastPreviewItemId: number | null = null;
let lastPreviewSide: PreviewLayout["side"] | null = null;
let lastPreviewSmartOpen = false;

const previewDetailCache = new Map<number, ClipPreview>();

export function getCachedClipPreview(id: number): ClipPreview | undefined {
	const cached = previewDetailCache.get(id);
	if (cached !== undefined) {
		// Refresh LRU position.
		previewDetailCache.delete(id);
		previewDetailCache.set(id, cached);
	}
	return cached;
}

export function cacheClipPreview(detail: ClipPreview): void {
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

export function invalidatePreviewCache(clipId?: number | null): void {
	if (clipId != null) {
		previewDetailCache.delete(clipId);
	} else {
		previewDetailCache.clear();
	}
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
		summaryOnly: isText,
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

export function setActivePreview(item: ClipItem | null): void {
	const seq = ++previewRequestSeq;
	if (!item) {
		batch(() => {
			previewItem.set(null);
			previewDetail.set(null);
			previewSmartOpen.set(false);
		});
		return;
	}
	const cached = getCachedClipPreview(item.id);
	if (cached) {
		batch(() => {
			previewItem.set(item);
			previewDetail.set(cached);
			previewSmartOpen.set(false);
		});
		return;
	}
	const fallback = buildFallbackPreview(item);
	batch(() => {
		previewItem.set(item);
		previewDetail.set(fallback);
		previewSmartOpen.set(false);
	});
	void getClipPreview(item.id)
		.then((detail) => {
			if (detail) {
				cacheClipPreview(detail);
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

export function navigatePreview(direction: -1 | 1): void {
	cancelHoverPreview();
	if (direction === -1) {
		if (previewSmartOpen()) {
			previewSmartOpen.set(false);
		} else if (previewItem() !== null) {
			setActivePreview(null);
		}
	} else if (previewItem() === null) {
		const item = selectedClip();
		if (item) setActivePreview(item);
	} else if (resolveClipPreviewSmartContent(previewDetail())?.preview) {
		previewSmartOpen.set(true);
	}
}

export function isImagePreview(detail: ClipPreview): boolean {
	return (
		detail.kind === "image" ||
		(detail.kind === "files" && Boolean(detail.imagePath))
	);
}

const PREVIEW_SMART_BAR_HEIGHT = 36;

function estimateWrappedTextLines(
	text: string,
	lineWidthPx: number,
	maxLines: number,
): number {
	const rawLines = text.split(/\r\n|\r|\n/);
	let wrappedLines = 0;
	for (const line of rawLines) {
		let width = 0;
		for (const ch of line) {
			width += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 14 : 7.5;
		}
		wrappedLines += Math.max(1, Math.ceil(width / lineWidthPx));
		if (wrappedLines >= maxLines) {
			return maxLines;
		}
	}
	return wrappedLines;
}

function estimatePreviewCardSize(
	detail: ClipPreview,
	smartOpen: boolean,
): Size {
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

	const smart = resolveClipPreviewSmartContent(detail);
	if (smartOpen && smart?.preview) {
		if (smart.preview.type === "kv") {
			let rowsHeight = 0;
			for (const row of smart.preview.rows) {
				const valueLines = estimateWrappedTextLines(row.value, 240, 4);
				rowsHeight += valueLines * 18 + 16;
			}
			const gapsHeight = Math.max(0, smart.preview.rows.length - 1) * 4;
			const contentH = Math.max(76, Math.min(300, rowsHeight + gapsHeight + 8));
			return {
				width: 368,
				height: PREVIEW_SMART_BAR_HEIGHT + contentH + PREVIEW_FOOTER_HEIGHT,
			};
		}
		const wrappedLines = estimateWrappedTextLines(
			smart.preview.content,
			334,
			16,
		);
		const contentH = Math.max(42, Math.min(320, wrappedLines * 20 + 22));
		return {
			width: 368,
			height: PREVIEW_SMART_BAR_HEIGHT + contentH + PREVIEW_FOOTER_HEIGHT,
		};
	}

	const text = detail.text ?? "";
	const wrappedLines = estimateWrappedTextLines(text, 334, 16);
	const contentH = Math.max(42, Math.min(320, wrappedLines * 22 + 20));
	return {
		width: 368,
		height:
			contentH +
			(smart?.preview ? PREVIEW_SMART_BAR_HEIGHT : 0) +
			PREVIEW_FOOTER_HEIGHT,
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
	const measured = getClipRowBounds(resolvedIdx);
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
		cardSize: estimatePreviewCardSize(detail, previewSmartOpen()),
		displays: displays(),
	});
});

function sameBounds(a: Bounds | null, b: Bounds | null): boolean {
	if (!a || !b) {
		return false;
	}
	return (
		Math.abs(a.origin.x - b.origin.x) < 0.5 &&
		Math.abs(a.origin.y - b.origin.y) < 0.5 &&
		Math.abs(a.size.width - b.size.width) < 0.5 &&
		Math.abs(a.size.height - b.size.height) < 0.5
	);
}

export function resetPreviewWindowShown(): void {
	lastAppliedPreviewBounds = null;
	lastPreviewItemId = null;
	lastPreviewSide = null;
	previewWindowShown = false;
}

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
		lastAppliedPreviewBounds = null;
		lastPreviewItemId = null;
		lastPreviewSide = null;
		if (previewWindowShown) {
			previewWindowShown = false;
			win.hide();
		}
		return;
	}
	const itemId = previewItem()?.id ?? null;
	const smartOpen = previewSmartOpen();
	const pageChanged = smartOpen !== lastPreviewSmartOpen;
	lastPreviewSmartOpen = smartOpen;
	const target = expandBoundsForShadow(layout.windowBounds);

	if (!previewWindowShown) {
		lastAppliedPreviewBounds = target;
		lastPreviewItemId = itemId;
		lastPreviewSide = layout.side;
		previewWindowShown = true;
		win.setBounds(target);
		win.show();
		return;
	}

	const prevBounds = lastAppliedPreviewBounds;
	const sameItem = lastPreviewItemId !== null && lastPreviewItemId === itemId;
	const sameSide = lastPreviewSide !== null && lastPreviewSide === layout.side;
	lastPreviewItemId = itemId;
	lastPreviewSide = layout.side;

	if (sameBounds(prevBounds, target)) {
		return;
	}

	const sameOrigin =
		prevBounds !== null &&
		Math.abs(prevBounds.origin.x - target.origin.x) < 0.5 &&
		Math.abs(prevBounds.origin.y - target.origin.y) < 0.5;
	lastAppliedPreviewBounds = target;
	const boundsUpdate = sameOrigin ? { size: target.size } : target;
	// NSH queues hide() behind native resize animations on macOS.
	const animate =
		platform.os !== "macos" &&
		pageChanged &&
		sameItem &&
		sameSide &&
		!reduceMotion();
	win.setBounds(animate ? { ...boundsUpdate, animated: true } : boundsUpdate);
}
