import {
	cleanup,
	colorScheme,
	computed,
	createMotion,
	effect,
	Image,
	linkedSignal,
	platform,
	Scroll,
	signal,
	Text,
	token,
	View,
} from "nsh";
import { t } from "nsh/i18n";
import type { JSX, ScrollEvent, ScrollRef } from "nsh/types";
import {
	activateClip,
	isImagePreview,
	PREVIEW_FOOTER_HEIGHT,
	previewDetail,
	previewItem,
	previewLayout,
	selectedIndex,
	targetAppName,
} from "../core/clipboard";
import {
	formatByteSize,
	formatClipPreview,
	resolveDataFileUrl,
	resolveThumbnailUrl,
} from "../core/clipMeta";
import { popupShadowPad, type PreviewLayout } from "../core/positioning";
import { settingsValues } from "../core/preferences";
import type { ClipItem, ClipPreview, PreviewFileEntry } from "../types";
import { quickMenuSurface } from "./clipboard/surface";
import { Reicon } from "./Icon";
import { DURATION_MICRO, DURATION_PANEL, easeStyle, playEnter } from "./motion";

const PREVIEW_PALETTE = {
	light: {
		sourceText: "#3a3d45",
		pasteText: "#3a3d45",
		fileIconTint: "#5a5f6d",
		missingBg: "#fee2e2",
		missingText: "#b91c1c",
	},
	dark: {
		sourceText: "#d1d3dc",
		pasteText: "#d1d3dc",
		fileIconTint: "#c7cad4",
		missingBg: "#451a1a",
		missingText: "#fca5a5",
	},
} as const;

function palette() {
	return PREVIEW_PALETTE[colorScheme()];
}

function pad2(value: number): string {
	return value < 10 ? `0${value}` : `${value}`;
}

export function formatCopyTime(
	timestampMs: number,
	nowMs: number = Date.now(),
): string {
	if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
		return "";
	}
	const date = new Date(timestampMs);
	if (Number.isNaN(date.getTime())) {
		return "";
	}
	const now = new Date(nowMs);
	const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;

	const startOfToday = new Date(
		now.getFullYear(),
		now.getMonth(),
		now.getDate(),
	).getTime();
	const startOfTomorrow = new Date(
		now.getFullYear(),
		now.getMonth(),
		now.getDate() + 1,
	).getTime();
	const startOfYesterday = new Date(
		now.getFullYear(),
		now.getMonth(),
		now.getDate() - 1,
	).getTime();

	if (timestampMs >= startOfToday && timestampMs < startOfTomorrow) {
		return t("preview.todayTime", { time: hhmm });
	}
	if (timestampMs >= startOfYesterday && timestampMs < startOfToday) {
		return t("preview.yesterdayTime", { time: hhmm });
	}
	const mmdd = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
	if (date.getFullYear() === now.getFullYear()) {
		return `${mmdd} ${hhmm}`;
	}
	return `${date.getFullYear()}-${mmdd} ${hhmm}`;
}

function isSingleLineUrl(text: string): boolean {
	const trimmed = text.trim();
	return (
		!trimmed.includes("\n") &&
		!trimmed.includes("\r") &&
		/^https?:\/\/\S+$/i.test(trimmed)
	);
}

const PREVIEW_SCROLL_FADE = 24;

function clamp01(value: number): number {
	return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function buildScrollMaskImage(
	viewportHeight: number,
	contentHeight: number,
	scrollY: number,
): string {
	const maxScroll = contentHeight - viewportHeight;
	if (viewportHeight <= 0 || maxScroll <= 1) {
		return "none";
	}
	const fade = Math.min(PREVIEW_SCROLL_FADE, viewportHeight / 2);
	const topStrength = clamp01(scrollY / fade);
	const bottomStrength = clamp01((maxScroll - scrollY) / fade);
	if (topStrength <= 0.005 && bottomStrength <= 0.005) {
		return "none";
	}
	const edgePct = Math.min(50, (fade / viewportHeight) * 100);
	const topAlpha = (1 - topStrength).toFixed(3);
	const bottomAlpha = (1 - bottomStrength).toFixed(3);
	return `linear-gradient(to bottom, rgba(0, 0, 0, ${topAlpha}) 0%, rgba(0, 0, 0, 1) ${edgePct.toFixed(2)}%, rgba(0, 0, 0, 1) ${(100 - edgePct).toFixed(2)}%, rgba(0, 0, 0, ${bottomAlpha}) 100%)`;
}

// shortcut: wrapper View maskImage works around nsh 0.10.0 Scroll fadingEdgeLength shifting its mask on macOS, switch back to fadingEdgeLength once nsh fixes scroll container mask bounds.
function PreviewScroll(props: {
	resetKey: () => number;
	testID?: string;
	contentClass: string;
	children?: JSX.Element;
}) {
	let scrollRef: ScrollRef | undefined;
	const viewportHeight = signal(0);
	const contentHeight = signal(0);
	const resetKey = computed(() => props.resetKey());
	const scrollY = linkedSignal(() => {
		resetKey();
		return 0;
	});
	const maskImage = computed(() =>
		buildScrollMaskImage(viewportHeight(), contentHeight(), scrollY()),
	);

	effect(() => {
		resetKey();
		scrollRef?.scrollTo({ x: 0, y: 0, animated: false });
	});

	const handleScroll = (e: ScrollEvent) => {
		if (e.size.height !== viewportHeight()) {
			viewportHeight.set(e.size.height);
		}
		if (e.contentSize.height !== contentHeight()) {
			contentHeight.set(e.contentSize.height);
		}
		scrollY.set(e.offset.y);
	};

	return (
		<View class="min-h-0 flex-1" style={{ maskImage: maskImage() }}>
			<Scroll
				ref={(node) => {
					scrollRef = node;
				}}
				testID={props.testID}
				class="min-h-0 flex-1"
				bounces={!isMacUi()}
				scrollEventThrottle={16}
				onLayout={(e) => {
					viewportHeight.set(e.bounds.size.height);
				}}
				onScroll={handleScroll}
				scrollbar
			>
				<View
					class={`w-full ${props.contentClass}`}
					onLayout={(e) => {
						contentHeight.set(e.bounds.size.height);
					}}
				>
					{props.children}
				</View>
			</Scroll>
		</View>
	);
}

function TextPreviewBody(props: { detail: ClipPreview }) {
	const text = () => props.detail.text ?? "";
	const isUrl = () => isSingleLineUrl(text());

	return (
		<PreviewScroll
			resetKey={() => props.detail.id}
			contentClass="px-[16px] pt-[14px] pb-[6px]"
		>
			<Text
				testID="preview-text-content"
				class="text-[14px] leading-[22px] font-medium"
				style={{
					color: isUrl() ? token("primary") : token("foreground"),
				}}
			>
				{text()}
			</Text>
			<If when={props.detail.textTruncated}>
				<Text class="mt-[8px] text-[11.5px] leading-[16px] text-muted-foreground">
					{t("preview.textTruncated")}
				</Text>
			</If>
		</PreviewScroll>
	);
}

function ImagePreviewBody(props: {
	detail: ClipPreview;
	fallbackThumbUrl: string | null;
	contentWidth: number;
	contentHeight: number;
}) {
	const failedClipId = signal<number | null>(null);
	const primaryUrl = () => resolveDataFileUrl(props.detail.imagePath);
	const imageSrc = () => {
		const primary = primaryUrl();
		if (primary && failedClipId() !== props.detail.id) {
			return primary;
		}
		return props.fallbackThumbUrl;
	};

	return (
		<View class="flex-1 items-center justify-center px-[12px] pt-[12px] pb-[6px]">
			<If
				when={imageSrc()}
				else={
					<Text class="text-[13px] text-muted-foreground">
						{t("preview.imageLoadFailed")}
					</Text>
				}
			>
				{(src) => (
					<View
						class="items-center justify-center overflow-hidden rounded-[8px]"
						style={{
							width: Math.max(80, props.contentWidth),
							height: Math.max(80, props.contentHeight),
						}}
					>
						<Image
							testID="preview-image-content"
							src={src()}
							placeholder={props.fallbackThumbUrl ?? undefined}
							onError={() => {
								if (
									props.fallbackThumbUrl &&
									failedClipId() !== props.detail.id
								) {
									failedClipId.set(props.detail.id);
								}
							}}
							style={{
								width: Math.max(80, props.contentWidth),
								height: Math.max(80, props.contentHeight),
								objectFit: "contain",
							}}
						/>
					</View>
				)}
			</If>
		</View>
	);
}

function FileEntryRow(props: { entry: PreviewFileEntry }) {
	return (
		<View
			class="flex-row items-center gap-[10px] rounded-[8px] px-[8px] py-[8px] transition-colors duration-100 hover:bg-muted/60"
			style={easeStyle()}
		>
			<View class="h-[28px] w-[28px] shrink-0 items-center justify-center rounded-[6px] bg-muted">
				<Reicon
					name="file"
					size={14}
					boxClass="h-[14px] w-[14px]"
					color={palette().fileIconTint}
				/>
			</View>
			<View class="min-w-0 flex-1">
				<Text
					class="text-[13px] leading-[18px] font-medium text-foreground"
					style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
				>
					{props.entry.name}
				</Text>
				<Text
					class="text-[11px] leading-[14px] text-muted-foreground"
					style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
				>
					{props.entry.path}
				</Text>
			</View>
			<If when={!props.entry.exists}>
				<View
					class="shrink-0 rounded-[4px] px-[6px] py-[2px]"
					style={{ backgroundColor: palette().missingBg }}
				>
					<Text
						class="text-[10px] leading-[13px] font-medium"
						style={{ color: palette().missingText }}
					>
						{t("clipboard.filesMissing")}
					</Text>
				</View>
			</If>
			<If
				when={
					props.entry.exists &&
					!props.entry.isDir &&
					typeof props.entry.size === "number"
				}
			>
				<Text class="shrink-0 text-[11.5px] leading-[16px] text-muted-foreground tabular-nums">
					{formatByteSize(props.entry.size ?? 0)}
				</Text>
			</If>
		</View>
	);
}

function FilesPreviewBody(props: {
	detail: ClipPreview;
	fallbackText: string;
}) {
	return (
		<PreviewScroll
			resetKey={() => props.detail.id}
			testID="preview-files-content"
			contentClass="gap-[4px] px-[8px] pt-[8px] pb-[4px]"
		>
			<If
				when={props.detail.files.length > 0}
				else={
					<Text class="px-[8px] py-[8px] text-[13px] text-foreground">
						{props.fallbackText}
					</Text>
				}
			>
				<Each of={props.detail.files} key={(entry) => entry.path}>
					{(entry) => <FileEntryRow entry={entry()} />}
				</Each>
			</If>
		</PreviewScroll>
	);
}

function pasteLabel(): string {
	if (settingsValues().quickMenuDefaultAction === "copy-only") {
		return t("preview.copy");
	}
	const target = targetAppName();
	return target ? t("preview.pasteTo", { target }) : t("preview.paste");
}

function PreviewFooter(props: { item: ClipItem; detail: ClipPreview }) {
	const iconUrl = () => resolveDataFileUrl(props.detail.sourceAppIconPath);
	const sourceLabel = () => props.detail.sourceAppName ?? null;
	const copyTimeLabel = () =>
		formatCopyTime(props.item.lastUsedAt || props.item.createdAt);

	const statsLabel = () => {
		const d = props.detail;
		if (isImagePreview(d)) {
			const bytes = d.kind === "files" ? d.files[0]?.size : d.byteSize;
			const dims =
				d.imageWidth && d.imageHeight
					? `${d.imageWidth}×${d.imageHeight}`
					: null;
			return [typeof bytes === "number" ? formatByteSize(bytes) : null, dims]
				.filter(Boolean)
				.join(" · ");
		}
		if (d.kind === "files") {
			const count = d.files.length;
			if (count === 1) {
				return t("clipboard.fileCountOne");
			}
			return count > 0
				? t("clipboard.fileCount", { count })
				: t("preview.filesFallback");
		}
		const parts: string[] = [];
		if (typeof d.lineCount === "number") {
			parts.push(
				d.lineCount === 1
					? t("preview.lineCountOne")
					: t("preview.lineCount", { count: d.lineCount }),
			);
		}
		if (typeof d.charCount === "number") {
			parts.push(
				d.charCount === 1
					? t("preview.charCountOne")
					: t("preview.charCount", { count: d.charCount }),
			);
		}
		return parts.join(" · ");
	};

	const hasSecondaryMeta = () =>
		copyTimeLabel().length > 0 || statsLabel().length > 0;

	return (
		<View
			class="shrink-0 flex-row items-center justify-between gap-[12px] pt-[6px] pr-[12px] pb-[14px] pl-[16px]"
			style={{ height: PREVIEW_FOOTER_HEIGHT }}
		>
			<View class="min-w-0 flex-1 flex-row items-center gap-[10px]">
				<If when={iconUrl()}>
					{(src) => (
						<Image
							testID="preview-source-icon"
							src={src()}
							style={{
								width: 28,
								height: 28,
								borderRadius: 6,
								objectFit: "contain",
							}}
						/>
					)}
				</If>

				<View class="min-w-0 flex-1 justify-center gap-[1px]">
					<If when={sourceLabel()}>
						{(name) => (
							<Text
								testID="preview-source-app"
								class="min-w-0 text-[13px] leading-[18px] font-medium"
								style={{
									color: palette().sourceText,
									numberOfLines: 1,
									textOverflow: "ellipsis",
								}}
							>
								{name()}
							</Text>
						)}
					</If>

					<If when={hasSecondaryMeta()}>
						<View class="min-w-0 flex-row items-center">
							<If when={copyTimeLabel().length > 0}>
								<Text
									testID="preview-copy-time"
									class="shrink-0 text-[11.5px] leading-[16px] font-normal text-muted-foreground tabular-nums"
								>
									{copyTimeLabel()}
								</Text>
							</If>
							<If when={copyTimeLabel().length > 0 && statsLabel().length > 0}>
								<Text class="shrink-0 text-[11.5px] leading-[16px] font-normal text-muted-foreground">
									{" · "}
								</Text>
							</If>
							<If when={statsLabel().length > 0}>
								<Text
									testID="preview-stats"
									class="min-w-0 shrink text-[11.5px] leading-[16px] font-normal text-muted-foreground tabular-nums"
									style={{
										numberOfLines: 1,
										textOverflow: "ellipsis",
									}}
								>
									{statsLabel()}
								</Text>
							</If>
						</View>
					</If>
				</View>
			</View>

			<View
				accessible
				role="button"
				testID="preview-paste-action"
				accessibilityLabel={pasteLabel()}
				onPress={() => {
					const item = previewItem();
					if (item) {
						void activateClip(item);
					}
				}}
				class="h-[32px] shrink-0 flex-row items-center gap-[8px] rounded-[8px] pl-[8px] pr-[4px] transition-all duration-100 hover:bg-muted active:scale-[0.97] motion-reduce:active:scale-100"
				style={easeStyle()}
			>
				<Text
					testID="preview-target-app"
					class="max-w-[116px] text-[12px] leading-[16px] font-medium"
					style={{
						color: palette().pasteText,
						numberOfLines: 1,
						textOverflow: "ellipsis",
					}}
				>
					{pasteLabel()}
				</Text>
				<View class="h-[22px] w-[24px] items-center justify-center rounded-[6px] border border-border bg-muted">
					<Reicon
						name="key-enter"
						size={13}
						boxClass="h-[13px] w-[13px]"
						color={token("muted-foreground")}
					/>
				</View>
			</View>
		</View>
	);
}

interface ActivePreviewState {
	item: ClipItem;
	detail: ClipPreview;
	layout: PreviewLayout;
}

function isMacUi(): boolean {
	return platform.os === "macos";
}

function PreviewCard(props: { state: () => ActivePreviewState }) {
	const initialLayout = props.state().layout;
	const cardMotion = createMotion({
		initial: {
			opacity: 0,
			scale: 0.98,
			translateX: initialLayout.side === "right" ? -5 : 5,
		},
	});
	const bodyMotion = createMotion();

	playEnter(cardMotion, {
		fromOpacity: 0,
		fromScale: 0.98,
		fromX: initialLayout.side === "right" ? -5 : 5,
		duration: DURATION_PANEL,
	});

	let lastItemId = props.state().item.id;
	let lastRowIndex = selectedIndex();

	effect(() => {
		const { item } = props.state();
		const currentIdx = selectedIndex();

		if (item.id !== lastItemId) {
			const delta = currentIdx - lastRowIndex;
			const fromY = delta > 0 ? 4 : delta < 0 ? -4 : 0;
			lastItemId = item.id;
			lastRowIndex = currentIdx;
			playEnter(bodyMotion, {
				fromOpacity: 0.4,
				fromY,
				duration: DURATION_MICRO,
			});
		}
	});

	cleanup(() => {
		cardMotion.stop();
		bodyMotion.stop();
	});

	const surface = computed(() => quickMenuSurface());

	return (
		<View
			class="min-h-0 flex-1"
			style={{
				paddingTop: popupShadowPad().top,
				paddingRight: popupShadowPad().right,
				paddingBottom: popupShadowPad().bottom,
				paddingLeft: popupShadowPad().left,
			}}
		>
			<View
				class="relative min-h-0 flex-1"
				classList={{
					"rounded-[10px]": isMacUi(),
					"rounded-[12px]": !isMacUi(),
				}}
				style={{
					...cardMotion.style,
					boxShadow: surface().boxShadow,
				}}
			>
				<View
					testID="picker-preview"
					macos={{ backdrop: surface().macosBackdrop }}
					windows={{ backdrop: surface().windowsBackdrop }}
					class="min-h-0 flex-1 overflow-hidden border"
					classList={{
						"rounded-[10px]": isMacUi(),
						"rounded-[12px]": !isMacUi(),
					}}
					style={{
						glassEffect: surface().glassEffect,
						glassTintColor: surface().glassTintColor,
						backdropFilter: surface().backdropFilter,
						backgroundColor: surface().backgroundColor,
						borderColor: surface().borderColor,
					}}
				>
					<View class="min-h-0 flex-1" style={bodyMotion.style}>
						<If when={isImagePreview(props.state().detail)}>
							<ImagePreviewBody
								detail={props.state().detail}
								fallbackThumbUrl={resolveThumbnailUrl(props.state().item.meta)}
								contentWidth={props.state().layout.cardSize.width - 24}
								contentHeight={
									props.state().layout.cardSize.height -
									PREVIEW_FOOTER_HEIGHT -
									18
								}
							/>
						</If>
						<If
							when={
								props.state().detail.kind === "files" &&
								!isImagePreview(props.state().detail)
							}
						>
							<FilesPreviewBody
								detail={props.state().detail}
								fallbackText={formatClipPreview(props.state().item)}
							/>
						</If>
						<If
							when={
								props.state().detail.kind === "text" ||
								props.state().detail.kind === "rich"
							}
						>
							<TextPreviewBody detail={props.state().detail} />
						</If>
					</View>

					<PreviewFooter
						item={props.state().item}
						detail={props.state().detail}
					/>
				</View>
			</View>
		</View>
	);
}

function getActivePreviewState(): ActivePreviewState | null {
	const item = previewItem();
	const detail = previewDetail();
	const layout = previewLayout();
	return item && detail && layout ? { item, detail, layout } : null;
}

export function PreviewView() {
	return (
		<If when={getActivePreviewState()}>
			{(state) => <PreviewCard state={state} />}
		</If>
	);
}
