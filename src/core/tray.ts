import { effect } from "nsh";
import { Application, isAvailable, Tray, Window } from "nsh/desktop";
import { t } from "nsh/i18n";
import trayIcon from "../../assets/icons/tray.svg";
import {
	recordingPaused,
	showPicker,
	togglePicker,
	toggleRecordingPaused,
} from "./clipboard";
import {
	type SettingsPageId,
	selectSettingsPage,
	settingsValues,
	settingsWindowOpen,
	unavailableShortcut,
} from "./settings";
import { getAppUpdater } from "./updater";

export function openSettingsWindow(): void {
	settingsWindowOpen.set(true);
	if (isAvailable) {
		Window.get("settings")?.focus();
	}
}

export function openSettingsPage(page: SettingsPageId): void {
	selectSettingsPage(page);
	openSettingsWindow();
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
		const conflict = unavailableShortcut();
		const updater = getAppUpdater();
		const availableVersion = updater.availableVersion();
		const tooltip = conflict
			? t("tray.tooltipShortcutConflict", { shortcut: conflict })
			: paused
				? t("tray.tooltipPaused")
				: "MyClip";

		Tray.set({
			icon: trayIcon,
			tooltip,
			onClick: (event) => {
				togglePicker({ trayBounds: event.bounds });
			},
			menu: [
				{
					label: t("tray.openClipboard"),
					onSelect: () => {
						showPicker();
					},
				},
				{ type: "separator" },
				{
					label: t("tray.pauseRecording"),
					checked: paused,
					onSelect: () => {
						toggleRecordingPaused();
					},
				},
				{ type: "separator" },
				{
					label: t("tray.settings"),
					onSelect: () => {
						openSettingsWindow();
					},
				},
				{
					label: availableVersion
						? t("tray.updateAvailable", { version: availableVersion })
						: t("tray.checkForUpdates"),
					onSelect: () => {
						openSettingsPage("about");
						if (updater.hasUpdate()) {
							updater.setDialogOpen(true);
						} else {
							void updater.checkForUpdates({ openDialog: true });
						}
					},
				},
				{
					label: t("tray.about"),
					onSelect: () => {
						openSettingsPage("about");
					},
				},
				{ type: "separator" },
				{
					label: t("tray.quit"),
					onSelect: () => {
						Application.quit();
					},
				},
			],
		});
	});
}
