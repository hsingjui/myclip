import {
	type AnimatedValue,
	cleanup,
	colorScheme,
	createAnimatedValue,
	createMotion,
	effect,
	Image,
	Text,
	token,
	View,
} from "nsh";
import { Button, TitleBar } from "nsh/base";
import { t } from "nsh/i18n";
import type { BoxShadowLayer, ViewRef } from "nsh/types";
import appIcon from "../../assets/icon.svg";
import {
	accessibilityStatus,
	accessibilityStatusLabel,
	completeOnboarding,
	copyTccResetCommand,
	expandOnboarding,
	onboardingCompact,
	onboardingCompactDockSide,
	onboardingStep,
	onboardingTrigger,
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
	jump,
	playEnter,
	playPop,
	playShake,
	startNudge,
	startPulse,
} from "./motion";
import { ConfirmationCheck, controlPalette } from "./settings/controls";

interface OnboardingPalette {
	iconTileShadow: BoxShadowLayer[];
	shieldTint: string;
	shortcutTintBg: string;
	stepNumBg: string;
}

const ONBOARDING_PALETTE: Record<"light" | "dark", OnboardingPalette> = {
	light: {
		iconTileShadow: [
			{ x: 0, y: 8, blur: 20, color: "rgba(0, 0, 0, 0.08)" },
			{ x: 0, y: 2, blur: 5, color: "rgba(0, 0, 0, 0.05)" },
		],
		shieldTint: "#148a78",
		shortcutTintBg: "rgba(0, 122, 255, 0.1)",
		stepNumBg: "rgba(0, 0, 0, 0.06)",
	},
	dark: {
		iconTileShadow: [
			{ x: 0, y: 10, blur: 24, color: "rgba(0, 0, 0, 0.42)" },
			{ x: 0, y: 2, blur: 6, color: "rgba(0, 0, 0, 0.24)" },
		],
		shieldTint: "#42c2ae",
		shortcutTintBg: "rgba(10, 132, 255, 0.16)",
		stepNumBg: "rgba(255, 255, 255, 0.09)",
	},
};

function onboardingPalette(): OnboardingPalette {
	return ONBOARDING_PALETTE[colorScheme()];
}

function isAccessibilityGranted() {
	return accessibilityStatus() === "granted";
}

function isRecordingQuickMenuShortcut() {
	return recordingShortcutKey() === "shortcutQuickMenu";
}

function StepIndicator(props: { active: 1 | 2 }) {
	return (
		<View class="flex-row items-center gap-1.5">
			<View
				class="h-1.5 rounded-full transition-all duration-200"
				classList={{
					"w-5 bg-primary": props.active === 1,
					"w-1.5 bg-border": props.active !== 1,
				}}
				style={easeStyle()}
			/>
			<View
				class="h-1.5 rounded-full transition-all duration-200"
				classList={{
					"w-5 bg-primary": props.active === 2,
					"w-1.5 bg-border": props.active !== 2,
				}}
				style={easeStyle()}
			/>
		</View>
	);
}

function DraggableAppIcon(props: {
	size: number;
	label: string;
	compact?: boolean;
}) {
	return (
		<Button
			testID="onboarding-drag-icon"
			accessibilityLabel={props.label}
			onPressDown={() => triggerAppIconDrag()}
			class="items-center justify-center border border-border/80 bg-card p-2.5 transition-all duration-150 hover:scale-[1.04] hover:border-border active:scale-[0.95] active:opacity-85 motion-reduce:hover:scale-100 motion-reduce:active:scale-100"
			classList={{
				"rounded-[16px]": Boolean(props.compact),
				"rounded-[20px]": !props.compact,
			}}
			style={{
				...easeStyle(),
				boxShadow: onboardingPalette().iconTileShadow,
			}}
		>
			<Image
				src={appIcon}
				style={{
					width: props.size,
					height: props.size,
				}}
			/>
		</Button>
	);
}

function StatusPill(props: { dotOpacity: AnimatedValue }) {
	const granted = isAccessibilityGranted;

	return (
		<View
			testID="onboarding-status-badge"
			class="h-6 flex-row items-center gap-1.5 rounded-full px-2.5 transition-colors duration-200"
			style={{
				...easeStyle(),
				backgroundColor: granted()
					? controlPalette().grantedBg
					: controlPalette().deniedBg,
			}}
		>
			<View
				class="h-1.5 w-1.5 rounded-full transition-colors duration-200"
				style={{
					...easeStyle(),
					backgroundColor: granted()
						? controlPalette().grantedDot
						: token("primary"),
					opacity: props.dotOpacity,
				}}
			/>
			<Text
				class="-translate-y-[0.5px] text-[12px] leading-4 font-medium transition-colors duration-150"
				style={{
					...easeStyle(),
					color: granted() ? controlPalette().grantedText : token("primary"),
				}}
			>
				{accessibilityStatusLabel()}
			</Text>
		</View>
	);
}

function StepItem(props: { index: string; text: string }) {
	return (
		<View class="flex-row items-center gap-2.5">
			<View
				class="h-5 w-5 shrink-0 items-center justify-center rounded-full"
				style={{ backgroundColor: onboardingPalette().stepNumBg }}
			>
				<Text class="-translate-y-[0.5px] text-[11px] leading-3.5 font-semibold tabular-nums text-muted-foreground">
					{props.index}
				</Text>
			</View>
			<Text class="-translate-y-[0.5px] flex-1 text-[13px] leading-5 text-foreground/90">
				{props.text}
			</Text>
		</View>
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
	effect(() => {
		const offset = onboardingCompactDockSide() === "left" ? 4 : -4;
		return startNudge(arrowX, offset, 1600);
	});

	cleanup(() => {
		viewMotion.stop();
	});

	return (
		<View
			testID="onboarding-compact-view"
			class="flex-1 bg-background"
			style={viewMotion.style}
		>
			<TitleBar class="h-10 shrink-0 flex-row items-center justify-end bg-background pr-2.5">
				<View class="flex-row items-center gap-0.5">
					<Button
						testID="onboarding-expand"
						accessibilityLabel={t("onboarding.expandA11y")}
						onPress={expandOnboarding}
						class="h-6 items-center justify-center rounded-[6px] px-2 transition-all duration-150 hover:bg-secondary active:scale-[0.95] motion-reduce:active:scale-100"
						style={easeStyle()}
					>
						<Text class="-translate-y-[0.5px] text-[12px] leading-4 text-muted-foreground">
							{t("onboarding.expand")}
						</Text>
					</Button>
					<Button
						testID="onboarding-compact-skip"
						accessibilityLabel={t("onboarding.skip")}
						onPress={skipOnboarding}
						class="h-6 items-center justify-center rounded-[6px] px-2 transition-all duration-150 hover:bg-secondary active:scale-[0.95] motion-reduce:active:scale-100"
						style={easeStyle()}
					>
						<Text class="-translate-y-[0.5px] text-[12px] leading-4 text-muted-foreground">
							{t("onboarding.skip")}
						</Text>
					</Button>
				</View>
			</TitleBar>

			<View class="flex-1 items-center justify-between px-4 pt-1 pb-4">
				<View
					class="h-6 flex-row items-center gap-1.5 rounded-full px-2.5"
					style={{ backgroundColor: controlPalette().deniedBg }}
				>
					<View
						class="h-1.5 w-1.5 rounded-full bg-primary"
						style={{ opacity: dotOpacity }}
					/>
					<Text class="-translate-y-[0.5px] text-[11px] leading-3.5 font-medium text-primary">
						{t("onboarding.waiting")}
					</Text>
				</View>

				<View class="w-full items-center gap-2.5 rounded-[12px] border border-border/60 bg-muted/70 px-3 py-3.5">
					<View
						class="flex-row items-center gap-2"
						classList={{
							"pr-2": onboardingCompactDockSide() === "right",
							"pl-2": onboardingCompactDockSide() === "left",
						}}
					>
						<If when={onboardingCompactDockSide() === "right"}>
							<View style={{ transform: [{ translateX: arrowX }] }}>
								<Reicon
									name="chevron-left"
									color={token("primary")}
									size={18}
									boxClass="h-5 w-5"
								/>
							</View>
						</If>
						<DraggableAppIcon
							size={54}
							compact
							label={t("onboarding.dragIconA11y")}
						/>
						<If when={onboardingCompactDockSide() === "left"}>
							<View style={{ transform: [{ translateX: arrowX }] }}>
								<Reicon
									name="chevron-right"
									color={token("primary")}
									size={18}
									boxClass="h-5 w-5"
								/>
							</View>
						</If>
					</View>
					<Text class="-translate-y-[0.5px] text-[13px] leading-4 font-medium text-foreground">
						{t("onboarding.dragIntoList")}
					</Text>
				</View>

				<Button
					testID="onboarding-reopen-settings"
					accessibilityLabel={t("onboarding.openSystemSettings")}
					onPress={openSystemAccessibilityAndCompact}
					class="h-8 w-full flex-row items-center justify-center gap-1.5 rounded-[8px] border border-border/80 bg-card px-3 transition-all duration-150 hover:border-border hover:bg-secondary/50 active:scale-[0.97] motion-reduce:active:scale-100"
					style={{
						...easeStyle(),
						boxShadow: controlPalette().controlShadow,
					}}
				>
					<Text class="-translate-y-[0.5px] text-[12px] leading-4 font-medium text-foreground">
						{t("onboarding.openSystemSettings")}
					</Text>
					<Reicon
						name="arrow-up-right"
						color={token("muted-foreground")}
						size={12}
						boxClass="h-3.5 w-3.5"
					/>
				</Button>
			</View>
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
			class="w-full flex-row items-center justify-between gap-2.5 rounded-[10px] border border-border/60 bg-muted/70 px-3 py-2"
			style={motion.style}
		>
			<Text
				class="flex-1 text-[12px] leading-4 text-muted-foreground"
				style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
			>
				{t("onboarding.staleHint", { command: TCC_RESET_COMMAND })}
			</Text>
			<Button
				testID="onboarding-copy-tcc"
				accessibilityLabel={t("onboarding.copyResetCommandA11y")}
				onPress={() => {
					void copyTccResetCommand();
				}}
				class="h-7 shrink-0 flex-row items-center justify-center gap-1 rounded-[7px] border border-border/80 bg-card px-2.5 transition-all duration-150 hover:border-border hover:bg-secondary/50 active:scale-[0.96] motion-reduce:active:scale-100"
				style={{
					...easeStyle(),
					boxShadow: controlPalette().controlShadow,
				}}
			>
				<If when={tccCommandCopied()}>
					<ConfirmationCheck color={controlPalette().grantedDot} size={12} />
				</If>
				<Text class="-translate-y-[0.5px] text-[12px] leading-4 font-medium text-foreground">
					{tccCommandCopied()
						? t("onboarding.copied")
						: t("onboarding.copyCommand")}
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
			jump(dotOpacity, 1);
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
			class="flex-1 bg-background"
			style={viewMotion.style}
		>
			<TitleBar class="h-10 shrink-0 flex-row items-center justify-end bg-background px-4">
				<If when={onboardingTrigger() === "first-launch"}>
					<StepIndicator active={1} />
				</If>
			</TitleBar>

			<View class="flex-1 items-center justify-center gap-4 px-6 pt-1 pb-5">
				<View class="items-center gap-3">
					<DraggableAppIcon
						size={58}
						label={t("onboarding.dragIconToAccessibilityA11y")}
					/>
					<View class="items-center gap-1">
						<Text class="text-[20px] leading-6 font-semibold text-foreground">
							{t("onboarding.grantTitle")}
						</Text>
						<Text class="max-w-[356px] text-center text-[13px] leading-5 text-muted-foreground">
							{t("onboarding.grantDescription")}
						</Text>
					</View>
				</View>

				<View class="w-full overflow-hidden rounded-[12px] border border-border/60 bg-muted/70">
					<View class="min-h-11 flex-row items-center justify-between gap-3 px-4 py-2">
						<View class="flex-row items-center gap-2">
							<Reicon
								name="shield"
								color={onboardingPalette().shieldTint}
								size={16}
								boxClass="h-5 w-5"
							/>
							<Text class="-translate-y-[0.5px] text-[13px] leading-5 font-medium text-foreground">
								{t("settings.row.accessibilityStatus")}
							</Text>
						</View>
						<StatusPill dotOpacity={dotOpacity} />
					</View>
					<View class="mx-4 h-px bg-border/50" />
					<View class="gap-2 px-4 py-3">
						<StepItem index="1" text={t("onboarding.stepOpenSettings")} />
						<StepItem index="2" text={t("onboarding.stepDragIcon")} />
					</View>
				</View>

				<If when={stalePermissionHintVisible()}>
					<StalePermissionHint />
				</If>
			</View>

			<View class="flex-row items-center justify-end gap-2 border-t border-border/60 bg-muted/30 px-5 py-3.5">
				<Button
					testID="onboarding-skip"
					accessibilityLabel={t("onboarding.later")}
					onPress={skipOnboarding}
					class="h-8 items-center justify-center rounded-[8px] border border-border/80 bg-card px-3.5 transition-all duration-150 hover:border-border hover:bg-secondary/50 active:scale-[0.97] motion-reduce:active:scale-100"
					style={{
						...easeStyle(),
						boxShadow: controlPalette().controlShadow,
					}}
				>
					<Text class="-translate-y-[0.5px] text-[13px] leading-5 font-medium text-foreground">
						{t("onboarding.later")}
					</Text>
				</Button>
				<Button
					testID="onboarding-open-settings"
					accessibilityLabel={t("onboarding.openSystemSettings")}
					onPress={openSystemAccessibilityAndCompact}
					class="h-8 flex-row items-center justify-center gap-1.5 rounded-[8px] bg-primary px-3.5 transition-all duration-150 hover:opacity-90 active:scale-[0.97] active:opacity-85 motion-reduce:active:scale-100"
					style={{
						...easeStyle(),
						boxShadow: controlPalette().primaryShadow,
					}}
				>
					<Text class="-translate-y-[0.5px] text-[13px] leading-5 font-medium text-primary-foreground">
						{t("onboarding.openSystemSettings")}
					</Text>
					<Reicon
						name="arrow-up-right"
						color={token("primary-foreground")}
						size={13}
						boxClass="h-3.5 w-3.5"
					/>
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
			<Text class="text-center text-[12px] leading-4 text-destructive">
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
			jump(recDotOpacity, 1);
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
			? t("settings.shortcut.pressPrompt")
			: displayShortcut(settingsValues().shortcutQuickMenu);

	return (
		<View
			ref={(node) => {
				rootRef = node;
			}}
			testID="onboarding-shortcut-view"
			focusable
			captureKeys={isRecordingQuickMenuShortcut() ? "all" : "none"}
			class="flex-1 bg-background"
			onKeyDown={handleShortcutRecordingKeyDown}
			style={viewMotion.style}
		>
			<TitleBar class="h-10 shrink-0 flex-row items-center justify-end bg-background px-4">
				<If when={onboardingTrigger() === "first-launch"}>
					<StepIndicator active={2} />
				</If>
			</TitleBar>

			<View class="flex-1 items-center justify-center gap-5 px-6 pt-1 pb-5">
				<View class="items-center gap-3">
					<View
						class="h-[72px] w-[72px] items-center justify-center rounded-[20px] border border-border/80 bg-card"
						style={{ boxShadow: onboardingPalette().iconTileShadow }}
					>
						<View
							class="h-11 w-11 items-center justify-center rounded-[12px]"
							style={{ backgroundColor: onboardingPalette().shortcutTintBg }}
						>
							<Reicon
								name="quick-menu"
								color={token("primary")}
								size={24}
								boxClass="h-6 w-6"
							/>
						</View>
					</View>

					<View
						class="h-6 flex-row items-center gap-1 rounded-full px-2.5"
						style={{
							...badgeMotion.style,
							backgroundColor: controlPalette().grantedBg,
						}}
					>
						<Reicon
							name="check"
							color={controlPalette().grantedDot}
							size={13}
							boxClass="h-3.5 w-3.5"
						/>
						<Text
							class="-translate-y-[0.5px] text-[12px] leading-4 font-medium"
							style={{ color: controlPalette().grantedText }}
						>
							{t("permissions.status.granted")}
						</Text>
					</View>

					<View class="items-center gap-1">
						<Text class="text-[20px] leading-6 font-semibold text-foreground">
							{t("onboarding.shortcutTitle")}
						</Text>
						<Text class="max-w-[356px] text-center text-[13px] leading-5 text-muted-foreground">
							{t("onboarding.shortcutDescription")}
						</Text>
					</View>
				</View>

				<View class="w-full items-center gap-2.5 rounded-[12px] border border-border/60 bg-muted/70 px-5 py-5">
					<View style={shortcutButtonMotion.style}>
						<Button
							testID="onboarding-shortcut-button"
							accessibilityLabel={t("onboarding.recordShortcutA11y")}
							onPress={() => {
								if (isRecordingQuickMenuShortcut()) {
									cancelShortcutRecording();
								} else {
									startShortcutRecording("shortcutQuickMenu");
								}
							}}
							class="h-11 min-w-[200px] flex-row items-center justify-center gap-2 rounded-[10px] border px-5 transition-all duration-150 active:scale-[0.97] motion-reduce:active:scale-100"
							classList={{
								"border-primary bg-primary/10": isRecordingQuickMenuShortcut(),
								"border-border/80 bg-card hover:border-border hover:bg-secondary/50":
									!isRecordingQuickMenuShortcut(),
							}}
							style={{
								...easeStyle(),
								boxShadow: isRecordingQuickMenuShortcut()
									? controlPalette().recordingShadow
									: controlPalette().controlShadow,
							}}
						>
							<If when={isRecordingQuickMenuShortcut()}>
								<View
									class="h-2 w-2 rounded-full bg-primary"
									style={{ opacity: recDotOpacity }}
								/>
							</If>
							<Text
								class="-translate-y-[0.5px] transition-colors duration-150"
								classList={{
									"text-[14px] leading-5 font-medium text-primary":
										isRecordingQuickMenuShortcut(),
									"text-[17px] leading-6 font-semibold tracking-wide text-foreground":
										!isRecordingQuickMenuShortcut(),
								}}
								style={easeStyle()}
							>
								{currentLabel()}
							</Text>
						</Button>
					</View>

					<If
						when={shortcutConflict()}
						else={
							<Text class="text-center text-[12px] leading-4 text-muted-foreground">
								{t("onboarding.shortcutHint")}
							</Text>
						}
					>
						{(msg) => <OnboardingConflictText message={msg()} />}
					</If>
				</View>
			</View>

			<View class="flex-row items-center justify-end border-t border-border/60 bg-muted/30 px-5 py-3.5">
				<Button
					testID="onboarding-finish"
					accessibilityLabel={t("onboarding.finish")}
					onPress={completeOnboarding}
					class="h-8 items-center justify-center rounded-[8px] bg-primary px-5 transition-all duration-150 hover:opacity-90 active:scale-[0.97] active:opacity-85 motion-reduce:active:scale-100"
					style={{
						...easeStyle(),
						boxShadow: controlPalette().primaryShadow,
					}}
				>
					<Text class="-translate-y-[0.5px] text-[13px] leading-5 font-medium text-primary-foreground">
						{t("onboarding.finish")}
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
