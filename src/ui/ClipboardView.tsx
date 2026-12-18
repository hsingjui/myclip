import process from "process";
import {
	type AnimatedNode,
	type AnimatedValue,
	cleanup,
	colorScheme,
	computed,
	createAnimatedValue,
	createMotion,
	effect,
	Image,
	linkedSignal,
	platform,
	reduceMotion,
	signal,
	Text,
	token,
	View,
} from "nsh";
import { Input } from "nsh/base";
import { t } from "nsh/i18n";
import type {
	BoxShadowLayer,
	InputRef,
	MacOsBackdrop,
	MacOsBackdropMaterial,
	ViewRef,
	WindowsBackdrop,
} from "nsh/types";
import {
	activeCategory,
	activateClip,
	bindPickerKeymap,
	CLIP_ROW_HEIGHT,
	cancelHoverPreview,
	chooseRowContextMenuAction,
	clearPickerActionError,
	clearSearch,
	clipImageRowHeight,
	clipItems,
	clipListHeight,
	clipRowBoundsVersion,
	clipRowGap,
	closeRowContextMenu,
	getClipRowBounds,
	handlePickerKeyDown,
	hasImageThumbnail,
	listMutationVersion,
	listTransitionDirection,
	listTransitionVersion,
	nextPage,
	openRowContextMenu,
	openSearch,
	PICKER_CATEGORIES,
	type PickerCategory,
	pageIndex,
	pasteClip,
	pickerActionError,
	pickerBounds,
	pickerFooterExpanded,
	pickerFooterVisible,
	pickerShowVersion,
	pickerVisible,
	prevPage,
	rowContextMenu,
	rowContextMenuIndex,
	rowIndexToDigit,
	scheduleHoverPreview,
	searchActive,
	searchCursor,
	searchQuery,
	selectCategory,
	selectedClip,
	selectedIndex,
	selectIndex,
	setClipListOffsetY,
	setClipRowBounds,
	setPickerHovered,
	setSearchInput,
	setSearchInputFocused,
	totalPages,
} from "../core/clipboard";
import { isClipFilesMissing } from "../core/fileStatus";
import {
	clearPasteFallbackNotice,
	isAccessibilityDenied,
	openOnboarding,
	pasteFallbackNotice,
} from "../core/permissions";
import { popupShadowPad, usesCustomPopupShadow } from "../core/positioning";
import { settingsValues } from "../core/settings";
import { openSettingsWindow } from "../core/tray";
import type { ClipItem } from "../types";
import type { IconName } from "./Icon";
import { Reicon } from "./Icon";
import {
	animateLayoutEase,
	DURATION_EXIT,
	DURATION_MICRO,
	DURATION_PANEL,
	DURATION_PRESS,
	DURATION_REDUCED,
	EASE_IN,
	EASE_OUT,
	EASE_OUT_CSS,
	easeStyle,
	jump,
	playEnter,
	springTo,
	startPulse,
} from "./motion";

interface ClipMetaInfo {
	thumbUrl: string | null;
	dimensions: string | null;
	fileCount: number | null;
	fileIconUrl: string | null;
	totalSize: number | null;
}

const EMPTY_CLIP_META: ClipMetaInfo = {
	thumbUrl: null,
	dimensions: null,
	fileCount: null,
	fileIconUrl: null,
	totalSize: null,
};

export function formatByteSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) {
		return "0 B";
	}
	if (bytes < 1024) {
		return `${Math.round(bytes)} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${Math.round(bytes / 1024)} KB`;
	}
	if (bytes < 1024 * 1024 * 1024) {
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

const CATEGORY_SWATCH: Record<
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

const PICKER_PALETTE = {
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

function currentPalette() {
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

function isMacUi(): boolean {
	return platform.os === "macos";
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

function isDarkScheme(): boolean {
	return colorScheme() === "dark";
}

export function resolveDataFileUrl(
	raw: string | null | undefined,
	dataDir: string | null = process.dataDir,
): string | null {
	if (!raw || raw.length === 0) {
		return null;
	}
	if (raw.startsWith("file://")) {
		return raw;
	}
	const normalized = raw.replaceAll("\\", "/");
	if (/^[a-zA-Z]:\//.test(normalized)) {
		return `file:///${normalized}`;
	}
	if (normalized.startsWith("/")) {
		return `file://${normalized}`;
	}
	if (!dataDir) {
		return null;
	}
	const base = dataDir.replaceAll("\\", "/").replace(/\/+$/, "");
	const prefix = base.startsWith("/") ? "" : "/";
	return `file://${prefix}${base}/${normalized.replace(/^\/+/, "")}`;
}

function resolveRawThumbPath(
	raw: unknown,
	dataDir: string | null,
): string | null {
	return typeof raw === "string" ? resolveDataFileUrl(raw, dataDir) : null;
}

export function resolveThumbnailUrl(
	meta: string | null | undefined,
	dataDir: string | null = process.dataDir,
): string | null {
	if (!meta) {
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(meta);
		if (parsed && typeof parsed === "object") {
			const record = parsed as Record<string, unknown>;
			return resolveRawThumbPath(
				record.thumbPath ?? record.thumb_path ?? record.thumbUrl,
				dataDir,
			);
		}
	} catch {
		return null;
	}
	return null;
}

const parsedClipMetaCache = new WeakMap<ClipItem, ClipMetaInfo>();

export function parseClipMeta(item: ClipItem): ClipMetaInfo {
	if (!item.meta) {
		return EMPTY_CLIP_META;
	}
	const cached = parsedClipMetaCache.get(item);
	if (cached !== undefined) {
		return cached;
	}
	try {
		const parsed: unknown = JSON.parse(item.meta);
		if (!parsed || typeof parsed !== "object") {
			parsedClipMetaCache.set(item, EMPTY_CLIP_META);
			return EMPTY_CLIP_META;
		}
		const record = parsed as Record<string, unknown>;
		const thumbUrl =
			item.kind === "image"
				? resolveRawThumbPath(
						record.thumbPath ?? record.thumb_path ?? record.thumbUrl,
						process.dataDir,
					)
				: null;
		const width =
			typeof record.width === "number" && record.width > 0
				? record.width
				: null;
		const height =
			typeof record.height === "number" && record.height > 0
				? record.height
				: null;
		const dimensions =
			width !== null && height !== null ? `${width}×${height}` : null;
		const fileCount =
			typeof record.fileCount === "number" && record.fileCount > 0
				? record.fileCount
				: null;
		const fileIconUrl =
			item.kind === "files"
				? (resolveRawThumbPath(record.thumbPath, process.dataDir) ??
					resolveRawThumbPath(record.iconPath, process.dataDir))
				: null;
		const totalSize =
			typeof record.totalSize === "number" && record.totalSize >= 0
				? record.totalSize
				: null;
		const info: ClipMetaInfo = {
			thumbUrl,
			dimensions,
			fileCount,
			fileIconUrl,
			totalSize,
		};
		parsedClipMetaCache.set(item, info);
		return info;
	} catch {
		parsedClipMetaCache.set(item, EMPTY_CLIP_META);
		return EMPTY_CLIP_META;
	}
}

export function formatClipPreview(
	item: ClipItem,
	meta: ClipMetaInfo = parseClipMeta(item),
): string {
	if (item.kind === "files" && meta.fileCount !== null && meta.fileCount > 1) {
		const suffix = ` 等 ${meta.fileCount} 项`;
		if (item.preview.endsWith(suffix)) {
			const name = item.preview.slice(0, -suffix.length);
			return t("clipboard.filesSummary", { name, count: meta.fileCount });
		}
	}
	return item.preview;
}

function rowBadgeText(item: ClipItem, meta: ClipMetaInfo): string | null {
	if (item.kind === "image") {
		if (meta.dimensions) {
			return meta.dimensions;
		}
		return meta.thumbUrl ? item.preview : null;
	}
	if (item.kind === "files") {
		const parts: string[] = [];
		if (meta.fileCount !== null && meta.fileCount > 1) {
			parts.push(t("clipboard.fileCount", { count: meta.fileCount }));
		}
		if (meta.totalSize !== null) {
			parts.push(formatByteSize(meta.totalSize));
		}
		return parts.length > 0 ? parts.join(" · ") : null;
	}
	return null;
}

const ROW_MENU_WIDTH = 168;
const ROW_MENU_ITEM_HEIGHT = 32;
const ROW_MENU_SEPARATOR_HEIGHT = 9;
const ROW_MENU_MARGIN = 8;
const ROW_MENU_PADDING = 4;

function fitMenuAxis(at: number, menuSize: number, windowSize: number): number {
	const max = windowSize - menuSize - ROW_MENU_MARGIN;
	const start = at > max ? at - menuSize : at;
	return Math.max(ROW_MENU_MARGIN, Math.min(start, max));
}

function ClipRowMenu() {
	return (
		<If when={rowContextMenu()}>
			{(menu) => {
				const height = () =>
					menu().actions.length * ROW_MENU_ITEM_HEIGHT +
					ROW_MENU_SEPARATOR_HEIGHT +
					2 * (ROW_MENU_PADDING + 1);
				return (
					<View class="absolute inset-0" style={{ zIndex: 1 }}>
						<View
							class="absolute inset-0"
							focusable={false}
							onPress={closeRowContextMenu}
							onContextMenu={closeRowContextMenu}
						/>
						<View
							testID="clip-row-menu"
							role="menu"
							accessibilityLabel={t("clipboard.menu.a11y")}
							class="absolute rounded-[12px] border border-border bg-popover"
							style={{
								left: fitMenuAxis(
									menu().position.x,
									ROW_MENU_WIDTH,
									pickerBounds().size.width,
								),
								top: fitMenuAxis(
									menu().position.y,
									height(),
									pickerBounds().size.height,
								),
								width: ROW_MENU_WIDTH,
								height: height(),
								padding: ROW_MENU_PADDING,
							}}
						>
							<Each of={menu().actions} key={(action) => action.id}>
								{(action, index) => (
									<>
										<If when={action().id === "pin"}>
											<View
												class="shrink-0 justify-center"
												style={{ height: ROW_MENU_SEPARATOR_HEIGHT }}
											>
												<View class="h-px bg-border" />
											</View>
										</If>
										<View
											accessible
											role="menuitem"
											focusable={false}
											testID={`clip-row-menu-${action().id}`}
											accessibilityLabel={action().label}
											accessibilityState={{
												selected: rowContextMenuIndex() === index(),
											}}
											onMouseEnter={() => rowContextMenuIndex.set(index())}
											onPress={() => chooseRowContextMenuAction(index())}
											class="shrink-0 justify-center rounded-[8px] px-[8px]"
											classList={{
												"bg-muted": rowContextMenuIndex() === index(),
											}}
											style={{ height: ROW_MENU_ITEM_HEIGHT }}
										>
											<Text
												class="text-[14px] leading-[20px]"
												classList={{
													"text-destructive": action().id === "delete",
													"text-popover-foreground": action().id !== "delete",
												}}
											>
												{action().label}
											</Text>
										</View>
									</>
								)}
							</Each>
						</View>
					</View>
				);
			}}
		</If>
	);
}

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

const SEARCH_BAR_HEIGHT = 32;
const SEARCH_BAR_ENTER_OFFSET_Y = 8;
const SEARCH_BAR_ENTER_SCALE = 0.95;
const WINDOWS_SEARCH_BEFORE_LIMIT = 14;
const SEARCH_CARET_BLINK_MS = 530;

function WindowsSearchField() {
	const caretVisible = signal(true);
	let blinkTimer: ReturnType<typeof setInterval> | null = null;

	const clearBlinkTimer = () => {
		if (blinkTimer !== null) {
			clearInterval(blinkTimer);
			blinkTimer = null;
		}
	};

	const parts = computed(() => {
		const chars = Array.from(searchQuery());
		const pos = Math.max(0, Math.min(chars.length, searchCursor()));
		const beforeChars = chars.slice(0, pos);
		const before =
			beforeChars.length > WINDOWS_SEARCH_BEFORE_LIMIT
				? `…${beforeChars.slice(-WINDOWS_SEARCH_BEFORE_LIMIT).join("")}`
				: beforeChars.join("");
		const after = chars.slice(pos).join("");
		return { empty: chars.length === 0, before, after };
	});

	effect(() => {
		const active = pickerVisible() && searchActive();
		searchQuery();
		searchCursor();
		const reduced = reduceMotion();

		clearBlinkTimer();
		caretVisible.set(true);
		if (!active || reduced) {
			return;
		}
		blinkTimer = setInterval(() => {
			caretVisible.update((v) => !v);
		}, SEARCH_CARET_BLINK_MS);
	});

	cleanup(() => {
		clearBlinkTimer();
	});

	return (
		<View
			testID="picker-search-input"
			class="min-w-0 flex-1 flex-row items-center overflow-hidden"
		>
			<If
				when={!parts().empty}
				else={
					<>
						<View
							testID="picker-search-caret"
							class="mr-[1px] h-[14px] w-[1.5px] shrink-0 rounded-[1px] bg-primary"
							style={{ opacity: caretVisible() ? 1 : 0 }}
						/>
						<Text
							class="min-w-0 flex-1 text-[13px] leading-[18px] text-muted-foreground"
							style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
						>
							{t("clipboard.search")}
						</Text>
					</>
				}
			>
				<If when={parts().before.length > 0}>
					<Text
						class="shrink-0 text-[13px] leading-[18px] font-medium text-foreground"
						style={{ numberOfLines: 1 }}
					>
						{parts().before}
					</Text>
				</If>
				<View
					testID="picker-search-caret"
					class="h-[14px] w-[1.5px] shrink-0 rounded-[1px] bg-primary"
					style={{ opacity: caretVisible() ? 1 : 0 }}
				/>
				<If when={parts().after.length > 0}>
					<Text
						class="min-w-0 flex-1 text-[13px] leading-[18px] font-medium text-foreground"
						style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
					>
						{parts().after}
					</Text>
				</If>
			</If>
		</View>
	);
}

function FloatingSearchBar() {
	let inputRef: InputRef | undefined;
	let focusRequested = false;
	let closeTimer: ReturnType<typeof setTimeout> | null = null;
	const initialActive = searchActive();
	const exitFinished = linkedSignal(() => {
		pickerVisible();
		searchActive();
		return false;
	});
	const rendered = computed((prev: boolean | undefined) => {
		const visible = pickerVisible();
		const active = searchActive();
		const finished = exitFinished();
		if (!visible) {
			return false;
		}
		if (active) {
			return true;
		}
		return Boolean(prev) && !finished;
	});
	const exitPreviewText = computed((prev: string | undefined) =>
		searchActive() ? searchQuery() : (prev ?? ""),
	);
	const opacity = createAnimatedValue(initialActive ? 1 : 0);
	const translateY = createAnimatedValue(
		initialActive ? 0 : SEARCH_BAR_ENTER_OFFSET_Y,
	);
	const scale = createAnimatedValue(initialActive ? 1 : SEARCH_BAR_ENTER_SCALE);
	let lastActive = initialActive;

	const clearCloseTimer = () => {
		if (closeTimer !== null) {
			clearTimeout(closeTimer);
			closeTimer = null;
		}
	};

	const stopAnimations = () => {
		void opacity.stop();
		void translateY.stop();
		void scale.stop();
	};

	const resetHidden = () => {
		clearCloseTimer();
		stopAnimations();
		jump(opacity, 0);
		jump(translateY, SEARCH_BAR_ENTER_OFFSET_Y);
		jump(scale, SEARCH_BAR_ENTER_SCALE);
	};

	// Keep exitPreviewText subscribed while searchActive() is true so prev captures the last query.
	effect(() => {
		exitPreviewText();
	});

	effect(() => {
		const visible = pickerVisible();
		const active = searchActive();

		if (!visible) {
			lastActive = false;
			resetHidden();
			return;
		}
		if (active === lastActive) {
			return;
		}
		lastActive = active;
		clearCloseTimer();
		stopAnimations();

		if (active) {
			if (reduceMotion()) {
				jump(translateY, 0);
				jump(scale, 1);
				void opacity.timing(1, {
					duration: DURATION_REDUCED,
					easing: EASE_OUT,
				});
				return;
			}
			void opacity.timing(1, {
				duration: DURATION_MICRO,
				easing: EASE_OUT,
			});
			void translateY.timing(0, {
				duration: DURATION_MICRO,
				easing: EASE_OUT,
			});
			void scale.timing(1, {
				duration: DURATION_MICRO,
				easing: EASE_OUT,
			});
			return;
		}

		const exitDuration = reduceMotion() ? DURATION_REDUCED : DURATION_EXIT;
		if (reduceMotion()) {
			jump(translateY, 0);
			jump(scale, 1);
			void opacity.timing(0, {
				duration: exitDuration,
				easing: EASE_IN,
			});
		} else {
			void opacity.timing(0, {
				duration: exitDuration,
				easing: EASE_IN,
			});
			void translateY.timing(SEARCH_BAR_ENTER_OFFSET_Y, {
				duration: exitDuration,
				easing: EASE_IN,
			});
			void scale.timing(SEARCH_BAR_ENTER_SCALE, {
				duration: exitDuration,
				easing: EASE_IN,
			});
		}
		closeTimer = setTimeout(() => {
			closeTimer = null;
			if (!searchActive()) {
				exitFinished.set(true);
				opacity.set(0);
				translateY.set(SEARCH_BAR_ENTER_OFFSET_Y);
				scale.set(SEARCH_BAR_ENTER_SCALE);
			}
		}, exitDuration);
	});

	cleanup(() => {
		clearCloseTimer();
		stopAnimations();
	});

	return (
		<View
			style={{
				position: "absolute",
				right: 10,
				bottom: 6,
				pointerEvents: searchActive() ? "auto" : "none",
				opacity,
				transform: [{ translateY }, { scale }],
			}}
		>
			<If when={rendered()}>
				<View
					testID="picker-search-bar"
					class="w-[172px] flex-row items-center gap-[8px] rounded-[10px] border border-border bg-popover px-[11px]"
					style={{ height: SEARCH_BAR_HEIGHT }}
				>
					<Reicon
						name="search"
						size={14}
						boxClass="h-[14px] w-[14px] shrink-0"
						color={token("muted-foreground")}
					/>
					<If
						when={searchActive()}
						else={
							<Text
								class="min-w-0 flex-1 text-[13px] leading-[18px]"
								classList={{
									"text-foreground": exitPreviewText().length > 0,
									"text-muted-foreground": exitPreviewText().length === 0,
								}}
								style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
							>
								{exitPreviewText().length > 0
									? exitPreviewText()
									: t("clipboard.search")}
							</Text>
						}
					>
						<If
							when={platform.os === "windows"}
							else={
								<Input
									testID="picker-search-input"
									ref={(node) => {
										inputRef = node;
										focusRequested = false;
									}}
									value={searchQuery()}
									placeholder={t("clipboard.search")}
									autoFocus
									submitBehavior="submit"
									onLayout={() => {
										if (
											focusRequested ||
											!inputRef ||
											!pickerVisible() ||
											!searchActive()
										) {
											return;
										}
										focusRequested = true;
										inputRef.focus();
									}}
									onFocus={() => {
										if (!pickerVisible() || !searchActive()) {
											return;
										}
										setSearchInputFocused(true);
										const len = searchQuery().length;
										if (len > 0) {
											inputRef?.setSelection(len);
										}
									}}
									onBlur={() => {
										setSearchInputFocused(false);
									}}
									onChange={(e) => {
										closeRowContextMenu();
										setSearchInput(e.value);
									}}
									onSubmit={() => {
										if (rowContextMenu()) return;
										const item = selectedClip();
										if (item) {
											void activateClip(item);
										}
									}}
									class="min-w-0 flex-1 bg-transparent text-[13px] leading-[18px] font-medium text-foreground"
								/>
							}
						>
							<WindowsSearchField />
						</If>
					</If>
				</View>
			</If>
		</View>
	);
}

function fallbackRowGeometry(
	items: readonly ClipItem[],
	index: number,
): { y: number; height: number } {
	const gap = clipRowGap();
	const imageRowH = clipImageRowHeight();
	let y = 0;
	for (let i = 0; i < index && i < items.length; i += 1) {
		y += (hasImageThumbnail(items[i]) ? imageRowH : CLIP_ROW_HEIGHT) + gap;
	}
	const current = items[index];
	const height =
		current && hasImageThumbnail(current) ? imageRowH : CLIP_ROW_HEIGHT;
	return { y, height };
}

function ClipRow(props: {
	item: ClipItem;
	index: number;
	highlightY: AnimatedValue;
}) {
	const isSelected = () => props.index === selectedIndex();
	const displayDigit = () => String(rowIndexToDigit(props.index));
	const meta = () => parseClipMeta(props.item);
	const thumbUrl = () => meta().thumbUrl;
	const filesMissing = () => isClipFilesMissing(props.item);
	const badge = () =>
		filesMissing()
			? t("clipboard.filesMissing")
			: rowBadgeText(props.item, meta());
	const isImageWithThumb = () =>
		props.item.kind === "image" && thumbUrl() !== null;
	// Per-row bounds signal avoids rebuilding all 10 rows' interpolations on every sibling onLayout.
	const rowBounds = signal<{ y: number; height: number }>(
		fallbackRowGeometry(clipItems(), props.index),
	);
	// Drive row colors directly from highlightY on the UI thread so text never
	// turns white before the sliding highlight bar reaches this row.
	const syncColor = (unselected: string, selected: string): AnimatedNode => {
		const { y, height } = rowBounds();
		const edge = Math.max(12, Math.round(height * 0.55));
		return props.highlightY.interpolate({
			inputRange: [y - edge, y - 3, y + 3, y + edge],
			outputRange: [unselected, selected, selected, unselected],
			extrapolate: "clamp",
		});
	};

	return (
		<View
			accessible
			role="button"
			testID={`clip-row-${props.index}`}
			accessibilityLabel={
				settingsValues().listShowItemIndex
					? `${displayDigit()} ${formatClipPreview(props.item, meta())}`
					: formatClipPreview(props.item, meta())
			}
			accessibilityState={{ selected: isSelected(), disabled: filesMissing() }}
			onPress={() => {
				selectIndex(props.index);
				void activateClip(props.item);
			}}
			onMouseEnter={() => scheduleHoverPreview(props.index)}
			onMouseLeave={() => cancelHoverPreview()}
			onLayout={(e) => {
				const y = e.bounds.origin.y;
				const height = e.bounds.size.height;
				setClipRowBounds(props.index, y, height);
				const prev = rowBounds();
				if (
					Math.abs(prev.y - y) >= 0.5 ||
					Math.abs(prev.height - height) >= 0.5
				) {
					rowBounds.set({ y, height });
				}
			}}
			onContextMenu={(e) => {
				selectIndex(props.index);
				const pad = popupShadowPad();
				openRowContextMenu(
					props.item,
					{
						x: e.pagePosition.x - pad.left,
						y: e.pagePosition.y - pad.top,
					},
					e.pointerType === null,
				);
			}}
			class="flex-row items-center gap-[8px]"
			classList={{
				"rounded-[7px] px-[8px]": isMacUi(),
				"rounded-[8px] px-[10px]": !isMacUi(),
			}}
			style={{
				height: isImageWithThumb() ? clipImageRowHeight() : CLIP_ROW_HEIGHT,
				opacity: filesMissing() ? 0.45 : 1,
			}}
		>
			<If when={settingsValues().listShowItemIndex}>
				<Text
					testID={`clip-row-index-${props.index}`}
					class="w-[16px] text-center text-[13px] leading-[18px] font-normal tabular-nums"
					style={{
						color: syncColor(
							currentPalette().unselectedIndex,
							currentPalette().selectedIndex,
						),
					}}
				>
					{displayDigit()}
				</Text>
			</If>

			<If when={thumbUrl()}>
				{(src) => (
					<View
						class="shrink-0 overflow-hidden"
						classList={{
							"h-[34px] w-[34px] rounded-[6px]": isMacUi(),
							"h-[38px] w-[38px] rounded-[7px]": !isMacUi(),
						}}
					>
						<Image
							src={src()}
							style={{
								width: isMacUi() ? 34 : 38,
								height: isMacUi() ? 34 : 38,
								borderRadius: isMacUi() ? 6 : 7,
								objectFit: "cover",
							}}
						/>
					</View>
				)}
			</If>

			<If when={props.item.kind === "files"}>
				<If
					when={meta().fileIconUrl}
					else={
						<Reicon
							name="file"
							size={15}
							boxClass="h-[16px] w-[16px] shrink-0"
							color={isSelected() ? "#ffffff" : currentPalette().fileIconTint}
						/>
					}
				>
					{(src) => (
						<Image
							src={src()}
							class="shrink-0"
							style={{
								width: 18,
								height: 18,
								borderRadius: 3,
								objectFit: "cover",
							}}
						/>
					)}
				</If>
			</If>

			<If when={!isImageWithThumb()} else={<View class="flex-1" />}>
				<Text
					class="min-w-0 flex-1 text-[14px] leading-[20px]"
					classList={{
						"font-normal": isMacUi(),
						"font-medium": !isMacUi(),
					}}
					style={{
						color: syncColor(
							currentPalette().rowText,
							currentPalette().rowTextSelected,
						),
						numberOfLines: 1,
						textOverflow: "ellipsis",
					}}
				>
					{formatClipPreview(props.item, meta())}
				</Text>
			</If>

			<If when={props.item.pinned}>
				<View
					testID={`clip-pin-${props.index}`}
					class="h-[5px] w-[5px] shrink-0 rounded-full"
					style={{
						backgroundColor: syncColor(
							currentPalette().pinDot,
							currentPalette().selectedIndex,
						),
					}}
				/>
			</If>

			<If when={badge()}>
				{(label) => (
					<View
						class="shrink-0 items-center justify-center"
						classList={{
							"h-[20px] rounded-[5px] px-[6px]": isMacUi(),
							"h-[22px] rounded-[6px] px-[8px]": !isMacUi(),
						}}
						style={{
							backgroundColor: syncColor(
								isMacUi()
									? currentPalette().macPillBg
									: currentPalette().pillBg,
								isMacUi()
									? currentPalette().macPillSelectedBg
									: currentPalette().pillSelectedBg,
							),
						}}
					>
						<Text
							class="tabular-nums"
							classList={{
								"text-[11px] leading-[14px] font-normal": isMacUi(),
								"text-[12px] leading-[16px] font-medium": !isMacUi(),
							}}
							style={{
								color: syncColor(
									isMacUi()
										? currentPalette().macPillText
										: currentPalette().pillText,
									isMacUi()
										? currentPalette().macPillSelectedText
										: currentPalette().pillSelectedText,
								),
							}}
						>
							{label()}
						</Text>
					</View>
				)}
			</If>
		</View>
	);
}

function EmptyClipState() {
	const motion = createMotion({ initial: { opacity: 0, translateY: 4 } });
	playEnter(motion, {
		fromOpacity: 0,
		fromY: 4,
		duration: DURATION_MICRO,
	});
	cleanup(() => {
		motion.stop();
	});

	return (
		<View class="flex-1 items-center justify-center" style={motion.style}>
			<Text
				testID="picker-empty"
				class="text-[13px] leading-[18px] text-muted-foreground"
			>
				{t("clipboard.empty")}
			</Text>
		</View>
	);
}

function ClipList() {
	let listInnerRef: ViewRef | undefined;
	let highlightRef: ViewRef | undefined;
	let outerY = 0;
	let innerY = 0;

	const syncListOffsetY = () => {
		setClipListOffsetY(outerY + innerY);
	};

	const highlightTarget = computed<{ y: number; height: number } | null>(() => {
		const items = clipItems();
		const idx = selectedIndex();
		clipRowBoundsVersion();
		if (items.length === 0) {
			return null;
		}
		const clampedIdx = Math.max(0, Math.min(items.length - 1, idx));
		return (
			getClipRowBounds(clampedIdx) ?? fallbackRowGeometry(items, clampedIdx)
		);
	});

	const highlightY = createAnimatedValue(0);
	const listMotion = createMotion();

	let hasPositionedHighlight = false;
	let lastHighlightY = 0;
	let lastHighlightH = CLIP_ROW_HEIGHT;
	let lastShowVer = pickerShowVersion();
	let lastHighlightTransVer = listTransitionVersion();
	let lastHighlightPage = pageIndex();
	let lastHighlightFirstId: number | null = clipItems()[0]?.id ?? null;
	let lastMotionTransVer = listTransitionVersion();
	let lastMutVer = listMutationVersion();

	// Sliding selection highlight tracking (interruptible physical spring).
	effect(() => {
		const target = highlightTarget();
		const showVer = pickerShowVersion();
		const transVer = listTransitionVersion();
		const currentPage = pageIndex();
		const firstId = clipItems()[0]?.id ?? null;

		if (!target) {
			hasPositionedHighlight = false;
			lastHighlightFirstId = null;
			return;
		}
		const snap =
			!hasPositionedHighlight ||
			showVer !== lastShowVer ||
			transVer !== lastHighlightTransVer ||
			currentPage !== lastHighlightPage ||
			firstId !== lastHighlightFirstId;
		const moved = Math.abs(target.y - lastHighlightY) >= 0.5;
		const resized = Math.abs(target.height - lastHighlightH) >= 0.5;
		hasPositionedHighlight = true;
		lastShowVer = showVer;
		lastHighlightTransVer = transVer;
		lastHighlightPage = currentPage;
		lastHighlightFirstId = firstId;

		if (!snap && resized) {
			animateLayoutEase(highlightRef, DURATION_MICRO);
		}
		lastHighlightH = target.height;

		if (snap) {
			lastHighlightY = target.y;
			void highlightY.stop();
			jump(highlightY, target.y);
		} else if (moved) {
			lastHighlightY = target.y;
			springTo(highlightY, target.y, false);
		}
	});

	// Subtle fade on page or category switch without horizontal displacement.
	effect(() => {
		const transVer = listTransitionVersion();
		if (transVer === lastMotionTransVer) {
			return;
		}
		lastMotionTransVer = transVer;
		if (listTransitionDirection() === "none") {
			return;
		}
		playEnter(listMotion, {
			fromOpacity: 0.78,
			duration: DURATION_PRESS,
		});
	});

	// Smooth row reflow when deleting or pinning an item.
	effect(() => {
		const mutVer = listMutationVersion();
		if (mutVer === lastMutVer) {
			return;
		}
		lastMutVer = mutVer;
		animateLayoutEase(listInnerRef, DURATION_MICRO);
	});

	cleanup(() => {
		listMotion.stop();
		void highlightY.stop();
	});

	return (
		<View
			onLayout={(e) => {
				outerY = e.bounds.origin.y;
				syncListOffsetY();
			}}
			class="shrink overflow-hidden pb-[4px]"
			classList={{
				"px-[6px] pt-[6px]": isMacUi(),
				"px-[8px] pt-[8px]": !isMacUi(),
			}}
			style={{ height: clipListHeight() }}
		>
			<If when={clipItems().length > 0} else={<EmptyClipState />}>
				<View
					ref={(node) => {
						listInnerRef = node;
					}}
					onLayout={(e) => {
						innerY = e.bounds.origin.y;
						syncListOffsetY();
					}}
					class="relative"
					style={{ ...listMotion.style, rowGap: clipRowGap() }}
				>
					<View
						ref={(node) => {
							highlightRef = node;
						}}
						class="absolute right-0 left-0 bg-primary"
						classList={{
							"rounded-[7px]": isMacUi(),
							"rounded-[8px]": !isMacUi(),
						}}
						style={{
							pointerEvents: "none",
							top: 0,
							height: highlightTarget()?.height ?? CLIP_ROW_HEIGHT,
							transform: [{ translateY: highlightY }],
						}}
					/>
					<Each of={clipItems()} key={(item) => item.id}>
						{(item, index) => (
							<ClipRow item={item()} index={index()} highlightY={highlightY} />
						)}
					</Each>
				</View>
			</If>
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

const CATEGORY_TABS_HEIGHT = 34;
const FOOTER_DRAWER_HEIGHT = 38;
const LOWER_CAP_HEIGHT = CATEGORY_TABS_HEIGHT + 1;
const LOWER_EXPANDED_HEIGHT = LOWER_CAP_HEIGHT + FOOTER_DRAWER_HEIGHT;

function createFooterDrawer() {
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

function surfaceRadius(): number {
	return isMacUi() ? 10 : 12;
}

const SHADOW_SPLIT_Y = 48;
const overhang = () => (pickerFooterVisible() ? 0 : FOOTER_DRAWER_HEIGHT);

function PickerSurface(props: { drawerY: AnimatedValue }) {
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
					windows={{ backdrop: surface().windowsBackdrop }}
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

function PickerBottomSection(props: {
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
