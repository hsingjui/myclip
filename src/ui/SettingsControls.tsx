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
import { Button, NumberInput, Select, Slider, Switch } from "nsh/base";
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
	CLEAR_HISTORY_RANGE_OPTIONS,
	cancelShortcutRecording,
	clearHistoryCompleted,
	clearHistoryIncludePinned,
	clearHistoryNow,
	clearHistoryPending,
	clearHistoryRange,
	displayShortcut,
	isSettingModified,
	recordingShortcutKey,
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
	playEnter,
	playPop,
	playShake,
	startPulse,
	switchThumbTiming,
} from "./motion";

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
			trackClass="h-5 w-9 justify-center rounded-[12px] bg-input p-0.5 transition-colors duration-150 checked:bg-primary"
			trackStyle={easeStyle()}
			thumbClass="h-4 w-4 rounded-[12px] bg-primary-foreground transition-transform duration-150 checked:translate-x-4 active:scale-95 motion-reduce:active:scale-100"
			thumbStyle={{ transitionTimingFunction: switchThumbTiming() }}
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
					class="h-8 flex-row items-center gap-1 rounded-[8px] border border-border bg-card pr-2 pl-3 transition-all duration-150 hover:bg-secondary/60 active:scale-[0.98] motion-reduce:active:scale-100"
					style={easeStyle()}
				>
					<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-normal text-foreground">
						{currentTitle()}
					</Text>
					<Reicon
						name="chevrons-up-down"
						color={token("muted-foreground")}
						size={14}
					/>
				</View>
			}
			popupClass="min-w-[160px] rounded-[12px] border border-border bg-popover p-1 transition-all duration-180"
			popupStyle={easeStyle()}
			popupStartingClass="opacity-0 scale-95 -translate-y-1 motion-reduce:scale-100 motion-reduce:translate-y-0"
			popupEndingClass="opacity-0 scale-95 -translate-y-1 duration-100 motion-reduce:scale-100 motion-reduce:translate-y-0"
			popupEndingStyle={{ transitionTimingFunction: EASE_IN_CSS }}
			listClass="gap-1"
			itemClass="group flex-row items-center justify-between gap-4 rounded-[8px] px-3 py-2 text-[14px] leading-5 font-normal text-popover-foreground transition-colors duration-100 focus:bg-muted selected:font-medium"
			renderItem={(entry) => (
				<View class="flex-1 flex-row items-center justify-between gap-4">
					<Text class="-translate-y-[0.5px] text-[14px] leading-5 text-popover-foreground">
						{entry.title}
					</Text>
					<View
						class="scale-75 opacity-0 transition-all duration-150 group-selected:scale-100 group-selected:opacity-100 motion-reduce:scale-100"
						style={easeStyle()}
					>
						<Reicon name="check" color={token("primary")} />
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
	onChange: (value: number) => void;
}) {
	return (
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
			class="h-8 flex-row items-center gap-1 rounded-[8px] border border-border bg-card px-2 transition-colors duration-150 hover:border-muted-foreground/40 focus-within:border-primary"
			style={easeStyle()}
			inputClass="w-16 text-right text-[14px] leading-5 font-normal tabular-nums text-foreground"
			controlsClass="h-8 w-5 justify-center opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"
			controlsStyle={easeStyle()}
			incrementButtonClass="h-4 w-5 items-center justify-center rounded-[8px] transition-all duration-100 hover:bg-secondary active:scale-90 disabled:opacity-30 disabled:active:scale-100 motion-reduce:active:scale-100"
			decrementButtonClass="h-4 w-5 items-center justify-center rounded-[8px] transition-all duration-100 hover:bg-secondary active:scale-90 disabled:opacity-30 disabled:active:scale-100 motion-reduce:active:scale-100"
			incrementButton={
				<Reicon
					name="chevron-up"
					color={token("muted-foreground")}
					size={12}
					boxClass="h-4 w-5"
				/>
			}
			decrementButton={
				<Reicon
					name="chevron-down"
					color={token("muted-foreground")}
					size={12}
					boxClass="h-4 w-5"
				/>
			}
		/>
	);
}

function SettingSlider(props: {
	value: number;
	label: string;
	min: number;
	max: number;
	step: number;
	stops?: number;
	onChange: (value: number) => void;
}) {
	const ticks = () => Array.from({ length: props.stops ?? 0 }, (_, idx) => idx);

	return (
		<View class="w-[200px] gap-1">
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
				indicatorClass="h-1 rounded-[8px] bg-input"
				rangeClass="rounded-[8px] bg-primary"
				thumbClass="h-4 w-4 rounded-[12px] border border-border bg-primary-foreground transition-transform duration-100 hover:scale-105 active:scale-110 motion-reduce:hover:scale-100 motion-reduce:active:scale-100"
				thumbStyle={easeStyle()}
			/>
			<If when={ticks().length > 0}>
				<View class="flex-row items-center justify-between px-2">
					<Each of={ticks()} key="index">
						{() => <View class="h-1 w-1 rounded-[8px] bg-input" />}
					</Each>
				</View>
			</If>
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
			? "按下快捷键… (Esc 取消)"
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
			recDotOpacity.set(1);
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
					accessibilityLabel={`录制快捷键：${props.label}`}
					onPress={() => {
						if (isRecording()) {
							cancelShortcutRecording();
						} else {
							startShortcutRecording(props.settingKey);
						}
					}}
					class="h-8 min-w-[104px] flex-row items-center justify-center gap-1.5 rounded-[8px] border bg-card px-3 transition-all duration-150 hover:bg-secondary/60 active:scale-[0.97] motion-reduce:active:scale-100"
					classList={{
						"border-primary": isRecording(),
						"border-border": !isRecording(),
					}}
					style={easeStyle()}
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
							"text-muted-foreground": !isRecording(),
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

function SettingClearHistory() {
	const pendingOpacity = createAnimatedValue(1);

	effect(() => {
		if (!clearHistoryPending()) {
			pendingOpacity.set(1);
			return;
		}
		return startPulse(pendingOpacity, 0.45, 550);
	});

	return (
		<View class="flex-row items-center gap-2">
			<SettingSelect
				value={clearHistoryRange()}
				label="清空范围"
				options={CLEAR_HISTORY_RANGE_OPTIONS}
				onChange={(value) => clearHistoryRange.set(value as ClearHistoryRange)}
			/>
			<Button
				accessibilityLabel="连收藏一起清空"
				onPress={() => clearHistoryIncludePinned.update((prev) => !prev)}
				class="h-8 flex-row items-center rounded-[8px] border px-3 transition-all duration-150 active:scale-[0.97] motion-reduce:active:scale-100"
				classList={{
					"border-primary bg-primary/10": clearHistoryIncludePinned(),
					"border-border bg-card hover:bg-secondary/60":
						!clearHistoryIncludePinned(),
				}}
				style={easeStyle()}
			>
				<Text
					class="-translate-y-[0.5px] text-[14px] leading-5 transition-colors duration-150"
					classList={{
						"font-medium text-primary": clearHistoryIncludePinned(),
						"font-normal text-muted-foreground": !clearHistoryIncludePinned(),
					}}
					style={easeStyle()}
				>
					含收藏
				</Text>
			</Button>
			<Button
				disabled={clearHistoryPending()}
				accessibilityLabel="清空历史"
				onPress={() => {
					void clearHistoryNow();
				}}
				class="h-8 flex-row items-center justify-center gap-1 rounded-[8px] border border-border bg-card px-3 transition-all duration-150 hover:bg-secondary/60 active:scale-[0.97] active:opacity-80 disabled:opacity-50 disabled:active:scale-100 motion-reduce:active:scale-100"
				style={easeStyle()}
			>
				<If when={clearHistoryCompleted() && !clearHistoryPending()}>
					<ConfirmationCheck color="#2f8f5b" size={14} />
				</If>
				<Text
					class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-foreground"
					style={{ opacity: pendingOpacity }}
				>
					{clearHistoryPending()
						? "清空中…"
						: clearHistoryCompleted()
							? "已清空"
							: "清空历史"}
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
			dotOpacity.set(1);
			return;
		}
		return startPulse(dotOpacity, 0.35, 950);
	});

	return (
		<View class="flex-row items-center gap-2">
			<If when={stalePermissionHintVisible()}>
				<Button
					testID="settings-copy-tcc"
					accessibilityLabel="复制重置命令"
					onPress={() => {
						void copyTccResetCommand();
					}}
					class="h-8 flex-row items-center justify-center gap-1 rounded-[8px] border border-border bg-card px-3 transition-all duration-150 hover:bg-secondary/60 active:scale-[0.97] motion-reduce:active:scale-100"
					style={easeStyle()}
				>
					<If when={tccCommandCopied()}>
						<ConfirmationCheck color="#2f8f5b" size={13} />
					</If>
					<Text class="-translate-y-[0.5px] text-[12px] leading-4 font-medium text-foreground">
						{tccCommandCopied() ? "已复制重置命令" : "复制重置命令"}
					</Text>
				</Button>
			</If>
			<View
				testID="settings-accessibility-status"
				class="h-8 flex-row items-center gap-2 rounded-[8px] border border-border bg-card px-3 transition-colors duration-200"
				style={easeStyle()}
			>
				<View
					class="h-2 w-2 rounded-full transition-colors duration-200"
					classList={{
						"bg-[#2f8f5b]": isAccessibilityStatusGranted(),
						"bg-primary": isAccessibilityStatusDenied(),
						"bg-muted-foreground":
							!isAccessibilityStatusGranted() && !isAccessibilityStatusDenied(),
					}}
					style={{
						...easeStyle(),
						opacity: dotOpacity,
					}}
				/>
				<Text
					class="-translate-y-[0.5px] text-[14px] leading-5 font-medium transition-colors duration-150"
					classList={{
						"text-foreground":
							isAccessibilityStatusGranted() || isAccessibilityStatusDenied(),
						"text-muted-foreground":
							!isAccessibilityStatusGranted() && !isAccessibilityStatusDenied(),
					}}
					style={easeStyle()}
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
			accessibilityLabel="按住图标拖入辅助功能列表"
			onPressDown={() => triggerAppIconDrag()}
			class="h-9 flex-row items-center gap-2 rounded-[8px] border border-border bg-card px-3 transition-all duration-150 hover:bg-secondary/60 active:scale-[0.97] active:opacity-85 motion-reduce:active:scale-100"
			style={easeStyle()}
		>
			<Image src={appIcon} style={{ width: 20, height: 20, borderRadius: 4 }} />
			<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-foreground">
				按住拖入列表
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
	| { kind: "clear-history" }
	| { kind: "accessibility-status" }
	| { kind: "accessibility-drag" }
> {
	return (
		row.kind !== "action" &&
		row.kind !== "usage" &&
		row.kind !== "clear-history" &&
		row.kind !== "accessibility-status" &&
		row.kind !== "accessibility-drag"
	);
}

export function SettingRow(props: { row: SettingRowDef }) {
	const row = props.row;
	const modified = () =>
		hasSettingKey(row) ? isSettingModified(row.key) : false;

	return (
		<View
			class="group min-h-11 flex-row items-center justify-between gap-4 rounded-[8px] px-3 py-1 transition-colors duration-150 hover:bg-secondary/70"
			style={easeStyle()}
		>
			<View class="flex-1 flex-row items-center gap-2">
				<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-normal text-foreground">
					{row.label}
				</Text>
				<If when={modified() && hasSettingKey(row)}>
					<Button
						accessibilityLabel={`恢复默认：${row.label}`}
						onPress={() => {
							if (hasSettingKey(row)) {
								resetSetting(row.key);
							}
						}}
						class="scale-90 rounded-[8px] p-1 opacity-0 transition-all duration-150 group-hover:scale-100 group-hover:opacity-100 group-focus-within:scale-100 group-focus-within:opacity-100 hover:bg-secondary active:scale-90 motion-reduce:scale-100 motion-reduce:active:scale-100"
						style={easeStyle()}
					>
						<Reicon name="reset" color={token("muted-foreground")} />
					</Button>
				</If>
			</View>

			{row.kind === "switch" && (
				<SettingSwitch
					checked={settingsValues()[row.key]}
					label={row.label}
					onChange={(checked) => updateSetting(row.key, checked)}
				/>
			)}

			{row.kind === "select" && (
				<SettingSelect
					value={settingsValues()[row.key]}
					label={row.label}
					options={row.options}
					onChange={(value) => updateSetting(row.key, value)}
				/>
			)}

			{row.kind === "number" && (
				<SettingNumber
					value={settingsValues()[row.key]}
					label={row.label}
					min={row.min}
					max={row.max}
					step={row.step}
					onChange={(value) => updateSetting(row.key, value)}
				/>
			)}

			{row.kind === "slider" && (
				<SettingSlider
					value={settingsValues()[row.key]}
					label={row.label}
					min={row.min}
					max={row.max}
					step={row.step}
					stops={row.stops}
					onChange={(value) => updateSetting(row.key, value)}
				/>
			)}

			{row.kind === "shortcut" && (
				<SettingShortcut settingKey={row.key} label={row.label} />
			)}

			{row.kind === "usage" && (
				<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-normal tabular-nums text-muted-foreground">
					{storeUsageLabel()}
				</Text>
			)}

			{row.kind === "clear-history" && <SettingClearHistory />}

			{row.kind === "accessibility-status" && <SettingAccessibilityStatus />}

			{row.kind === "accessibility-drag" && <SettingAccessibilityDrag />}

			{row.kind === "action" && (
				<Button
					accessibilityLabel={row.buttonLabel}
					onPress={() => runSettingsAction(row.id)}
					class="h-8 items-center justify-center rounded-[8px] px-3 transition-all duration-150 active:scale-[0.97] active:opacity-85 motion-reduce:active:scale-100"
					classList={{
						"bg-primary hover:opacity-90": row.emphasis === "primary",
						"border border-border bg-card hover:bg-secondary/60":
							row.emphasis !== "primary",
					}}
					style={easeStyle()}
				>
					<Text
						class="-translate-y-[0.5px] text-[14px] leading-5 font-medium"
						classList={{
							"text-primary-foreground": row.emphasis === "primary",
							"text-foreground": row.emphasis !== "primary",
						}}
					>
						{row.buttonLabel}
					</Text>
				</Button>
			)}
		</View>
	);
}
