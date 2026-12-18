import type { ConfirmContent } from "../settingsStorage";

export type SettingsPageId =
	| "general"
	| "permissions"
	| "quick-menu"
	| "paste"
	| "storage"
	| "about";

export interface SelectOption {
	value: string;
	title: string;
}

export type ShortcutSettingKey = "shortcutQuickMenu";

export type SettingsNavDirection = "tab" | "back" | "forward";

export type ClearHistoryStatus = "idle" | "pending" | "done" | "error";

export type PruneHistoryStatus = "idle" | "pending" | "done" | "error";

export interface SettingsConfirmRequest extends ConfirmContent {
	kind: "prune" | "clear";
	cancelLabel: string;
	destructive: boolean;
}
