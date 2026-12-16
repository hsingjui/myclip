import process from "process";
import { cleanup, effect, Image, platform, Text, token, View } from "nsh";
import { Input } from "nsh/base";
import { isAvailable, Menu, Window } from "nsh/desktop";
import type { ImageAsset, InputRef, Point, ViewRef } from "nsh/types";
import plainTextIcon from "../../assets/icons/plain-text.svg";
import searchIcon from "../../assets/icons/search.svg";
import settingsIcon from "../../assets/icons/settings.svg";
import {
	activeCategory,
	bindPickerKeymap,
	clipItems,
	contextMenuOpen,
	copyClip,
	deleteClip,
	flushPendingWindowsSearchKeys,
	handlePickerKeyDown,
	openSearch,
	PICKER_CATEGORIES,
	pageIndex,
	pasteClip,
	pickerVisible,
	previewItem,
	searchActive,
	searchQuery,
	selectCategory,
	selectedClip,
	selectedIndex,
	selectIndex,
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
			const raw = record.thumbPath ?? record.thumb_path ?? record.thumbUrl;
			if (typeof raw === "string" && raw.length > 0) {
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
		}
	} catch {
		return null;
	}
	return null;
}

function parseThumbnailUrl(item: ClipItem): string | null {
	if (item.kind !== "image") {
		return null;
	}
	return resolveThumbnailUrl(item.meta);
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
	icon: ImageAsset;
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
			class="rounded-[8px] p-1 transition-colors duration-150"
			classList={{
				"bg-muted hover:bg-secondary": Boolean(props.active),
				"hover:bg-muted": !props.active,
			}}
		>
			<View class="h-6 w-6 items-center justify-center">
				<Image
					src={props.icon}
					style={{
						width: 18,
						height: 18,
						tintColor: token("muted-foreground"),
					}}
				/>
			</View>
		</View>
	);
}

export function ClipboardView() {
	let rootRef: ViewRef | undefined;
	let searchInputRef: InputRef | undefined;
	let windowsFocusTimer: ReturnType<typeof setTimeout> | null = null;

	const clearWindowsFocusTimer = () => {
		if (windowsFocusTimer !== null) {
			clearTimeout(windowsFocusTimer);
			windowsFocusTimer = null;
		}
	};

	bindPickerKeymap();

	cleanup(() => {
		clearWindowsFocusTimer();
	});

	effect(() => {
		const visible = pickerVisible();
		const searching = searchActive();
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
			class="flex-1 gap-3 overflow-hidden rounded-[20px] border border-border bg-background p-4"
		>
			<If when={searchActive()}>
				<View class="flex-row items-center gap-2 rounded-[10px] bg-muted px-3 py-2">
					<Image
						src={searchIcon}
						style={{
							width: 16,
							height: 16,
							tintColor: token("muted-foreground"),
						}}
					/>
					<Input
						testID="picker-search-input"
						ref={(node) => {
							searchInputRef = node;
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
								searchInputRef?.setSelection(len);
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
						class="flex-1 bg-transparent text-[14px] leading-5 text-foreground"
					/>
				</View>
			</If>

			<View class="flex-1 gap-1 overflow-hidden">
				<If
					when={clipItems().length > 0}
					else={
						<View class="flex-1 items-center justify-center">
							<Text
								testID="picker-empty"
								class="text-[14px] leading-5 text-muted-foreground"
							>
								暂无记录
							</Text>
						</View>
					}
				>
					<Each of={clipItems()} key={(item) => item.id}>
						{(item, index) => {
							const isSelected = () => index() === selectedIndex();
							const thumbUrl = () => parseThumbnailUrl(item());
							return (
								<View
									accessible
									role="button"
									testID={`clip-row-${index()}`}
									accessibilityLabel={`${index()} ${item().preview}`}
									accessibilityState={{ selected: isSelected() }}
									onPress={(e) => {
										if (e.clickCount >= 2) {
											void pasteClip(item(), { plain: false });
										} else {
											selectIndex(index());
										}
									}}
									onContextMenu={(e) => {
										selectIndex(index());
										void openRowContextMenu(item(), e.pagePosition);
									}}
									class="flex-row items-center gap-3 rounded-[12px] px-4 py-1.5 transition-colors duration-150"
									classList={{
										"bg-primary": isSelected(),
										"hover:bg-muted": !isSelected(),
									}}
								>
									<Text
										class="w-4 text-center text-[14px] leading-5 font-normal tabular-nums"
										classList={{
											"text-primary-foreground/80": isSelected(),
											"text-muted-foreground": !isSelected(),
										}}
									>
										{String(index())}
									</Text>
									<If when={thumbUrl()}>
										{(src) => (
											<Image
												src={src()}
												style={{ width: 20, height: 20, borderRadius: 4 }}
											/>
										)}
									</If>
									<Text
										class="flex-1 text-[14px] leading-5"
										classList={{
											"font-medium text-primary-foreground": isSelected(),
											"font-normal text-foreground": !isSelected(),
										}}
										style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
									>
										{item().preview}
									</Text>
									<If when={item().pinned}>
										<View
											testID={`clip-pin-${index()}`}
											class="h-1.5 w-1.5 rounded-full"
											classList={{
												"bg-primary-foreground": isSelected(),
												"bg-primary": !isSelected(),
											}}
										/>
									</If>
								</View>
							);
						}}
					</Each>
				</If>
			</View>

			<If when={previewItem()}>
				{(item) => (
					<View
						testID="picker-preview"
						class="max-h-28 rounded-[12px] bg-muted px-4 py-3"
					>
						<Text
							class="text-[14px] leading-5 text-foreground"
							style={{ numberOfLines: 4, textOverflow: "ellipsis" }}
						>
							{item().preview}
						</Text>
					</View>
				)}
			</If>

			<View class="h-7 shrink-0 flex-row items-center gap-2">
				<Each of={PICKER_CATEGORIES} key={(category) => category.id}>
					{(category) => {
						const active = () => category().id === activeCategory();
						return (
							<View
								accessible
								role="tab"
								testID={`category-${category().id}`}
								accessibilityLabel={category().label}
								accessibilityState={{ selected: active() }}
								onPress={() => selectCategory(category().id)}
								class="rounded-[8px] px-3 py-1 transition-colors duration-150"
								classList={{
									"bg-muted": active(),
									"hover:bg-muted": !active(),
								}}
							>
								<Text
									class="text-[14px] leading-5"
									classList={{
										"font-medium text-foreground": active(),
										"font-normal text-muted-foreground": !active(),
									}}
								>
									{category().label}
								</Text>
							</View>
						);
					}}
				</Each>
			</View>

			<View class="flex-row items-center gap-2">
				<If when={totalPages() > 1}>
					<Text
						testID="picker-page-indicator"
						class="px-1 text-[14px] leading-5 text-muted-foreground tabular-nums"
					>
						{`${pageIndex() + 1} / ${totalPages()}`}
					</Text>
				</If>

				<If when={pasteFallbackNotice() !== null || isAccessibilityDenied()}>
					<View
						accessible
						role="button"
						testID="picker-accessibility-notice"
						accessibilityLabel={
							pasteFallbackNotice() ?? "未授权辅助功能，点击授权"
						}
						onPress={() => {
							if (platform.os === "macos" && isAccessibilityDenied()) {
								openOnboarding("settings", false);
							} else {
								clearPasteFallbackNotice();
							}
						}}
						class="max-w-[180px] flex-row items-center gap-2 rounded-[8px] bg-muted px-2 py-1 transition-colors duration-150 hover:bg-secondary"
					>
						<View class="h-2 w-2 shrink-0 rounded-full bg-primary" />
						<Text
							class="text-[12px] leading-4 font-medium text-foreground"
							style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
						>
							{pasteFallbackNotice()
								? platform.os === "macos"
									? "已复制，按 ⌘V"
									: "已复制，按 Ctrl+V"
								: "未授权辅助功能"}
						</Text>
					</View>
				</If>

				<View class="h-8 flex-1" desktop={{ windowDrag: true }} />

				<View class="flex-row items-center gap-1">
					<IconButton
						icon={searchIcon}
						label="搜索"
						testID="footer-search"
						active={searchActive()}
						onPress={() => openSearch()}
					/>
					<IconButton
						icon={plainTextIcon}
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
						icon={settingsIcon}
						label="设置"
						testID="footer-settings"
						onPress={openSettingsWindow}
					/>
				</View>
			</View>
		</View>
	);
}
