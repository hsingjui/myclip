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

export function captureBrowseKeys(
	listener: ((key: CapturedKeyEvent) => void) | null,
): void {
	Hotkey.captureKeys(listener);
}

export function replayPendingSearchKeys(): void {
	Hotkey.replayPendingKeys();
}

export function onOutsidePickerPress(
	listener: (event: OutsidePressEvent) => void,
): () => void {
	return Hotkey.onOutsidePress(listener);
}

/**
 * Windows picker browse mode must pass `focusable={false}` alongside `activate={false}`
 * so mouse clicks do not steal foreground focus (Stage 0 V1); switching to search mode
 * toggles `focusable={true}` before calling `Window.get("picker")?.focus()`.
 */
export function isPickerFocusable(isSearchMode: boolean, os: string): boolean {
	return os === "windows" ? isSearchMode : true;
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
