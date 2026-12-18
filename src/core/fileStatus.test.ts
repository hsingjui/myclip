import { expect, test } from "nsh/test";
import type { ClipItem } from "../types";
import { collectMissingFileIds, isClipFilesMissing } from "./fileStatus";
import type { ClipFileStatus } from "./paste";

function status(clipId: number, allMissing: boolean): ClipFileStatus {
	return {
		clipId,
		total: 1,
		existing: allMissing ? 0 : 1,
		missing: allMissing ? 1 : 0,
		allMissing,
		files: [],
	};
}

function clip(id: number, kind: ClipItem["kind"]): ClipItem {
	return { id, kind } as ClipItem;
}

test("collectMissingFileIds keeps only clips whose files are all missing", () => {
	const ids = collectMissingFileIds([
		status(1, true),
		status(2, false),
		status(3, true),
	]);
	expect(ids.size).toBe(2);
	expect(ids.has(1) && ids.has(3)).toBe(true);
});

test("isClipFilesMissing only flags files clips in the missing set", () => {
	const missing = new Set([7, 8]);
	expect(isClipFilesMissing(clip(7, "files"), missing)).toBe(true);
	expect(isClipFilesMissing(clip(9, "files"), missing)).toBe(false);
	expect(isClipFilesMissing(clip(8, "text"), missing)).toBe(false);
});
