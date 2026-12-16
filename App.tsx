import { cleanup, effect, mount } from "nsh";
import { Application, isAvailable, Window } from "nsh/desktop";
import {
	fetchPickerPage,
	handlePickerFocusChange,
	PICKER_SIZE,
	pickerFocusable,
	pickerVisible,
	showPicker,
	subscribePickerStoreChanges,
	syncWindowsPickerHooks,
	teardownWindowsPickerHooks,
	togglePicker,
} from "./src/core/clipboard";
import {
	cleanupPermissions,
	closeOnboarding,
	initPermissions,
	ONBOARDING_FULL_SIZE,
	onboardingCompact,
	onboardingOpen,
	setPermissionsSettingsVisible,
} from "./src/core/permissions";
import {
	activeSettingsPage,
	bindQuickMenuShortcutHandler,
	initSettings,
	settingsWindowOpen,
	unregisterQuickMenuShortcut,
} from "./src/core/settings";
import { setupTray } from "./src/core/tray";
import { ClipboardView } from "./src/ui/ClipboardView";
import { OnboardingView } from "./src/ui/OnboardingView";
import { SettingsView } from "./src/ui/SettingsView";

function App() {
	settingsWindowOpen.set(false);

	if (isAvailable) {
		Application.setQuitMode("explicit");
		setupTray();

		void initSettings().then(() =>
			bindQuickMenuShortcutHandler(() => {
				togglePicker();
			}),
		);

		const stopReopen = Application.on("reopen", () => {
			showPicker();
		});

		effect(() => {
			syncWindowsPickerHooks();
		});

		cleanup(() => {
			stopReopen();
			teardownWindowsPickerHooks();
			unregisterQuickMenuShortcut();
		});
	}

	const stopStoreListener = subscribePickerStoreChanges();
	void initPermissions();
	effect(() => {
		setPermissionsSettingsVisible(
			settingsWindowOpen() && activeSettingsPage() === "permissions",
		);
	});
	cleanup(() => {
		stopStoreListener();
		cleanupPermissions();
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
			<Window
				id="onboarding"
				open={onboardingOpen()}
				onOpenChange={(event) => {
					if (!event.open) {
						closeOnboarding();
					}
				}}
				title="MyClip"
				level={onboardingCompact() ? "floating" : "normal"}
				defaultSize={ONBOARDING_FULL_SIZE}
				defaultPosition="center"
				resizable={false}
			>
				{OnboardingView}
			</Window>
		</>
	);
}

mount(App);
