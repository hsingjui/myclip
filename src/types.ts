export type ClipKind = "text" | "rich" | "image" | "files";

export type ClipFilter = "pinned" | ClipKind;

export interface ClipItem {
	id: number;
	kind: ClipKind;
	preview: string;
	byteSize: number;
	sourceApp?: string | null;
	meta?: string | null;
	createdAt: number;
	lastUsedAt: number;
	useCount: number;
	pinned: boolean;
	pinnedAt?: number | null;
}

export interface ClipListQuery {
	query?: string;
	filter?: ClipFilter;
	limit: number;
	offset?: number;
}

export interface ClipListResult {
	items: ClipItem[];
	total: number;
}

export interface ClearOptions {
	since?: number;
	keepPinned: boolean;
}

export interface PruneOptions {
	keepPinned: boolean;
}

export interface PruneResult {
	removedClips: number;
	freedBytes: number;
	removedOrphans: number;
}

export interface StoreLimits {
	maxAgeDays?: number | null;
	maxCount: number;
	maxBytes: number;
	maxImageBytes: number;
}

export interface CaptureOptions {
	saveImages: boolean;
	saveFiles: boolean;
	autoDeduplicate: boolean;
	privacyFilter: boolean;
}

export interface StoreUsage {
	count: number;
	bytes: number;
}

export type StoreChangeReason =
	| "upsert"
	| "touch"
	| "remove"
	| "pin"
	| "clear"
	| "prune";

export interface StoreChangeEvent {
	reason: StoreChangeReason;
	clipId?: number | null;
}

export interface PreviewFileEntry {
	path: string;
	name: string;
	isDir: boolean;
	size?: number | null;
	exists: boolean;
}

export interface ClipPreview {
	id: number;
	kind: ClipKind;
	byteSize: number;
	text?: string | null;
	textTruncated: boolean;
	summaryOnly?: boolean;
	lineCount?: number | null;
	charCount?: number | null;
	imagePath?: string | null;
	imageWidth?: number | null;
	imageHeight?: number | null;
	files: PreviewFileEntry[];
	sourceApp?: string | null;
	sourceAppName?: string | null;
	sourceAppIconPath?: string | null;
}
