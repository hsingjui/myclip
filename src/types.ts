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

export interface StoreLimits {
	maxAgeDays?: number | null;
	maxCount: number;
	maxBytes: number;
	maxImageBytes: number;
}

export interface StoreUsage {
	count: number;
	bytes: number;
}

export type StoreChangeReason = "upsert" | "remove" | "pin" | "clear" | "prune";

export interface StoreChangeEvent {
	reason: StoreChangeReason;
	clipId?: number | null;
}
