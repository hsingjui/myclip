import {
	cleanup,
	createAnimatedValue,
	createMotion,
	effect,
	Image,
	Text,
	token,
	View,
} from "nsh";
import { Button } from "nsh/base";
import type { ViewRef } from "nsh/types";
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
	displayShortcut,
	handleShortcutRecordingKeyDown,
	recordingShortcutKey,
	settingsValues,
	shortcutConflict,
	startShortcutRecording,
} from "../core/settings";
import { Reicon } from "./Icon";
import {
	DURATION_MICRO,
	DURATION_PANEL,
	easeStyle,
	playEnter,
	playPop,
	playShake,
	startNudge,
	startPulse,
} from "./motion";

function DraggableAppIcon(props: { size: number; label: string }) {
	return (
		<Button
			testID="onboarding-drag-icon"
			accessibilityLabel={props.label}
			onPressDown={() => triggerAppIconDrag()}
			class="items-center justify-center rounded-[20px] bg-muted p-4 transition-all duration-150 hover:scale-[1.03] hover:bg-secondary active:scale-[0.95] active:opacity-85 motion-reduce:hover:scale-100 motion-reduce:active:scale-100"
			style={easeStyle()}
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
	const viewMotion = createMotion({ initial: { opacity: 0, scale: 0.97 } });
	const dotOpacity = createAnimatedValue(1);
	const arrowX = createAnimatedValue(0);

	playEnter(viewMotion, {
		fromOpacity: 0,
		fromScale: 0.97,
		duration: DURATION_PANEL,
	});

	effect(() => startPulse(dotOpacity, 0.35, 900));
	effect(() => startNudge(arrowX, -4, 1600));

	cleanup(() => {
		viewMotion.stop();
	});

	return (
		<View
			testID="onboarding-compact-view"
			class="flex-1 justify-between bg-background p-4"
			style={viewMotion.style}
		>
			<View
				class="flex-row items-center justify-between gap-2"
				desktop={{ windowDrag: true }}
			>
				<View class="flex-row items-center gap-2">
					<View
						class="h-2 w-2 rounded-full bg-primary"
						style={{ opacity: dotOpacity }}
					/>
					<Text class="text-[12px] leading-4 font-medium text-muted-foreground">
						等待授权…
					</Text>
				</View>
				<View class="flex-row items-center gap-1">
					<Button
						testID="onboarding-expand"
						accessibilityLabel="展开引导"
						onPress={expandOnboarding}
						class="h-6 items-center justify-center rounded-[8px] px-2 transition-all duration-150 hover:bg-muted active:scale-[0.95] motion-reduce:active:scale-100"
						style={easeStyle()}
					>
						<Text class="text-[12px] leading-4 text-muted-foreground">
							展开
						</Text>
					</Button>
					<Button
						testID="onboarding-compact-skip"
						accessibilityLabel="跳过"
						onPress={skipOnboarding}
						class="h-6 items-center justify-center rounded-[8px] px-2 transition-all duration-150 hover:bg-muted active:scale-[0.95] motion-reduce:active:scale-100"
						style={easeStyle()}
					>
						<Text class="text-[12px] leading-4 text-muted-foreground">
							跳过
						</Text>
					</Button>
				</View>
			</View>

			<View class="items-center gap-3 py-1">
				<View class="flex-row items-center gap-3">
					<View style={{ transform: [{ translateX: arrowX }] }}>
						<Text class="text-[20px] leading-6 font-semibold text-primary">
							←
						</Text>
					</View>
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
				class="h-8 items-center justify-center rounded-[8px] bg-muted px-3 transition-all duration-150 hover:bg-secondary active:scale-[0.97] motion-reduce:active:scale-100"
				style={easeStyle()}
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

function CopiedCheckIcon() {
	const motion = createMotion({ initial: { opacity: 0, scale: 0.75 } });
	playPop(motion, 0.75);
	cleanup(() => {
		motion.stop();
	});

	return (
		<View style={motion.style}>
			<Reicon name="check" color="#2f8f5b" size={13} boxClass="h-3.5 w-3.5" />
		</View>
	);
}

function StalePermissionHint() {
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
			testID="onboarding-stale-hint"
			class="w-full flex-row items-center justify-between gap-2 rounded-[10px] bg-muted px-3 py-2"
			style={motion.style}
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
				class="h-7 shrink-0 flex-row items-center justify-center gap-1 rounded-[8px] border border-border bg-card px-2 transition-all duration-150 hover:bg-secondary/60 active:scale-[0.96] motion-reduce:active:scale-100"
				style={easeStyle()}
			>
				<If when={tccCommandCopied()}>
					<CopiedCheckIcon />
				</If>
				<Text class="text-[12px] leading-4 font-medium text-foreground">
					{tccCommandCopied() ? "已复制" : "复制命令"}
				</Text>
			</Button>
		</View>
	);
}

function FullAccessibilityStep() {
	const viewMotion = createMotion({ initial: { opacity: 0, scale: 0.97 } });
	const dotOpacity = createAnimatedValue(1);

	playEnter(viewMotion, {
		fromOpacity: 0,
		fromScale: 0.97,
		duration: DURATION_PANEL,
	});

	effect(() => {
		if (isAccessibilityGranted()) {
			dotOpacity.set(1);
			return;
		}
		return startPulse(dotOpacity, 0.35, 950);
	});

	cleanup(() => {
		viewMotion.stop();
	});

	return (
		<View
			testID="onboarding-accessibility-view"
			class="flex-1 justify-between bg-background p-6"
			style={viewMotion.style}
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
						class="h-2 w-2 rounded-full transition-colors duration-200"
						classList={{
							"bg-primary": !isAccessibilityGranted(),
							"bg-[#2f8f5b]": isAccessibilityGranted(),
						}}
						style={{
							...easeStyle(),
							opacity: dotOpacity,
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
					<StalePermissionHint />
				</If>
			</View>

			<View class="flex-row items-center justify-end gap-3">
				<Button
					testID="onboarding-skip"
					accessibilityLabel="稍后设置"
					onPress={skipOnboarding}
					class="h-9 items-center justify-center rounded-[10px] px-4 transition-all duration-150 hover:bg-muted active:scale-[0.97] motion-reduce:active:scale-100"
					style={easeStyle()}
				>
					<Text class="text-[14px] leading-5 font-medium text-muted-foreground">
						稍后设置
					</Text>
				</Button>
				<Button
					testID="onboarding-open-settings"
					accessibilityLabel="打开系统设置"
					onPress={openSystemAccessibilityAndCompact}
					class="h-9 items-center justify-center rounded-[10px] bg-primary px-4 transition-all duration-150 hover:opacity-90 active:scale-[0.97] active:opacity-80 motion-reduce:active:scale-100"
					style={easeStyle()}
				>
					<Text class="text-[14px] leading-5 font-medium text-primary-foreground">
						打开系统设置
					</Text>
				</Button>
			</View>
		</View>
	);
}

function OnboardingConflictText(props: { message: string }) {
	const motion = createMotion({ initial: { opacity: 0, translateY: -3 } });
	playEnter(motion, {
		fromOpacity: 0,
		fromY: -3,
		duration: DURATION_MICRO,
	});
	cleanup(() => {
		motion.stop();
	});

	return (
		<View style={motion.style}>
			<Text class="text-[12px] leading-4 text-destructive">
				{props.message}
			</Text>
		</View>
	);
}

function ShortcutStep() {
	let rootRef: ViewRef | undefined;
	const viewMotion = createMotion({ initial: { opacity: 0, translateX: 16 } });
	const badgeMotion = createMotion({ initial: { opacity: 0, scale: 0.84 } });
	const shortcutButtonMotion = createMotion();
	const recDotOpacity = createAnimatedValue(1);

	playEnter(viewMotion, {
		fromOpacity: 0,
		fromX: 16,
		duration: DURATION_PANEL,
	});
	playPop(badgeMotion, 0.84);

	let lastConflict = shortcutConflict();
	effect(() => {
		const conflict = shortcutConflict();
		if (conflict !== null && conflict !== lastConflict) {
			playShake(shortcutButtonMotion);
		}
		lastConflict = conflict;
	});

	effect(() => {
		if (!isRecordingQuickMenuShortcut()) {
			recDotOpacity.set(1);
			return;
		}
		return startPulse(recDotOpacity, 0.25, 650);
	});

	effect(() => {
		if (isRecordingQuickMenuShortcut()) {
			rootRef?.focus();
		}
	});

	cleanup(() => {
		cancelShortcutRecording();
		viewMotion.stop();
		badgeMotion.stop();
		shortcutButtonMotion.stop();
	});

	const currentLabel = () =>
		isRecordingQuickMenuShortcut()
			? "按下快捷键… (Esc 取消)"
			: displayShortcut(settingsValues().shortcutQuickMenu);

	return (
		<View
			ref={(node) => {
				rootRef = node;
			}}
			testID="onboarding-shortcut-view"
			focusable
			captureKeys={isRecordingQuickMenuShortcut() ? "all" : "none"}
			class="flex-1 justify-between bg-background p-6"
			onKeyDown={handleShortcutRecordingKeyDown}
			style={viewMotion.style}
		>
			<View
				class="flex-row items-center justify-between gap-4"
				desktop={{ windowDrag: true }}
			>
				<Text class="text-[18px] leading-6 font-semibold text-foreground">
					设置唤起快捷键
				</Text>
				<View
					class="flex-row items-center gap-1 rounded-[8px] bg-muted px-3 py-1"
					style={badgeMotion.style}
				>
					<Reicon name="check" color={token("primary")} size={14} />
					<Text class="text-[12px] leading-4 font-medium text-foreground">
						已授权
					</Text>
				</View>
			</View>

			<View class="items-center gap-4 py-4">
				<View style={shortcutButtonMotion.style}>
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
						class="h-11 min-w-[160px] flex-row items-center justify-center gap-2 rounded-[12px] border bg-card px-5 transition-all duration-150 hover:bg-secondary/60 active:scale-[0.97] motion-reduce:active:scale-100"
						classList={{
							"border-primary": isRecordingQuickMenuShortcut(),
							"border-border": !isRecordingQuickMenuShortcut(),
						}}
						style={easeStyle()}
					>
						<If when={isRecordingQuickMenuShortcut()}>
							<View
								class="h-2 w-2 rounded-full bg-primary"
								style={{ opacity: recDotOpacity }}
							/>
						</If>
						<Text
							class="text-[16px] leading-6 font-medium transition-colors duration-150"
							classList={{
								"text-primary": isRecordingQuickMenuShortcut(),
								"text-foreground": !isRecordingQuickMenuShortcut(),
							}}
							style={easeStyle()}
						>
							{currentLabel()}
						</Text>
					</Button>
				</View>
				<If when={shortcutConflict()}>
					{(msg) => <OnboardingConflictText message={msg()} />}
				</If>
			</View>

			<View class="flex-row items-center justify-end">
				<Button
					testID="onboarding-finish"
					accessibilityLabel="完成"
					onPress={completeOnboarding}
					class="h-9 items-center justify-center rounded-[10px] bg-primary px-5 transition-all duration-150 hover:opacity-90 active:scale-[0.97] active:opacity-80 motion-reduce:active:scale-100"
					style={easeStyle()}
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
