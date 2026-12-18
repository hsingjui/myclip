import { effect } from "nsh";
import { Application, isAvailable, Tray } from "nsh/desktop";
import { t } from "nsh/i18n";
import trayIcon from "../../assets/icons/tray.svg";
import { showPicker } from "./clipboard";
import { settingsValues } from "./preferences";
import { unavailableShortcut } from "./quickMenuShortcut";
import { recordingPaused, toggleRecordingPaused } from "./recording";
import { openSettingsWindow } from "./settings";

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
		const tooltip = conflict
			? t("tray.tooltipShortcutConflict", { shortcut: conflict })
			: paused
				? t("tray.tooltipPaused")
				: "MyClip";

		Tray.set({
			icon: trayIcon,
			tooltip,
			onClick: () => {
				openSettingsWindow();
			},
			menu: [
				{
					label: t("tray.openClipboard"),
					onSelect: () => {
						showPicker();
					},
				},
				{
					label: t("tray.pauseRecording"),
					checked: paused,
					onSelect: () => {
						toggleRecordingPaused();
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
