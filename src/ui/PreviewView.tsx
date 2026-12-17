import {
	cleanup,
	colorScheme,
	createAnimatedValue,
	createMotion,
	effect,
	Image,
	platform,
	Scroll,
	signal,
	Text,
	token,
	View,
} from "nsh";
import type { ScrollRef } from "nsh/types";
import {
	PREVIEW_FOOTER_HEIGHT,
	pasteClip,
	previewDetail,
	previewItem,
	previewLayout,
	selectedIndex,
	targetAppName,
} from "../core/clipboard";
import { PREVIEW_ARROW_WIDTH, type PreviewLayout } from "../core/positioning";
import type { ClipItem, ClipPreview, PreviewFileEntry } from "../types";
import { resolveDataFileUrl, resolveThumbnailUrl } from "./ClipboardView";
import { Reicon } from "./Icon";
import {
	DURATION_MICRO,
	DURATION_PANEL,
	easeStyle,
	playEnter,
	springTo,
} from "./motion";

const PREVIEW_PALETTE = {
	light: {
		surfaceBg: "rgba(255, 255, 255, 0.68)",
		surfaceBorder: "rgba(0, 0, 0, 0.1)",
		sourceText: "#3a3d45",
		pasteText: "#3a3d45",
		fileIconTint: "#5a5f6d",
		missingBg: "#fee2e2",
		missingText: "#b91c1c",
	},
	dark: {
		surfaceBg: "rgba(24, 24, 28, 0.68)",
		surfaceBorder: "rgba(255, 255, 255, 0.14)",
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

function surfaceBg(): string {
	// macOS NSVisualEffectView already tints the popover; Windows blur needs a translucent fill.
	return platform.os === "macos" ? "transparent" : palette().surfaceBg;
}

function formatByteSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) {
		return "0 B";
	}
	if (bytes < 1024) {
		return `${Math.round(bytes)} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${Math.round(bytes / 1024)} KB`;
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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
		return `今天 ${hhmm}`;
	}
	if (timestampMs >= startOfYesterday && timestampMs < startOfToday) {
		return `昨天 ${hhmm}`;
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

function TextPreviewBody(props: { detail: ClipPreview }) {
	let scrollRef: ScrollRef | undefined;
	const text = () => props.detail.text ?? "";
	const isUrl = () => isSingleLineUrl(text());

	effect(() => {
		void props.detail.id;
		scrollRef?.scrollTo({ x: 0, y: 0, animated: false });
	});

	return (
		<Scroll
			ref={(node) => {
				scrollRef = node;
			}}
			class="min-h-0 flex-1"
			contentClass="px-[16px] pt-[14px] pb-[6px]"
			scrollbar
			fadingEdgeLength={{ start: 10, end: 14 }}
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
					内容过长，仅预览前 20,000 字符
				</Text>
			</If>
		</Scroll>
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
					<Text class="text-[13px] text-muted-foreground">无法加载图片</Text>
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
						已失效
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
	let scrollRef: ScrollRef | undefined;

	effect(() => {
		void props.detail.id;
		scrollRef?.scrollTo({ x: 0, y: 0, animated: false });
	});

	return (
		<Scroll
			ref={(node) => {
				scrollRef = node;
			}}
			testID="preview-files-content"
			class="min-h-0 flex-1"
			contentClass="gap-[4px] px-[8px] pt-[8px] pb-[4px]"
			scrollbar
			fadingEdgeLength={{ start: 8, end: 12 }}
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
		</Scroll>
	);
}

function pasteLabel(): string {
	const target = targetAppName();
	return target ? `粘贴到 ${target}` : "粘贴";
}

function PreviewFooter(props: { item: ClipItem; detail: ClipPreview }) {
	const iconUrl = () => resolveDataFileUrl(props.detail.sourceAppIconPath);
	const sourceLabel = () => props.detail.sourceAppName ?? null;
	const copyTimeLabel = () =>
		formatCopyTime(props.item.lastUsedAt || props.item.createdAt);

	const statsLabel = () => {
		const d = props.detail;
		if (d.kind === "image") {
			const size = formatByteSize(d.byteSize);
			const dims =
				d.imageWidth && d.imageHeight
					? `${d.imageWidth}×${d.imageHeight}`
					: null;
			return dims ? `${size} · ${dims}` : size;
		}
		if (d.kind === "files") {
			const count = d.files.length;
			return count > 0 ? `${count} 项` : "文件";
		}
		const parts: string[] = [];
		if (typeof d.lineCount === "number") {
			parts.push(`${d.lineCount} 行`);
		}
		if (typeof d.charCount === "number") {
			parts.push(`${d.charCount} 字符`);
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
						void pasteClip(item, { plain: false });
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

function safeArrowTop(arrowCenterY: number): number {
	return Number.isFinite(arrowCenterY) ? arrowCenterY - 11 : 14;
}

function PreviewCard(props: { state: () => ActivePreviewState }) {
	const initialLayout = props.state().layout;
	const initialArrowTop = safeArrowTop(initialLayout.arrowCenterY);
	const cardMotion = createMotion({
		initial: {
			opacity: 0,
			scale: 0.98,
			translateX: initialLayout.side === "right" ? -5 : 5,
		},
	});
	const bodyMotion = createMotion();
	const arrowTop = createAnimatedValue(initialArrowTop);

	playEnter(cardMotion, {
		fromOpacity: 0,
		fromScale: 0.98,
		fromX: initialLayout.side === "right" ? -5 : 5,
		duration: DURATION_PANEL,
	});

	let lastItemId = props.state().item.id;
	let lastRowIndex = selectedIndex();
	let lastSide = initialLayout.side;
	let lastArrowTop = initialArrowTop;

	effect(() => {
		const { item, layout } = props.state();
		const currentIdx = selectedIndex();

		const nextTop = safeArrowTop(layout.arrowCenterY);
		const sideChanged = layout.side !== lastSide;
		lastSide = layout.side;
		if (sideChanged) {
			lastArrowTop = nextTop;
			arrowTop.set(nextTop);
		} else if (Math.abs(nextTop - lastArrowTop) >= 0.5) {
			lastArrowTop = nextTop;
			springTo(arrowTop, nextTop, false);
		}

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
		void arrowTop.stop();
	});

	const isRightSide = () => props.state().layout.side === "right";

	return (
		<View
			class="relative min-h-0 flex-1"
			style={{
				...cardMotion.style,
				paddingLeft: isRightSide() ? PREVIEW_ARROW_WIDTH : 0,
				paddingRight: isRightSide() ? 0 : PREVIEW_ARROW_WIDTH,
			}}
		>
			<View
				testID="picker-preview"
				macos={{
					backdrop: {
						material: "popover",
						blending: "behindWindow",
						state: "active",
					},
				}}
				windows={{
					backdrop: {
						material: "blur",
					},
				}}
				class="min-h-0 flex-1 overflow-hidden rounded-[12px] border"
				style={{
					backgroundColor: surfaceBg(),
					borderColor: palette().surfaceBorder,
				}}
			>
				<View class="min-h-0 flex-1" style={bodyMotion.style}>
					<If when={props.state().detail.kind === "image"}>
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
					<If when={props.state().detail.kind === "files"}>
						<FilesPreviewBody
							detail={props.state().detail}
							fallbackText={props.state().item.preview}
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

			{/* Overlap the card's 1px vertical border so the arrow opens seamlessly into the card. */}
			<View
				class="overflow-hidden"
				style={{
					pointerEvents: "none",
					position: "absolute",
					top: 0,
					left: isRightSide() ? 0 : props.state().layout.cardSize.width - 1,
					width: PREVIEW_ARROW_WIDTH + 1,
					height: 22,
					transform: [{ translateY: arrowTop }],
				}}
			>
				<View
					style={{
						position: "absolute",
						top: 4,
						left: isRightSide() ? 2.5 : -6.5,
						width: 14,
						height: 14,
						rotate: "45deg",
						borderRadius: 4,
						backgroundColor: palette().surfaceBg,
						...(isRightSide()
							? {
									borderLeftWidth: 1,
									borderBottomWidth: 1,
									borderLeftColor: palette().surfaceBorder,
									borderBottomColor: palette().surfaceBorder,
								}
							: {
									borderTopWidth: 1,
									borderRightWidth: 1,
									borderTopColor: palette().surfaceBorder,
									borderRightColor: palette().surfaceBorder,
								}),
					}}
				/>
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
