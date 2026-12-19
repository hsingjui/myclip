import {
	type AnimatedNode,
	type AnimatedValue,
	cleanup,
	computed,
	createAnimatedValue,
	createMotion,
	effect,
	Image,
	signal,
	Text,
	View,
} from "nsh";
import { t } from "nsh/i18n";
import type { MouseEvent, ViewRef } from "nsh/types";
import {
	activateClip,
	CLIP_ROW_HEIGHT,
	cancelHoverPreview,
	clipItems,
	clipListHeight,
	clipListOffsetY,
	clipListPointerScreenY,
	clipRowBoundsVersion,
	clipRowGap,
	clipRowHeight,
	getClipRowBounds,
	hasSearchQuery,
	listMutationVersion,
	listTransitionDirection,
	listTransitionVersion,
	openRowContextMenu,
	pageIndex,
	pickerBounds,
	pickerShowVersion,
	rowIndexToDigit,
	SEARCH_BAR_CLEARANCE,
	scheduleHoverPreview,
	searchActive,
	selectedIndex,
	selectIndex,
	setClipListOffsetY,
	setClipRowBounds,
} from "../../core/clipboard";
import {
	formatClipPreview,
	parseClipMeta,
	rowBadgeText,
} from "../../core/clipMeta";
import { isClipFilesMissing } from "../../core/fileStatus";
import { popupShadowPad } from "../../core/positioning";
import { settingsValues } from "../../core/preferences";
import type { ClipItem } from "../../types";
import { Reicon } from "../Icon";
import {
	animateLayoutEase,
	DURATION_MICRO,
	DURATION_PRESS,
	jump,
	playEnter,
	springTo,
} from "../motion";
import { currentPalette, isMacUi } from "./surface";

function fallbackRowGeometry(
	items: readonly ClipItem[],
	index: number,
): { y: number; height: number } {
	const gap = clipRowGap();
	let y = 0;
	for (let i = 0; i < index && i < items.length; i += 1) {
		y += clipRowHeight(items[i]) + gap;
	}
	const current = items[index];
	return { y, height: current ? clipRowHeight(current) : CLIP_ROW_HEIGHT };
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
				height: clipRowHeight(props.item),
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
		<View
			class="flex-1 items-center justify-center"
			style={{
				...motion.style,
				paddingBottom: searchActive() ? SEARCH_BAR_CLEARANCE : 0,
			}}
		>
			<Text
				testID="picker-empty"
				class="text-[13px] leading-[18px] text-muted-foreground"
			>
				{hasSearchQuery() ? t("clipboard.searchEmpty") : t("clipboard.empty")}
			</Text>
		</View>
	);
}

function trackPointer(event: MouseEvent) {
	clipListPointerScreenY.set(
		pickerBounds().origin.y + clipListOffsetY() + event.position.y,
	);
}

export function ClipList() {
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
					onMouseEnter={trackPointer}
					onMouseMove={trackPointer}
					onMouseLeave={() => clipListPointerScreenY.set(null)}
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
