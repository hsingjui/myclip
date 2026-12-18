import { computed, platform, signal } from "nsh";
import { isAvailable, Window } from "nsh/desktop";
import type { StoreUsage } from "../../types";
import { hidePicker, pickerVisible } from "../clipboard";
import { openAccessibilitySettings } from "../paste";
import {
	openSystemAccessibilityAndCompact,
	refreshAccessibilityStatus,
} from "../permissions";
import { formatShortcutLabel, formatUsageSummary } from "../settingsStorage";
import { getStoreUsage, onStoreChange } from "../store";
import type { SettingsNavDirection, SettingsPageId } from "./types";

export const settingsWindowOpen = signal(false);
export const sidebarOpen = signal(true);
export const settingsNavDirection = signal<SettingsNavDirection>("tab");
export const storeUsage = signal<StoreUsage>({ count: 0, bytes: 0 });
export const storeUsageLabel = computed(() => formatUsageSummary(storeUsage()));

export const navHistory = signal<SettingsPageId[]>(["general"]);
export const navHistoryIndex = signal(0);

export const activeSettingsPage = computed<SettingsPageId>(() => {
	const current = navHistory()[navHistoryIndex()] ?? "general";
	return !isMacOS() && current === "permissions" ? "general" : current;
});

export const canGoBack = computed(() => navHistoryIndex() > 0);
export const canGoForward = computed(
	() => navHistoryIndex() < navHistory().length - 1,
);

export function isMacOS(): boolean {
	return platform.os === "macos";
}

export function displayShortcut(shortcut: string): string {
	return formatShortcutLabel(shortcut, isMacOS());
}

export function openSettingsWindow(): void {
	if (pickerVisible()) {
		hidePicker();
	}
	settingsWindowOpen.set(true);
	if (isAvailable) {
		Window.get("settings")?.focus();
	}
}

export function toggleSidebar(): void {
	sidebarOpen.update((open) => !open);
}

export async function refreshStoreUsage(): Promise<void> {
	try {
		const usage = await getStoreUsage();
		storeUsage.set(usage);
	} catch {
		// Ignore store errors when running in environments without native store.
	}
}

export function subscribeStoreUsage(): () => void {
	void refreshStoreUsage();
	try {
		return onStoreChange(() => {
			void refreshStoreUsage();
		});
	} catch {
		return () => {};
	}
}

export function runSettingsAction(
	id: "open-accessibility-settings" | "open-accessibility-guide",
): void {
	if (!isMacOS()) {
		return;
	}
	if (id === "open-accessibility-settings") {
		openAccessibilitySettings();
		refreshAccessibilityStatus();
	} else if (id === "open-accessibility-guide") {
		openSystemAccessibilityAndCompact();
	}
}
