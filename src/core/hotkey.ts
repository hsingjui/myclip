import { Hotkey } from "myclip-core";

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
