import type { KeyEvent } from "nsh";
import { Clipboard, computed, platform, setColorScheme, signal } from "nsh";
import { Application } from "nsh/desktop";
import { setLocale, t } from "nsh/i18n";
import type { PruneResult, StoreUsage } from "../types";
import { recordWindowsShortcut } from "./hotkey";
import { createLogger } from "./logger";
import { openAccessibilitySettings, setPasteOptions } from "./paste";
import {
	openSystemAccessibilityAndCompact,
	refreshAccessibilityStatus,
} from "./permissions";
import {
	applyQuickMenuShortcut,
	resumeQuickMenuShortcut,
	setQuickMenuShortcutHandler,
	setShortcutConflict,
	suspendQuickMenuShortcut,
} from "./quickMenuShortcut";
import type { ClearHistoryRange, ConfirmContent } from "./settingsStorage";
import {
	buildClearHistoryConfirmContent,
	buildPruneConfirmContent,
	clipboardTextMatchesDeletedClip,
	computeClearSince,
	DEFAULT_STORE_LIMITS,
	formatPruneDoneLabel,
	formatShortcutLabel,
	formatUsageSummary,
	keyEventToShortcut,
	normalizeShortcutKey,
	readStoredSettings,
	settingsToStoreLimits,
	writeStoredSettings,
} from "./settingsStorage";
import {
	clearClips,
	getStoreUsage,
	listClips,
	onStoreChange,
	pruneClips,
	setStoreCaptureOptions,
	setStoreLimits,
} from "./store";

const log = createLogger("settings");

export type SettingsPageId =
	| "general"
	| "permissions"
	| "quick-menu"
	| "paste"
	| "storage"
	| "about";

export type SettingsIconName =
	| "settings"
	| "shield"
	| "quick-menu"
	| "format"
	| "storage"
	| "info"
	| "chevron-left"
	| "chevron-right"
	| "chevrons-up-down"
	| "chevron-up"
	| "chevron-down"
	| "sidebar"
	| "check"
	| "reset";

export interface SettingsNavItem {
	id: SettingsPageId;
	label: string;
	icon: SettingsIconName;
}

export function getSettingsNavItems(): readonly SettingsNavItem[] {
	return [
		{ id: "general", label: t("settings.nav.general"), icon: "settings" },
		{
			id: "quick-menu",
			label: t("settings.nav.quickMenu"),
			icon: "quick-menu",
		},
		{ id: "paste", label: t("settings.nav.paste"), icon: "format" },
		{ id: "storage", label: t("settings.nav.storage"), icon: "storage" },
		{
			id: "permissions",
			label: t("settings.nav.permissions"),
			icon: "shield",
		},
		{ id: "about", label: t("settings.nav.about"), icon: "info" },
	];
}

export function visibleSettingsNavItems(): readonly SettingsNavItem[] {
	const items = getSettingsNavItems();
	return isMacOS() ? items : items.filter((item) => item.id !== "permissions");
}

export interface SettingsValues {
	// 快捷菜单
	quickMenuPopupPosition: string;
	quickMenuFallbackPosition: string;
	quickMenuDefaultAction: string;
	quickMenuHoverPreview: boolean;
	quickMenuHoverPreviewDelay: number;
	quickMenuMoveToTopAfterUse: boolean;
	quickMenuRowSpacing: number;
	quickMenuBackdropMaterial: string;
	quickMenuBackdropOpacity: number;
	listShowItemIndex: boolean;

	// 常规
	launchAtLogin: boolean;
	showMenuBarIcon: boolean;
	appearance: string;
	language: string;
	shortcutQuickMenu: string;

	// 粘贴
	pasteAsPlainTextDefault: boolean;
	trimWhitespace: boolean;
	stripTrackingParams: boolean;

	// 存储与记录
	listAutoDeduplicate: boolean;
	storageRetentionDays: string;
	storageMaxItems: string;
	storageMaxBytes: string;
	storageMaxImageBytes: string;
	storageSaveImages: boolean;
	storageSaveFiles: boolean;
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

export const DEFAULT_SETTINGS: SettingsValues = {
	// 快捷菜单
	quickMenuPopupPosition: "caret",
	quickMenuFallbackPosition: "mouse",
	quickMenuDefaultAction: "auto-paste",
	quickMenuHoverPreview: true,
	quickMenuHoverPreviewDelay: 400,
	quickMenuMoveToTopAfterUse: true,
	quickMenuRowSpacing: 4,
	quickMenuBackdropMaterial: "solid",
	quickMenuBackdropOpacity: 70,
	listShowItemIndex: true,

	// 常规（默认值对齐 docs/technical-design.md §5）
	launchAtLogin: false,
	showMenuBarIcon: true,
	appearance: "system",
	language: "system",
	shortcutQuickMenu: "mod+shift+v",

	// 粘贴
	pasteAsPlainTextDefault: false,
	trimWhitespace: false,
	stripTrackingParams: true,

	// 存储与记录（默认值对齐 docs/technical-design.md §2.5 / §5）
	listAutoDeduplicate: true,
	storageRetentionDays: String(DEFAULT_STORE_LIMITS.maxAgeDays),
	storageMaxItems: String(DEFAULT_STORE_LIMITS.maxCount),
	storageMaxBytes: String(DEFAULT_STORE_LIMITS.maxBytes),
	storageMaxImageBytes: String(DEFAULT_STORE_LIMITS.maxImageBytes),
	storageSaveImages: true,
	storageSaveFiles: true,
};

export interface SelectOption {
	value: string;
	title: string;
}

export type SettingKey = keyof SettingsValues;

export type ShortcutSettingKey = "shortcutQuickMenu";

export function getQuickMenuMaterialOptions(
	mac: boolean,
): readonly SelectOption[] {
	if (mac) {
		return [
			{ value: "solid", title: t("settings.option.material.solid") },
			{ value: "popover", title: t("settings.option.material.popover") },
			{ value: "hudWindow", title: t("settings.option.material.hudWindow") },
			{ value: "glass", title: t("settings.option.material.glass") },
		];
	}
	return [
		{ value: "solid", title: t("settings.option.material.solid") },
		{ value: "blur", title: t("settings.option.material.blur") },
	];
}

export function getClearHistoryRangeOptions(): readonly SelectOption[] {
	return [
		{ value: "1h", title: t("settings.option.clearRange.oneHour") },
		{ value: "today", title: t("settings.option.clearRange.today") },
		{ value: "all", title: t("settings.option.clearRange.all") },
	];
}

export type SettingRowDef =
	| {
			kind: "select";
			key: {
				[K in SettingKey]: SettingsValues[K] extends string ? K : never;
			}[SettingKey];
			label: string;
			options: readonly SelectOption[];
	  }
	| {
			kind: "switch";
			key: {
				[K in SettingKey]: SettingsValues[K] extends boolean ? K : never;
			}[SettingKey];
			label: string;
	  }
	| {
			kind: "number";
			key: {
				[K in SettingKey]: SettingsValues[K] extends number ? K : never;
			}[SettingKey];
			label: string;
			min: number;
			max: number;
			step: number;
			unit?: string;
	  }
	| {
			kind: "slider";
			key: {
				[K in SettingKey]: SettingsValues[K] extends number ? K : never;
			}[SettingKey];
			label: string;
			min: number;
			max: number;
			step: number;
			stops?: number;
			unit?: string;
	  }
	| {
			kind: "shortcut";
			key: ShortcutSettingKey;
			label: string;
	  }
	| {
			kind: "usage";
			label: string;
	  }
	| {
			kind: "prune-history";
			label: string;
	  }
	| {
			kind: "clear-history";
			label: string;
	  }
	| {
			kind: "accessibility-status";
			label: string;
	  }
	| {
			kind: "accessibility-drag";
			label: string;
	  }
	| {
			kind: "action";
			id: "open-accessibility-settings" | "open-accessibility-guide";
			label: string;
			buttonLabel: string;
			emphasis?: "primary" | "neutral";
	  };

export interface SettingsSectionDef {
	id: string;
	title: string;
	groups: readonly (readonly SettingRowDef[])[];
}

export function getSettingsPageSections(
	pageId: SettingsPageId,
): readonly SettingsSectionDef[] {
	switch (pageId) {
		case "general":
			return [
				{
					id: "basic",
					title: t("settings.section.basic"),
					groups: [
						[
							{
								kind: "switch",
								key: "launchAtLogin",
								label: t("settings.row.launchAtLogin"),
							},
							{
								kind: "switch",
								key: "showMenuBarIcon",
								label:
									platform.os === "macos"
										? t("settings.row.showMenuBarIcon")
										: t("settings.row.showTrayIcon"),
							},
							{
								kind: "shortcut",
								key: "shortcutQuickMenu",
								label: t("settings.row.shortcutQuickMenu"),
							},
							{
								kind: "select",
								key: "appearance",
								label: t("settings.row.appearance"),
								options: [
									{
										value: "system",
										title: t("settings.option.appearance.system"),
									},
									{
										value: "light",
										title: t("settings.option.appearance.light"),
									},
									{
										value: "dark",
										title: t("settings.option.appearance.dark"),
									},
								],
							},
							{
								kind: "select",
								key: "language",
								label: t("settings.row.language"),
								options: [
									{
										value: "system",
										title: t("settings.option.language.system"),
									},
									{
										value: "zh",
										title: t("settings.option.language.zh"),
									},
									{
										value: "en",
										title: t("settings.option.language.en"),
									},
								],
							},
						],
					],
				},
			];
		case "permissions":
			return [
				{
					id: "accessibility",
					title: t("settings.section.accessibility"),
					groups: [
						[
							{
								kind: "accessibility-status",
								label: t("settings.row.accessibilityStatus"),
							},
							{
								kind: "accessibility-drag",
								label: t("settings.row.accessibilityDrag"),
							},
						],
						[
							{
								kind: "action",
								id: "open-accessibility-settings",
								label: t("settings.row.openAccessibilitySettings"),
								buttonLabel: t("settings.action.openSystemSettings"),
								emphasis: "primary",
							},
							{
								kind: "action",
								id: "open-accessibility-guide",
								label: t("settings.row.openAccessibilityGuide"),
								buttonLabel: t("settings.action.openGuide"),
								emphasis: "neutral",
							},
						],
					],
				},
			];
		case "quick-menu":
			return [
				{
					id: "popup-preview",
					title: t("settings.section.popupPreview"),
					groups: [
						[
							{
								kind: "select",
								key: "quickMenuPopupPosition",
								label: t("settings.row.popupPosition"),
								options: [
									{
										value: "caret",
										title: t("settings.option.position.caret"),
									},
									{
										value: "mouse",
										title: t("settings.option.position.mouse"),
									},
									{
										value: "center",
										title: t("settings.option.position.center"),
									},
								],
							},
							{
								kind: "select",
								key: "quickMenuFallbackPosition",
								label: t("settings.row.fallbackPosition"),
								options: [
									{
										value: "mouse",
										title: t("settings.option.position.mouse"),
									},
									{
										value: "center",
										title: t("settings.option.position.center"),
									},
								],
							},
							{
								kind: "switch",
								key: "quickMenuHoverPreview",
								label: t("settings.row.hoverPreview"),
							},
							{
								kind: "number",
								key: "quickMenuHoverPreviewDelay",
								label: t("settings.row.hoverPreviewDelay"),
								min: 0,
								max: 5000,
								step: 100,
								unit: "ms",
							},
						],
					],
				},
				{
					id: "window-style",
					title: t("settings.section.windowStyle"),
					groups: [
						[
							{
								kind: "switch",
								key: "listShowItemIndex",
								label: t("settings.row.showItemIndex"),
							},
							{
								kind: "slider",
								key: "quickMenuRowSpacing",
								label: t("settings.row.rowSpacing"),
								min: 0,
								max: 5,
								step: 1,
								stops: 6,
							},
							{
								kind: "select",
								key: "quickMenuBackdropMaterial",
								label: t("settings.row.backdropMaterial"),
								options: getQuickMenuMaterialOptions(false),
							},
							{
								kind: "slider",
								key: "quickMenuBackdropOpacity",
								label: t("settings.row.backdropOpacity"),
								min: 20,
								max: 95,
								step: 5,
								unit: "%",
							},
						],
					],
				},
			];
		case "paste":
			return [
				{
					id: "behavior",
					title: t("settings.section.behavior"),
					groups: [
						[
							{
								kind: "select",
								key: "quickMenuDefaultAction",
								label: t("settings.row.defaultAction"),
								options: [
									{
										value: "auto-paste",
										title: t("settings.option.defaultAction.autoPaste"),
									},
									{
										value: "copy-only",
										title: t("settings.option.defaultAction.copyOnly"),
									},
								],
							},
							{
								kind: "switch",
								key: "quickMenuMoveToTopAfterUse",
								label: t("settings.row.moveToTop"),
							},
						],
					],
				},
				{
					id: "text-processing",
					title: t("settings.section.textProcessing"),
					groups: [
						[
							{
								kind: "switch",
								key: "pasteAsPlainTextDefault",
								label: t("settings.row.pasteAsPlainText"),
							},
							{
								kind: "switch",
								key: "trimWhitespace",
								label: t("settings.row.trimWhitespace"),
							},
							{
								kind: "switch",
								key: "stripTrackingParams",
								label: t("settings.row.stripTrackingParams"),
							},
						],
					],
				},
			];
		case "storage":
			return [
				{
					id: "recording",
					title: t("settings.section.recording"),
					groups: [
						[
							{
								kind: "switch",
								key: "listAutoDeduplicate",
								label: t("settings.row.autoDeduplicate"),
							},
							{
								kind: "switch",
								key: "storageSaveImages",
								label: t("settings.row.saveImages"),
							},
							{
								kind: "select",
								key: "storageMaxImageBytes",
								label: t("settings.row.maxImageBytes"),
								options: [
									{ value: String(5 * MB), title: "5 MB" },
									{ value: String(10 * MB), title: "10 MB" },
									{ value: String(20 * MB), title: "20 MB" },
									{ value: String(50 * MB), title: "50 MB" },
									{ value: "unlimited", title: t("common.unlimited") },
								],
							},
							{
								kind: "switch",
								key: "storageSaveFiles",
								label: t("settings.row.saveFiles"),
							},
						],
					],
				},
				{
					id: "auto-cleanup",
					title: t("settings.section.autoCleanup"),
					groups: [
						[
							{
								kind: "select",
								key: "storageRetentionDays",
								label: t("settings.row.retentionDays"),
								options: [
									{ value: "1", title: t("settings.option.retentionDays.one") },
									{
										value: "7",
										title: t("settings.option.retentionDays.many", {
											count: 7,
										}),
									},
									{
										value: "30",
										title: t("settings.option.retentionDays.many", {
											count: 30,
										}),
									},
									{
										value: "90",
										title: t("settings.option.retentionDays.many", {
											count: 90,
										}),
									},
									{ value: "forever", title: t("common.forever") },
								],
							},
							{
								kind: "select",
								key: "storageMaxItems",
								label: t("settings.row.maxItems"),
								options: [
									{
										value: "200",
										title: t("settings.option.maxItems.many", { count: 200 }),
									},
									{
										value: "1000",
										title: t("settings.option.maxItems.many", { count: 1000 }),
									},
									{
										value: "5000",
										title: t("settings.option.maxItems.many", { count: 5000 }),
									},
									{ value: "unlimited", title: t("common.unlimited") },
								],
							},
							{
								kind: "select",
								key: "storageMaxBytes",
								label: t("settings.row.maxBytes"),
								options: [
									{ value: String(256 * MB), title: "256 MB" },
									{ value: String(512 * MB), title: "512 MB" },
									{ value: String(GB), title: "1 GB" },
									{ value: String(2 * GB), title: "2 GB" },
									{ value: String(5 * GB), title: "5 GB" },
									{ value: "unlimited", title: t("common.unlimited") },
								],
							},
						],
					],
				},
				{
					id: "space-manual-cleanup",
					title: t("settings.section.spaceAndManualCleanup"),
					groups: [
						[
							{
								kind: "usage",
								label: t("settings.row.usage"),
							},
							{
								kind: "prune-history",
								label: t("settings.row.pruneHistory"),
							},
							{
								kind: "clear-history",
								label: t("settings.row.clearHistory"),
							},
						],
					],
				},
			];
		case "about":
			return [];
	}
}

const STORAGE_LIMIT_KEYS = new Set<SettingKey>([
	"storageRetentionDays",
	"storageMaxItems",
	"storageMaxBytes",
	"storageMaxImageBytes",
]);

const CAPTURE_OPTION_KEYS = new Set<SettingKey>([
	"listAutoDeduplicate",
	"storageSaveImages",
	"storageSaveFiles",
]);

const PASTE_BEHAVIOR_KEYS = new Set<SettingKey>([
	"quickMenuMoveToTopAfterUse",
	"trimWhitespace",
	"stripTrackingParams",
]);

export const settingsWindowOpen = signal(false);

export type SettingsNavDirection = "tab" | "back" | "forward";

export const sidebarOpen = signal(true);
export const settingsNavDirection = signal<SettingsNavDirection>("tab");
export const settingsValues = signal<SettingsValues>({ ...DEFAULT_SETTINGS });
export const storeUsage = signal<StoreUsage>({ count: 0, bytes: 0 });
export const clearHistoryRange = signal<ClearHistoryRange>("all");
export const clearHistoryIncludePinned = signal(false);
export type ClearHistoryStatus = "idle" | "pending" | "done" | "error";
export const clearHistoryStatus = signal<ClearHistoryStatus>("idle");
export const pruneIncludePinned = signal(false);
export type PruneHistoryStatus = "idle" | "pending" | "done" | "error";
export const pruneHistoryStatus = signal<PruneHistoryStatus>("idle");
const pruneHistoryLastResult = signal<PruneResult | null>(null);
export const pruneHistoryDoneLabel = computed(() => {
	const result = pruneHistoryLastResult();
	return result
		? formatPruneDoneLabel(result)
		: t("settings.storage.prune.done");
});
export interface SettingsConfirmRequest extends ConfirmContent {
	kind: "prune" | "clear";
	cancelLabel: string;
	destructive: boolean;
}
export const pendingSettingsConfirm = signal<SettingsConfirmRequest | null>(
	null,
);
export const recordingShortcutKey = signal<ShortcutSettingKey | null>(null);

export {
	shortcutConflict,
	unavailableShortcut,
	unregisterQuickMenuShortcut,
} from "./quickMenuShortcut";

let clearHistoryResetTimer: ReturnType<typeof setTimeout> | null = null;
let pruneHistoryResetTimer: ReturnType<typeof setTimeout> | null = null;

export const storeUsageLabel = computed(() => formatUsageSummary(storeUsage()));

const navHistory = signal<SettingsPageId[]>(["general"]);
const navHistoryIndex = signal(0);

export const activeSettingsPage = computed<SettingsPageId>(() => {
	const current = navHistory()[navHistoryIndex()] ?? "general";
	return !isMacOS() && current === "permissions" ? "general" : current;
});

export const activeSettingsNavItem = computed<SettingsNavItem>(() => {
	const current = activeSettingsPage();
	const items = visibleSettingsNavItems();
	return items.find((item) => item.id === current) ?? items[0];
});

export const canGoBack = computed(() => navHistoryIndex() > 0);
export const canGoForward = computed(
	() => navHistoryIndex() < navHistory().length - 1,
);

let initialized = false;

function applyAppearance(value: string) {
	if (value === "light" || value === "dark" || value === "system") {
		setColorScheme(value);
	}
}

export function applyLanguage(value: string) {
	if (value === "zh" || value === "en") {
		setLocale(value);
	} else {
		setLocale(null);
	}
}

export function isMacOS(): boolean {
	return platform.os === "macos";
}

export function displayShortcut(shortcut: string): string {
	return formatShortcutLabel(shortcut, isMacOS());
}

export async function refreshStoreUsage(): Promise<void> {
	try {
		const usage = await getStoreUsage();
		storeUsage.set(usage);
	} catch {
		// Ignore store errors when running in environments without native store.
	}
}

export async function syncStoreLimits(
	values: SettingsValues = settingsValues(),
): Promise<void> {
	try {
		await setStoreLimits(settingsToStoreLimits(values));
		await refreshStoreUsage();
	} catch (error) {
		log.warn("failed to sync store limits", error);
		// Ignore store errors in non-native environments.
	}
}

export function syncCaptureOptions(
	values: SettingsValues = settingsValues(),
): void {
	try {
		setStoreCaptureOptions({
			saveImages: values.storageSaveImages,
			saveFiles: values.storageSaveFiles,
			autoDeduplicate: values.listAutoDeduplicate,
		});
	} catch {
		// Ignore store errors in non-native environments.
	}
}

export function syncPasteBehavior(
	values: SettingsValues = settingsValues(),
): void {
	try {
		setPasteOptions({
			moveToTop: values.quickMenuMoveToTopAfterUse,
			trimWhitespace: values.trimWhitespace,
			stripTrackingParams: values.stripTrackingParams,
		});
	} catch {
		// Ignore native paste errors in non-native environments.
	}
}

/**
 * Registers the handler invoked when the global quick-menu shortcut fires.
 */
export async function bindQuickMenuShortcutHandler(
	handler: () => void,
): Promise<boolean> {
	setQuickMenuShortcutHandler(handler);
	const result = await applyQuickMenuShortcut(
		settingsValues().shortcutQuickMenu,
	);
	return result.ok;
}

async function applyShortcutSetting(shortcut: string): Promise<void> {
	const { ok, active } = await applyQuickMenuShortcut(shortcut);
	// A taken shortcut rolled back to the previous one: keep the stored value equal to the live one.
	if (
		ok ||
		active === null ||
		settingsValues().shortcutQuickMenu !== shortcut
	) {
		return;
	}
	settingsValues.update((curr) => ({ ...curr, shortcutQuickMenu: active }));
	void writeStoredSettings(settingsValues());
}

/**
 * Loads persisted settings from NSH `Storage`, reconciles system launch-at-login state,
 * syncs retention limits to Rust `Store.setLimits`, and subscribes to store usage updates.
 */
export async function initSettings(): Promise<void> {
	if (initialized) {
		return;
	}
	initialized = true;

	try {
		onStoreChange(() => {
			void refreshStoreUsage();
		});
	} catch {
		// Ignore if native store event loop is unavailable.
	}

	const loaded = await readStoredSettings(DEFAULT_SETTINGS);
	try {
		loaded.launchAtLogin = await Application.launchAtLogin();
	} catch {
		// Keep stored value when platform does not expose launchAtLogin.
	}

	settingsValues.set(loaded);
	applyAppearance(loaded.appearance);
	applyLanguage(loaded.language);
	syncCaptureOptions(loaded);
	syncPasteBehavior(loaded);
	await syncStoreLimits(loaded);
}

export function selectSettingsPage(pageId: SettingsPageId) {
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

export function goBackSettingsPage() {
	if (!canGoBack()) {
		return;
	}
	cancelShortcutRecording();
	dismissSettingsConfirm();
	settingsNavDirection.set("back");
	navHistoryIndex.update((index) => index - 1);
}

export function goForwardSettingsPage() {
	if (!canGoForward()) {
		return;
	}
	cancelShortcutRecording();
	dismissSettingsConfirm();
	settingsNavDirection.set("forward");
	navHistoryIndex.update((index) => index + 1);
}

export function toggleSidebar() {
	sidebarOpen.update((open) => !open);
}

export function startShortcutRecording(key: ShortcutSettingKey) {
	setShortcutConflict(null);
	void suspendQuickMenuShortcut();
	recordingShortcutKey.set(key);
	recordWindowsShortcut((captured) => {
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

export function cancelShortcutRecording() {
	if (recordingShortcutKey() === null) {
		return;
	}
	recordingShortcutKey.set(null);
	setShortcutConflict(null);
	void resumeQuickMenuShortcut();
	recordWindowsShortcut(null);
}

export function commitRecordedShortcut(
	key: ShortcutSettingKey,
	shortcut: string,
) {
	recordingShortcutKey.set(null);
	const unchanged = settingsValues()[key] === shortcut;
	updateSetting(key, shortcut);
	if (unchanged && key === "shortcutQuickMenu") {
		void applyShortcutSetting(shortcut);
	}
	recordWindowsShortcut(null);
}

export function handleShortcutRecordingKeyDown(event: KeyEvent) {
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

export function updateSetting<K extends SettingKey>(
	key: K,
	value: SettingsValues[K],
) {
	const prev = settingsValues();
	if (prev[key] === value) {
		return;
	}
	const next: SettingsValues = { ...prev, [key]: value };
	settingsValues.set(next);
	void writeStoredSettings(next);

	if (STORAGE_LIMIT_KEYS.has(key)) {
		void syncStoreLimits(next);
	}
	if (CAPTURE_OPTION_KEYS.has(key)) {
		syncCaptureOptions(next);
	}
	if (PASTE_BEHAVIOR_KEYS.has(key)) {
		syncPasteBehavior(next);
	}
	if (key === "appearance" && typeof value === "string") {
		applyAppearance(value);
	}
	if (key === "language" && typeof value === "string") {
		applyLanguage(value);
	}
	if (key === "launchAtLogin" && typeof value === "boolean") {
		void Application.setLaunchAtLogin(value).catch(async (error: unknown) => {
			log.warn(`failed to set launch at login to ${value}`, error);
			try {
				const actual = await Application.launchAtLogin();
				settingsValues.update((curr) =>
					curr.launchAtLogin === actual
						? curr
						: { ...curr, launchAtLogin: actual },
				);
				void writeStoredSettings(settingsValues());
			} catch {
				// Ignore fallback read errors.
			}
		});
	}
	if (key === "shortcutQuickMenu" && typeof value === "string") {
		void applyShortcutSetting(value);
	}
}

export function resetSetting<K extends SettingKey>(key: K) {
	updateSetting(key, DEFAULT_SETTINGS[key]);
}

export function isSettingModified(key: SettingKey): boolean {
	return settingsValues()[key] !== DEFAULT_SETTINGS[key];
}

export function dismissSettingsConfirm(): void {
	if (pendingSettingsConfirm() !== null) {
		pendingSettingsConfirm.set(null);
	}
}

export function requestPruneHistoryConfirm(): void {
	if (pruneHistoryStatus() === "pending" || pendingSettingsConfirm() !== null) {
		return;
	}
	const content = buildPruneConfirmContent(
		settingsValues(),
		pruneIncludePinned(),
	);
	pendingSettingsConfirm.set({
		kind: "prune",
		...content,
		cancelLabel: t("common.cancel"),
		destructive: true,
	});
}

export function requestClearHistoryConfirm(): void {
	if (clearHistoryStatus() === "pending" || pendingSettingsConfirm() !== null) {
		return;
	}
	const content = buildClearHistoryConfirmContent(
		clearHistoryRange(),
		clearHistoryIncludePinned(),
	);
	pendingSettingsConfirm.set({
		kind: "clear",
		...content,
		cancelLabel: t("common.cancel"),
		destructive: true,
	});
}

export function confirmSettingsAction(): void {
	const request = pendingSettingsConfirm();
	if (!request) {
		return;
	}
	pendingSettingsConfirm.set(null);
	if (request.kind === "prune") {
		void pruneHistoryNow();
	} else {
		void clearHistoryNow();
	}
}

export async function pruneHistoryNow(): Promise<void> {
	if (pruneHistoryStatus() === "pending") {
		return;
	}
	const includePinned = pruneIncludePinned();
	if (pruneHistoryResetTimer !== null) {
		clearTimeout(pruneHistoryResetTimer);
		pruneHistoryResetTimer = null;
	}
	pruneHistoryStatus.set("pending");
	let outcome: PruneHistoryStatus = "error";
	try {
		const result = await pruneClips({ keepPinned: !includePinned });
		pruneHistoryLastResult.set(result);
		await refreshStoreUsage();
		outcome = "done";
	} catch (error) {
		log.error("failed to prune history", error);
		// Surface the failure on the button instead of an unhandled rejection.
	} finally {
		pruneHistoryStatus.set(outcome);
		pruneHistoryResetTimer = setTimeout(() => {
			pruneHistoryResetTimer = null;
			pruneHistoryStatus.set("idle");
		}, 2000);
	}
}

export async function clearHistoryNow(): Promise<void> {
	if (clearHistoryStatus() === "pending") {
		return;
	}
	if (clearHistoryResetTimer !== null) {
		clearTimeout(clearHistoryResetTimer);
		clearHistoryResetTimer = null;
	}
	clearHistoryStatus.set("pending");
	let outcome: ClearHistoryStatus = "error";
	try {
		const range = clearHistoryRange();
		const keepPinned = !clearHistoryIncludePinned();
		const since = computeClearSince(range);

		// Per docs/technical-design.md §2.5: when clearing all history, also clear
		// the system clipboard if its current text belongs to a deleted clip.
		let clipboardTextToClear: string | undefined;
		if (since === undefined) {
			try {
				if (await Clipboard.hasText()) {
					const currentText = await Clipboard.readText();
					if (currentText.trim().length > 0) {
						const { items } = await listClips({ limit: 50 });
						if (
							clipboardTextMatchesDeletedClip(currentText, items, keepPinned)
						) {
							clipboardTextToClear = currentText;
						}
					}
				}
			} catch {
				// Ignore clipboard read failures.
			}
		}

		await clearClips({ since, keepPinned });
		if (clipboardTextToClear !== undefined) {
			try {
				if ((await Clipboard.readText()) === clipboardTextToClear) {
					await Clipboard.writeText("");
				}
			} catch {
				// Ignore clipboard access failures.
			}
		}
		await refreshStoreUsage();
		outcome = "done";
	} catch (error) {
		log.error("failed to clear history", error);
		// Surface the failure on the button instead of an unhandled rejection.
	} finally {
		clearHistoryStatus.set(outcome);
		clearHistoryResetTimer = setTimeout(() => {
			clearHistoryResetTimer = null;
			clearHistoryStatus.set("idle");
		}, 1500);
	}
}

export function runSettingsAction(
	id: "open-accessibility-settings" | "open-accessibility-guide",
) {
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
