import { signal } from "nsh";
import type { ClipItem } from "../types";
import { type ClipFileStatus, checkClipFiles } from "./paste";

/** Ids of `files` clips on the current picker page whose paths are all gone. */
export const missingFileClipIds = signal<ReadonlySet<number>>(new Set());

let checkSeq = 0;

export function collectMissingFileIds(
	statuses: readonly ClipFileStatus[],
): Set<number> {
	return new Set(
		statuses.filter((status) => status.allMissing).map((s) => s.clipId),
	);
}

export function isClipFilesMissing(
	item: ClipItem,
	missing: ReadonlySet<number> = missingFileClipIds(),
): boolean {
	return item.kind === "files" && missing.has(item.id);
}

/** Re-checks which `files` clips in `items` reference only missing paths. */
export async function refreshMissingFiles(
	items: readonly ClipItem[],
): Promise<void> {
	const seq = ++checkSeq;
	const ids = items.filter((item) => item.kind === "files").map((i) => i.id);
	if (ids.length === 0) {
		missingFileClipIds.set(new Set());
		return;
	}
	try {
		const statuses = await checkClipFiles(ids);
		if (seq === checkSeq) {
			missingFileClipIds.set(collectMissingFileIds(statuses));
		}
	} catch {
		if (seq === checkSeq) {
			missingFileClipIds.set(new Set());
		}
	}
}
