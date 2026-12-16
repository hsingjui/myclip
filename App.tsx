import { cleanup, mount } from "nsh";
import { Application, GlobalShortcut, isAvailable, Window } from "nsh/desktop";
import {
	DEFAULT_SUMMON_SHORTCUT,
	fetchPickerPage,
	handlePickerFocusChange,
	PICKER_SIZE,
	pickerFocusable,
	pickerVisible,
	shortcutConflict,
	showPicker,
	subscribePickerStoreChanges,
	togglePicker,
} from "./src/core/clipboard";
import { settingsWindowOpen } from "./src/core/settings";
import { setupTray } from "./src/core/tray";
import { ClipboardView } from "./src/ui/ClipboardView";
import { SettingsView } from "./src/ui/SettingsView";

function App() {
	settingsWindowOpen.set(false);

	if (isAvailable) {
		Application.setQuitMode("explicit");
		setupTray();

		void GlobalShortcut.register(DEFAULT_SUMMON_SHORTCUT, () => {
			togglePicker();
		}).then((registered) => {
			shortcutConflict.set(registered ? null : DEFAULT_SUMMON_SHORTCUT);
		});

		const stopReopen = Application.on("reopen", () => {
			showPicker();
		});

		cleanup(() => {
			stopReopen();
			GlobalShortcut.unregister(DEFAULT_SUMMON_SHORTCUT);
		});
	}

	const stopStoreListener = subscribePickerStoreChanges();
	cleanup(() => {
		stopStoreListener();
	});

	void fetchPickerPage("first");

	return (
		<>
			<Window
				id="picker"
				kind="popup"
				frame="none"
				level="floating"
				workspaces="all"
				activate={false}
				focusable={pickerFocusable()}
				taskbar={false}
				closeOnEscape={false}
				closeOnBlur={false}
				title="MyClip"
				defaultSize={PICKER_SIZE}
				transparent
				shadow
				onFocusChange={(event) => handlePickerFocusChange(event.focused)}
				ref={(win) => {
					if (isAvailable && !pickerVisible()) {
						win.hide();
					}
				}}
			>
				{ClipboardView}
			</Window>
			<Window
				id="settings"
				open={settingsWindowOpen()}
				onOpenChange={(event) => settingsWindowOpen.set(event.open)}
				title="设置"
				titleBar={{ style: "hidden", height: 48 }}
				defaultSize={{ width: 840, height: 640 }}
				minSize={{ width: 680, height: 480 }}
				defaultPosition="center"
				resizable
			>
				{SettingsView}
			</Window>
		</>
	);
}

mount(App);
