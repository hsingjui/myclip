import { setColorScheme, signal } from "nsh";
import { Application } from "nsh/desktop";
import { setLocale } from "nsh/i18n";
import { createLogger } from "./logger";
import { setPasteOptions } from "./paste";
import {
	applyQuickMenuShortcut,
	setQuickMenuShortcutHandler,
} from "./quickMenuShortcut";
import {
	DEFAULT_STORE_LIMITS,
	readStoredSettings,
	settingsToStoreLimits,
	writeStoredSettings,
} from "./settingsStorage";
import { setStoreCaptureOptions, setStoreLimits } from "./store";

const log = createLogger("settings");

export interface SettingsValues {
	// 快捷菜单
	quickMenuPopupPosition: string;
	quickMenuFallbackPosition: string;
	quickMenuDefaultAction: string;
	quickMenuHoverPreview: boolean;
	quickMenuHoverPreviewDelay: number;
	quickMenuMoveToTopAfterUse: boolean;
	quickMenuPageSize: string;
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
	storagePrivacyFilter: boolean;
	storageRetentionDays: string;
	storageMaxItems: string;
	storageMaxBytes: string;
	storageMaxImageBytes: string;
	storageSaveImages: boolean;
	storageSaveFiles: boolean;
}

export const DEFAULT_SETTINGS: SettingsValues = {
	// 快捷菜单
	quickMenuPopupPosition: "caret",
	quickMenuFallbackPosition: "mouse",
	quickMenuDefaultAction: "auto-paste",
	quickMenuHoverPreview: true,
	quickMenuHoverPreviewDelay: 400,
	quickMenuMoveToTopAfterUse: true,
	quickMenuPageSize: "10",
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
	storagePrivacyFilter: true,
	storageRetentionDays: String(DEFAULT_STORE_LIMITS.maxAgeDays),
	storageMaxItems: String(DEFAULT_STORE_LIMITS.maxCount),
	storageMaxBytes: String(DEFAULT_STORE_LIMITS.maxBytes),
	storageMaxImageBytes: String(DEFAULT_STORE_LIMITS.maxImageBytes),
	storageSaveImages: true,
	storageSaveFiles: true,
};

export type SettingKey = keyof SettingsValues;

const STORAGE_LIMIT_KEYS = new Set<SettingKey>([
	"storageRetentionDays",
	"storageMaxItems",
	"storageMaxBytes",
	"storageMaxImageBytes",
]);

const CAPTURE_OPTION_KEYS = new Set<SettingKey>([
	"listAutoDeduplicate",
	"storagePrivacyFilter",
	"storageSaveImages",
	"storageSaveFiles",
]);

const PASTE_BEHAVIOR_KEYS = new Set<SettingKey>([
	"quickMenuMoveToTopAfterUse",
	"trimWhitespace",
	"stripTrackingParams",
]);

export const settingsValues = signal<SettingsValues>({ ...DEFAULT_SETTINGS });

function applyAppearance(value: string): void {
	if (value === "light" || value === "dark" || value === "system") {
		setColorScheme(value);
	}
}

export function applyLanguage(value: string): void {
	if (value === "zh" || value === "en") {
		setLocale(value);
	} else {
		setLocale(null);
	}
}

export async function syncStoreLimits(
	values: SettingsValues = settingsValues(),
): Promise<void> {
	try {
		await setStoreLimits(settingsToStoreLimits(values));
	} catch (error) {
		log.warn("failed to sync store limits", error);
	}
}

export function syncCaptureOptions(
	values: SettingsValues = settingsValues(),
): boolean {
	try {
		setStoreCaptureOptions({
			saveImages: values.storageSaveImages,
			saveFiles: values.storageSaveFiles,
			autoDeduplicate: values.listAutoDeduplicate,
			privacyFilter: values.storagePrivacyFilter,
		});
		return true;
	} catch (error) {
		log.warn("failed to sync capture options", error);
		return false;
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

export async function initSettings(): Promise<void> {
	const loaded = await readStoredSettings(DEFAULT_SETTINGS);
	if (loaded.quickMenuPageSize !== "5" && loaded.quickMenuPageSize !== "10") {
		loaded.quickMenuPageSize = DEFAULT_SETTINGS.quickMenuPageSize;
	}
	try {
		loaded.launchAtLogin = await Application.launchAtLogin();
	} catch {
		// Keep stored value when platform does not expose launchAtLogin.
	}

	settingsValues.set(loaded);
	applyAppearance(loaded.appearance);
	applyLanguage(loaded.language);
	syncPasteBehavior(loaded);
	// Retention cleanup must not delay clipboard capture.
	void syncStoreLimits(loaded);
}

export async function bindQuickMenuShortcutHandler(
	handler: () => void,
): Promise<boolean> {
	setQuickMenuShortcutHandler(handler);
	const result = await applyQuickMenuShortcut(
		settingsValues().shortcutQuickMenu,
	);
	return result.ok;
}

export async function applyShortcutSetting(shortcut: string): Promise<void> {
	const { ok, active } = await applyQuickMenuShortcut(shortcut);
	// Keep the stored shortcut equal to the live one when registration rolls back.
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

export function updateSetting<K extends SettingKey>(
	key: K,
	value: SettingsValues[K],
): void {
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

export function resetSetting<K extends SettingKey>(key: K): void {
	updateSetting(key, DEFAULT_SETTINGS[key]);
}

export function isSettingModified(key: SettingKey): boolean {
	return settingsValues()[key] !== DEFAULT_SETTINGS[key];
}
