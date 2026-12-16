import { Image, Text, token, View } from "nsh";
import type { KeyEvent } from "nsh";
import { Button } from "nsh/base";
import appIcon from "../../assets/icon.svg";
import {
	accessibilityStatus,
	accessibilityStatusLabel,
	completeOnboarding,
	copyTccResetCommand,
	expandOnboarding,
	onboardingCompact,
	onboardingStep,
	openSystemAccessibilityAndCompact,
	skipOnboarding,
	stalePermissionHintVisible,
	TCC_RESET_COMMAND,
	tccCommandCopied,
	triggerAppIconDrag,
} from "../core/permissions";
import {
	cancelShortcutRecording,
	commitRecordedShortcut,
	displayShortcut,
	isMacOS,
	recordingShortcutKey,
	settingsValues,
	shortcutConflict,
	startShortcutRecording,
} from "../core/settings";
import { keyEventToShortcut } from "../core/settingsStorage";
import { Reicon } from "./Icon";

function handleOnboardingKeyDown(event: KeyEvent) {
	const key = recordingShortcutKey();
	if (!key) {
		return;
	}
	if (event.key === "Escape") {
		cancelShortcutRecording();
		return;
	}
	const shortcut = keyEventToShortcut(event, isMacOS());
	if (shortcut) {
		commitRecordedShortcut(key, shortcut);
	}
}

function DraggableAppIcon(props: { size: number; label: string }) {
	return (
		<Button
			testID="onboarding-drag-icon"
			accessibilityLabel={props.label}
			onPressDown={() => triggerAppIconDrag()}
			class="items-center justify-center rounded-[20px] bg-muted p-4 transition-colors duration-150 hover:bg-secondary active:opacity-80"
		>
			<Image
				src={appIcon}
				style={{
					width: props.size,
					height: props.size,
					borderRadius: 14,
				}}
			/>
		</Button>
	);
}

function CompactAccessibilityGuide() {
	return (
		<View
			testID="onboarding-compact-view"
			class="flex-1 justify-between bg-background p-4"
		>
			<View
				class="flex-row items-center justify-between gap-2"
				desktop={{ windowDrag: true }}
			>
				<View class="flex-row items-center gap-2">
					<View class="h-2 w-2 rounded-full bg-primary" />
					<Text class="text-[12px] leading-4 font-medium text-muted-foreground">
						等待授权…
					</Text>
				</View>
				<View class="flex-row items-center gap-1">
					<Button
						testID="onboarding-expand"
						accessibilityLabel="展开引导"
						onPress={expandOnboarding}
						class="h-6 items-center justify-center rounded-[8px] px-2 transition-colors duration-150 hover:bg-muted"
					>
						<Text class="text-[12px] leading-4 text-muted-foreground">
							展开
						</Text>
					</Button>
					<Button
						testID="onboarding-compact-skip"
						accessibilityLabel="跳过"
						onPress={skipOnboarding}
						class="h-6 items-center justify-center rounded-[8px] px-2 transition-colors duration-150 hover:bg-muted"
					>
						<Text class="text-[12px] leading-4 text-muted-foreground">
							跳过
						</Text>
					</Button>
				</View>
			</View>

			<View class="items-center gap-3 py-1">
				<View class="flex-row items-center gap-3">
					<Text class="text-[20px] leading-6 font-semibold text-primary">
						←
					</Text>
					<DraggableAppIcon size={64} label="拖动 MyClip 应用图标" />
				</View>
				<Text class="text-[14px] leading-5 font-medium text-foreground">
					拖入辅助功能列表
				</Text>
			</View>

			<Button
				testID="onboarding-reopen-settings"
				accessibilityLabel="打开系统设置"
				onPress={openSystemAccessibilityAndCompact}
				class="h-8 items-center justify-center rounded-[8px] bg-muted px-3 transition-colors duration-150 hover:bg-secondary"
			>
				<Text class="text-[12px] leading-4 font-medium text-foreground">
					打开系统设置
				</Text>
			</Button>
		</View>
	);
}

function isAccessibilityGranted() {
	return accessibilityStatus() === "granted";
}

function isRecordingQuickMenuShortcut() {
	return recordingShortcutKey() === "shortcutQuickMenu";
}

function FullAccessibilityStep() {
	return (
		<View
			testID="onboarding-accessibility-view"
			class="flex-1 justify-between bg-background p-6"
		>
			<View
				class="flex-row items-center justify-between gap-4"
				desktop={{ windowDrag: true }}
			>
				<Text class="text-[18px] leading-6 font-semibold text-foreground">
					授权辅助功能
				</Text>
				<View
					testID="onboarding-status-badge"
					class="flex-row items-center gap-2 rounded-[8px] bg-muted px-3 py-1"
				>
					<View
						class="h-2 w-2 rounded-full"
						classList={{
							"bg-primary": !isAccessibilityGranted(),
							"bg-[#2f8f5b]": isAccessibilityGranted(),
						}}
					/>
					<Text class="text-[12px] leading-4 font-medium text-foreground">
						{accessibilityStatusLabel()}
					</Text>
				</View>
			</View>

			<View class="items-center gap-4 py-2">
				<DraggableAppIcon size={72} label="拖动 MyClip 应用图标到辅助功能" />
				<Text class="text-[14px] leading-5 text-muted-foreground">
					点击打开设置后，将图标拖入辅助功能列表
				</Text>
				<If when={stalePermissionHintVisible()}>
					<View
						testID="onboarding-stale-hint"
						class="w-full flex-row items-center justify-between gap-2 rounded-[10px] bg-muted px-3 py-2"
					>
						<Text
							class="flex-1 text-[12px] leading-4 text-muted-foreground"
							style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
						>
							{`已勾选仍无效：先移除旧项或运行 ${TCC_RESET_COMMAND}`}
						</Text>
						<Button
							testID="onboarding-copy-tcc"
							accessibilityLabel="复制重置命令"
							onPress={() => {
								void copyTccResetCommand();
							}}
							class="h-7 shrink-0 items-center justify-center rounded-[8px] border border-border bg-card px-2 transition-colors duration-150 hover:bg-secondary/60"
						>
							<Text class="text-[12px] leading-4 font-medium text-foreground">
								{tccCommandCopied() ? "已复制" : "复制命令"}
							</Text>
						</Button>
					</View>
				</If>
			</View>

			<View class="flex-row items-center justify-end gap-3">
				<Button
					testID="onboarding-skip"
					accessibilityLabel="稍后设置"
					onPress={skipOnboarding}
					class="h-9 items-center justify-center rounded-[10px] px-4 transition-colors duration-150 hover:bg-muted"
				>
					<Text class="text-[14px] leading-5 font-medium text-muted-foreground">
						稍后设置
					</Text>
				</Button>
				<Button
					testID="onboarding-open-settings"
					accessibilityLabel="打开系统设置"
					onPress={openSystemAccessibilityAndCompact}
					class="h-9 items-center justify-center rounded-[10px] bg-primary px-4 transition-opacity duration-150 hover:opacity-90 active:opacity-80"
				>
					<Text class="text-[14px] leading-5 font-medium text-primary-foreground">
						打开系统设置
					</Text>
				</Button>
			</View>
		</View>
	);
}

function ShortcutStep() {
	const currentLabel = () =>
		isRecordingQuickMenuShortcut()
			? "按下快捷键… (Esc 取消)"
			: displayShortcut(settingsValues().shortcutQuickMenu);

	return (
		<View
			testID="onboarding-shortcut-view"
			class="flex-1 justify-between bg-background p-6"
			onKeyDown={handleOnboardingKeyDown}
		>
			<View
				class="flex-row items-center justify-between gap-4"
				desktop={{ windowDrag: true }}
			>
				<Text class="text-[18px] leading-6 font-semibold text-foreground">
					设置唤起快捷键
				</Text>
				<View class="flex-row items-center gap-1 rounded-[8px] bg-muted px-3 py-1">
					<Reicon name="check" color={token("primary")} size={14} />
					<Text class="text-[12px] leading-4 font-medium text-foreground">
						已授权
					</Text>
				</View>
			</View>

			<View class="items-center gap-4 py-4">
				<Button
					testID="onboarding-shortcut-button"
					accessibilityLabel="录制唤起快捷键"
					onPress={() => {
						if (isRecordingQuickMenuShortcut()) {
							cancelShortcutRecording();
						} else {
							startShortcutRecording("shortcutQuickMenu");
						}
					}}
					class="h-11 min-w-[160px] items-center justify-center rounded-[12px] border bg-card px-5 transition-colors duration-150 hover:bg-secondary/60"
					classList={{
						"border-primary": isRecordingQuickMenuShortcut(),
						"border-border": !isRecordingQuickMenuShortcut(),
					}}
				>
					<Text
						class="text-[16px] leading-6 font-medium"
						classList={{
							"text-primary": isRecordingQuickMenuShortcut(),
							"text-foreground": !isRecordingQuickMenuShortcut(),
						}}
					>
						{currentLabel()}
					</Text>
				</Button>
				<If when={shortcutConflict() !== null}>
					<Text class="text-[12px] leading-4 text-destructive">
						{shortcutConflict()}
					</Text>
				</If>
			</View>

			<View class="flex-row items-center justify-end">
				<Button
					testID="onboarding-finish"
					accessibilityLabel="完成"
					onPress={completeOnboarding}
					class="h-9 items-center justify-center rounded-[10px] bg-primary px-5 transition-opacity duration-150 hover:opacity-90 active:opacity-80"
				>
					<Text class="text-[14px] leading-5 font-medium text-primary-foreground">
						完成
					</Text>
				</Button>
			</View>
		</View>
	);
}

export function OnboardingView() {
	return (
		<View class="flex-1 bg-background">
			<If when={onboardingStep() === "accessibility"} else={<ShortcutStep />}>
				<If when={onboardingCompact()} else={<FullAccessibilityStep />}>
					<CompactAccessibilityGuide />
				</If>
			</If>
		</View>
	);
}
