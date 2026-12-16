import { Paste } from "myclip-core";
import type { ClipItem } from "../types";

export type PasteOutcome = "pasted" | "copiedOnly";

export type AccessibilityStatus = "granted" | "denied" | "notNeeded";

export interface PasteOptions {
	plain?: boolean;
	restoreFocus?: boolean;
}

export interface CopyOptions {
	plain?: boolean;
}

export interface FileEntryStatus {
	path: string;
	name: string;
	isDir: boolean;
	exists: boolean;
}

export interface ClipFileStatus {
	clipId: number;
	total: number;
	existing: number;
	missing: number;
	allMissing: boolean;
	files: FileEntryStatus[];
}

export interface TargetPoint {
	x: number;
	y: number;
}

export interface TargetRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface CapturedTarget {
	caret?: TargetRect | null;
	cursor: TargetPoint;
	app?: string | null;
}

export function captureTarget(): CapturedTarget {
	return Paste.captureTarget();
}

export function restoreTargetFocus(): boolean {
	return Paste.restoreTargetFocus();
}

export function pasteClip(
	id: ClipItem["id"],
	opts?: PasteOptions,
): Promise<PasteOutcome> {
	return Paste.paste(id, opts);
}

export function copyClip(
	id: ClipItem["id"],
	opts?: CopyOptions,
): Promise<void> {
	return Paste.copy(id, opts);
}

export function checkClipFiles(
	ids: Array<ClipItem["id"]>,
): Promise<ClipFileStatus[]> {
	return Paste.checkFiles(ids);
}

export function getAccessibilityStatus(): AccessibilityStatus {
	return Paste.accessibility();
}
