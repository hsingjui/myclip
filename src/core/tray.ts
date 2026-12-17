import { effect } from "nsh";
import { Application, isAvailable, Tray, Window } from "nsh/desktop";
import trayIcon from "../../assets/icons/quick-menu.svg";
import {
	recordingPaused,
	showPicker,
	togglePicker,
	toggleRecordingPaused,
} from "./clipboard";
import {
	shortcutConflict as settingsShortcutConflict,
	settingsValues,
	settingsWindowOpen,
} from "./settings";

export function openSettingsWindow(): void {
	settingsWindowOpen.set(true);
	if (isAvailable) {
		Window.get("settings")?.focus();
	}
}

export function setupTray(): void {
	if (!isAvailable) {
		return;
	}

	effect(() => {
		const settings = settingsValues();
		if (!settings.showMenuBarIcon) {
			Tray.set(null);
			return;
		}
		const paused = recordingPaused();
		const conflict = settingsShortcutConflict()
			? settings.shortcutQuickMenu
			: null;
		const tooltip = conflict
			? `MyClip（快捷键 ${conflict} 被占用）`
			: paused
				? "MyClip（已暂停记录）"
				: "MyClip";

		Tray.set({
			icon: trayIcon,
			tooltip,
			onClick: (event) => {
				togglePicker({ trayBounds: event.bounds });
			},
			menu: [
				{
					label: "打开剪贴板",
					onSelect: () => {
						showPicker();
					},
				},
				{ type: "separator" },
				{
					label: "暂停记录",
					checked: paused,
					onSelect: () => {
						toggleRecordingPaused();
					},
				},
				{ type: "separator" },
				{
					label: "设置…",
					onSelect: () => {
						openSettingsWindow();
					},
				},
				{ type: "separator" },
				{
					label: "退出 MyClip",
					onSelect: () => {
						Application.quit();
					},
				},
			],
		});
	});
}
