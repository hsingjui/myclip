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

export interface PasteBehaviorOptions {
	moveToTop: boolean;
	trimWhitespace: boolean;
	stripTrackingParams: boolean;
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
	focusedInput?: TargetRect | null;
	cursor: TargetPoint;
	app?: string | null;
	appName?: string | null;
}

export function captureTarget(needCaret?: boolean): CapturedTarget {
	return Paste.captureTarget(needCaret) as CapturedTarget;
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

export function pasteText(
	text: string,
	opts?: PasteOptions,
): Promise<PasteOutcome> {
	const paste = Paste as typeof Paste & {
		pasteText?: (
			content: string,
			options?: PasteOptions,
		) => Promise<PasteOutcome>;
	};
	if (typeof paste.pasteText !== "function") {
		return Promise.reject(new Error("Paste.pasteText is unavailable"));
	}
	return paste.pasteText(text, opts);
}

export function copyText(text: string): Promise<void> {
	const paste = Paste as typeof Paste & {
		copyText?: (content: string) => Promise<void>;
	};
	if (typeof paste.copyText !== "function") {
		return Promise.reject(new Error("Paste.copyText is unavailable"));
	}
	return paste.copyText(text);
}

export function setPasteOptions(opts: PasteBehaviorOptions): void {
	const paste = Paste as typeof Paste & {
		setOptions?: (options: PasteBehaviorOptions) => void;
	};
	paste.setOptions?.(opts);
}

export function checkClipFiles(
	ids: Array<ClipItem["id"]>,
): Promise<ClipFileStatus[]> {
	return Paste.checkFiles(ids);
}

export async function getAccessibilityStatus(): Promise<AccessibilityStatus> {
	try {
		const status = await Promise.resolve(Paste.accessibility());
		if (status === "granted" || status === "denied" || status === "notNeeded") {
			return status;
		}
	} catch {
		// Fall through when native Paste module is unavailable in tests.
	}
	return "notNeeded";
}

export function openAccessibilitySettings(): void {
	try {
		Paste.openAccessibilitySettings();
	} catch {
		// Ignore when native Paste module is unavailable.
	}
}

export function getSystemSettingsBounds(): TargetRect | null {
	try {
		const paste = Paste as typeof Paste & {
			systemSettingsBounds?: () => TargetRect | null;
		};
		const rect = paste.systemSettingsBounds?.() ?? null;
		if (
			rect &&
			Number.isFinite(rect.x) &&
			Number.isFinite(rect.y) &&
			rect.width > 0 &&
			rect.height > 0
		) {
			return rect;
		}
	} catch {
		// Ignore when native Paste module is unavailable in tests.
	}
	return null;
}

export function beginAppIconDrag(): void {
	try {
		Paste.beginAppIconDrag();
	} catch {
		// Ignore when native Paste module is unavailable.
	}
}
