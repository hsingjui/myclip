import { Image, View } from "nsh";
import type { ColorValue, ImageAsset } from "nsh";
import backupIcon from "../../assets/icons/backup.svg";
import checkIcon from "../../assets/icons/check.svg";
import chevronDownIcon from "../../assets/icons/chevron-down.svg";
import chevronLeftIcon from "../../assets/icons/chevron-left.svg";
import chevronRightIcon from "../../assets/icons/chevron-right.svg";
import chevronUpIcon from "../../assets/icons/chevron-up.svg";
import chevronsUpDownIcon from "../../assets/icons/chevrons-up-down.svg";
import formatIcon from "../../assets/icons/format.svg";
import keyboardIcon from "../../assets/icons/keyboard.svg";
import listIcon from "../../assets/icons/list.svg";
import mainWindowIcon from "../../assets/icons/main-window.svg";
import ocrIcon from "../../assets/icons/ocr.svg";
import queueIcon from "../../assets/icons/queue.svg";
import quickMenuIcon from "../../assets/icons/quick-menu.svg";
import resetIcon from "../../assets/icons/reset.svg";
import rulesIcon from "../../assets/icons/rules.svg";
import settingsIcon from "../../assets/icons/settings.svg";
import shieldIcon from "../../assets/icons/shield.svg";
import sidebarIcon from "../../assets/icons/sidebar.svg";
import storageIcon from "../../assets/icons/storage.svg";
import type { SettingsIconName } from "../core/settings";

const ICONS: Record<SettingsIconName, ImageAsset> = {
	settings: settingsIcon,
	shield: shieldIcon,
	keyboard: keyboardIcon,
	"quick-menu": quickMenuIcon,
	"main-window": mainWindowIcon,
	queue: queueIcon,
	format: formatIcon,
	list: listIcon,
	ocr: ocrIcon,
	rules: rulesIcon,
	storage: storageIcon,
	backup: backupIcon,
	"chevron-left": chevronLeftIcon,
	"chevron-right": chevronRightIcon,
	"chevrons-up-down": chevronsUpDownIcon,
	"chevron-up": chevronUpIcon,
	"chevron-down": chevronDownIcon,
	sidebar: sidebarIcon,
	check: checkIcon,
	reset: resetIcon,
};

export function Reicon(props: {
	name: SettingsIconName;
	color: ColorValue;
	size?: number;
	boxClass?: string;
}) {
	return (
		<View class={`${props.boxClass ?? "h-6 w-6"} items-center justify-center`}>
			<Image
				src={ICONS[props.name]}
				style={{
					width: props.size ?? 18,
					height: props.size ?? 18,
					tintColor: props.color,
				}}
			/>
		</View>
	);
}
