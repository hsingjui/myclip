import {
	Clipboard,
	computed,
	platform,
	Sound,
	setColorScheme,
	signal,
} from "nsh";
import type { KeyEvent } from "nsh";
import { Application, GlobalShortcut } from "nsh/desktop";
import type { StoreUsage } from "../types";
import {
	isWindowsSystemShortcut,
	recordWindowsShortcut,
	setSystemShortcut,
} from "./hotkey";
import { openAccessibilitySettings, setPasteOptions } from "./paste";
import {
	openSystemAccessibilityAndCompact,
	refreshAccessibilityStatus,
} from "./permissions";
import type { ClearHistoryRange } from "./settingsStorage";
import {
	clipboardTextMatchesDeletedClip,
	computeClearSince,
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
	setStoreCaptureOptions,
	setStoreLimits,
} from "./store";

export type SettingsPageId =
	| "general"
	| "permissions"
	| "quick-menu"
	| "paste"
	| "storage";

export type SettingsIconName =
	| "settings"
	| "shield"
	| "quick-menu"
	| "format"
	| "storage"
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

export const SETTINGS_NAV_GROUPS: readonly (readonly SettingsNavItem[])[] = [
	[
		{ id: "general", label: "常规", icon: "settings" },
		{ id: "permissions", label: "权限", icon: "shield" },
	],
	[
		{ id: "quick-menu", label: "快捷菜单", icon: "quick-menu" },
		{ id: "paste", label: "粘贴", icon: "format" },
		{ id: "storage", label: "存储", icon: "storage" },
	],
];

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
	playCopySound: boolean;
	appearance: string;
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
	playCopySound: false,
	appearance: "system",
	shortcutQuickMenu: "mod+shift+v",

	// 粘贴
	pasteAsPlainTextDefault: false,
	trimWhitespace: false,
	stripTrackingParams: true,

	// 存储与记录（默认值对齐 docs/technical-design.md §2.5 / §5）
	listAutoDeduplicate: true,
	storageRetentionDays: "30",
	storageMaxItems: "1000",
	storageMaxBytes: String(GB),
	storageMaxImageBytes: String(20 * MB),
	storageSaveImages: true,
	storageSaveFiles: true,
};

export interface SelectOption {
	value: string;
	title: string;
}

export type SettingKey = keyof SettingsValues;

export type ShortcutSettingKey = "shortcutQuickMenu";

export const QUICK_MENU_MATERIAL_OPTIONS_WINDOWS: readonly SelectOption[] = [
	{ value: "solid", title: "纯色" },
	{ value: "blur", title: "毛玻璃" },
];

export const QUICK_MENU_MATERIAL_OPTIONS_MACOS: readonly SelectOption[] = [
	{ value: "solid", title: "纯色" },
	{ value: "popover", title: "毛玻璃" },
	{ value: "hudWindow", title: "悬浮毛玻璃" },
	{ value: "glass", title: "液态玻璃" },
];

export const CLEAR_HISTORY_RANGE_OPTIONS: readonly SelectOption[] = [
	{ value: "1h", title: "最近 1 小时" },
	{ value: "today", title: "今天" },
	{ value: "all", title: "全部" },
];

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
	title: string;
	groups: readonly (readonly SettingRowDef[])[];
}

export const SETTINGS_PAGES: Record<
	SettingsPageId,
	readonly SettingsSectionDef[]
> = {
	general: [
		{
			title: "系统",
			groups: [
				[
					{ kind: "switch", key: "launchAtLogin", label: "开机自动启动" },
					{ kind: "switch", key: "showMenuBarIcon", label: "显示状态栏图标" },
					{ kind: "switch", key: "playCopySound", label: "复制时播放提示音" },
				],
			],
		},
		{
			title: "快捷键",
			groups: [
				[
					{
						kind: "shortcut",
						key: "shortcutQuickMenu",
						label: "唤起快捷菜单",
					},
				],
			],
		},
		{
			title: "外观",
			groups: [
				[
					{
						kind: "select",
						key: "appearance",
						label: "外观模式",
						options: [
							{ value: "system", title: "跟随系统" },
							{ value: "light", title: "浅色" },
							{ value: "dark", title: "深色" },
						],
					},
				],
			],
		},
	],
	permissions: [
		{
			title: "辅助功能",
			groups: [
				[
					{
						kind: "accessibility-status",
						label: "授权状态",
					},
					{
						kind: "accessibility-drag",
						label: "拖动图标授权",
					},
				],
				[
					{
						kind: "action",
						id: "open-accessibility-settings",
						label: "系统辅助功能列表",
						buttonLabel: "打开系统设置",
						emphasis: "primary",
					},
					{
						kind: "action",
						id: "open-accessibility-guide",
						label: "浮动拖动引导",
						buttonLabel: "打开引导小窗",
						emphasis: "neutral",
					},
				],
			],
		},
	],
	"quick-menu": [
		{
			title: "弹出位置",
			groups: [
				[
					{
						kind: "select",
						key: "quickMenuPopupPosition",
						label: "弹出位置",
						options: [
							{ value: "caret", title: "文字光标" },
							{ value: "mouse", title: "鼠标光标" },
							{ value: "center", title: "屏幕中央" },
						],
					},
					{
						kind: "select",
						key: "quickMenuFallbackPosition",
						label: "备用位置",
						options: [
							{ value: "mouse", title: "鼠标光标" },
							{ value: "center", title: "屏幕中央" },
						],
					},
				],
			],
		},
		{
			title: "预览",
			groups: [
				[
					{
						kind: "switch",
						key: "quickMenuHoverPreview",
						label: "鼠标悬停时自动预览",
					},
					{
						kind: "number",
						key: "quickMenuHoverPreviewDelay",
						label: "悬停预览延迟",
						min: 0,
						max: 5000,
						step: 100,
						unit: "ms",
					},
				],
			],
		},
		{
			title: "外观",
			groups: [
				[
					{
						kind: "switch",
						key: "listShowItemIndex",
						label: "显示快速选择序号",
					},
					{
						kind: "slider",
						key: "quickMenuRowSpacing",
						label: "行间距",
						min: 0,
						max: 5,
						step: 1,
						stops: 6,
					},
					{
						kind: "select",
						key: "quickMenuBackdropMaterial",
						label: "背景材质",
						options: QUICK_MENU_MATERIAL_OPTIONS_WINDOWS,
					},
					{
						kind: "slider",
						key: "quickMenuBackdropOpacity",
						label: "背景不透明度",
						min: 20,
						max: 95,
						step: 5,
						unit: "%",
					},
				],
			],
		},
	],
	paste: [
		{
			title: "行为",
			groups: [
				[
					{
						kind: "select",
						key: "quickMenuDefaultAction",
						label: "默认行为",
						options: [
							{ value: "auto-paste", title: "自动粘贴" },
							{ value: "copy-only", title: "仅复制" },
						],
					},
					{
						kind: "switch",
						key: "quickMenuMoveToTopAfterUse",
						label: "使用后移至顶部",
					},
				],
			],
		},
		{
			title: "文本格式",
			groups: [
				[
					{
						kind: "switch",
						key: "pasteAsPlainTextDefault",
						label: "默认纯文本粘贴",
					},
					{
						kind: "switch",
						key: "trimWhitespace",
						label: "去除首尾空白字符",
					},
					{
						kind: "switch",
						key: "stripTrackingParams",
						label: "清理链接追踪参数",
					},
				],
			],
		},
	],
	storage: [
		{
			title: "记录内容",
			groups: [
				[
					{
						kind: "switch",
						key: "listAutoDeduplicate",
						label: "自动合并重复记录",
					},
					{ kind: "switch", key: "storageSaveImages", label: "记录图片" },
					{ kind: "switch", key: "storageSaveFiles", label: "记录文件" },
				],
			],
		},
		{
			title: "自动清理",
			groups: [
				[
					{
						kind: "select",
						key: "storageRetentionDays",
						label: "保留时长",
						options: [
							{ value: "1", title: "1 天" },
							{ value: "7", title: "7 天" },
							{ value: "30", title: "30 天" },
							{ value: "90", title: "90 天" },
							{ value: "forever", title: "永久" },
						],
					},
					{
						kind: "select",
						key: "storageMaxItems",
						label: "条数上限",
						options: [
							{ value: "200", title: "200 条" },
							{ value: "1000", title: "1000 条" },
							{ value: "5000", title: "5000 条" },
							{ value: "unlimited", title: "不限制" },
						],
					},
					{
						kind: "select",
						key: "storageMaxBytes",
						label: "占用上限",
						options: [
							{ value: String(256 * MB), title: "256 MB" },
							{ value: String(512 * MB), title: "512 MB" },
							{ value: String(GB), title: "1 GB" },
							{ value: String(2 * GB), title: "2 GB" },
							{ value: String(5 * GB), title: "5 GB" },
							{ value: "unlimited", title: "不限制" },
						],
					},
					{
						kind: "select",
						key: "storageMaxImageBytes",
						label: "单张图片上限",
						options: [
							{ value: String(5 * MB), title: "5 MB" },
							{ value: String(10 * MB), title: "10 MB" },
							{ value: String(20 * MB), title: "20 MB" },
							{ value: String(50 * MB), title: "50 MB" },
							{ value: "unlimited", title: "不限制" },
						],
					},
				],
			],
		},
		{
			title: "存储占用与清理",
			groups: [
				[
					{
						kind: "usage",
						label: "当前占用",
					},
					{
						kind: "clear-history",
						label: "清空历史",
					},
				],
			],
		},
	],
};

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

// shortcut: open on launch for direct UI preview; set to false once launched only from tray/button
export const settingsWindowOpen = signal(true);

export type SettingsNavDirection = "tab" | "back" | "forward";

export const sidebarOpen = signal(true);
export const settingsNavDirection = signal<SettingsNavDirection>("tab");
export const settingsValues = signal<SettingsValues>({ ...DEFAULT_SETTINGS });
export const storeUsage = signal<StoreUsage>({ count: 0, bytes: 0 });
export const clearHistoryRange = signal<ClearHistoryRange>("all");
export const clearHistoryIncludePinned = signal(false);
export const clearHistoryPending = signal(false);
export const clearHistoryCompleted = signal(false);
export const recordingShortcutKey = signal<ShortcutSettingKey | null>(null);
export const shortcutConflict = signal<string | null>(null);

let clearHistoryCompletedTimer: ReturnType<typeof setTimeout> | null = null;

export const storeUsageLabel = computed(() => formatUsageSummary(storeUsage()));

const navHistory = signal<SettingsPageId[]>(["general"]);
const navHistoryIndex = signal(0);

export const activeSettingsPage = computed<SettingsPageId>(
	() => navHistory()[navHistoryIndex()] ?? "general",
);

export const activeSettingsNavItem = computed<SettingsNavItem>(() => {
	const current = activeSettingsPage();
	for (const group of SETTINGS_NAV_GROUPS) {
		for (const item of group) {
			if (item.id === current) {
				return item;
			}
		}
	}
	return SETTINGS_NAV_GROUPS[0][0];
});

export const canGoBack = computed(() => navHistoryIndex() > 0);
export const canGoForward = computed(
	() => navHistoryIndex() < navHistory().length - 1,
);

let initialized = false;
let registeredShortcut: string | null = null;
let registeredViaSystemHook = false;
let suspendedShortcut: string | null = null;
let quickMenuShortcutHandler: (() => void) | null = null;

function applyAppearance(value: string) {
	if (value === "light" || value === "dark" || value === "system") {
		setColorScheme(value);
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
	} catch {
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

let copyCueSound: Sound | null = null;
let copyCueLoading: Promise<Sound | null> | null = null;

function buildCopyCueWav(): Uint8Array {
	const sampleRate = 22050;
	const numSamples = Math.floor(sampleRate * 0.055);
	const dataBytes = numSamples * 2;
	const buffer = new ArrayBuffer(44 + dataBytes);
	const view = new DataView(buffer);

	const writeAscii = (offset: number, str: string) => {
		for (let i = 0; i < str.length; i += 1) {
			view.setUint8(offset + i, str.charCodeAt(i));
		}
	};

	writeAscii(0, "RIFF");
	view.setUint32(4, 36 + dataBytes, true);
	writeAscii(8, "WAVE");
	writeAscii(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	writeAscii(36, "data");
	view.setUint32(40, dataBytes, true);

	for (let i = 0; i < numSamples; i += 1) {
		const t = i / sampleRate;
		const progress = i / numSamples;
		const attack = Math.min(1, t / 0.003);
		const decay = Math.exp(-progress * 6.5);
		const freq = 1046.5 + 272 * progress;
		const sample = Math.sin(2 * Math.PI * freq * t) * attack * decay * 0.65;
		view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
	}

	return new Uint8Array(buffer);
}

function playCopyFeedbackSound(): void {
	if (copyCueSound) {
		try {
			copyCueSound.play({ volume: 0.35 });
		} catch {
			// Ignore audio playback errors.
		}
		return;
	}
	if (!copyCueLoading) {
		copyCueLoading = Sound.load(buildCopyCueWav())
			.then((sound) => {
				copyCueSound = sound;
				return sound;
			})
			.catch(() => null);
	}
	void copyCueLoading.then((sound) => {
		if (!sound) {
			return;
		}
		try {
			sound.play({ volume: 0.35 });
		} catch {
			// Ignore audio playback errors.
		}
	});
}

/**
 * Registers the handler invoked when the global quick-menu shortcut fires.
 */
export async function bindQuickMenuShortcutHandler(
	handler: () => void,
): Promise<boolean> {
	quickMenuShortcutHandler = handler;
	return applyQuickMenuShortcut(settingsValues().shortcutQuickMenu);
}

export function unregisterQuickMenuShortcut(): void {
	const prev = registeredShortcut;
	const viaHook = registeredViaSystemHook;
	registeredShortcut = null;
	registeredViaSystemHook = false;
	if (!prev) {
		return;
	}
	try {
		if (viaHook) {
			setSystemShortcut(null);
		} else {
			GlobalShortcut.unregister(prev);
		}
	} catch {
		// Ignore unregister errors.
	}
}

async function applyQuickMenuShortcut(shortcut: string): Promise<boolean> {
	const handler = quickMenuShortcutHandler;
	const useSystemHook = isWindowsSystemShortcut(shortcut);

	if (!handler) {
		unregisterQuickMenuShortcut();
		// Probe availability when no picker handler is attached yet, then release.
		try {
			if (useSystemHook) {
				const ok = setSystemShortcut(shortcut);
				if (ok) {
					setSystemShortcut(null);
					shortcutConflict.set(null);
				} else {
					shortcutConflict.set("快捷键已被占用");
				}
				return ok;
			}
			const ok = await GlobalShortcut.register(shortcut, () => {});
			if (ok) {
				GlobalShortcut.unregister(shortcut);
				shortcutConflict.set(null);
			} else {
				shortcutConflict.set("快捷键已被占用");
			}
			return ok;
		} catch {
			shortcutConflict.set(null);
			return true;
		}
	}

	const prevRegistered = registeredShortcut ?? suspendedShortcut;
	const prevViaSystemHook = registeredShortcut
		? registeredViaSystemHook
		: prevRegistered !== null && isWindowsSystemShortcut(prevRegistered);
	suspendedShortcut = null;
	if (
		registeredShortcut === shortcut &&
		registeredViaSystemHook === useSystemHook
	) {
		shortcutConflict.set(null);
		return true;
	}
	unregisterQuickMenuShortcut();

	try {
		const ok = useSystemHook
			? setSystemShortcut(shortcut, () => handler())
			: await GlobalShortcut.register(shortcut, handler);
		if (ok) {
			registeredShortcut = shortcut;
			registeredViaSystemHook = useSystemHook;
			shortcutConflict.set(null);
			return true;
		}
		shortcutConflict.set("快捷键已被占用");
	} catch {
		shortcutConflict.set("快捷键注册失败");
	}

	if (prevRegistered) {
		try {
			const restored = prevViaSystemHook
				? setSystemShortcut(prevRegistered, () => handler())
				: await GlobalShortcut.register(prevRegistered, handler);
			if (restored) {
				registeredShortcut = prevRegistered;
				registeredViaSystemHook = prevViaSystemHook;
			}
		} catch {
			// Ignore rollback errors.
		}
	}
	return false;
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
		onStoreChange((event) => {
			void refreshStoreUsage();
			if (event.reason === "upsert" && settingsValues().playCopySound) {
				playCopyFeedbackSound();
			}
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
	syncCaptureOptions(loaded);
	syncPasteBehavior(loaded);
	await syncStoreLimits(loaded);
}

export function selectSettingsPage(pageId: SettingsPageId) {
	if (pageId === activeSettingsPage()) {
		return;
	}
	cancelShortcutRecording();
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
	settingsNavDirection.set("back");
	navHistoryIndex.update((index) => index - 1);
}

export function goForwardSettingsPage() {
	if (!canGoForward()) {
		return;
	}
	cancelShortcutRecording();
	settingsNavDirection.set("forward");
	navHistoryIndex.update((index) => index + 1);
}

export function toggleSidebar() {
	sidebarOpen.update((open) => !open);
}

export function startShortcutRecording(key: ShortcutSettingKey) {
	shortcutConflict.set(null);
	if (registeredShortcut) {
		suspendedShortcut = registeredShortcut;
		unregisterQuickMenuShortcut();
	}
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
	shortcutConflict.set(null);
	const restore = suspendedShortcut;
	suspendedShortcut = null;
	if (restore && quickMenuShortcutHandler) {
		void applyQuickMenuShortcut(restore);
	}
	recordWindowsShortcut(null);
}

export function commitRecordedShortcut(
	key: ShortcutSettingKey,
	shortcut: string,
) {
	recordingShortcutKey.set(null);
	const unchanged = settingsValues()[key] === shortcut;
	updateSetting(key, shortcut);
	if (unchanged && key === "shortcutQuickMenu" && quickMenuShortcutHandler) {
		void applyQuickMenuShortcut(shortcut);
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
		shortcutConflict.set("单键仅支持 F1–F24，其他按键请搭配修饰键");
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
	if (key === "launchAtLogin" && typeof value === "boolean") {
		void Application.setLaunchAtLogin(value).catch(async () => {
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
		void applyQuickMenuShortcut(value);
	}
}

export function resetSetting<K extends SettingKey>(key: K) {
	updateSetting(key, DEFAULT_SETTINGS[key]);
}

export function isSettingModified(key: SettingKey): boolean {
	return settingsValues()[key] !== DEFAULT_SETTINGS[key];
}

export async function clearHistoryNow(): Promise<void> {
	if (clearHistoryPending()) {
		return;
	}
	if (clearHistoryCompletedTimer !== null) {
		clearTimeout(clearHistoryCompletedTimer);
		clearHistoryCompletedTimer = null;
	}
	clearHistoryCompleted.set(false);
	clearHistoryPending.set(true);
	let succeeded = false;
	try {
		const range = clearHistoryRange();
		const keepPinned = !clearHistoryIncludePinned();
		const since = computeClearSince(range);

		// Per docs/technical-design.md §2.5: when clearing all history, also clear
		// the system clipboard if its current text belongs to a deleted clip.
		let shouldClearSystemClipboard = false;
		if (since === undefined) {
			try {
				if (await Clipboard.hasText()) {
					const currentText = await Clipboard.readText();
					if (currentText.trim().length > 0) {
						const { items } = await listClips({ limit: 50 });
						shouldClearSystemClipboard = clipboardTextMatchesDeletedClip(
							currentText,
							items,
							keepPinned,
						);
					}
				}
			} catch {
				// Ignore clipboard read failures.
			}
		}

		await clearClips({ since, keepPinned });
		if (shouldClearSystemClipboard) {
			try {
				await Clipboard.writeText("");
			} catch {
				// Ignore clipboard write failures.
			}
		}
		await refreshStoreUsage();
		succeeded = true;
	} finally {
		clearHistoryPending.set(false);
		if (succeeded) {
			clearHistoryCompleted.set(true);
			clearHistoryCompletedTimer = setTimeout(() => {
				clearHistoryCompletedTimer = null;
				clearHistoryCompleted.set(false);
			}, 1500);
		}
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
