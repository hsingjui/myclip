import {
	type AnimatedValue,
	colorScheme,
	computed,
	platform,
	token,
	View,
} from "nsh";
import type {
	BoxShadowLayer,
	MacOsBackdrop,
	MacOsBackdropMaterial,
	WindowsBackdrop,
} from "nsh/types";
import { type PickerCategory, pickerFooterVisible } from "../../core/clipboard";
import { popupShadowPad, usesCustomPopupShadow } from "../../core/positioning";
import { settingsValues } from "../../core/preferences";

export const CATEGORY_SWATCH: Record<
	PickerCategory,
	{
		light: string;
		dark: string;
		activeLight: string;
		activeDark: string;
		circle: boolean;
	}
> = {
	all: {
		light: "#a8caff",
		dark: "#3d6cb0",
		activeLight: "#8eb9ff",
		activeDark: "#5b94eb",
		circle: true,
	},
	pinned: {
		light: "#f8caa2",
		dark: "#8f623c",
		activeLight: "#f4b784",
		activeDark: "#c4854f",
		circle: true,
	},
	text: {
		light: "#f6c1cf",
		dark: "#7d3e50",
		activeLight: "#f0a5b8",
		activeDark: "#b85d77",
		circle: false,
	},
	image: {
		light: "#b0e5ba",
		dark: "#2f6842",
		activeLight: "#90da9e",
		activeDark: "#4da369",
		circle: false,
	},
	files: {
		light: "#c8c6fb",
		dark: "#4e4b8c",
		activeLight: "#b0adf8",
		activeDark: "#7470c7",
		circle: false,
	},
};

export const PICKER_PALETTE = {
	light: {
		rowText: "#181818",
		rowTextSelected: "#ffffff",
		selectedIndex: "rgba(255, 255, 255, 0.85)",
		unselectedIndex: "#8e8e93",
		pillBg: "#eaedfb",
		pillText: "#5f667a",
		pillSelectedBg: "rgba(255, 255, 255, 0.85)",
		pillSelectedText: "#505d78",
		macPillBg: "#eef1fa",
		macPillText: "#7a8299",
		macPillSelectedBg: "rgba(255, 255, 255, 0.88)",
		macPillSelectedText: "#5b6782",
		fileIconTint: "#5a5f6d",
		footerPillBg: "#eaedfb",
		footerPillIcon: "#5f667a",
		footerPillHoverOverlay: "rgba(40, 52, 120, 0.1)",
		toolbarIcon: "#2c2c2e",
		pinDot: "#f59e0b",
		unselectedTab: "#181818cc",
	},
	dark: {
		rowText: "#f5f5f7",
		rowTextSelected: "#ffffff",
		selectedIndex: "rgba(255, 255, 255, 0.85)",
		unselectedIndex: "#8e8e93",
		pillBg: "#2c2e3b",
		pillText: "#a4a8be",
		pillSelectedBg: "rgba(255, 255, 255, 0.2)",
		pillSelectedText: "rgba(255, 255, 255, 0.92)",
		macPillBg: "#282a36",
		macPillText: "#8e93aa",
		macPillSelectedBg: "rgba(255, 255, 255, 0.18)",
		macPillSelectedText: "rgba(255, 255, 255, 0.9)",
		fileIconTint: "#c7cad4",
		footerPillBg: "#2c2e3b",
		footerPillIcon: "#a4a8be",
		footerPillHoverOverlay: "rgba(255, 255, 255, 0.1)",
		toolbarIcon: "#d1d1d6",
		pinDot: "#fbbf24",
		unselectedTab: "#f5f5f7cc",
	},
} as const;

export function currentPalette() {
	return PICKER_PALETTE[colorScheme()];
}

const MACOS_BACKDROP_MATERIALS = new Set<MacOsBackdropMaterial>([
	"popover",
	"hudWindow",
]);

const POPUP_SHADOW_LAYERS: Record<"light" | "dark", BoxShadowLayer[]> = {
	light: [
		{ x: 0, y: 4, blur: 14, color: "rgba(0, 0, 0, 0.12)" },
		{ x: 0, y: 1, blur: 2, color: "rgba(0, 0, 0, 0.06)" },
	],
	dark: [
		{ x: 0, y: 6, blur: 16, color: "rgba(0, 0, 0, 0.42)" },
		{ x: 0, y: 1, blur: 3, color: "rgba(0, 0, 0, 0.24)" },
	],
};

export function isMacUi(): boolean {
	return platform.os === "macos";
}

export function isDarkScheme(): boolean {
	return colorScheme() === "dark";
}

export interface QuickMenuSurface {
	macosBackdrop: MacOsBackdrop | undefined;
	windowsBackdrop: WindowsBackdrop | undefined;
	glassEffect: "none" | "regular" | "clear";
	glassTintColor: string | undefined;
	backdropFilter: string | undefined;
	backgroundColor: string;
	borderColor: string;
	boxShadow: BoxShadowLayer[] | undefined;
}

export function quickMenuSurface(): QuickMenuSurface {
	const { quickMenuBackdropMaterial, quickMenuBackdropOpacity } =
		settingsValues();
	const scheme = colorScheme();
	const dark = scheme === "dark";
	const boxShadow = usesCustomPopupShadow()
		? POPUP_SHADOW_LAYERS[scheme]
		: undefined;
	if (quickMenuBackdropMaterial === "solid") {
		const solidBorder = isMacUi()
			? dark
				? "rgba(255, 255, 255, 0.12)"
				: "rgba(0, 0, 0, 0.08)"
			: token("border");
		return {
			macosBackdrop: undefined,
			windowsBackdrop: undefined,
			glassEffect: "none",
			glassTintColor: undefined,
			backdropFilter: undefined,
			backgroundColor: token("background"),
			borderColor: solidBorder,
			boxShadow,
		};
	}

	const opacity = Math.min(95, Math.max(20, quickMenuBackdropOpacity));
	const rgb = dark ? "24, 24, 28" : "255, 255, 255";
	const borderColor = dark ? "rgba(255, 255, 255, 0.14)" : "rgba(0, 0, 0, 0.1)";

	if (platform.os === "macos") {
		// NSVisualEffectView / NSGlassEffectView already tint natively; layer extra tint progressively above 20%.
		const ratio = (opacity - 20) / 75;
		const tintAlpha = Math.round(ratio * ratio * 55) / 100;
		const tintColor = tintAlpha > 0 ? `rgba(${rgb}, ${tintAlpha})` : undefined;

		if (quickMenuBackdropMaterial === "glass") {
			return {
				macosBackdrop: undefined,
				windowsBackdrop: undefined,
				glassEffect: "regular",
				glassTintColor: tintColor,
				backdropFilter: "blur(20px)",
				backgroundColor: "transparent",
				borderColor,
				boxShadow,
			};
		}

		const material: MacOsBackdropMaterial = MACOS_BACKDROP_MATERIALS.has(
			quickMenuBackdropMaterial as MacOsBackdropMaterial,
		)
			? (quickMenuBackdropMaterial as MacOsBackdropMaterial)
			: "popover";
		return {
			macosBackdrop: {
				material,
				blending: "behindWindow",
				state: "active",
			},
			windowsBackdrop: undefined,
			glassEffect: "none",
			glassTintColor: undefined,
			backdropFilter: undefined,
			backgroundColor: tintColor ?? "transparent",
			borderColor,
			boxShadow,
		};
	}

	return {
		macosBackdrop: undefined,
		windowsBackdrop: { material: "blur" },
		glassEffect: "none",
		glassTintColor: undefined,
		backdropFilter: undefined,
		backgroundColor: `rgba(${rgb}, ${Math.round(opacity) / 100})`,
		borderColor,
		boxShadow,
	};
}

export const FOOTER_DRAWER_HEIGHT = 38;
const SHADOW_SPLIT_Y = 48;

function surfaceRadius(): number {
	return isMacUi() ? 10 : 12;
}

const overhang = () => (pickerFooterVisible() ? 0 : FOOTER_DRAWER_HEIGHT);

export function PickerSurface(props: { drawerY: AnimatedValue }) {
	const surface = computed(() => quickMenuSurface());

	return (
		<View class="absolute inset-0" style={{ pointerEvents: "none" }}>
			{/* Split drop shadow on macOS: static top cap + drawer-tracking lower shell so the shadow slides smoothly without clipping. */}
			<If when={surface().boxShadow}>
				{(shadow) => (
					<>
						<View
							class="absolute overflow-hidden"
							style={{
								top: -popupShadowPad().top,
								left: -popupShadowPad().left,
								right: -popupShadowPad().right,
								height: popupShadowPad().top + SHADOW_SPLIT_Y,
							}}
						>
							<View
								class="absolute"
								style={{
									top: popupShadowPad().top,
									left: popupShadowPad().left,
									right: popupShadowPad().right,
									height: SHADOW_SPLIT_Y + 48,
									borderRadius: surfaceRadius(),
									boxShadow: shadow(),
								}}
							/>
						</View>
						<View
							class="absolute overflow-hidden"
							style={{
								top: SHADOW_SPLIT_Y,
								left: -popupShadowPad().left,
								right: -popupShadowPad().right,
								bottom: -popupShadowPad().bottom,
							}}
						>
							<View
								class="absolute"
								style={{
									top: -SHADOW_SPLIT_Y,
									left: popupShadowPad().left,
									right: popupShadowPad().right,
									bottom: popupShadowPad().bottom - overhang(),
									borderRadius: surfaceRadius(),
									boxShadow: shadow(),
									transform: [{ translateY: props.drawerY }],
								}}
							/>
						</View>
					</>
				)}
			</If>
			<If
				when={surface().windowsBackdrop}
				else={
					<View
						class="absolute inset-0 overflow-hidden"
						classList={{
							"rounded-t-[10px]": isMacUi(),
							"rounded-t-[12px]": !isMacUi(),
						}}
					>
						{/* Single unbroken rounded bottom shell slides with drawerY at full opacity so corners stay rounded on every frame. */}
						<View
							macos={{ backdrop: surface().macosBackdrop }}
							class="absolute right-0 left-0"
							classList={{
								"rounded-b-[10px]": isMacUi(),
								"rounded-b-[12px]": !isMacUi(),
							}}
							style={{
								top: 0,
								bottom: -overhang(),
								glassEffect: surface().glassEffect,
								glassTintColor: surface().glassTintColor,
								backdropFilter: surface().backdropFilter,
								backgroundColor: surface().backgroundColor,
								transform: [{ translateY: props.drawerY }],
							}}
						/>
					</View>
				}
			>
				{(backdrop) => (
					<>
						{/* Windows blur clips to an ancestor's bounding rect, so give the top cap its own rounded corners instead of relying on parent clipping. */}
						<View
							windows={{ backdrop: backdrop() }}
							class="absolute top-0 right-0 left-0 rounded-t-[12px]"
							style={{
								height: SHADOW_SPLIT_Y,
								backgroundColor: surface().backgroundColor,
							}}
						/>
						<View
							class="absolute right-0 bottom-0 left-0 overflow-hidden"
							style={{ top: SHADOW_SPLIT_Y }}
						>
							<View
								windows={{ backdrop: backdrop() }}
								class="absolute right-0 left-0 rounded-b-[12px]"
								style={{
									top: -SHADOW_SPLIT_Y,
									bottom: -overhang(),
									backgroundColor: surface().backgroundColor,
									transform: [{ translateY: props.drawerY }],
								}}
							/>
						</View>
					</>
				)}
			</If>
			<View
				class="absolute top-0 right-0 left-0 border-x border-t"
				classList={{
					"rounded-t-[10px]": isMacUi(),
					"rounded-t-[12px]": !isMacUi(),
				}}
				style={{ height: surfaceRadius(), borderColor: surface().borderColor }}
			/>
			<View
				class="absolute right-0 bottom-0 left-0 overflow-hidden"
				style={{ top: surfaceRadius() }}
			>
				<View
					class="absolute right-0 left-0 border-x border-b"
					classList={{
						"rounded-b-[10px]": isMacUi(),
						"rounded-b-[12px]": !isMacUi(),
					}}
					style={{
						top: -surfaceRadius(),
						bottom: -overhang(),
						borderColor: surface().borderColor,
						transform: [{ translateY: props.drawerY }],
					}}
				/>
			</View>
		</View>
	);
}
