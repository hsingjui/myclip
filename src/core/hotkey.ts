import { Hotkey } from "myclip-core";
import { platform } from "nsh";

export type CapturedKeyKind = "navigation" | "printable";

export interface CapturedKeyEvent {
	kind: CapturedKeyKind;
	key: string;
	vkCode: number;
	scanCode: number;
	shift: boolean;
	ctrl: boolean;
	alt: boolean;
}

export interface SystemShortcutEvent {
	shortcut: string;
}

export interface RecordedKeyEvent {
	key: string;
	shift: boolean;
	ctrl: boolean;
	alt: boolean;
	win: boolean;
}

export interface OutsidePressEvent {
	x: number;
	y: number;
}

export function setSystemShortcut(
	shortcut: string | null,
	onPress?: (event: SystemShortcutEvent) => void,
): boolean {
	return Hotkey.setSystemShortcut(shortcut, onPress);
}

export function recordWindowsShortcut(
	listener: ((event: RecordedKeyEvent) => void) | null,
): void {
	if (platform.os !== "windows") {
		return;
	}
	try {
		Hotkey.recordShortcut(listener);
	} catch {
		// Ignore when native hotkey module is unavailable (e.g. unit tests).
	}
}

export function captureBrowseKeys(
	listener: ((key: CapturedKeyEvent) => void) | null,
): void {
	Hotkey.captureKeys(listener);
}

export function raiseWindowsPicker(): void {
	try {
		Hotkey.raisePicker();
	} catch {
		// Window display still works when the native helper is unavailable.
	}
}

export function onOutsidePickerPress(
	listener: (event: OutsidePressEvent) => void,
): () => void {
	return Hotkey.onOutsidePress(listener);
}

/**
 * Windows keeps the picker non-activating (`WS_EX_NOACTIVATE`) across both browse
 * and search modes so focus-sensitive popups (e.g. uTools, Explorer rename) stay open.
 */
export function isPickerFocusable(_isSearchMode: boolean, os: string): boolean {
	return os !== "windows";
}

/**
 * Returns `true` on Windows when a shortcut contains a Win/Meta/Super modifier
 * (e.g. `meta+v`, `win+v`) that Windows reserves and must be intercepted via
 * `Hotkey.setSystemShortcut` (`WH_KEYBOARD_LL`) instead of `GlobalShortcut`.
 */
export function isWindowsSystemShortcut(
	shortcut: string,
	os: string = platform.os,
): boolean {
	if (os !== "windows") {
		return false;
	}
	const tokens = shortcut
		.split("+")
		.map((part) => part.trim().toLowerCase())
		.filter(Boolean);
	return (
		tokens.length >= 2 &&
		tokens
			.slice(0, -1)
			.some((mod) => mod === "win" || mod === "meta" || mod === "super")
	);
}
