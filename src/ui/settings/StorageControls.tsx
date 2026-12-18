import { createAnimatedValue, effect, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import {
	clearHistoryIncludePinned,
	clearHistoryRange,
	clearHistoryStatus,
	pruneHistoryDoneLabel,
	pruneHistoryStatus,
	pruneIncludePinned,
	requestClearHistoryConfirm,
	requestPruneHistoryConfirm,
} from "../../core/settings";
import type { ClearHistoryRange } from "../../core/settingsStorage";
import { Reicon } from "../Icon";
import { easeStyle, jump, startPulse } from "../motion";
import { ConfirmationCheck, controlPalette, SettingSelect } from "./controls";
import { getClearHistoryRangeOptions } from "./schema";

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

export function SettingPruneHistory() {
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

export function SettingClearHistory() {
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
