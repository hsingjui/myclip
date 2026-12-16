import { Image, Text, token, View } from "nsh";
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
			thumbClass="h-4 w-4 rounded-[12px] bg-primary-foreground transition-transform duration-150 checked:translate-x-4"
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
				<View class="h-8 flex-row items-center gap-1 rounded-[8px] border border-border bg-card pr-2 pl-3 transition-colors duration-150 hover:bg-secondary/60">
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
			popupClass="min-w-[160px] rounded-[12px] border border-border bg-popover p-1"
			listClass="gap-1"
			itemClass="group flex-row items-center justify-between gap-4 rounded-[8px] px-3 py-2 text-[14px] leading-5 font-normal text-popover-foreground transition-colors duration-100 focus:bg-muted selected:font-medium"
			renderItem={(entry) => (
				<View class="flex-1 flex-row items-center justify-between gap-4">
					<Text class="-translate-y-[0.5px] text-[14px] leading-5 text-popover-foreground">
						{entry.title}
					</Text>
					<View class="opacity-0 group-selected:opacity-100">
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
			inputClass="w-16 text-right text-[14px] leading-5 font-normal tabular-nums text-foreground"
			controlsClass="h-8 w-5 justify-center opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"
			incrementButtonClass="h-4 w-5 items-center justify-center rounded-[8px] hover:bg-secondary disabled:opacity-30"
			decrementButtonClass="h-4 w-5 items-center justify-center rounded-[8px] hover:bg-secondary disabled:opacity-30"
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
				thumbClass="h-4 w-4 rounded-[12px] border border-border bg-primary-foreground transition-transform duration-100 hover:scale-105 active:scale-110"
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

function SettingShortcut(props: {
	settingKey: ShortcutSettingKey;
	label: string;
}) {
	const isRecording = () => recordingShortcutKey() === props.settingKey;
	const currentLabel = () =>
		isRecording()
			? "按下快捷键… (Esc 取消)"
			: displayShortcut(settingsValues()[props.settingKey]);

	return (
		<View class="flex-row items-center gap-2">
			<If when={shortcutConflict() !== null}>
				<Text class="text-[12px] leading-4 font-normal text-destructive">
					{shortcutConflict()}
				</Text>
			</If>
			<Button
				accessibilityLabel={`录制快捷键：${props.label}`}
				onPress={() => {
					if (isRecording()) {
						cancelShortcutRecording();
					} else {
						startShortcutRecording(props.settingKey);
					}
				}}
				class="h-8 min-w-[104px] items-center justify-center rounded-[8px] border bg-card px-3 transition-colors duration-150 hover:bg-secondary/60"
				classList={{
					"border-primary": isRecording(),
					"border-border": !isRecording(),
				}}
			>
				<Text
					class="-translate-y-[0.5px] text-[14px] leading-5 font-medium"
					classList={{
						"text-primary": isRecording(),
						"text-muted-foreground": !isRecording(),
					}}
				>
					{currentLabel()}
				</Text>
			</Button>
		</View>
	);
}

function SettingClearHistory() {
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
				class="h-8 flex-row items-center rounded-[8px] border px-3 transition-colors duration-150"
				classList={{
					"border-primary bg-primary/10": clearHistoryIncludePinned(),
					"border-border bg-card hover:bg-secondary/60":
						!clearHistoryIncludePinned(),
				}}
			>
				<Text
					class="-translate-y-[0.5px] text-[14px] leading-5"
					classList={{
						"font-medium text-primary": clearHistoryIncludePinned(),
						"font-normal text-muted-foreground": !clearHistoryIncludePinned(),
					}}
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
				class="h-8 items-center justify-center rounded-[8px] border border-border bg-card px-3 transition-colors duration-150 hover:bg-secondary/60 active:opacity-80 disabled:opacity-40"
			>
				<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-foreground">
					{clearHistoryPending() ? "清空中…" : "清空历史"}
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
	return (
		<View class="flex-row items-center gap-2">
			<If when={stalePermissionHintVisible()}>
				<Button
					testID="settings-copy-tcc"
					accessibilityLabel="复制重置命令"
					onPress={() => {
						void copyTccResetCommand();
					}}
					class="h-8 items-center justify-center rounded-[8px] border border-border bg-card px-3 transition-colors duration-150 hover:bg-secondary/60"
				>
					<Text class="-translate-y-[0.5px] text-[12px] leading-4 font-medium text-foreground">
						{tccCommandCopied() ? "已复制重置命令" : "复制重置命令"}
					</Text>
				</Button>
			</If>
			<View
				testID="settings-accessibility-status"
				class="h-8 flex-row items-center gap-2 rounded-[8px] border border-border bg-card px-3"
			>
				<View
					class="h-2 w-2 rounded-full"
					classList={{
						"bg-[#2f8f5b]": isAccessibilityStatusGranted(),
						"bg-primary": isAccessibilityStatusDenied(),
						"bg-muted-foreground":
							!isAccessibilityStatusGranted() && !isAccessibilityStatusDenied(),
					}}
				/>
				<Text
					class="-translate-y-[0.5px] text-[14px] leading-5 font-medium"
					classList={{
						"text-foreground":
							isAccessibilityStatusGranted() || isAccessibilityStatusDenied(),
						"text-muted-foreground":
							!isAccessibilityStatusGranted() && !isAccessibilityStatusDenied(),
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
			accessibilityLabel="按住图标拖入辅助功能列表"
			onPressDown={() => triggerAppIconDrag()}
			class="h-9 flex-row items-center gap-2 rounded-[8px] border border-border bg-card px-3 transition-colors duration-150 hover:bg-secondary/60 active:opacity-80"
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
		<View class="group min-h-11 flex-row items-center justify-between gap-4 rounded-[8px] px-3 py-1 transition-colors duration-150 hover:bg-secondary/70">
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
						class="rounded-[8px] p-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-secondary"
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
					class="h-8 items-center justify-center rounded-[8px] px-3 transition-colors duration-150 active:opacity-80"
					classList={{
						"bg-primary hover:opacity-90": row.emphasis === "primary",
						"border border-border bg-card hover:bg-secondary/60":
							row.emphasis !== "primary",
					}}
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
