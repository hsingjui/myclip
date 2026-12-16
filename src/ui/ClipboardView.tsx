import { Image, Scroll, Text, token, View } from "nsh";
import type { ImageAsset } from "nsh/types";
import { Window } from "nsh/desktop";
import chevronDownIcon from "../../assets/icons/chevron-down.svg";
import cleanIcon from "../../assets/icons/clean.svg";
import filterIcon from "../../assets/icons/filter.svg";
import pasteQueueIcon from "../../assets/icons/paste-queue.svg";
import plainTextIcon from "../../assets/icons/plain-text.svg";
import searchIcon from "../../assets/icons/search.svg";
import settingsIcon from "../../assets/icons/settings.svg";
import { settingsWindowOpen } from "../core/settings";

// shortcut: static preview data until clipboard history and filtering are wired
const PREVIEW_ITEMS = [
	{ key: "1", text: "中文剪贴板示例 10" },
	{ key: "2", text: "中文剪贴板示例 9" },
	{ key: "3", text: "中文剪贴板示例 8" },
	{ key: "4", text: "中文剪贴板示例 7" },
	{ key: "5", text: "中文剪贴板示例 6" },
	{ key: "6", text: "中文剪贴板示例 5" },
	{ key: "7", text: "中文剪贴板示例 4" },
	{ key: "8", text: "中文剪贴板示例 3" },
	{ key: "9", text: "中文剪贴板示例 2" },
	{ key: "0", text: "中文剪贴板示例 1" },
] as const;

const SELECTED_INDEX = 8;

const PREVIEW_CATEGORIES = [
	"全部",
	"收藏",
	"文本",
	"图片",
	"文件",
	"链接",
] as const;

const ACTIVE_CATEGORY = "全部";

const FOOTER_ACTIONS = [
	{ id: "search", label: "搜索", icon: searchIcon },
	{ id: "plain-text", label: "纯文本粘贴", icon: plainTextIcon },
	{ id: "clean", label: "清理历史", icon: cleanIcon },
	{ id: "filter", label: "筛选", icon: filterIcon },
	{ id: "settings", label: "设置", icon: settingsIcon },
] as const;

function IconButton(props: {
	icon: ImageAsset;
	label: string;
	subtleFill?: boolean;
	onPress?: () => void;
}) {
	return (
		<View
			accessible
			role="button"
			accessibilityLabel={props.label}
			onPress={props.onPress}
			class="rounded-[8px] p-1 transition-colors duration-150"
			classList={{
				"bg-muted hover:bg-secondary": Boolean(props.subtleFill),
				"hover:bg-muted": !props.subtleFill,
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
	return (
		<View class="flex-1 gap-4 overflow-hidden rounded-[20px] border border-border bg-background p-4">
			<Scroll class="flex-1" contentClass="gap-1" scrollbar={false}>
				{PREVIEW_ITEMS.map((item, index) => {
					const selected = index === SELECTED_INDEX;
					return (
						<View
							accessible
							role="button"
							accessibilityLabel={`${item.key} ${item.text}`}
							accessibilityState={{ selected }}
							class="flex-row items-center gap-3 rounded-[12px] px-4 py-2 transition-colors duration-150"
							classList={{
								"bg-primary": selected,
								"hover:bg-muted": !selected,
							}}
						>
							<Text
								class="w-4 text-center text-[14px] leading-5 font-normal tabular-nums"
								classList={{
									"text-primary-foreground/80": selected,
									"text-muted-foreground": !selected,
								}}
							>
								{item.key}
							</Text>
							<Text
								class="flex-1 text-[14px] leading-5"
								classList={{
									"font-medium text-primary-foreground": selected,
									"font-normal text-foreground": !selected,
								}}
								style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
							>
								{item.text}
							</Text>
						</View>
					);
				})}
			</Scroll>

			<Scroll
				horizontal
				scrollbar={false}
				class="h-7 shrink-0"
				contentClass="flex-row items-center gap-2"
			>
				{PREVIEW_CATEGORIES.map((category) => {
					const active = category === ACTIVE_CATEGORY;
					return (
						<View
							accessible
							role="tab"
							accessibilityLabel={category}
							accessibilityState={{ selected: active }}
							class="rounded-[8px] px-3 py-1 transition-colors duration-150"
							classList={{
								"bg-muted": active,
								"hover:bg-muted": !active,
							}}
						>
							<Text
								class="text-[14px] leading-5"
								classList={{
									"font-medium text-foreground": active,
									"font-normal text-muted-foreground": !active,
								}}
							>
								{category}
							</Text>
						</View>
					);
				})}
			</Scroll>

			<View class="flex-row items-center gap-2">
				<View class="flex-row items-center gap-1">
					<IconButton icon={pasteQueueIcon} label="粘贴队列" subtleFill />
					<IconButton icon={chevronDownIcon} label="切换模式" />
				</View>

				<View class="h-8 flex-1" desktop={{ windowDrag: true }} />

				<View class="flex-row items-center gap-1">
					{FOOTER_ACTIONS.map((action) => (
						<IconButton
							icon={action.icon}
							label={action.label}
							onPress={
								action.id === "settings"
									? () => {
											settingsWindowOpen.set(true);
											Window.get("settings")?.focus();
										}
									: undefined
							}
						/>
					))}
				</View>
			</View>
		</View>
	);
}
