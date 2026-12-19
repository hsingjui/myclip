import { createAnimatedValue, effect, Image, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import appIcon from "../../../assets/icon.svg";
import {
	accessibilityStatus,
	accessibilityStatusLabel,
	copyTccResetCommand,
	type OnboardingPreviewView,
	previewOnboarding,
	stalePermissionHintVisible,
	tccCommandCopied,
	triggerAppIconDrag,
} from "../../core/permissions";
import { easeStyle, jump, startPulse } from "../motion";
import { ConfirmationCheck, controlPalette } from "./controls";

function isAccessibilityStatusGranted() {
	return accessibilityStatus() === "granted";
}

function isAccessibilityStatusDenied() {
	return accessibilityStatus() === "denied";
}

export function SettingAccessibilityStatus() {
	const dotOpacity = createAnimatedValue(1);

	effect(() => {
		if (!isAccessibilityStatusDenied()) {
			jump(dotOpacity, 1);
			return;
		}
		return startPulse(dotOpacity, 0.35, 950);
	});

	return (
		<View class="flex-row items-center gap-2">
			<If when={stalePermissionHintVisible()}>
				<Button
					testID="settings-copy-tcc"
					accessibilityLabel={t("settings.action.copyResetCommand")}
					onPress={() => {
						void copyTccResetCommand();
					}}
					class="h-8 flex-row items-center justify-center gap-1 rounded-[8px] border border-border/80 bg-card px-3 transition-all duration-150 hover:border-border hover:bg-secondary/50 active:scale-[0.97] motion-reduce:active:scale-100"
					style={{
						...easeStyle(),
						boxShadow: controlPalette().controlShadow,
					}}
				>
					<If when={tccCommandCopied()}>
						<ConfirmationCheck color={controlPalette().grantedDot} size={13} />
					</If>
					<Text class="-translate-y-[0.5px] text-[12px] leading-4 font-medium text-foreground">
						{tccCommandCopied()
							? t("settings.action.copiedResetCommand")
							: t("settings.action.copyResetCommand")}
					</Text>
				</Button>
			</If>
			<View
				testID="settings-accessibility-status"
				class="h-7 flex-row items-center gap-2 rounded-full px-3 transition-colors duration-200"
				style={{
					...easeStyle(),
					backgroundColor: isAccessibilityStatusGranted()
						? controlPalette().grantedBg
						: isAccessibilityStatusDenied()
							? controlPalette().deniedBg
							: token("secondary"),
				}}
			>
				<View
					class="h-2 w-2 rounded-full transition-colors duration-200"
					style={{
						...easeStyle(),
						backgroundColor: isAccessibilityStatusGranted()
							? controlPalette().grantedDot
							: isAccessibilityStatusDenied()
								? token("primary")
								: token("muted-foreground"),
						opacity: dotOpacity,
					}}
				/>
				<Text
					class="-translate-y-[0.5px] text-[14px] leading-5 font-medium transition-colors duration-150"
					style={{
						...easeStyle(),
						color: isAccessibilityStatusGranted()
							? controlPalette().grantedText
							: isAccessibilityStatusDenied()
								? token("primary")
								: token("muted-foreground"),
					}}
				>
					{accessibilityStatusLabel()}
				</Text>
			</View>
		</View>
	);
}

export function SettingAccessibilityDrag() {
	return (
		<Button
			testID="settings-drag-icon"
			accessibilityLabel={t("settings.action.dragIntoListA11y")}
			onPressDown={() => triggerAppIconDrag()}
			class="h-8 flex-row items-center gap-2 rounded-[8px] border border-border/80 bg-card px-3 transition-all duration-150 hover:border-border hover:bg-secondary/50 active:scale-[0.97] active:opacity-85 motion-reduce:active:scale-100"
			style={{
				...easeStyle(),
				boxShadow: controlPalette().controlShadow,
			}}
		>
			<Image src={appIcon} style={{ width: 18, height: 18, borderRadius: 4 }} />
			<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-foreground">
				{t("settings.action.dragIntoList")}
			</Text>
		</Button>
	);
}

const PREVIEW_VIEWS: readonly {
	view: OnboardingPreviewView;
	testID: string;
	labelKey:
		| "settings.action.previewAccessibility"
		| "settings.action.previewCompact"
		| "settings.action.previewShortcut";
}[] = [
	{
		view: "accessibility",
		testID: "settings-preview-onboarding-accessibility",
		labelKey: "settings.action.previewAccessibility",
	},
	{
		view: "compact",
		testID: "settings-preview-onboarding-compact",
		labelKey: "settings.action.previewCompact",
	},
	{
		view: "shortcut",
		testID: "settings-preview-onboarding-shortcut",
		labelKey: "settings.action.previewShortcut",
	},
];

export function SettingOnboardingPreview() {
	return (
		<View class="flex-row items-center gap-2">
			<Each of={PREVIEW_VIEWS} key={(item) => item.view}>
				{(item) => (
					<Button
						testID={item().testID}
						accessibilityLabel={t(item().labelKey)}
						onPress={() => previewOnboarding(item().view)}
						class="h-8 items-center justify-center rounded-[8px] border border-border/80 bg-card px-3 transition-all duration-150 hover:border-border hover:bg-secondary/50 active:scale-[0.97] motion-reduce:active:scale-100"
						style={{
							...easeStyle(),
							boxShadow: controlPalette().controlShadow,
						}}
					>
						<Text class="-translate-y-[0.5px] text-[13px] leading-5 font-medium text-muted-foreground">
							{t(item().labelKey)}
						</Text>
					</Button>
				)}
			</Each>
		</View>
	);
}
