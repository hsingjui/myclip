import process from "process";
import { t } from "nsh/i18n";
import type { ClipItem } from "../types";

export interface ClipMetaInfo {
	thumbUrl: string | null;
	dimensions: string | null;
	fileCount: number | null;
	fileIconUrl: string | null;
	totalSize: number | null;
}

const EMPTY_CLIP_META: ClipMetaInfo = {
	thumbUrl: null,
	dimensions: null,
	fileCount: null,
	fileIconUrl: null,
	totalSize: null,
};

export function formatByteSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) {
		return "0 B";
	}
	if (bytes < 1024) {
		return `${Math.round(bytes)} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${Math.round(bytes / 1024)} KB`;
	}
	if (bytes < 1024 * 1024 * 1024) {
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function resolveDataFileUrl(
	raw: string | null | undefined,
	dataDir: string | null = process.dataDir,
): string | null {
	if (!raw || raw.length === 0) {
		return null;
	}
	if (raw.startsWith("file://")) {
		return raw;
	}
	const normalized = raw.replaceAll("\\", "/");
	if (/^[a-zA-Z]:\//.test(normalized)) {
		return `file:///${normalized}`;
	}
	if (normalized.startsWith("/")) {
		return `file://${normalized}`;
	}
	if (!dataDir) {
		return null;
	}
	const base = dataDir.replaceAll("\\", "/").replace(/\/+$/, "");
	const prefix = base.startsWith("/") ? "" : "/";
	return `file://${prefix}${base}/${normalized.replace(/^\/+/, "")}`;
}

function resolveRawThumbPath(
	raw: unknown,
	dataDir: string | null,
): string | null {
	return typeof raw === "string" ? resolveDataFileUrl(raw, dataDir) : null;
}

export function resolveThumbnailUrl(
	meta: string | null | undefined,
	dataDir: string | null = process.dataDir,
): string | null {
	if (!meta) {
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(meta);
		if (parsed && typeof parsed === "object") {
			const record = parsed as Record<string, unknown>;
			return resolveRawThumbPath(
				record.thumbPath ?? record.thumb_path ?? record.thumbUrl,
				dataDir,
			);
		}
	} catch {
		return null;
	}
	return null;
}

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

const parsedClipMetaCache = new WeakMap<ClipItem, ClipMetaInfo>();

export function parseClipMeta(item: ClipItem): ClipMetaInfo {
	if (!item.meta) {
		return EMPTY_CLIP_META;
	}
	const cached = parsedClipMetaCache.get(item);
	if (cached !== undefined) {
		return cached;
	}
	try {
		const parsed: unknown = JSON.parse(item.meta);
		if (!parsed || typeof parsed !== "object") {
			parsedClipMetaCache.set(item, EMPTY_CLIP_META);
			return EMPTY_CLIP_META;
		}
		const record = parsed as Record<string, unknown>;
		const thumbUrl =
			item.kind === "image"
				? resolveRawThumbPath(
						record.thumbPath ?? record.thumb_path ?? record.thumbUrl,
						process.dataDir,
					)
				: null;
		const width =
			typeof record.width === "number" && record.width > 0
				? record.width
				: null;
		const height =
			typeof record.height === "number" && record.height > 0
				? record.height
				: null;
		const dimensions =
			width !== null && height !== null ? `${width}×${height}` : null;
		const fileCount =
			typeof record.fileCount === "number" && record.fileCount > 0
				? record.fileCount
				: null;
		const fileIconUrl =
			item.kind === "files"
				? (resolveRawThumbPath(record.thumbPath, process.dataDir) ??
					resolveRawThumbPath(record.iconPath, process.dataDir))
				: null;
		const totalSize =
			typeof record.totalSize === "number" && record.totalSize >= 0
				? record.totalSize
				: null;
		const info: ClipMetaInfo = {
			thumbUrl,
			dimensions,
			fileCount,
			fileIconUrl,
			totalSize,
		};
		parsedClipMetaCache.set(item, info);
		return info;
	} catch {
		parsedClipMetaCache.set(item, EMPTY_CLIP_META);
		return EMPTY_CLIP_META;
	}
}

export function formatClipPreview(
	item: ClipItem,
	meta: ClipMetaInfo = parseClipMeta(item),
): string {
	if (item.kind === "files" && meta.fileCount !== null && meta.fileCount > 1) {
		const suffix = ` 等 ${meta.fileCount} 项`;
		if (item.preview.endsWith(suffix)) {
			const name = item.preview.slice(0, -suffix.length);
			return t("clipboard.filesSummary", { name, count: meta.fileCount });
		}
	}
	return item.preview;
}

export function rowBadgeText(
	item: ClipItem,
	meta: ClipMetaInfo,
): string | null {
	if (item.kind === "image") {
		if (meta.dimensions) {
			return meta.dimensions;
		}
		return meta.thumbUrl ? item.preview : null;
	}
	if (item.kind === "files") {
		const parts: string[] = [];
		if (meta.fileCount !== null && meta.fileCount > 1) {
			parts.push(t("clipboard.fileCount", { count: meta.fileCount }));
		}
		if (meta.totalSize !== null) {
			parts.push(formatByteSize(meta.totalSize));
		}
		return parts.length > 0 ? parts.join(" · ") : null;
	}
	return null;
}
