import { computed, signal } from "nsh";

export type SettingsPageId =
	| "general"
	| "permissions"
	| "shortcuts"
	| "quick-menu"
	| "main-window"
	| "paste-queue"
	| "paste-format"
	| "lists"
	| "ocr"
	| "rules"
	| "storage"
	| "backup";

export type SettingsIconName =
	| "settings"
	| "shield"
	| "keyboard"
	| "quick-menu"
	| "main-window"
	| "queue"
	| "format"
	| "list"
	| "ocr"
	| "rules"
	| "storage"
	| "backup"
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
		{ id: "shortcuts", label: "快捷键", icon: "keyboard" },
	],
	[
		{ id: "quick-menu", label: "快捷菜单", icon: "quick-menu" },
		{ id: "main-window", label: "主窗口", icon: "main-window" },
		{ id: "paste-queue", label: "粘贴队列", icon: "queue" },
	],
	[
		{ id: "paste-format", label: "粘贴格式", icon: "format" },
		{ id: "lists", label: "列表", icon: "list" },
		{ id: "ocr", label: "OCR", icon: "ocr" },
	],
	[
		{ id: "rules", label: "规则", icon: "rules" },
		{ id: "storage", label: "存储", icon: "storage" },
		{ id: "backup", label: "备份与恢复", icon: "backup" },
	],
];

export interface SettingsValues {
	// 快捷菜单
	quickMenuPopupPosition: string;
	quickMenuFallbackPosition: string;
	quickMenuLongPressPopup: boolean;
	quickMenuLongPressDuration: number;
	quickMenuDefaultAction: string;
	quickMenuHoverPreview: boolean;
	quickMenuHoverPreviewDelay: number;
	quickMenuMoveToTopAfterUse: boolean;
	quickMenuDefaultItemCount: string;
	quickMenuRowSpacing: number;

	// 常规
	launchAtLogin: boolean;
	showMenuBarIcon: boolean;
	playCopySound: boolean;
	language: string;
	appearance: string;

	// 权限
	accessibilityGranted: boolean;
	screenRecordingGranted: boolean;

	// 快捷键
	shortcutQuickMenu: string;
	shortcutMainWindow: string;
	shortcutPasteQueue: string;
	shortcutPlainTextPaste: string;

	// 主窗口
	mainWindowPosition: string;
	mainWindowFollowActiveScreen: boolean;
	mainWindowAlwaysOnTop: boolean;
	mainWindowCloseOnBlur: boolean;
	mainWindowPreviewPanel: boolean;

	// 粘贴队列
	pasteQueueOrder: string;
	pasteQueueAutoClear: boolean;
	pasteQueueShowIndicator: boolean;

	// 粘贴格式
	pasteAsPlainTextDefault: boolean;
	trimWhitespace: boolean;
	stripTrackingParams: boolean;

	// 列表
	listPinFavoritesTop: boolean;
	listAutoDeduplicate: boolean;
	listShowItemIndex: boolean;

	// OCR
	ocrEnabled: boolean;
	ocrLanguage: string;
	ocrAutoRecognizeImages: boolean;

	// 规则
	rulesIgnorePasswords: boolean;
	rulesIgnoreConcealed: boolean;
	rulesIgnoreTransient: boolean;

	// 存储
	storageRetentionDays: string;
	storageMaxItems: string;
	storageSaveImages: boolean;
	storageSaveFiles: boolean;

	// 备份与恢复
	backupAutoEnabled: boolean;
	backupFrequency: string;
}

export const DEFAULT_SETTINGS: SettingsValues = {
	// 快捷菜单（默认值对齐参考图）
	quickMenuPopupPosition: "caret",
	quickMenuFallbackPosition: "mouse",
	quickMenuLongPressPopup: false,
	quickMenuLongPressDuration: 500,
	quickMenuDefaultAction: "auto-paste",
	quickMenuHoverPreview: true,
	quickMenuHoverPreviewDelay: 1000,
	quickMenuMoveToTopAfterUse: true,
	quickMenuDefaultItemCount: "10",
	quickMenuRowSpacing: 4,

	// 常规
	launchAtLogin: true,
	showMenuBarIcon: true,
	playCopySound: false,
	language: "zh-CN",
	appearance: "system",

	// 权限
	accessibilityGranted: true,
	screenRecordingGranted: false,

	// 快捷键
	shortcutQuickMenu: "⌘ ;",
	shortcutMainWindow: "⇧ ⌘ V",
	shortcutPasteQueue: "⌥ ⌘ V",
	shortcutPlainTextPaste: "⇧ ⌥ ⌘ V",

	// 主窗口
	mainWindowPosition: "bottom",
	mainWindowFollowActiveScreen: true,
	mainWindowAlwaysOnTop: false,
	mainWindowCloseOnBlur: true,
	mainWindowPreviewPanel: true,

	// 粘贴队列
	pasteQueueOrder: "fifo",
	pasteQueueAutoClear: true,
	pasteQueueShowIndicator: true,

	// 粘贴格式
	pasteAsPlainTextDefault: false,
	trimWhitespace: false,
	stripTrackingParams: true,

	// 列表
	listPinFavoritesTop: true,
	listAutoDeduplicate: true,
	listShowItemIndex: true,

	// OCR
	ocrEnabled: true,
	ocrLanguage: "auto",
	ocrAutoRecognizeImages: false,

	// 规则
	rulesIgnorePasswords: true,
	rulesIgnoreConcealed: true,
	rulesIgnoreTransient: true,

	// 存储
	storageRetentionDays: "30",
	storageMaxItems: "1000",
	storageSaveImages: true,
	storageSaveFiles: true,

	// 备份与恢复
	backupAutoEnabled: false,
	backupFrequency: "weekly",
};

export interface SelectOption {
	value: string;
	title: string;
}

export type SettingKey = keyof SettingsValues;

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
	  }
	| {
			kind: "shortcut";
			key: {
				[K in SettingKey]: SettingsValues[K] extends string ? K : never;
			}[SettingKey];
			label: string;
	  }
	| {
			kind: "action";
			id: string;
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
	"quick-menu": [
		{
			title: "通用",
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
							{ value: "last", title: "上次位置" },
						],
					},
					{
						kind: "select",
						key: "quickMenuFallbackPosition",
						label: "备用位置",
						options: [
							{ value: "mouse", title: "鼠标光标" },
							{ value: "center", title: "屏幕中央" },
							{ value: "last", title: "上次位置" },
						],
					},
				],
				[
					{
						kind: "switch",
						key: "quickMenuLongPressPopup",
						label: "长按弹出",
					},
					{
						kind: "number",
						key: "quickMenuLongPressDuration",
						label: "长按持续时间",
						min: 100,
						max: 3000,
						step: 50,
					},
				],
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
					},
				],
				[
					{
						kind: "switch",
						key: "quickMenuMoveToTopAfterUse",
						label: "使用后移至顶部",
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
						key: "quickMenuDefaultItemCount",
						label: "默认条数",
						options: [
							{ value: "5", title: "5 条" },
							{ value: "10", title: "10 条" },
							{ value: "15", title: "15 条" },
							{ value: "20", title: "20 条" },
						],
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
				],
			],
		},
	],
	general: [
		{
			title: "启动与菜单栏",
			groups: [
				[
					{ kind: "switch", key: "launchAtLogin", label: "开机自动启动" },
					{ kind: "switch", key: "showMenuBarIcon", label: "显示状态栏图标" },
					{ kind: "switch", key: "playCopySound", label: "复制时播放提示音" },
				],
			],
		},
		{
			title: "语言与外观",
			groups: [
				[
					{
						kind: "select",
						key: "language",
						label: "界面语言",
						options: [
							{ value: "zh-CN", title: "简体中文" },
							{ value: "en-US", title: "English" },
						],
					},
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
			title: "系统权限",
			groups: [
				[
					{
						kind: "switch",
						key: "accessibilityGranted",
						label: "辅助功能",
					},
					{
						kind: "switch",
						key: "screenRecordingGranted",
						label: "屏幕录制",
					},
				],
			],
		},
	],
	shortcuts: [
		{
			title: "全局快捷键",
			groups: [
				[
					{
						kind: "shortcut",
						key: "shortcutQuickMenu",
						label: "唤起快捷菜单",
					},
					{
						kind: "shortcut",
						key: "shortcutMainWindow",
						label: "打开主窗口",
					},
					{
						kind: "shortcut",
						key: "shortcutPasteQueue",
						label: "开启粘贴队列",
					},
					{
						kind: "shortcut",
						key: "shortcutPlainTextPaste",
						label: "纯文本粘贴",
					},
				],
			],
		},
	],
	"main-window": [
		{
			title: "窗口行为",
			groups: [
				[
					{
						kind: "select",
						key: "mainWindowPosition",
						label: "停靠位置",
						options: [
							{ value: "bottom", title: "屏幕底部" },
							{ value: "left", title: "屏幕左侧" },
							{ value: "right", title: "屏幕右侧" },
							{ value: "center", title: "屏幕中央" },
						],
					},
					{
						kind: "switch",
						key: "mainWindowFollowActiveScreen",
						label: "跟随当前活动屏幕",
					},
					{
						kind: "switch",
						key: "mainWindowAlwaysOnTop",
						label: "置顶显示",
					},
					{
						kind: "switch",
						key: "mainWindowCloseOnBlur",
						label: "失去焦点时自动隐藏",
					},
					{
						kind: "switch",
						key: "mainWindowPreviewPanel",
						label: "显示详情预览栏",
					},
				],
			],
		},
	],
	"paste-queue": [
		{
			title: "队列行为",
			groups: [
				[
					{
						kind: "select",
						key: "pasteQueueOrder",
						label: "粘贴顺序",
						options: [
							{ value: "fifo", title: "先进先出" },
							{ value: "lifo", title: "后进先出" },
						],
					},
					{
						kind: "switch",
						key: "pasteQueueAutoClear",
						label: "完成后自动清空",
					},
					{
						kind: "switch",
						key: "pasteQueueShowIndicator",
						label: "显示队列悬浮提示",
					},
				],
			],
		},
	],
	"paste-format": [
		{
			title: "文本处理",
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
	lists: [
		{
			title: "历史列表",
			groups: [
				[
					{
						kind: "switch",
						key: "listPinFavoritesTop",
						label: "收藏置顶显示",
					},
					{
						kind: "switch",
						key: "listAutoDeduplicate",
						label: "自动合并重复记录",
					},
					{
						kind: "switch",
						key: "listShowItemIndex",
						label: "显示快速选择序号",
					},
				],
			],
		},
	],
	ocr: [
		{
			title: "文字识别",
			groups: [
				[
					{ kind: "switch", key: "ocrEnabled", label: "启用图片 OCR" },
					{
						kind: "select",
						key: "ocrLanguage",
						label: "识别语言",
						options: [
							{ value: "auto", title: "自动检测" },
							{ value: "zh-Hans", title: "简体中文" },
							{ value: "en-US", title: "English" },
						],
					},
					{
						kind: "switch",
						key: "ocrAutoRecognizeImages",
						label: "保存图片时自动识别",
					},
				],
			],
		},
	],
	rules: [
		{
			title: "隐私过滤",
			groups: [
				[
					{
						kind: "switch",
						key: "rulesIgnorePasswords",
						label: "忽略密码管理器内容",
					},
					{
						kind: "switch",
						key: "rulesIgnoreConcealed",
						label: "忽略隐藏剪贴板类型",
					},
					{
						kind: "switch",
						key: "rulesIgnoreTransient",
						label: "忽略临时剪贴板类型",
					},
				],
			],
		},
	],
	storage: [
		{
			title: "本地历史",
			groups: [
				[
					{
						kind: "select",
						key: "storageRetentionDays",
						label: "保留时长",
						options: [
							{ value: "7", title: "7 天" },
							{ value: "30", title: "30 天" },
							{ value: "90", title: "90 天" },
							{ value: "forever", title: "永久" },
						],
					},
					{
						kind: "select",
						key: "storageMaxItems",
						label: "最大条数",
						options: [
							{ value: "200", title: "200 条" },
							{ value: "1000", title: "1000 条" },
							{ value: "5000", title: "5000 条" },
							{ value: "unlimited", title: "不限制" },
						],
					},
				],
				[
					{ kind: "switch", key: "storageSaveImages", label: "记录图片" },
					{ kind: "switch", key: "storageSaveFiles", label: "记录文件" },
				],
				[
					{
						kind: "action",
						id: "clear-history",
						label: "本地缓存",
						buttonLabel: "清空历史",
						emphasis: "neutral",
					},
				],
			],
		},
	],
	backup: [
		{
			title: "自动备份",
			groups: [
				[
					{
						kind: "switch",
						key: "backupAutoEnabled",
						label: "启用定时备份",
					},
					{
						kind: "select",
						key: "backupFrequency",
						label: "备份频率",
						options: [
							{ value: "daily", title: "每天" },
							{ value: "weekly", title: "每周" },
							{ value: "monthly", title: "每月" },
						],
					},
				],
				[
					{
						kind: "action",
						id: "export-backup",
						label: "导出数据",
						buttonLabel: "导出备份",
						emphasis: "primary",
					},
					{
						kind: "action",
						id: "import-backup",
						label: "恢复数据",
						buttonLabel: "导入备份",
						emphasis: "neutral",
					},
				],
			],
		},
	],
};

// shortcut: open on launch for direct UI preview; set to false once launched only from tray/button
export const settingsWindowOpen = signal(true);

export const sidebarOpen = signal(true);
export const settingsValues = signal<SettingsValues>({ ...DEFAULT_SETTINGS });

const navHistory = signal<SettingsPageId[]>(["quick-menu"]);
const navHistoryIndex = signal(0);

export const activeSettingsPage = computed<SettingsPageId>(
	() => navHistory()[navHistoryIndex()] ?? "quick-menu",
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
	return SETTINGS_NAV_GROUPS[1][0];
});

export const canGoBack = computed(() => navHistoryIndex() > 0);
export const canGoForward = computed(
	() => navHistoryIndex() < navHistory().length - 1,
);

export function selectSettingsPage(pageId: SettingsPageId) {
	if (pageId === activeSettingsPage()) {
		return;
	}
	const next = navHistory().slice(0, navHistoryIndex() + 1);
	next.push(pageId);
	navHistory.set(next);
	navHistoryIndex.set(next.length - 1);
}

export function goBackSettingsPage() {
	if (!canGoBack()) {
		return;
	}
	navHistoryIndex.update((index) => index - 1);
}

export function goForwardSettingsPage() {
	if (!canGoForward()) {
		return;
	}
	navHistoryIndex.update((index) => index + 1);
}

export function toggleSidebar() {
	sidebarOpen.update((open) => !open);
}

export function updateSetting<K extends SettingKey>(
	key: K,
	value: SettingsValues[K],
) {
	settingsValues.update((prev) =>
		prev[key] === value ? prev : { ...prev, [key]: value },
	);
}

export function resetSetting<K extends SettingKey>(key: K) {
	updateSetting(key, DEFAULT_SETTINGS[key]);
}

export function isSettingModified(key: SettingKey): boolean {
	return settingsValues()[key] !== DEFAULT_SETTINGS[key];
}
