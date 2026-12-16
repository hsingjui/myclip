import { Text, token, View } from "nsh";
import { Button, NumberInput, Select, Slider, Switch } from "nsh/base";
import type { SelectOption, SettingRowDef } from "../core/settings";
import {
	isSettingModified,
	resetSetting,
	settingsValues,
	updateSetting,
} from "../core/settings";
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

export function SettingRow(props: { row: SettingRowDef }) {
	const row = props.row;
	const modified = () =>
		row.kind === "action" ? false : isSettingModified(row.key);

	return (
		<View class="group min-h-11 flex-row items-center justify-between gap-4 rounded-[8px] px-3 py-1 transition-colors duration-150 hover:bg-secondary/70">
			<View class="flex-1 flex-row items-center gap-2">
				<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-normal text-foreground">
					{row.label}
				</Text>
				<If when={modified() && row.kind !== "action"}>
					<Button
						accessibilityLabel={`恢复默认：${row.label}`}
						onPress={() => {
							if (row.kind !== "action") {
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
				<View class="h-8 items-center justify-center rounded-[8px] border border-border bg-card px-3">
					<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-muted-foreground">
						{settingsValues()[row.key]}
					</Text>
				</View>
			)}

			{row.kind === "action" && (
				<Button
					accessibilityLabel={row.buttonLabel}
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
