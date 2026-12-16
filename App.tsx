import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { settingsWindowOpen } from "./src/core/settings";
import { ClipboardView } from "./src/ui/ClipboardView";
import { SettingsView } from "./src/ui/SettingsView";

mount(() => (
	<>
		<Window
			id="main"
			kind="popup"
			title="MyClip"
			defaultSize={{ width: 384, height: 528 }}
			defaultPosition="center"
			transparent
			shadow
			// shortcut: keep popup open while previewing without global hotkey, remove once hotkey summon is wired
			closeOnBlur={false}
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
));
