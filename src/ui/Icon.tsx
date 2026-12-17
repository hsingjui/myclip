import { Image, View } from "nsh";
import type { ColorValue, ImageAsset } from "nsh";
import checkIcon from "../../assets/icons/check.svg";
import chevronDownIcon from "../../assets/icons/chevron-down.svg";
import chevronLeftIcon from "../../assets/icons/chevron-left.svg";
import chevronRightIcon from "../../assets/icons/chevron-right.svg";
import chevronUpIcon from "../../assets/icons/chevron-up.svg";
import chevronsUpDownIcon from "../../assets/icons/chevrons-up-down.svg";
import fileIcon from "../../assets/icons/file.svg";
import formatIcon from "../../assets/icons/format.svg";
import keyEnterIcon from "../../assets/icons/key-enter.svg";
import keyShiftIcon from "../../assets/icons/key-shift.svg";
import keyTabIcon from "../../assets/icons/key-tab.svg";
import keyboardIcon from "../../assets/icons/keyboard.svg";
import listIcon from "../../assets/icons/list.svg";
import plainTextIcon from "../../assets/icons/plain-text.svg";
import quickMenuIcon from "../../assets/icons/quick-menu.svg";
import resetIcon from "../../assets/icons/reset.svg";
import rulesIcon from "../../assets/icons/rules.svg";
import searchIcon from "../../assets/icons/search.svg";
import settingsIcon from "../../assets/icons/settings.svg";
import shieldIcon from "../../assets/icons/shield.svg";
import sidebarIcon from "../../assets/icons/sidebar.svg";
import storageIcon from "../../assets/icons/storage.svg";
import type { SettingsIconName } from "../core/settings";

const ICONS = {
	settings: settingsIcon,
	shield: shieldIcon,
	keyboard: keyboardIcon,
	"quick-menu": quickMenuIcon,
	format: formatIcon,
	list: listIcon,
	rules: rulesIcon,
	storage: storageIcon,
	"chevron-left": chevronLeftIcon,
	"chevron-right": chevronRightIcon,
	"chevrons-up-down": chevronsUpDownIcon,
	"chevron-up": chevronUpIcon,
	"chevron-down": chevronDownIcon,
	sidebar: sidebarIcon,
	check: checkIcon,
	reset: resetIcon,
	search: searchIcon,
	"plain-text": plainTextIcon,
	file: fileIcon,
	"key-enter": keyEnterIcon,
	"key-shift": keyShiftIcon,
	"key-tab": keyTabIcon,
} satisfies Record<SettingsIconName, ImageAsset> & Record<string, ImageAsset>;

export type IconName = keyof typeof ICONS;

export function Reicon(props: {
	name: IconName;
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
