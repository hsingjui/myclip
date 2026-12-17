import process from "process";
import {
	cleanup,
	colorScheme,
	computed,
	createAnimatedValue,
	createMotion,
	effect,
	Image,
	platform,
	signal,
	Text,
	token,
	View,
} from "nsh";
import { Input } from "nsh/base";
import { isAvailable, Menu, Window } from "nsh/desktop";
import type { InputRef, Point, ViewRef } from "nsh/types";
import {
	activeCategory,
	bindPickerKeymap,
	cancelHoverPreview,
	clearSearch,
	clipItems,
	clipRowBoundsVersion,
	contextMenuOpen,
	copyClip,
	deleteClip,
	flushPendingWindowsSearchKeys,
	getClipRowBounds,
	handlePickerKeyDown,
	listMutationVersion,
	listTransitionDirection,
	listTransitionVersion,
	nextPage,
	openSearch,
	PICKER_CATEGORIES,
	type PickerCategory,
	pageIndex,
	pasteClip,
	pickerShowVersion,
	pickerVisible,
	scheduleHoverPreview,
	searchActive,
	searchQuery,
	selectCategory,
	selectedClip,
	selectedIndex,
	selectIndex,
	setClipListOffsetY,
	setClipRowBounds,
	setSearchInput,
	setSearchInputFocused,
	togglePinClip,
	totalPages,
} from "../core/clipboard";
import {
	clearPasteFallbackNotice,
	isAccessibilityDenied,
	openOnboarding,
	pasteFallbackNotice,
} from "../core/permissions";
import { openSettingsWindow } from "../core/tray";
import type { ClipItem } from "../types";
import type { IconName } from "./Icon";
import { Reicon } from "./Icon";
import {
	animateLayoutEase,
	DURATION_MICRO,
	EASE_OUT_CSS,
	easeStyle,
	playEnter,
	springTo,
	startPulse,
} from "./motion";

interface ClipMetaInfo {
	thumbUrl: string | null;
	dimensions: string | null;
	fileCount: number | null;
}

const CATEGORY_SWATCH: Record<
	PickerCategory,
	{ light: string; dark: string; activeLight: string; activeDark: string }
> = {
	all: {
		light: "#c4dcff",
		dark: "#3b6db3",
		activeLight: "#5c9bff",
		activeDark: "#5a9eff",
	},
	pinned: {
		light: "#ffedb5",
		dark: "#7a6124",
		activeLight: "#f5cc56",
		activeDark: "#d6a438",
	},
	text: {
		light: "#f9d2dc",
		dark: "#7d384c",
		activeLight: "#f09ab2",
		activeDark: "#c95b7a",
	},
	image: {
		light: "#bfecc4",
		dark: "#2c6640",
		activeLight: "#6ed488",
		activeDark: "#45ad68",
	},
	files: {
		light: "#eeb3f5",
		dark: "#64377a",
		activeLight: "#d580e8",
		activeDark: "#a664cf",
	},
};

const PICKER_PALETTE = {
	light: {
		selectedIndex: "#ffffffcc",
		unselectedIndex: "#8e8e93",
		pillBg: "#e9ecff",
		pillText: "#686d82",
		pillSelectedBg: "#e9ecff",
		pillSelectedText: "#5d6478",
		fileIconBg: "#f2f3f8",
		fileIconSelectedBg: "#ffffff2e",
		fileIconTint: "#4a4f5e",
		footerPillBg: "#e9ecff",
		footerPillText: "#5d6478",
		toolbarIcon: "#1d1d1f",
		pinDot: "#f59e0b",
	},
	dark: {
		selectedIndex: "#ffffffcc",
		unselectedIndex: "#8e8e93",
		pillBg: "#2c2e3b",
		pillText: "#a4a8be",
		pillSelectedBg: "#ffffff2e",
		pillSelectedText: "#ffffffeb",
		fileIconBg: "#2c2d34",
		fileIconSelectedBg: "#ffffff29",
		fileIconTint: "#c7cad4",
		footerPillBg: "#2c2e3b",
		footerPillText: "#b8bccf",
		toolbarIcon: "#d1d1d6",
		pinDot: "#fbbf24",
	},
} as const;

function currentPalette() {
	return PICKER_PALETTE[colorScheme()];
}

function isDarkScheme(): boolean {
	return colorScheme() === "dark";
}

function resolveRawThumbPath(
	raw: unknown,
	dataDir: string | null,
): string | null {
	if (typeof raw !== "string" || raw.length === 0) {
		return null;
	}
	if (raw.startsWith("file://")) {
		return raw;
	}
	if (raw.startsWith("/")) {
		return `file://${raw}`;
	}
	if (!dataDir) {
		return null;
	}
	const base = dataDir.endsWith("/") ? dataDir.slice(0, -1) : dataDir;
	return `file://${base}/${raw}`;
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

function parseClipMeta(item: ClipItem): ClipMetaInfo {
	if (!item.meta) {
		return { thumbUrl: null, dimensions: null, fileCount: null };
	}
	try {
		const parsed: unknown = JSON.parse(item.meta);
		if (!parsed || typeof parsed !== "object") {
			return { thumbUrl: null, dimensions: null, fileCount: null };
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
		return { thumbUrl, dimensions, fileCount };
	} catch {
		return { thumbUrl: null, dimensions: null, fileCount: null };
	}
}

function rowBadgeText(item: ClipItem, meta: ClipMetaInfo): string | null {
	if (item.kind === "image") {
		if (meta.dimensions) {
			return meta.dimensions;
		}
		return meta.thumbUrl ? item.preview : null;
	}
	if (item.kind === "files") {
		if (meta.fileCount !== null && meta.fileCount > 1) {
			return `${meta.fileCount} 项`;
		}
		return "文件";
	}
	return null;
}

async function openRowContextMenu(item: ClipItem, at: Point): Promise<void> {
	contextMenuOpen.set(true);
	try {
		await Menu.popup(
			[
				{
					label: "粘贴",
					onSelect: () => {
						void pasteClip(item, { plain: false });
					},
				},
				{
					label: item.kind === "files" ? "粘贴为路径文本" : "纯文本粘贴",
					onSelect: () => {
						void pasteClip(item, { plain: true });
					},
				},
				{
					label: "复制",
					onSelect: () => {
						void copyClip(item);
					},
				},
				{ type: "separator" },
				{
					label: item.pinned ? "取消收藏" : "收藏",
					onSelect: () => {
						void togglePinClip(item);
					},
				},
				{
					label: "删除",
					destructive: true,
					onSelect: () => {
						void deleteClip(item);
					},
				},
			],
			at,
		);
	} finally {
		contextMenuOpen.set(false);
		if (isAvailable && pickerVisible() && platform.os === "macos") {
			Window.get("picker")?.focus();
		}
	}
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
			class="h-[24px] w-[24px] items-center justify-center rounded-[5px] transition-all duration-100 active:scale-[0.92] motion-reduce:active:scale-100"
			classList={{
				"bg-muted": Boolean(props.active),
				"hover:bg-muted": !props.active,
			}}
			style={easeStyle()}
		>
			<Reicon
				name={props.icon}
				size={14}
				boxClass="h-[14px] w-[14px]"
				color={props.active ? token("primary") : currentPalette().toolbarIcon}
			/>
		</View>
	);
}

function SearchBarContent(props: { onInputRef: (node: InputRef) => void }) {
	let inputRef: InputRef | undefined;
	const motion = createMotion({ initial: { opacity: 0, translateY: -6 } });

	playEnter(motion, {
		fromOpacity: 0,
		fromY: -6,
		duration: DURATION_MICRO,
	});

	cleanup(() => {
		motion.stop();
	});

	return (
		<View
			class="mx-[6px] mt-[6px] h-[28px] flex-row items-center gap-2 rounded-[7px] bg-muted px-2.5"
			style={motion.style}
		>
			<Reicon
				name="search"
				size={13}
				boxClass="h-[13px] w-[13px]"
				color={token("muted-foreground")}
			/>
			<Input
				testID="picker-search-input"
				ref={(node) => {
					inputRef = node;
					props.onInputRef(node);
					if (searchActive() && pickerVisible()) {
						node.focus();
					}
				}}
				value={searchQuery()}
				placeholder="搜索"
				autoFocus
				submitBehavior="submit"
				onFocus={() => {
					setSearchInputFocused(true);
					const len = searchQuery().length;
					if (len > 0) {
						inputRef?.setSelection(len);
					}
				}}
				onBlur={() => {
					setSearchInputFocused(false);
				}}
				onChange={(e) => setSearchInput(e.value)}
				onSubmit={() => {
					const item = selectedClip();
					if (item) {
						void pasteClip(item, { plain: false });
					}
				}}
				class="flex-1 bg-transparent text-[13px] leading-[18px] text-foreground"
			/>
		</View>
	);
}

function PickerSearchBar(props: { onInputRef: (node: InputRef) => void }) {
	return (
		<If when={searchActive()}>
			<SearchBarContent onInputRef={props.onInputRef} />
		</If>
	);
}

function ClipRow(props: { item: ClipItem; index: number }) {
	const isSelected = () => props.index === selectedIndex();
	const meta = () => parseClipMeta(props.item);
	const thumbUrl = () => meta().thumbUrl;
	const badge = () => rowBadgeText(props.item, meta());
	const isImageWithThumb = () =>
		props.item.kind === "image" && thumbUrl() !== null;

	return (
		<View
			accessible
			role="button"
			testID={`clip-row-${props.index}`}
			accessibilityLabel={`${props.index} ${props.item.preview}`}
			accessibilityState={{ selected: isSelected() }}
			onPress={(e) => {
				if (e.clickCount >= 2) {
					void pasteClip(props.item, { plain: false });
				} else {
					selectIndex(props.index);
				}
			}}
			onMouseEnter={() => scheduleHoverPreview(props.index)}
			onMouseLeave={() => cancelHoverPreview()}
			onLayout={(e) =>
				setClipRowBounds(props.index, e.bounds.origin.y, e.bounds.size.height)
			}
			onContextMenu={(e) => {
				selectIndex(props.index);
				void openRowContextMenu(props.item, e.pagePosition);
			}}
			class="flex-row items-center gap-2 rounded-[7px] px-[8px] transition-all duration-100 active:scale-[0.988] motion-reduce:active:scale-100"
			classList={{
				"h-[44px]": isImageWithThumb(),
				"h-[30px]": !isImageWithThumb(),
				"hover:bg-muted/80": !isSelected(),
			}}
			style={easeStyle()}
		>
			<Text
				class="w-[15px] text-center text-[12px] leading-4 font-normal tabular-nums transition-colors duration-100"
				style={{
					transitionTimingFunction: EASE_OUT_CSS,
					color: isSelected()
						? currentPalette().selectedIndex
						: currentPalette().unselectedIndex,
				}}
			>
				{String(props.index)}
			</Text>

			<If when={thumbUrl()}>
				{(src) => (
					<View
						class="h-[32px] w-[32px] shrink-0 items-center justify-center overflow-hidden rounded-[6px] border border-border"
						style={{ backgroundColor: "#ffffff" }}
					>
						<Image
							src={src()}
							style={{
								width: 30,
								height: 30,
								borderRadius: 5,
								objectFit: "cover",
							}}
						/>
					</View>
				)}
			</If>

			<If when={props.item.kind === "files"}>
				<View
					class="h-[20px] w-[20px] shrink-0 items-center justify-center rounded-[5px] transition-colors duration-100"
					style={{
						transitionTimingFunction: EASE_OUT_CSS,
						backgroundColor: isSelected()
							? currentPalette().fileIconSelectedBg
							: currentPalette().fileIconBg,
					}}
				>
					<Reicon
						name="file"
						size={12}
						boxClass="h-[12px] w-[12px]"
						color={isSelected() ? "#ffffff" : currentPalette().fileIconTint}
					/>
				</View>
			</If>

			<If when={!isImageWithThumb()} else={<View class="flex-1" />}>
				<Text
					class="flex-1 text-[13px] leading-[18px] font-normal transition-colors duration-100"
					classList={{
						"text-primary-foreground": isSelected(),
						"text-foreground": !isSelected(),
					}}
					style={{
						transitionTimingFunction: EASE_OUT_CSS,
						numberOfLines: 1,
						textOverflow: "ellipsis",
					}}
				>
					{props.item.preview}
				</Text>
			</If>

			<If when={props.item.pinned}>
				<View
					testID={`clip-pin-${props.index}`}
					class="h-[5px] w-[5px] shrink-0 rounded-full transition-colors duration-100"
					style={{
						transitionTimingFunction: EASE_OUT_CSS,
						backgroundColor: isSelected()
							? currentPalette().selectedIndex
							: currentPalette().pinDot,
					}}
				/>
			</If>

			<If when={badge()}>
				{(label) => (
					<View
						class="h-[18px] shrink-0 items-center justify-center rounded-[5px] px-[7px] transition-colors duration-100"
						style={{
							transitionTimingFunction: EASE_OUT_CSS,
							backgroundColor: isSelected()
								? currentPalette().pillSelectedBg
								: currentPalette().pillBg,
						}}
					>
						<Text
							class="text-[11px] leading-[14px] font-medium tabular-nums transition-colors duration-100"
							style={{
								transitionTimingFunction: EASE_OUT_CSS,
								color: isSelected()
									? currentPalette().pillSelectedText
									: currentPalette().pillText,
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
				暂无记录
			</Text>
		</View>
	);
}

function fallbackRowGeometry(
	items: readonly ClipItem[],
	index: number,
): { y: number; height: number } {
	let y = 0;
	for (let i = 0; i < index && i < items.length; i += 1) {
		const isThumb =
			items[i].kind === "image" && parseClipMeta(items[i]).thumbUrl !== null;
		y += isThumb ? 44 : 30;
	}
	const current = items[index];
	const height =
		current &&
		current.kind === "image" &&
		parseClipMeta(current).thumbUrl !== null
			? 44
			: 30;
	return { y, height };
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
	const highlightHeight = computed(() => highlightTarget()?.height ?? 30);

	const highlightY = createAnimatedValue(0);
	const listMotion = createMotion();

	let hasPositionedHighlight = false;
	let lastHighlightY = 0;
	let lastHighlightH = 30;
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
			highlightY.set(target.y);
		} else if (moved) {
			lastHighlightY = target.y;
			springTo(highlightY, target.y, false);
		}
	});

	// Directional micro-slide on page or category switch.
	effect(() => {
		const transVer = listTransitionVersion();
		if (transVer === lastMotionTransVer) {
			return;
		}
		lastMotionTransVer = transVer;
		const dir = listTransitionDirection();
		if (dir === "none") {
			return;
		}
		const fromX =
			dir === "next" ? 10 : dir === "prev" ? -10 : dir === "cat-right" ? 8 : -8;
		playEnter(listMotion, {
			fromX,
			fromOpacity: 0.5,
			duration: DURATION_MICRO,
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
			class="flex-1 overflow-hidden px-[6px] pb-[4px]"
			classList={{
				"pt-[4px]": searchActive(),
				"pt-[6px]": !searchActive(),
			}}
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
					style={listMotion.style}
				>
					<View
						ref={(node) => {
							highlightRef = node;
						}}
						class="absolute right-0 left-0 rounded-[7px] bg-primary"
						style={{
							pointerEvents: "none",
							top: 0,
							height: highlightHeight(),
							transform: [{ translateY: highlightY }],
						}}
					/>
					<Each of={clipItems()} key={(item) => item.id}>
						{(item, index) => <ClipRow item={item()} index={index()} />}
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
	const indicatorWidth = computed(() => activeTabBounds()?.width ?? 0);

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
			indicatorX.set(measured.x);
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
		<View class="relative h-[28px] shrink-0 flex-row items-center gap-1 px-[8px]">
			<If when={indicatorReady()}>
				<View
					ref={(node) => {
						indicatorRef = node;
					}}
					class="absolute rounded-[5px] bg-muted"
					style={{
						pointerEvents: "none",
						top: 3,
						bottom: 3,
						left: 0,
						width: indicatorWidth(),
						transform: [{ translateX: indicatorX }],
					}}
				/>
			</If>
			<Each of={PICKER_CATEGORIES} key={(category) => category.id}>
				{(category) => {
					const active = () => category().id === activeCategory();
					const swatchColor = () => {
						const swatch = CATEGORY_SWATCH[category().id];
						const dark = isDarkScheme();
						if (active()) {
							return dark ? swatch.activeDark : swatch.activeLight;
						}
						return dark ? swatch.dark : swatch.light;
					};
					return (
						<View
							accessible
							role="tab"
							testID={`category-${category().id}`}
							accessibilityLabel={category().label}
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
							class="flex-row items-center gap-1 rounded-[5px] px-[6px] py-[3px] transition-all duration-100 active:scale-[0.96] motion-reduce:active:scale-100"
							classList={{
								"bg-muted": active() && !indicatorReady(),
								"hover:bg-muted/70": !active(),
							}}
							style={easeStyle()}
						>
							<View
								class="h-[10px] w-[10px] shrink-0 rounded-[3px] transition-all duration-150 motion-reduce:scale-100"
								classList={{
									"scale-110": active(),
									"scale-100": !active(),
								}}
								style={{
									transitionTimingFunction: EASE_OUT_CSS,
									backgroundColor: swatchColor(),
								}}
							/>
							<Text
								class="text-[11px] leading-[15px] transition-colors duration-100"
								classList={{
									"font-medium text-foreground": active(),
									"font-normal text-foreground/80": !active(),
								}}
								style={easeStyle()}
							>
								{category().label}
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
			accessibilityLabel={pasteFallbackNotice() ?? "未授权辅助功能，点击授权"}
			onPress={() => {
				if (platform.os === "macos" && isAccessibilityDenied()) {
					openOnboarding("settings", false);
				} else {
					clearPasteFallbackNotice();
				}
			}}
			class="h-[22px] max-w-[148px] flex-row items-center gap-1.5 rounded-[5px] px-[7px] transition-all duration-100 hover:opacity-90 active:scale-[0.96] motion-reduce:active:scale-100"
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
				{pasteFallbackNotice()
					? platform.os === "macos"
						? "已复制，按 ⌘V"
						: "已复制，按 Ctrl+V"
					: "未授权辅助功能"}
			</Text>
		</View>
	);
}

function PickerFooter() {
	return (
		<View class="h-[32px] shrink-0 flex-row items-center gap-1.5 px-[10px]">
			<If when={totalPages() > 1}>
				<View
					accessible
					role="button"
					accessibilityLabel="下一页"
					onPress={() => nextPage()}
					class="h-[22px] items-center justify-center rounded-[5px] px-[7px] transition-all duration-100 hover:opacity-80 active:scale-[0.95] motion-reduce:active:scale-100"
					style={{
						transitionTimingFunction: EASE_OUT_CSS,
						backgroundColor: currentPalette().footerPillBg,
					}}
				>
					<Text
						testID="picker-page-indicator"
						class="text-[11px] leading-[14px] font-medium tabular-nums"
						style={{ color: currentPalette().footerPillText }}
					>
						{`${pageIndex() + 1} / ${totalPages()}`}
					</Text>
				</View>
			</If>

			<If when={pasteFallbackNotice() !== null || isAccessibilityDenied()}>
				<AccessibilityNoticePill />
			</If>

			<View class="h-full flex-1" desktop={{ windowDrag: true }} />

			<View class="flex-row items-center gap-1">
				<IconButton
					icon="search"
					label="搜索"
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
					label="纯文本粘贴"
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
					label="设置"
					testID="footer-settings"
					onPress={openSettingsWindow}
				/>
			</View>
		</View>
	);
}

export function ClipboardView() {
	let rootRef: ViewRef | undefined;
	let searchInputRef: InputRef | undefined;
	let windowsFocusTimer: ReturnType<typeof setTimeout> | null = null;
	const surfaceMotion = createMotion();
	let prevShowVer = pickerShowVersion();
	let prevSearchActive = searchActive();

	const clearWindowsFocusTimer = () => {
		if (windowsFocusTimer !== null) {
			clearTimeout(windowsFocusTimer);
			windowsFocusTimer = null;
		}
	};

	bindPickerKeymap();

	cleanup(() => {
		clearWindowsFocusTimer();
		surfaceMotion.stop();
	});

	effect(() => {
		const visible = pickerVisible();
		const showVer = pickerShowVersion();
		if (visible && showVer !== prevShowVer) {
			prevShowVer = showVer;
			playEnter(surfaceMotion, {
				fromOpacity: 0,
				fromScale: 0.97,
				fromY: -4,
				duration: 160,
			});
		} else if (!visible) {
			surfaceMotion.stop();
		}
	});

	effect(() => {
		const visible = pickerVisible();
		const searching = searchActive();
		if (visible && searching !== prevSearchActive) {
			animateLayoutEase(rootRef, DURATION_MICRO);
		}
		prevSearchActive = searching;

		clearWindowsFocusTimer();
		if (!visible) {
			return;
		}
		if (searching) {
			searchInputRef?.focus();
			if (platform.os === "windows") {
				windowsFocusTimer = setTimeout(() => {
					windowsFocusTimer = null;
					if (pickerVisible() && searchActive()) {
						if (isAvailable) {
							Window.get("picker")?.focus();
						}
						searchInputRef?.focus();
						flushPendingWindowsSearchKeys();
					}
				}, 20);
			}
		} else {
			rootRef?.focus();
		}
	});

	return (
		<View
			testID="picker-root"
			focusable
			ref={(node) => {
				rootRef = node;
			}}
			onKeyDown={(e) => {
				if (handlePickerKeyDown(e) && searchActive()) {
					searchInputRef?.focus();
				}
			}}
			class="flex-1 overflow-hidden rounded-[10px] border border-border bg-background"
			style={surfaceMotion.style}
		>
			<PickerSearchBar
				onInputRef={(node) => {
					searchInputRef = node;
				}}
			/>

			<ClipList />

			<CategoryTabs />

			<View class="h-[1px] bg-border" />

			<PickerFooter />
		</View>
	);
}
