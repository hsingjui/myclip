import { appInfo, computed, platform } from "nsh";
import { t } from "nsh/i18n";
import type {
	SelectOption,
	SettingKey,
	SettingsPageId,
	SettingsValues,
	ShortcutSettingKey,
} from "../../core/settings";
import { activeSettingsPage, isMacOS } from "../../core/settings";
import type { IconName } from "../Icon";

const MB = 1024 * 1024;
const GB = 1024 * MB;

export type SettingsIconName = Extract<
	IconName,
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
	| "reset"
>;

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

export const activeSettingsNavItem = computed<SettingsNavItem>(() => {
	const current = activeSettingsPage();
	const items = visibleSettingsNavItems();
	return items.find((item) => item.id === current) ?? items[0];
});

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
			kind: "onboarding-preview";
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
						...(appInfo().development
							? [
									[
										{
											kind: "onboarding-preview" as const,
											label: t("settings.row.previewOnboarding"),
										},
									],
								]
							: []),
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
								kind: "select",
								key: "quickMenuPageSize",
								label: t("settings.row.defaultItemCount"),
								options: [
									{ value: "5", title: "5" },
									{ value: "10", title: "10" },
								],
							},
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
								key: "storagePrivacyFilter",
								label: t("settings.row.privacyFilter"),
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
