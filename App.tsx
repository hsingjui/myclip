import { cleanup, computed, effect, mount, platform, setTheme } from "nsh";
import { Application, isAvailable, Window } from "nsh/desktop";
import { t } from "nsh/i18n";
import nshConfig from "./nsh.json";
import {
	formatPlatformSummary,
	formatVersionDetail,
	getAboutMetadata,
} from "./src/core/about";
import {
	handlePickerBoundsChange,
	handlePickerFocusChange,
	nextCategory,
	pickerBaseSize,
	pickerFocusable,
	pickerVisible,
	previewLayout,
	showPicker,
	subscribePickerStoreChanges,
	syncPickerWindowSize,
	syncPreviewWindow,
	syncWindowsPickerHooks,
	teardownWindowsPickerHooks,
	watchPickerPageSize,
} from "./src/core/clipboard";
import { raiseWindowsPicker } from "./src/core/hotkey";
import { createLogger, logFilePath } from "./src/core/logger";
import {
	cleanupPermissions,
	closeOnboarding,
	initPermissions,
	ONBOARDING_FULL_SIZE,
	onboardingCompact,
	onboardingOpen,
	presentOnboardingWindow,
	setPermissionsSettingsVisible,
} from "./src/core/permissions";
import {
	expandSizeForShadow,
	usesCustomPopupShadow,
} from "./src/core/positioning";
import {
	bindQuickMenuShortcutHandler,
	initSettings,
	syncCaptureOptions,
} from "./src/core/preferences";
import { startRecording } from "./src/core/recording";
import {
	activeSettingsPage,
	cancelShortcutRecording,
	dismissSettingsConfirm,
	settingsWindowOpen,
	subscribeStoreUsage,
	unregisterQuickMenuShortcut,
} from "./src/core/settings";
import { setupTray } from "./src/core/tray";
import { disposeAppUpdater, initAppUpdater } from "./src/core/updater";
import { ClipboardView } from "./src/ui/ClipboardView";
import { OnboardingView } from "./src/ui/OnboardingView";
import { PreviewView } from "./src/ui/PreviewView";
import { SettingsView } from "./src/ui/SettingsView";

const log = createLogger("app");

function App() {
	const meta = getAboutMetadata();
	log.info(
		`${meta.name} ${formatVersionDetail(meta)} starting on ${formatPlatformSummary(meta)}`,
		{ logFile: logFilePath() },
	);

	if (platform.os === "macos") {
		const macosThemeVars: Record<string, string | number> = {
			...nshConfig.theme.cssVars.theme,
		};
		delete macosThemeVars["font-sans"];
		setTheme({
			cssVars: {
				...nshConfig.theme.cssVars,
				theme: macosThemeVars,
			},
		});
	}

	const preferencesReady = initSettings();
	if (isAvailable) {
		Application.setQuitMode("explicit");
		initAppUpdater();
		setupTray();

		const stopStoreUsage = subscribeStoreUsage();
		let disposed = false;
		void preferencesReady.then(() => {
			if (disposed) return;
			if (syncCaptureOptions()) startRecording();
			return bindQuickMenuShortcutHandler(() => {
				if (pickerVisible()) {
					nextCategory();
				} else {
					showPicker();
				}
			});
		});

		const stopReopen = Application.on("reopen", () => {
			showPicker();
		});
		const stopQuit = Application.on("quit", () => {
			log.info("quitting");
		});

		effect(() => {
			syncWindowsPickerHooks();
		});

		if (platform.os === "windows") {
			// NSH can defer the first show until the picker has painted.
			const pickerShown = computed(
				() =>
					pickerVisible() && Window.get("picker")?.state()?.visible === true,
			);
			const previewShown = computed(
				() =>
					previewLayout() !== null &&
					Window.get("preview")?.state()?.visible === true,
			);
			effect(() => {
				if (pickerShown()) raiseWindowsPicker();
			});
			effect(() => {
				if (previewShown()) raiseWindowsPicker();
			});
		}

		effect(() => {
			syncPickerWindowSize();
		});

		effect(() => {
			syncPreviewWindow();
		});

		cleanup(() => {
			disposed = true;
			stopStoreUsage();
			stopReopen();
			stopQuit();
			cancelShortcutRecording();
			teardownWindowsPickerHooks();
			unregisterQuickMenuShortcut();
			disposeAppUpdater();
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

	watchPickerPageSize();

	return (
		<>
			<Window
				id="picker"
				kind="popup"
				frame="none"
				level="aboveDock"
				workspaces="all"
				activate={false}
				focusable={pickerFocusable()}
				taskbar={false}
				closeOnEscape={false}
				closeOnBlur={false}
				title="MyClip"
				defaultSize={expandSizeForShadow(pickerBaseSize())}
				transparent
				shadow={!usesCustomPopupShadow()}
				onBoundsChange={(event) => handlePickerBoundsChange(event.bounds)}
				onFocusChange={(event) => handlePickerFocusChange(event.focused)}
				ref={(win) => {
					if (isAvailable && !pickerVisible()) {
						win.hide();
					}
				}}
			>
				<ClipboardView />
			</Window>
			<Window
				id="preview"
				kind="popup"
				frame="none"
				level="aboveDock"
				workspaces="all"
				activate={false}
				focusable={false}
				taskbar={false}
				closeOnEscape={false}
				closeOnBlur={false}
				title="MyClip Preview"
				defaultSize={expandSizeForShadow({ width: 368, height: 98 })}
				transparent
				shadow={!usesCustomPopupShadow()}
				ref={(win) => {
					if (isAvailable && !previewLayout()) {
						win.hide();
					}
				}}
			>
				{PreviewView}
			</Window>
			<Window
				id="settings"
				open={settingsWindowOpen()}
				ref={(win) => win.focus()}
				onOpenChange={(event) => {
					settingsWindowOpen.set(event.open);
					if (!event.open) {
						cancelShortcutRecording();
						dismissSettingsConfirm();
					}
				}}
				title={t("settings.windowTitle")}
				titleBar={{ style: "hidden", height: 48 }}
				defaultSize={{ width: 760, height: 580 }}
				minSize={{ width: 680, height: 480 }}
				defaultPosition="center"
				resizable
			>
				<SettingsView />
			</Window>
			<Window
				id="onboarding"
				open={onboardingOpen()}
				ref={presentOnboardingWindow}
				onOpenChange={(event) => {
					if (!event.open) {
						cancelShortcutRecording();
						closeOnboarding();
					}
				}}
				title="MyClip"
				titleBar={{ style: "hidden", height: 40 }}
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
