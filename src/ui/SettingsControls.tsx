import { Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import {
	isSettingModified,
	resetSetting,
	runSettingsAction,
	settingsValues,
	storeUsageLabel,
	updateSetting,
} from "../core/settings";
import { Reicon } from "./Icon";
import { easeStyle } from "./motion";
import {
	controlPalette,
	SettingNumber,
	SettingSelect,
	SettingShortcut,
	SettingSlider,
	SettingSwitch,
} from "./settings/controls";
import {
	SettingAccessibilityDrag,
	SettingAccessibilityStatus,
	SettingOnboardingPreview,
} from "./settings/PermissionsControls";
import type { SettingRowDef } from "./settings/schema";
import {
	SettingClearHistory,
	SettingPruneHistory,
} from "./settings/StorageControls";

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
	| { kind: "onboarding-preview" }
> {
	return (
		row.kind !== "action" &&
		row.kind !== "usage" &&
		row.kind !== "prune-history" &&
		row.kind !== "clear-history" &&
		row.kind !== "accessibility-status" &&
		row.kind !== "accessibility-drag" &&
		row.kind !== "onboarding-preview"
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

			{kind === "onboarding-preview" && <SettingOnboardingPreview />}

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
