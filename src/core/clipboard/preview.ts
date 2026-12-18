import { batch, computed, platform } from "nsh";
import { displays, isAvailable, Window } from "nsh/desktop";
import type { Size } from "nsh/types";
import type { ClipItem, ClipPreview } from "../../types";
import {
	computePreviewLayout,
	expandBoundsForShadow,
	type PreviewLayout,
} from "../positioning";
import { settingsValues } from "../preferences";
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
	selectedClip,
	selectedIndex,
} from "./state";

const PREVIEW_CACHE_MAX = 32;

let previewRequestSeq = 0;
let hoverPreviewTimer: ReturnType<typeof setTimeout> | null = null;
let previewWindowShown = false;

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
		cardSize: estimatePreviewCardSize(detail),
		displays: displays(),
	});
});

export function resetPreviewWindowShown(): void {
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
