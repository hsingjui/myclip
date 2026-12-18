import {
	cleanup,
	colorScheme,
	createAnimatedValue,
	createMotion,
	effect,
	Text,
	token,
	View,
} from "nsh";
import { Button, NumberInput, Select, Slider, Switch } from "nsh/base";
import { t } from "nsh/i18n";
import type { BoxShadowLayer } from "nsh/types";
import type { SelectOption, ShortcutSettingKey } from "../../core/settings";
import {
	cancelShortcutRecording,
	displayShortcut,
	recordingShortcutKey,
	settingsValues,
	shortcutConflict,
	startShortcutRecording,
} from "../../core/settings";
import { Reicon } from "../Icon";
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
} from "../motion";

export interface ControlPalette {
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

export function controlPalette(): ControlPalette {
	return CONTROL_PALETTE[colorScheme()];
}

export function SettingSwitch(props: {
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

export function SettingSelect(props: {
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

export function SettingNumber(props: {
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

export function SettingSlider(props: {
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

export function ConfirmationCheck(props: { color: string; size?: number }) {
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

export function SettingShortcut(props: {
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
