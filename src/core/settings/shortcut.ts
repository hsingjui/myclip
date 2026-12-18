import { signal } from "nsh";
import { recordWindowsShortcut } from "../hotkey";
import {
	resumeQuickMenuShortcut,
	setShortcutConflict,
	suspendQuickMenuShortcut,
} from "../quickMenuShortcut";
import type { ShortcutSettingKey } from "./types";

export const recordingShortcutKey = signal<ShortcutSettingKey | null>(null);

export {
	shortcutConflict,
	unavailableShortcut,
	unregisterQuickMenuShortcut,
} from "../quickMenuShortcut";

export function cancelShortcutRecording(): void {
	if (recordingShortcutKey() === null) {
		return;
	}
	recordingShortcutKey.set(null);
	setShortcutConflict(null);
	void resumeQuickMenuShortcut();
	recordWindowsShortcut(null);
}

export function beginShortcutRecording(
	key: ShortcutSettingKey,
	onCaptured: (captured: {
		key: string;
		ctrl: boolean;
		alt: boolean;
		shift: boolean;
		win: boolean;
	}) => void,
): void {
	setShortcutConflict(null);
	void suspendQuickMenuShortcut();
	recordingShortcutKey.set(key);
	recordWindowsShortcut(onCaptured);
}

export function stopWindowsShortcutRecording(): void {
	recordWindowsShortcut(null);
}
