import { Store } from "myclip-core";
import type {
	CaptureOptions,
	ClearOptions,
	ClipItem,
	ClipListQuery,
	ClipListResult,
	ClipPreview,
	StoreChangeEvent,
	StoreLimits,
	StoreUsage,
} from "../types";

export const DEFAULT_STORE_LIMITS: StoreLimits = {
	maxAgeDays: 30,
	maxCount: 1000,
	maxBytes: 1024 * 1024 * 1024,
	maxImageBytes: 20 * 1024 * 1024,
};

export function listClips(query: ClipListQuery): Promise<ClipListResult> {
	return Store.list(query);
}

export function getClipPreview(
	id: ClipItem["id"],
): Promise<ClipPreview | null> {
	const store = Store as typeof Store & {
		getPreview?: (clipId: number) => Promise<ClipPreview | null>;
	};
	if (typeof store.getPreview !== "function") {
		return Promise.resolve(null);
	}
	return store.getPreview(id);
}

export function removeClip(id: ClipItem["id"]): Promise<void> {
	return Store.remove(id);
}

export function setClipPinned(
	id: ClipItem["id"],
	pinned: boolean,
): Promise<void> {
	return Store.setPinned(id, pinned);
}

export function clearClips(opts: ClearOptions): Promise<void> {
	return Store.clear(opts);
}

export function setStoreLimits(opts: StoreLimits): Promise<void> {
	return Store.setLimits(opts);
}

export function setStoreCaptureOptions(opts: CaptureOptions): void {
	const store = Store as typeof Store & {
		setCaptureOptions?: (options: CaptureOptions) => void;
	};
	store.setCaptureOptions?.(opts);
}

export function setStorePaused(paused: boolean): void {
	Store.setPaused(paused);
}

export function setStoreCleanupDeferred(deferred: boolean): void {
	Store.setCleanupDeferred(deferred);
}

export function getStoreUsage(): Promise<StoreUsage> {
	return Store.usage();
}

export function onStoreChange(
	listener: (event: StoreChangeEvent) => void,
): () => void {
	return Store.on("change", listener);
}
