import type { KeyEvent } from "nsh";
import { refreshAccessibilityStatus } from "../permissions";
import {
	applyShortcutSetting,
	settingsValues,
	updateSetting,
} from "../preferences";
import { setShortcutConflict } from "../quickMenuShortcut";
import { keyEventToShortcut, normalizeShortcutKey } from "../settingsStorage";
import { dismissSettingsConfirm } from "./maintenance";
import {
	beginShortcutRecording,
	cancelShortcutRecording,
	recordingShortcutKey,
	stopWindowsShortcutRecording,
} from "./shortcut";
import {
	activeSettingsPage,
	canGoBack,
	canGoForward,
	isMacOS,
	navHistory,
	navHistoryIndex,
	refreshStoreUsage,
	settingsNavDirection,
} from "./state";
import type { SettingsPageId, ShortcutSettingKey } from "./types";

export function selectSettingsPage(pageId: SettingsPageId): void {
	if (!isMacOS() && pageId === "permissions") {
		return;
	}
	if (pageId === activeSettingsPage()) {
		return;
	}
	cancelShortcutRecording();
	dismissSettingsConfirm();
	settingsNavDirection.set("tab");
	const next = navHistory().slice(0, navHistoryIndex() + 1);
	next.push(pageId);
	navHistory.set(next);
	navHistoryIndex.set(next.length - 1);
	if (pageId === "storage") {
		void refreshStoreUsage();
	}
	if (pageId === "permissions") {
		refreshAccessibilityStatus();
	}
}

export function goBackSettingsPage(): void {
	if (!canGoBack()) {
		return;
	}
	cancelShortcutRecording();
	dismissSettingsConfirm();
	settingsNavDirection.set("back");
	navHistoryIndex.update((index) => index - 1);
}

export function goForwardSettingsPage(): void {
	if (!canGoForward()) {
		return;
	}
	cancelShortcutRecording();
	dismissSettingsConfirm();
	settingsNavDirection.set("forward");
	navHistoryIndex.update((index) => index + 1);
}

export function startShortcutRecording(key: ShortcutSettingKey): void {
	beginShortcutRecording(key, (captured) => {
		handleShortcutRecordingKeyDown({
			key: captured.key,
			code: "",
			modifiers: {
				control: captured.ctrl,
				alt: captured.alt,
				shift: captured.shift,
				platform: captured.win,
				altGraph: false,
			},
			repeat: false,
			defaultPrevented: false,
			timestamp: 0,
			cancelled: false,
			isComposing: false,
		});
	});
}

export function commitRecordedShortcut(
	key: ShortcutSettingKey,
	shortcut: string,
): void {
	recordingShortcutKey.set(null);
	const unchanged = settingsValues()[key] === shortcut;
	updateSetting(key, shortcut);
	if (unchanged && key === "shortcutQuickMenu") {
		void applyShortcutSetting(shortcut);
	}
	stopWindowsShortcutRecording();
}

export function handleShortcutRecordingKeyDown(event: KeyEvent): void {
	const key = recordingShortcutKey();
	if (!key) {
		return;
	}
	if (event.key === "Escape") {
		cancelShortcutRecording();
		return;
	}
	const shortcut = keyEventToShortcut(event, isMacOS());
	if (shortcut) {
		commitRecordedShortcut(key, shortcut);
	} else if (normalizeShortcutKey(event) !== null) {
		setShortcutConflict("singleKey");
	}
}
