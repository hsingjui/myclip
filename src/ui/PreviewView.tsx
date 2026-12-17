import process from "process";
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
import {
	pasteClip,
	previewDetail,
	previewItem,
	previewLayout,
	selectedIndex,
	targetAppName,
} from "../core/clipboard";
import { PREVIEW_ARROW_WIDTH, type PreviewLayout } from "../core/positioning";
import type { ClipItem, ClipPreview, PreviewFileEntry } from "../types";
import { resolveThumbnailUrl } from "./ClipboardView";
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
		urlText: "#6b4c9a",
		keycapBg: "#eef0fa",
		keycapText: "#4b5166",
		metaText: "#4a4d57",
		pasteText: "#6a6d78",
		fileIconBg: "#f2f3f8",
		fileIconTint: "#4a4f5e",
		missingBg: "#fee2e2",
		missingText: "#b91c1c",
		glassBorder: "rgba(0, 0, 0, 0.08)",
		fallbackGlassBg: "rgba(255, 255, 255, 0.72)",
	},
	dark: {
		urlText: "#b794f4",
		keycapBg: "#2c2d36",
		keycapText: "#c8cbe0",
		metaText: "#b4b7c4",
		pasteText: "#9a9aa4",
		fileIconBg: "#2c2d34",
		fileIconTint: "#c7cad4",
		missingBg: "#451a1a",
		missingText: "#fca5a5",
		glassBorder: "rgba(255, 255, 255, 0.14)",
		fallbackGlassBg: "rgba(28, 28, 32, 0.76)",
	},
} as const;

function palette() {
	return PREVIEW_PALETTE[colorScheme()];
}

function resolveDataFileUrl(
	raw: string | null | undefined,
	dataDir: string | null = process.dataDir,
): string | null {
	if (!raw || raw.length === 0) {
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

function isSingleLineUrl(text: string): boolean {
	const trimmed = text.trim();
	return (
		!trimmed.includes("\n") &&
		!trimmed.includes("\r") &&
		/^https?:\/\/\S+$/i.test(trimmed)
	);
}

function TextPreviewBody(props: { detail: ClipPreview }) {
	const text = () => props.detail.text ?? "";
	const isUrl = () => isSingleLineUrl(text());

	return (
		<Scroll class="flex-1" scrollbar>
			<View class="px-[18px] pt-[16px] pb-[10px]">
				<Text
					testID="preview-text-content"
					class="text-[14px] leading-[21px] font-normal"
					style={{
						color: isUrl() ? palette().urlText : token("popover-foreground"),
					}}
				>
					{text()}
				</Text>
				<If when={props.detail.textTruncated}>
					<Text class="mt-2 text-[11px] leading-4 text-muted-foreground">
						内容过长，仅预览前 20,000 字符
					</Text>
				</If>
			</View>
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
			class="flex-row items-center gap-2.5 rounded-[7px] px-2 py-1.5 transition-colors duration-100 hover:bg-muted/50"
			style={easeStyle()}
		>
			<View
				class="h-[24px] w-[24px] shrink-0 items-center justify-center rounded-[6px]"
				style={{ backgroundColor: palette().fileIconBg }}
			>
				<Reicon
					name="file"
					size={13}
					boxClass="h-[13px] w-[13px]"
					color={palette().fileIconTint}
				/>
			</View>
			<View class="min-w-0 flex-1">
				<Text
					class="text-[13px] leading-[17px] font-medium text-popover-foreground"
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
					class="shrink-0 rounded-[4px] px-1.5 py-0.5"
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
				<Text class="shrink-0 text-[11px] leading-[14px] text-muted-foreground tabular-nums">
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
		<Scroll class="flex-1" scrollbar>
			<View
				testID="preview-files-content"
				class="gap-1 px-[10px] pt-[10px] pb-[6px]"
			>
				<If
					when={props.detail.files.length > 0}
					else={
						<Text class="px-2 py-2 text-[13px] text-popover-foreground">
							{props.fallbackText}
						</Text>
					}
				>
					<Each of={props.detail.files} key={(entry) => entry.path}>
						{(entry) => <FileEntryRow entry={entry()} />}
					</Each>
				</If>
			</View>
		</Scroll>
	);
}

function pasteLabel(): string {
	const target = targetAppName();
	return target ? `粘贴到 ${target}` : "粘贴";
}

function PreviewFooter(props: { detail: ClipPreview }) {
	const iconUrl = () => resolveDataFileUrl(props.detail.sourceAppIconPath);
	const sourceLabel = () => props.detail.sourceAppName ?? null;

	const statsLabel = () => {
		const d = props.detail;
		if (d.kind === "image") {
			const size = formatByteSize(d.byteSize);
			const dims =
				d.imageWidth && d.imageHeight
					? `(${d.imageWidth}×${d.imageHeight})`
					: null;
			return dims ? `${size}  ${dims}` : size;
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
		return parts.join("  ");
	};

	return (
		<View class="h-[42px] shrink-0 flex-row items-center justify-between gap-2 px-[14px]">
			<View class="min-w-0 flex-1 flex-row items-center gap-2">
				<If when={iconUrl()}>
					{(src) => (
						<Image
							testID="preview-source-icon"
							src={src()}
							style={{
								width: 18,
								height: 18,
								borderRadius: 4,
								objectFit: "contain",
							}}
						/>
					)}
				</If>
				<If when={sourceLabel()}>
					{(name) => (
						<Text
							testID="preview-source-app"
							class="max-w-[104px] text-[12.5px] leading-[16px] font-medium"
							style={{
								color: palette().metaText,
								numberOfLines: 1,
								textOverflow: "ellipsis",
							}}
						>
							{name()}
						</Text>
					)}
				</If>
				<If when={statsLabel().length > 0}>
					<Text
						testID="preview-stats"
						class="shrink-0 text-[12px] leading-[16px] font-medium tabular-nums"
						style={{ color: palette().metaText }}
					>
						{statsLabel()}
					</Text>
				</If>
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
				class="shrink-0 flex-row items-center gap-1.5 rounded-[6px] py-[3px] pr-[3px] pl-[6px] transition-all duration-100 hover:bg-muted active:scale-[0.97] motion-reduce:active:scale-100"
				style={easeStyle()}
			>
				<Text
					testID="preview-target-app"
					class="max-w-[116px] text-[12px] leading-[16px] font-normal"
					style={{
						color: palette().pasteText,
						numberOfLines: 1,
						textOverflow: "ellipsis",
					}}
				>
					{pasteLabel()}
				</Text>
				<View
					class="h-[22px] w-[24px] items-center justify-center rounded-[5px]"
					style={{ backgroundColor: palette().keycapBg }}
				>
					<Text
						class="text-[12px] leading-[14px] font-medium"
						style={{ color: palette().keycapText }}
					>
						↵
					</Text>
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
	return Number.isFinite(arrowCenterY) ? arrowCenterY - 9 : 16;
}

function PreviewCard(props: { state: () => ActivePreviewState }) {
	const isMac = platform.os === "macos";
	const initialLayout = props.state().layout;
	const initialArrowTop = safeArrowTop(initialLayout.arrowCenterY);
	const cardMotion = createMotion({
		initial: {
			opacity: 0,
			scale: 0.96,
			translateX: initialLayout.side === "right" ? -8 : 8,
		},
	});
	const bodyMotion = createMotion();
	const arrowTop = createAnimatedValue(initialArrowTop);

	playEnter(cardMotion, {
		fromOpacity: 0,
		fromScale: 0.96,
		fromX: initialLayout.side === "right" ? -8 : 8,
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
			const fromY = delta > 0 ? 5 : delta < 0 ? -5 : 0;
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
			class="relative flex-1"
			style={{
				...cardMotion.style,
				paddingLeft: isRightSide() ? PREVIEW_ARROW_WIDTH : 0,
				paddingRight: isRightSide() ? 0 : PREVIEW_ARROW_WIDTH,
			}}
		>
			<View
				testID="picker-preview"
				windows={{ backdrop: { material: "blur" } }}
				class="flex-1 overflow-hidden"
				style={{
					borderRadius: 16,
					borderCurve: "continuous",
					borderWidth: isMac ? 0 : 1,
					borderColor: palette().glassBorder,
					backgroundColor: isMac ? "transparent" : palette().fallbackGlassBg,
					glassEffect: "regular",
					backdropFilter: "blur(24px)",
				}}
			>
				<View class="min-h-0 flex-1" style={bodyMotion.style}>
					<If when={props.state().detail.kind === "image"}>
						<ImagePreviewBody
							detail={props.state().detail}
							fallbackThumbUrl={resolveThumbnailUrl(props.state().item.meta)}
							contentWidth={props.state().layout.cardSize.width - 24}
							contentHeight={props.state().layout.cardSize.height - 42 - 18}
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

				<PreviewFooter detail={props.state().detail} />
			</View>

			<View
				class="overflow-hidden"
				style={{
					pointerEvents: "none",
					position: "absolute",
					top: 0,
					left: isRightSide() ? 0 : props.state().layout.cardSize.width,
					width: PREVIEW_ARROW_WIDTH,
					height: 18,
					transform: [{ translateY: arrowTop }],
				}}
			>
				<View
					windows={{ backdrop: { material: "blur" } }}
					style={{
						position: "absolute",
						top: 3.5,
						left: isRightSide() ? 2.5 : -5.5,
						width: 11,
						height: 11,
						rotate: "45deg",
						borderRadius: 2,
						backgroundColor: isMac ? "transparent" : palette().fallbackGlassBg,
						glassEffect: "regular",
						backdropFilter: "blur(24px)",
						...(isMac
							? {}
							: isRightSide()
								? {
										borderLeftWidth: 1,
										borderBottomWidth: 1,
										borderLeftColor: palette().glassBorder,
										borderBottomColor: palette().glassBorder,
									}
								: {
										borderRightWidth: 1,
										borderTopWidth: 1,
										borderRightColor: palette().glassBorder,
										borderTopColor: palette().glassBorder,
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
