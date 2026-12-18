import {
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
import { Button, NumberInput, Select, Slider, Switch } from "nsh/base";
import { t } from "nsh/i18n";
import type { BoxShadowLayer } from "nsh/types";
import appIcon from "../../assets/icon.svg";
import {
	accessibilityStatus,
	accessibilityStatusLabel,
	copyTccResetCommand,
	stalePermissionHintVisible,
	tccCommandCopied,
	triggerAppIconDrag,
} from "../core/permissions";
import type {
	SelectOption,
	SettingRowDef,
	ShortcutSettingKey,
} from "../core/settings";
import {
	cancelShortcutRecording,
	clearHistoryIncludePinned,
	clearHistoryRange,
	clearHistoryStatus,
	displayShortcut,
	getClearHistoryRangeOptions,
	isSettingModified,
	pruneHistoryDoneLabel,
	pruneHistoryStatus,
	pruneIncludePinned,
	recordingShortcutKey,
	requestClearHistoryConfirm,
	requestPruneHistoryConfirm,
	resetSetting,
	runSettingsAction,
	settingsValues,
	shortcutConflict,
	startShortcutRecording,
	storeUsageLabel,
	updateSetting,
} from "../core/settings";
import type { ClearHistoryRange } from "../core/settingsStorage";
import { Reicon } from "./Icon";
import {
	DURATION_MICRO,
	EASE_IN_CSS,
	easeStyle,
	jump,
	playEnter,
	playPop,
	playShake,
	startPulse,
	switchThumbTiming,
} from "./motion";

interface ControlPalette {
	controlShadow: BoxShadowLayer[];
	thumbShadow: BoxShadowLayer[];
	popupShadow: BoxShadowLayer[];
	primaryShadow: BoxShadowLayer[];
	recordingShadow: BoxShadowLayer[];
	grantedBg: string;
	grantedText: string;
	grantedDot: string;
	deniedBg: string;
}

const CONTROL_PALETTE: Record<"light" | "dark", ControlPalette> = {
	light: {
		controlShadow: [{ x: 0, y: 1, blur: 2, color: "rgba(0, 0, 0, 0.05)" }],
		thumbShadow: [
			{ x: 0, y: 1, blur: 3, color: "rgba(0, 0, 0, 0.2)" },
			{ x: 0, y: 0.5, blur: 1, color: "rgba(0, 0, 0, 0.1)" },
		],
		popupShadow: [
			{ x: 0, y: 8, blur: 24, color: "rgba(0, 0, 0, 0.12)" },
			{ x: 0, y: 2, blur: 6, color: "rgba(0, 0, 0, 0.06)" },
		],
		primaryShadow: [{ x: 0, y: 1, blur: 2, color: "rgba(0, 122, 255, 0.24)" }],
		recordingShadow: [
			{ x: 0, y: 0, blur: 0, spread: 3, color: "rgba(0, 122, 255, 0.16)" },
		],
		grantedBg: "rgba(47, 143, 91, 0.12)",
		grantedText: "#1e7a48",
		grantedDot: "#2f8f5b",
		deniedBg: "rgba(0, 122, 255, 0.1)",
	},
	dark: {
		controlShadow: [{ x: 0, y: 1, blur: 2, color: "rgba(0, 0, 0, 0.28)" }],
		thumbShadow: [
			{ x: 0, y: 1, blur: 3, color: "rgba(0, 0, 0, 0.4)" },
			{ x: 0, y: 0.5, blur: 1, color: "rgba(0, 0, 0, 0.2)" },
		],
		popupShadow: [
			{ x: 0, y: 10, blur: 28, color: "rgba(0, 0, 0, 0.45)" },
			{ x: 0, y: 2, blur: 8, color: "rgba(0, 0, 0, 0.25)" },
		],
		primaryShadow: [{ x: 0, y: 1, blur: 2, color: "rgba(10, 132, 255, 0.32)" }],
		recordingShadow: [
			{ x: 0, y: 0, blur: 0, spread: 3, color: "rgba(10, 132, 255, 0.24)" },
		],
		grantedBg: "rgba(72, 184, 120, 0.16)",
		grantedText: "#56cf8d",
		grantedDot: "#48b878",
		deniedBg: "rgba(10, 132, 255, 0.16)",
	},
};

function controlPalette(): ControlPalette {
	return CONTROL_PALETTE[colorScheme()];
}

function SettingSwitch(props: {
	checked: boolean;
	label: string;
	onChange: (checked: boolean) => void;
}) {
	return (
		<Switch
			checked={props.checked}
			hitSlop={4}
			accessibilityLabel={props.label}
			onChange={(event) => props.onChange(event.checked)}
			trackClass="h-6 w-10 justify-center rounded-full bg-input/90 p-0.5 transition-colors duration-150 hover:bg-input checked:bg-primary checked:hover:bg-primary"
			trackStyle={easeStyle()}
			thumbClass="h-5 w-5 rounded-full bg-primary-foreground transition-transform duration-150 checked:translate-x-4 active:scale-95 motion-reduce:active:scale-100"
			thumbStyle={{
				transitionTimingFunction: switchThumbTiming(),
				boxShadow: controlPalette().thumbShadow,
			}}
		/>
	);
}

function SettingSelect(props: {
	value: string;
	label: string;
	options: readonly SelectOption[];
	onChange: (value: string) => void;
}) {
	const currentTitle = () =>
		props.options.find((item) => item.value === props.value)?.title ??
		props.value;

	return (
		<Select
			items={[...props.options]}
			value={props.value}
			align="end"
			offset={8}
			accessibilityLabel={props.label}
			onChange={(event) => {
				if (event.value !== null) {
					props.onChange(event.value);
				}
			}}
			trigger={
				<View
					class="h-8 flex-row items-center gap-2 rounded-[8px] border border-border/80 bg-card pr-2 pl-3 transition-all duration-150 hover:border-border hover:bg-secondary/50 active:scale-[0.98] motion-reduce:active:scale-100"
					style={{
						...easeStyle(),
						boxShadow: controlPalette().controlShadow,
					}}
				>
					<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-foreground">
						{currentTitle()}
					</Text>
					<Reicon
						name="chevrons-up-down"
						color={token("muted-foreground")}
						size={14}
						boxClass="h-4 w-4"
					/>
				</View>
			}
			popupClass="min-w-[168px] rounded-[12px] border border-border/80 bg-popover p-1 transition-opacity duration-180"
			popupStyle={{
				...easeStyle(),
				boxShadow: controlPalette().popupShadow,
			}}
			popupStartingClass="opacity-0"
			popupEndingClass="opacity-0 duration-100"
			popupEndingStyle={{ transitionTimingFunction: EASE_IN_CSS }}
			listClass="gap-1"
			itemClass="group flex-row items-center justify-between gap-4 rounded-[8px] px-3 py-2 text-[14px] leading-5 font-medium text-popover-foreground transition-colors duration-100 focus:bg-secondary/80"
			renderItem={(entry) => (
				<View class="flex-1 flex-row items-center justify-between gap-4">
					<Text class="-translate-y-[0.5px] text-[14px] leading-5 text-popover-foreground">
						{entry.title}
					</Text>
					<View
						class="scale-75 opacity-0 transition-all duration-150 group-selected:scale-100 group-selected:opacity-100 motion-reduce:scale-100"
						style={easeStyle()}
					>
						<Reicon
							name="check"
							color={token("primary")}
							size={14}
							boxClass="h-4 w-4"
						/>
					</View>
				</View>
			)}
		/>
	);
}

function SettingNumber(props: {
	value: number;
	label: string;
	min: number;
	max: number;
	step: number;
	unit?: string;
	onChange: (value: number) => void;
}) {
	return (
		<View class="flex-row items-center gap-2">
			<NumberInput
				value={props.value}
				min={props.min}
				max={props.max}
				step={props.step}
				controlsRight
				accessibilityLabel={props.label}
				onChange={(event) => {
					if (event.value !== null) {
						props.onChange(event.value);
					}
				}}
				class="h-8 flex-row items-center gap-1 rounded-[8px] border border-border/80 bg-card pr-1 pl-2 transition-colors duration-150 hover:border-border focus-within:border-primary"
				style={{
					...easeStyle(),
					boxShadow: controlPalette().controlShadow,
				}}
				inputClass="w-14 text-right text-[14px] leading-5 font-medium tabular-nums text-foreground"
				controlsClass="h-7 w-5 items-center justify-center opacity-50 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"
				controlsStyle={easeStyle()}
				incrementButtonClass="h-3.5 w-5 items-center justify-center rounded-[4px] transition-all duration-100 hover:bg-secondary active:scale-90 disabled:opacity-30 disabled:active:scale-100 motion-reduce:active:scale-100"
				decrementButtonClass="h-3.5 w-5 items-center justify-center rounded-[4px] transition-all duration-100 hover:bg-secondary active:scale-90 disabled:opacity-30 disabled:active:scale-100 motion-reduce:active:scale-100"
				incrementButton={
					<Reicon
						name="chevron-up"
						color={token("muted-foreground")}
						size={11}
						boxClass="h-3.5 w-5"
					/>
				}
				decrementButton={
					<Reicon
						name="chevron-down"
						color={token("muted-foreground")}
						size={11}
						boxClass="h-3.5 w-5"
					/>
				}
			/>
			<If when={props.unit}>
				<Text class="-translate-y-[0.5px] text-[13px] leading-5 text-muted-foreground">
					{props.unit}
				</Text>
			</If>
		</View>
	);
}

function SettingSlider(props: {
	value: number;
	label: string;
	min: number;
	max: number;
	step: number;
	stops?: number;
	unit?: string;
	onChange: (value: number) => void;
}) {
	const ticks = () => Array.from({ length: props.stops ?? 0 }, (_, idx) => idx);

	return (
		<View class="flex-row items-center gap-3">
			<View class="w-[176px] gap-1">
				<Slider
					value={props.value}
					min={props.min}
					max={props.max}
					step={props.step}
					accessibilityLabel={props.label}
					onChange={(event) => {
						if (typeof event.value === "number") {
							props.onChange(event.value);
						}
					}}
					trackClass="h-5 justify-center"
					indicatorClass="h-1 rounded-full bg-input"
					rangeClass="rounded-full bg-primary"
					thumbClass="h-4 w-4 rounded-full border border-border/60 bg-primary-foreground transition-transform duration-100 hover:scale-110 data-dragging:scale-110 active:scale-110 motion-reduce:hover:scale-100 motion-reduce:data-dragging:scale-100 motion-reduce:active:scale-100"
					thumbStyle={{
						...easeStyle(),
						boxShadow: controlPalette().thumbShadow,
					}}
				/>
				<If when={ticks().length > 0}>
					<View class="flex-row items-center justify-between px-2">
						<Each of={ticks()} key="index">
							{() => <View class="h-1 w-[2px] rounded-full bg-input" />}
						</Each>
					</View>
				</If>
			</View>
			<Text
				class="-translate-y-[0.5px] text-right text-[14px] leading-5 font-normal tabular-nums text-muted-foreground"
				classList={{
					"w-10": Boolean(props.unit),
					"w-4": !props.unit,
				}}
			>
				{`${props.value}${props.unit ?? ""}`}
			</Text>
		</View>
	);
}

function ConflictLabel(props: { message: string }) {
	const motion = createMotion({ initial: { opacity: 0, translateX: 4 } });
	playEnter(motion, {
		fromOpacity: 0,
		fromX: 4,
		duration: DURATION_MICRO,
	});
	cleanup(() => {
		motion.stop();
	});

	return (
		<View style={motion.style}>
			<Text class="text-[12px] leading-4 font-normal text-destructive">
				{props.message}
			</Text>
		</View>
	);
}

function ConfirmationCheck(props: { color: string; size?: number }) {
	const motion = createMotion({ initial: { opacity: 0, scale: 0.75 } });
	playPop(motion, 0.75);
	cleanup(() => {
		motion.stop();
	});

	return (
		<View style={motion.style}>
			<Reicon
				name="check"
				color={props.color}
				size={props.size ?? 14}
				boxClass="h-4 w-4"
			/>
		</View>
	);
}

function SettingShortcut(props: {
	settingKey: ShortcutSettingKey;
	label: string;
}) {
	const isRecording = () => recordingShortcutKey() === props.settingKey;
	const currentLabel = () =>
		isRecording()
			? t("settings.shortcut.pressPrompt")
			: displayShortcut(settingsValues()[props.settingKey]);

	const buttonMotion = createMotion();
	const recDotOpacity = createAnimatedValue(1);
	let lastConflict = shortcutConflict();

	effect(() => {
		const conflict = shortcutConflict();
		if (conflict !== null && conflict !== lastConflict) {
			playShake(buttonMotion);
		}
		lastConflict = conflict;
	});

	effect(() => {
		if (!isRecording()) {
			jump(recDotOpacity, 1);
			return;
		}
		return startPulse(recDotOpacity, 0.25, 650);
	});

	cleanup(() => {
		buttonMotion.stop();
	});

	return (
		<View class="flex-row items-center gap-2">
			<If when={shortcutConflict()}>
				{(msg) => <ConflictLabel message={msg()} />}
			</If>
			<View style={buttonMotion.style}>
				<Button
					accessibilityLabel={t("settings.shortcut.recordA11y", {
						label: props.label,
					})}
					onPress={() => {
						if (isRecording()) {
							cancelShortcutRecording();
						} else {
							startShortcutRecording(props.settingKey);
						}
					}}
					class="h-8 min-w-[112px] flex-row items-center justify-center gap-2 rounded-[8px] border px-3 transition-all duration-150 active:scale-[0.97] motion-reduce:active:scale-100"
					classList={{
						"border-primary bg-primary/10": isRecording(),
						"border-border/80 bg-card hover:border-border hover:bg-secondary/50":
							!isRecording(),
					}}
					style={{
						...easeStyle(),
						boxShadow: isRecording()
							? controlPalette().recordingShadow
							: controlPalette().controlShadow,
					}}
				>
					<If when={isRecording()}>
						<View
							class="h-1.5 w-1.5 rounded-full bg-primary"
							style={{ opacity: recDotOpacity }}
						/>
					</If>
					<Text
						class="-translate-y-[0.5px] text-[14px] leading-5 font-medium transition-colors duration-150"
						classList={{
							"text-primary": isRecording(),
							"text-foreground": !isRecording(),
						}}
						style={easeStyle()}
					>
						{currentLabel()}
					</Text>
				</Button>
			</View>
		</View>
	);
}

function isPruneHistoryDone() {
	return pruneHistoryStatus() === "done";
}

function isPruneHistoryError() {
	return pruneHistoryStatus() === "error";
}

function pruneHistoryButtonLabel() {
	switch (pruneHistoryStatus()) {
		case "pending":
			return t("settings.storage.prune.pending");
		case "done":
			return pruneHistoryDoneLabel();
		case "error":
			return t("settings.storage.prune.error");
		default:
			return t("settings.storage.prune.idle");
	}
}

function SettingPruneHistory() {
	const pendingOpacity = createAnimatedValue(1);

	effect(() => {
		if (pruneHistoryStatus() !== "pending") {
			jump(pendingOpacity, 1);
			return;
		}
		return startPulse(pendingOpacity, 0.45, 550);
	});

	return (
		<View class="flex-row items-center gap-2">
			<Button
				testID="settings-prune-include-pinned"
				accessibilityLabel={t("settings.storage.pruneIncludePinnedA11y")}
				onPress={() => pruneIncludePinned.update((prev) => !prev)}
				class="h-8 flex-row items-center gap-1 rounded-[8px] border px-3 transition-all duration-150 active:scale-[0.97] motion-reduce:active:scale-100"
				classList={{
					"border-primary/40 bg-primary/10": pruneIncludePinned(),
					"border-border/70 bg-transparent hover:bg-secondary/60":
						!pruneIncludePinned(),
				}}
				style={easeStyle()}
			>
				<If when={pruneIncludePinned()}>
					<Reicon
						name="check"
						color={token("primary")}
						size={13}
						boxClass="h-3.5 w-3.5"
					/>
				</If>
				<Text
					class="-translate-y-[0.5px] text-[14px] leading-5 transition-colors duration-150"
					classList={{
						"font-medium text-primary": pruneIncludePinned(),
						"font-normal text-muted-foreground": !pruneIncludePinned(),
					}}
					style={easeStyle()}
				>
					{t("settings.storage.includePinned")}
				</Text>
			</Button>
			<Button
				testID="settings-prune-now"
				disabled={pruneHistoryStatus() === "pending"}
				accessibilityLabel={t("settings.storage.prune.idle")}
				onPress={() => {
					requestPruneHistoryConfirm();
				}}
				class="h-8 flex-row items-center justify-center gap-1 rounded-[8px] border bg-card px-3 transition-all duration-150 active:scale-[0.97] active:opacity-80 disabled:opacity-50 disabled:active:scale-100 motion-reduce:active:scale-100"
				classList={{
					"border-destructive/30 hover:border-destructive/50 hover:bg-destructive/10":
						isPruneHistoryError(),
					"border-border/80 hover:border-border hover:bg-secondary/50":
						!isPruneHistoryError(),
				}}
				style={{
					...easeStyle(),
					boxShadow: controlPalette().controlShadow,
				}}
			>
				<If when={isPruneHistoryDone()}>
					<ConfirmationCheck color={controlPalette().grantedDot} size={14} />
				</If>
				<Text
					class="-translate-y-[0.5px] text-[14px] leading-5 font-medium"
					classList={{
						"text-destructive": isPruneHistoryError(),
						"text-foreground": !isPruneHistoryError(),
					}}
					style={{ opacity: pendingOpacity }}
				>
					{pruneHistoryButtonLabel()}
				</Text>
			</Button>
		</View>
	);
}

function clearHistoryButtonLabel() {
	switch (clearHistoryStatus()) {
		case "pending":
			return t("settings.storage.clear.pending");
		case "done":
			return t("settings.storage.clear.done");
		case "error":
			return t("settings.storage.clear.error");
		default:
			return t("settings.storage.clear.idle");
	}
}

function isClearHistoryDone() {
	return clearHistoryStatus() === "done";
}

function SettingClearHistory() {
	const pendingOpacity = createAnimatedValue(1);

	effect(() => {
		if (clearHistoryStatus() !== "pending") {
			jump(pendingOpacity, 1);
			return;
		}
		return startPulse(pendingOpacity, 0.45, 550);
	});

	return (
		<View class="flex-row items-center gap-2">
			<SettingSelect
				value={clearHistoryRange()}
				label={t("settings.storage.clearRangeLabel")}
				options={getClearHistoryRangeOptions()}
				onChange={(value) => clearHistoryRange.set(value as ClearHistoryRange)}
			/>
			<Button
				testID="settings-clear-include-pinned"
				accessibilityLabel={t("settings.storage.clearIncludePinnedA11y")}
				onPress={() => clearHistoryIncludePinned.update((prev) => !prev)}
				class="h-8 flex-row items-center gap-1 rounded-[8px] border px-3 transition-all duration-150 active:scale-[0.97] motion-reduce:active:scale-100"
				classList={{
					"border-primary/40 bg-primary/10": clearHistoryIncludePinned(),
					"border-border/70 bg-transparent hover:bg-secondary/60":
						!clearHistoryIncludePinned(),
				}}
				style={easeStyle()}
			>
				<If when={clearHistoryIncludePinned()}>
					<Reicon
						name="check"
						color={token("primary")}
						size={13}
						boxClass="h-3.5 w-3.5"
					/>
				</If>
				<Text
					class="-translate-y-[0.5px] text-[14px] leading-5 transition-colors duration-150"
					classList={{
						"font-medium text-primary": clearHistoryIncludePinned(),
						"font-normal text-muted-foreground": !clearHistoryIncludePinned(),
					}}
					style={easeStyle()}
				>
					{t("settings.storage.includePinned")}
				</Text>
			</Button>
			<Button
				testID="settings-clear-now"
				disabled={clearHistoryStatus() === "pending"}
				accessibilityLabel={t("settings.storage.clear.idle")}
				onPress={() => {
					requestClearHistoryConfirm();
				}}
				class="h-8 flex-row items-center justify-center gap-1 rounded-[8px] border bg-card px-3 transition-all duration-150 active:scale-[0.97] active:opacity-80 disabled:opacity-50 disabled:active:scale-100 motion-reduce:active:scale-100"
				classList={{
					"border-border/80 hover:border-border hover:bg-secondary/50":
						isClearHistoryDone(),
					"border-destructive/30 hover:border-destructive/50 hover:bg-destructive/10":
						!isClearHistoryDone(),
				}}
				style={{
					...easeStyle(),
					boxShadow: controlPalette().controlShadow,
				}}
			>
				<If when={isClearHistoryDone()}>
					<ConfirmationCheck color={controlPalette().grantedDot} size={14} />
				</If>
				<Text
					class="-translate-y-[0.5px] text-[14px] leading-5 font-medium"
					classList={{
						"text-foreground": isClearHistoryDone(),
						"text-destructive": !isClearHistoryDone(),
					}}
					style={{ opacity: pendingOpacity }}
				>
					{clearHistoryButtonLabel()}
				</Text>
			</Button>
		</View>
	);
}

function isAccessibilityStatusGranted() {
	return accessibilityStatus() === "granted";
}

function isAccessibilityStatusDenied() {
	return accessibilityStatus() === "denied";
}

function SettingAccessibilityStatus() {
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

function SettingAccessibilityDrag() {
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

function hasSettingKey(
	row: SettingRowDef,
): row is Exclude<
	SettingRowDef,
	| { kind: "action" }
	| { kind: "usage" }
	| { kind: "prune-history" }
	| { kind: "clear-history" }
	| { kind: "accessibility-status" }
	| { kind: "accessibility-drag" }
> {
	return (
		row.kind !== "action" &&
		row.kind !== "usage" &&
		row.kind !== "prune-history" &&
		row.kind !== "clear-history" &&
		row.kind !== "accessibility-status" &&
		row.kind !== "accessibility-drag"
	);
}

type SettingRowOf<K extends SettingRowDef["kind"]> = Extract<
	SettingRowDef,
	{ kind: K }
>;

export function SettingRow(props: { row: SettingRowDef }) {
	const kind = props.row.kind;
	const rowAs = <K extends SettingRowDef["kind"]>(_kind: K) =>
		props.row as SettingRowOf<K>;
	const isPrimaryAction = () => rowAs("action").emphasis === "primary";
	const modified = () =>
		hasSettingKey(props.row) ? isSettingModified(props.row.key) : false;

	return (
		<View class="group min-h-12 flex-row items-center justify-between gap-4 px-4 py-2">
			<View class="flex-1 flex-row items-center gap-2">
				<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-foreground">
					{props.row.label}
				</Text>
				<If when={modified() && hasSettingKey(props.row)}>
					<Button
						accessibilityLabel={t("settings.resetA11y", {
							label: props.row.label,
						})}
						onPress={() => {
							if (hasSettingKey(props.row)) {
								resetSetting(props.row.key);
							}
						}}
						class="scale-90 rounded-[8px] p-1 opacity-0 transition-all duration-150 group-hover:scale-100 group-hover:opacity-100 group-focus-within:scale-100 group-focus-within:opacity-100 hover:bg-secondary active:scale-90 motion-reduce:scale-100 motion-reduce:active:scale-100"
						style={easeStyle()}
					>
						<Reicon
							name="reset"
							color={token("muted-foreground")}
							size={14}
							boxClass="h-4 w-4"
						/>
					</Button>
				</If>
			</View>

			{kind === "switch" && (
				<SettingSwitch
					checked={settingsValues()[rowAs("switch").key]}
					label={props.row.label}
					onChange={(checked) => updateSetting(rowAs("switch").key, checked)}
				/>
			)}

			{kind === "select" && (
				<SettingSelect
					value={settingsValues()[rowAs("select").key]}
					label={props.row.label}
					options={rowAs("select").options}
					onChange={(value) => updateSetting(rowAs("select").key, value)}
				/>
			)}

			{kind === "number" && (
				<SettingNumber
					value={settingsValues()[rowAs("number").key]}
					label={props.row.label}
					min={rowAs("number").min}
					max={rowAs("number").max}
					step={rowAs("number").step}
					unit={rowAs("number").unit}
					onChange={(value) => updateSetting(rowAs("number").key, value)}
				/>
			)}

			{kind === "slider" && (
				<SettingSlider
					value={settingsValues()[rowAs("slider").key]}
					label={props.row.label}
					min={rowAs("slider").min}
					max={rowAs("slider").max}
					step={rowAs("slider").step}
					stops={rowAs("slider").stops}
					unit={rowAs("slider").unit}
					onChange={(value) => updateSetting(rowAs("slider").key, value)}
				/>
			)}

			{kind === "shortcut" && (
				<SettingShortcut
					settingKey={rowAs("shortcut").key}
					label={props.row.label}
				/>
			)}

			{kind === "usage" && (
				<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-normal tabular-nums text-muted-foreground">
					{storeUsageLabel()}
				</Text>
			)}

			{kind === "prune-history" && <SettingPruneHistory />}

			{kind === "clear-history" && <SettingClearHistory />}

			{kind === "accessibility-status" && <SettingAccessibilityStatus />}

			{kind === "accessibility-drag" && <SettingAccessibilityDrag />}

			{kind === "action" && (
				<Button
					accessibilityLabel={rowAs("action").buttonLabel}
					onPress={() => runSettingsAction(rowAs("action").id)}
					class="h-8 items-center justify-center rounded-[8px] px-4 transition-all duration-150 active:scale-[0.97] active:opacity-85 motion-reduce:active:scale-100"
					classList={{
						"bg-primary hover:opacity-90": isPrimaryAction(),
						"border border-border/80 bg-card hover:border-border hover:bg-secondary/50":
							!isPrimaryAction(),
					}}
					style={{
						...easeStyle(),
						boxShadow: isPrimaryAction()
							? controlPalette().primaryShadow
							: controlPalette().controlShadow,
					}}
				>
					<Text
						class="-translate-y-[0.5px] text-[14px] leading-5 font-medium"
						classList={{
							"text-primary-foreground": isPrimaryAction(),
							"text-foreground": !isPrimaryAction(),
						}}
					>
						{rowAs("action").buttonLabel}
					</Text>
				</Button>
			)}
		</View>
	);
}
