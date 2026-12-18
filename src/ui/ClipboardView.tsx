import { cleanup, createMotion, effect, platform, View } from "nsh";
import type { ViewRef } from "nsh/types";
import {
	bindPickerKeymap,
	handlePickerKeyDown,
	pickerShowVersion,
	pickerVisible,
	searchActive,
	setPickerHovered,
} from "../core/clipboard";
import { popupShadowPad } from "../core/positioning";
import { ClipList } from "./clipboard/ClipList";
import { ClipRowMenu } from "./clipboard/ClipRowMenu";
import {
	createFooterDrawer,
	PickerBottomSection,
} from "./clipboard/PickerFooter";
import { FloatingSearchBar } from "./clipboard/SearchBar";
import { isMacUi, PickerSurface } from "./clipboard/surface";
import { playEnter } from "./motion";

export function ClipboardView() {
	let rootRef: ViewRef | undefined;
	const surfaceMotion = createMotion();
	let prevShowVer = pickerShowVersion();

	bindPickerKeymap();
	const { drawerY, drawerOpacity } = createFooterDrawer();

	cleanup(() => {
		surfaceMotion.stop();
	});

	effect(() => {
		const visible = pickerVisible();
		const showVer = pickerShowVersion();
		if (visible && showVer !== prevShowVer) {
			prevShowVer = showVer;
			playEnter(surfaceMotion, {
				fromOpacity: 0,
				duration: 160,
			});
		} else if (!visible) {
			surfaceMotion.stop();
		}
	});

	effect(() => {
		if (platform.os !== "windows" && pickerVisible() && !searchActive()) {
			rootRef?.focus();
		}
	});

	return (
		<View
			class="flex-1 justify-start"
			style={{
				paddingTop: popupShadowPad().top,
				paddingRight: popupShadowPad().right,
				paddingBottom: popupShadowPad().bottom,
				paddingLeft: popupShadowPad().left,
			}}
		>
			<View
				testID="picker-root"
				focusable
				ref={(node) => {
					rootRef = node;
				}}
				onMouseEnter={() => setPickerHovered(true)}
				onMouseLeave={() => setPickerHovered(false)}
				onKeyDown={(e) => handlePickerKeyDown(e)}
				class="relative w-full"
				style={surfaceMotion.style}
			>
				<PickerSurface drawerY={drawerY} />
				<View
					class="relative w-full overflow-hidden border-x border-t"
					classList={{
						"rounded-t-[10px]": isMacUi(),
						"rounded-t-[12px]": !isMacUi(),
					}}
					style={{ borderColor: "transparent" }}
				>
					<ClipList />
					<FloatingSearchBar />
				</View>

				<PickerBottomSection drawerY={drawerY} drawerOpacity={drawerOpacity} />
				<ClipRowMenu />
			</View>
		</View>
	);
}
