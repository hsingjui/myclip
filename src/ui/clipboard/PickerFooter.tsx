import {
	type AnimatedValue,
	cleanup,
	computed,
	createAnimatedValue,
	createMotion,
	effect,
	platform,
	reduceMotion,
	signal,
	Text,
	token,
	View,
} from "nsh";
import { t } from "nsh/i18n";
import type { ViewRef } from "nsh/types";
import {
	activeCategory,
	clearPickerActionError,
	clearSearch,
	nextPage,
	openSearch,
	PICKER_CATEGORIES,
	type PickerCategory,
	pageIndex,
	pasteClip,
	pickerActionError,
	pickerFooterExpanded,
	pickerFooterVisible,
	pickerVisible,
	prevPage,
	searchActive,
	searchQuery,
	selectCategory,
	selectedClip,
	totalPages,
} from "../../core/clipboard";
import {
	clearPasteFallbackNotice,
	isAccessibilityDenied,
	openOnboarding,
	pasteFallbackNotice,
} from "../../core/permissions";
import { openSettingsWindow } from "../../core/settings";
import type { IconName } from "../Icon";
import { Reicon } from "../Icon";
import {
	animateLayoutEase,
	DURATION_MICRO,
	DURATION_PANEL,
	DURATION_REDUCED,
	EASE_OUT,
	EASE_OUT_CSS,
	easeStyle,
	jump,
	playEnter,
	springTo,
	startPulse,
} from "../motion";
import {
	CATEGORY_SWATCH,
	currentPalette,
	FOOTER_DRAWER_HEIGHT,
	isDarkScheme,
	isMacUi,
	quickMenuSurface,
} from "./surface";

const CATEGORY_TABS_HEIGHT = 34;
const LOWER_CAP_HEIGHT = CATEGORY_TABS_HEIGHT + 1;
const LOWER_EXPANDED_HEIGHT = LOWER_CAP_HEIGHT + FOOTER_DRAWER_HEIGHT;

function IconButton(props: {
	icon: IconName;
	label: string;
	testID?: string;
	active?: boolean;
	onPress?: () => void;
}) {
	return (
		<View
			accessible
			role="button"
			testID={props.testID}
			accessibilityLabel={props.label}
			onPress={props.onPress}
			class="h-[28px] w-[28px] items-center justify-center rounded-[6px] transition-all duration-100 active:scale-[0.92] motion-reduce:active:scale-100"
			classList={{
				"bg-muted": Boolean(props.active),
				"hover:bg-muted": !props.active,
			}}
			style={easeStyle()}
		>
			<Reicon
				name={props.icon}
				size={16}
				boxClass="h-[16px] w-[16px]"
				color={props.active ? token("primary") : currentPalette().toolbarIcon}
			/>
		</View>
	);
}

function CategoryTabs() {
	let indicatorRef: ViewRef | undefined;
	const tabBounds = new Map<PickerCategory, { x: number; width: number }>();
	const tabBoundsVersion = signal(0);
	const activeTabBounds = computed(() => {
		const current = activeCategory();
		tabBoundsVersion();
		return tabBounds.get(current) ?? null;
	});
	const indicatorReady = computed(() => activeTabBounds() !== null);

	const indicatorX = createAnimatedValue(8);
	let hasSnapped = false;
	let lastIndicatorX = 8;
	let lastIndicatorW = 0;

	effect(() => {
		const measured = activeTabBounds();
		if (!measured) {
			return;
		}
		if (!hasSnapped) {
			hasSnapped = true;
			lastIndicatorX = measured.x;
			lastIndicatorW = measured.width;
			jump(indicatorX, measured.x);
			return;
		}
		if (Math.abs(measured.width - lastIndicatorW) >= 0.5) {
			animateLayoutEase(indicatorRef, DURATION_MICRO);
			lastIndicatorW = measured.width;
		}
		if (Math.abs(measured.x - lastIndicatorX) >= 0.5) {
			lastIndicatorX = measured.x;
			springTo(indicatorX, measured.x, false);
		}
	});

	cleanup(() => {
		void indicatorX.stop();
	});

	return (
		<View
			class="relative h-[34px] shrink-0 flex-row items-center gap-1"
			classList={{
				"px-[8px]": isMacUi(),
				"px-[10px]": !isMacUi(),
			}}
		>
			<If when={indicatorReady()}>
				<View
					ref={(node) => {
						indicatorRef = node;
					}}
					class="absolute rounded-[7px] bg-muted"
					style={{
						pointerEvents: "none",
						top: 4,
						bottom: 4,
						left: 0,
						width: activeTabBounds()?.width ?? 0,
						transform: [{ translateX: indicatorX }],
					}}
				/>
			</If>
			<Each of={PICKER_CATEGORIES} key={(category) => category.id}>
				{(category) => {
					const active = () => category().id === activeCategory();
					const swatch = () => CATEGORY_SWATCH[category().id];
					const swatchColor = () => {
						const s = swatch();
						const dark = isDarkScheme();
						if (active()) {
							return dark ? s.activeDark : s.activeLight;
						}
						return dark ? s.dark : s.light;
					};
					return (
						<View
							accessible
							role="tab"
							testID={`category-${category().id}`}
							accessibilityLabel={t(category().labelKey)}
							accessibilityState={{ selected: active() }}
							onLayout={(e) => {
								const prev = tabBounds.get(category().id);
								const x = e.bounds.origin.x;
								const width = e.bounds.size.width;
								if (
									prev &&
									Math.abs(prev.x - x) < 0.5 &&
									Math.abs(prev.width - width) < 0.5
								) {
									return;
								}
								tabBounds.set(category().id, { x, width });
								tabBoundsVersion.update((v) => v + 1);
							}}
							onPress={() => selectCategory(category().id)}
							class="flex-row items-center gap-[6px] rounded-[7px] px-[8px] py-[4px] transition-all duration-100 active:scale-[0.96] motion-reduce:active:scale-100"
							classList={{
								"bg-muted": active() && !indicatorReady(),
								"hover:bg-muted/70": !active(),
							}}
							style={easeStyle()}
						>
							<View
								class="shrink-0 transition-colors duration-150"
								classList={{
									"h-[10px] w-[10px]": isMacUi(),
									"h-[11px] w-[11px]": !isMacUi(),
									"rounded-full": swatch().circle,
									"rounded-[3px]": !swatch().circle,
								}}
								style={{
									transitionTimingFunction: EASE_OUT_CSS,
									backgroundColor: swatchColor(),
								}}
							/>
							<Text
								class="text-[12px] leading-[16px] font-normal"
								style={{
									color: active()
										? token("foreground")
										: currentPalette().unselectedTab,
								}}
							>
								{t(category().labelKey)}
							</Text>
						</View>
					);
				}}
			</Each>
		</View>
	);
}

function AccessibilityNoticePill() {
	const motion = createMotion({ initial: { opacity: 0, translateX: -6 } });
	const dotOpacity = createAnimatedValue(1);

	playEnter(motion, {
		fromOpacity: 0,
		fromX: -6,
		duration: DURATION_MICRO,
	});

	effect(() => {
		const stop = startPulse(dotOpacity, 0.35, 950);
		return stop;
	});

	cleanup(() => {
		motion.stop();
	});

	return (
		<View
			accessible
			role="button"
			testID="picker-accessibility-notice"
			accessibilityLabel={
				pickerActionError() ??
				pasteFallbackNotice() ??
				t("clipboard.accessibilityDeniedA11y")
			}
			onPress={() => {
				if (pickerActionError()) {
					clearPickerActionError();
				} else if (platform.os === "macos" && isAccessibilityDenied()) {
					openOnboarding("settings", false);
				} else {
					clearPasteFallbackNotice();
				}
			}}
			class="h-[22px] max-w-[118px] shrink flex-row items-center gap-1.5 rounded-[5px] px-[7px] transition-all duration-100 hover:opacity-90 active:scale-[0.96] motion-reduce:active:scale-100"
			style={{
				...motion.style,
				transitionTimingFunction: EASE_OUT_CSS,
				backgroundColor: currentPalette().footerPillBg,
			}}
		>
			<View
				class="h-[6px] w-[6px] shrink-0 rounded-full bg-primary"
				style={{ opacity: dotOpacity }}
			/>
			<Text
				class="text-[11px] leading-[14px] font-medium text-foreground"
				style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
			>
				{pickerActionError() ??
					(pasteFallbackNotice()
						? platform.os === "macos"
							? t("clipboard.copiedPressCmdV")
							: t("clipboard.copiedPressCtrlV")
						: t("clipboard.accessibilityDenied"))}
			</Text>
		</View>
	);
}

function PageButton(props: {
	direction: "prev" | "next";
	label: string;
	testID: string;
	onPress: () => void;
}) {
	return (
		<View
			accessible
			role="button"
			testID={props.testID}
			accessibilityLabel={props.label}
			onPress={props.onPress}
			class="group h-[26px] flex-row items-center gap-[5px] px-[3px] transition-all duration-100 active:scale-[0.95] motion-reduce:active:scale-100"
			style={easeStyle()}
		>
			<View
				class="relative h-[22px] flex-row items-center justify-center gap-[2px] overflow-hidden rounded-[5px] px-[6px]"
				style={{ backgroundColor: currentPalette().footerPillBg }}
			>
				<View
					class="absolute inset-0 opacity-0 transition-opacity duration-100 group-hover:opacity-100"
					style={{
						backgroundColor: currentPalette().footerPillHoverOverlay,
						pointerEvents: "none",
					}}
				/>
				<If when={props.direction === "prev"}>
					<Reicon
						name="key-shift"
						size={11}
						boxClass="h-[11px] w-[11px]"
						color={currentPalette().footerPillIcon}
					/>
				</If>
				<Reicon
					name="key-tab"
					size={12}
					boxClass="h-[12px] w-[12px]"
					color={currentPalette().footerPillIcon}
				/>
			</View>
			<Reicon
				name={props.direction === "prev" ? "chevron-up" : "chevron-down"}
				size={16}
				boxClass="h-[16px] w-[16px]"
				color={currentPalette().toolbarIcon}
			/>
		</View>
	);
}

const canPrevPage = () => pageIndex() > 0;
const canNextPage = () => pageIndex() < totalPages() - 1;

function PickerPager() {
	return (
		<If when={canPrevPage() || canNextPage()}>
			<View class="flex-row items-center gap-1">
				<If when={canPrevPage()}>
					<PageButton
						direction="prev"
						label={t("clipboard.prevPage")}
						testID="footer-prev-page"
						onPress={() => prevPage()}
					/>
				</If>
				<If when={canNextPage()}>
					<PageButton
						direction="next"
						label={t("clipboard.nextPage")}
						testID="footer-next-page"
						onPress={() => nextPage()}
					/>
				</If>
			</View>
		</If>
	);
}

export function createFooterDrawer() {
	const initialExpanded = pickerFooterExpanded();
	const drawerY = createAnimatedValue(
		initialExpanded ? 0 : -FOOTER_DRAWER_HEIGHT,
	);
	const drawerOpacity = createAnimatedValue(initialExpanded ? 1 : 0);
	let lastExpanded = initialExpanded;

	effect(() => {
		const visible = pickerVisible();
		const expanded = pickerFooterExpanded();
		if (!visible) {
			lastExpanded = false;
			void drawerY.stop();
			void drawerOpacity.stop();
			jump(drawerY, -FOOTER_DRAWER_HEIGHT);
			jump(drawerOpacity, 0);
			return;
		}
		if (expanded === lastExpanded) {
			return;
		}
		lastExpanded = expanded;
		void drawerY.stop();
		void drawerOpacity.stop();
		if (reduceMotion()) {
			jump(drawerY, expanded ? 0 : -FOOTER_DRAWER_HEIGHT);
			void drawerOpacity.timing(expanded ? 1 : 0, {
				duration: DURATION_REDUCED,
				easing: EASE_OUT,
			});
			return;
		}
		void drawerY.timing(expanded ? 0 : -FOOTER_DRAWER_HEIGHT, {
			duration: DURATION_PANEL,
			easing: EASE_OUT,
		});
		void drawerOpacity.timing(expanded ? 1 : 0, {
			duration: expanded ? 150 : 120,
			easing: EASE_OUT,
		});
	});

	cleanup(() => {
		void drawerY.stop();
		void drawerOpacity.stop();
	});

	return { drawerY, drawerOpacity };
}

export function PickerBottomSection(props: {
	drawerY: AnimatedValue;
	drawerOpacity: AnimatedValue;
}) {
	const surface = computed(() => quickMenuSurface());

	return (
		<View
			class="relative w-full shrink-0 overflow-hidden"
			style={{
				height: pickerFooterVisible()
					? LOWER_EXPANDED_HEIGHT
					: LOWER_CAP_HEIGHT,
			}}
		>
			<View
				style={{
					position: "absolute",
					top: 0,
					left: 1,
					right: 1,
					height: CATEGORY_TABS_HEIGHT,
				}}
			>
				<CategoryTabs />
			</View>

			<View
				class="overflow-hidden"
				style={{
					position: "absolute",
					top: CATEGORY_TABS_HEIGHT,
					left: 1,
					right: 1,
					height: FOOTER_DRAWER_HEIGHT,
					pointerEvents: pickerFooterExpanded() ? "auto" : "none",
				}}
			>
				<View
					testID="picker-footer"
					class="h-[38px] flex-row items-center gap-1.5 border-t px-[9px]"
					style={{
						borderTopColor: surface().borderColor,
						opacity: props.drawerOpacity,
						transform: [{ translateY: props.drawerY }],
					}}
				>
					<PickerPager />

					<If
						when={
							pickerActionError() !== null ||
							pasteFallbackNotice() !== null ||
							isAccessibilityDenied()
						}
					>
						<AccessibilityNoticePill />
					</If>

					<View class="h-full flex-1" desktop={{ windowDrag: true }} />

					<View testID="footer-actions" class="flex-row items-center gap-1.5">
						<IconButton
							icon="search"
							label={t("clipboard.search")}
							testID="footer-search"
							active={searchActive()}
							onPress={() => {
								if (searchActive() && searchQuery().length === 0) {
									clearSearch();
								} else {
									openSearch();
								}
							}}
						/>
						<IconButton
							icon="plain-text"
							label={t("clipboard.pastePlainAction")}
							testID="footer-plain-text"
							onPress={() => {
								const item = selectedClip();
								if (item) {
									void pasteClip(item, { plain: true });
								}
							}}
						/>
						<IconButton
							icon="settings"
							label={t("clipboard.settingsAction")}
							testID="footer-settings"
							onPress={openSettingsWindow}
						/>
					</View>
				</View>
			</View>
		</View>
	);
}
