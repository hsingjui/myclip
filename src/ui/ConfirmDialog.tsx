import { cleanup, colorScheme, createMotion, effect, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { t } from "nsh/i18n";
import type { BoxShadowLayer } from "nsh/types";
import { DURATION_MICRO, easeStyle, playEnter } from "./motion";

export interface ConfirmDialogProps {
	open: boolean;
	title: string;
	description: string;
	details?: readonly string[];
	warning?: string;
	confirmLabel?: string;
	cancelLabel?: string;
	destructive?: boolean;
	onConfirm: () => void;
	onCancel: () => void;
}

interface DialogPalette {
	backdrop: string;
	shadow: BoxShadowLayer[];
	controlShadow: BoxShadowLayer[];
	warningBg: string;
	warningBorder: string;
}

const DIALOG_PALETTE: Record<"light" | "dark", DialogPalette> = {
	light: {
		backdrop: "rgba(0, 0, 0, 0.32)",
		shadow: [
			{ x: 0, y: 18, blur: 40, color: "rgba(0, 0, 0, 0.18)" },
			{ x: 0, y: 4, blur: 12, color: "rgba(0, 0, 0, 0.08)" },
		],
		controlShadow: [{ x: 0, y: 1, blur: 2, color: "rgba(0, 0, 0, 0.05)" }],
		warningBg: "rgba(220, 38, 38, 0.08)",
		warningBorder: "rgba(220, 38, 38, 0.22)",
	},
	dark: {
		backdrop: "rgba(0, 0, 0, 0.56)",
		shadow: [
			{ x: 0, y: 20, blur: 48, color: "rgba(0, 0, 0, 0.52)" },
			{ x: 0, y: 4, blur: 14, color: "rgba(0, 0, 0, 0.32)" },
		],
		controlShadow: [{ x: 0, y: 1, blur: 2, color: "rgba(0, 0, 0, 0.28)" }],
		warningBg: "rgba(239, 68, 68, 0.14)",
		warningBorder: "rgba(239, 68, 68, 0.3)",
	},
};

function dialogPalette(): DialogPalette {
	return DIALOG_PALETTE[colorScheme()];
}

export function ConfirmDialog(props: ConfirmDialogProps) {
	const panelMotion = createMotion({
		initial: { opacity: 0, scale: 0.96, translateY: 6 },
	});

	effect(() => {
		if (props.open) {
			playEnter(panelMotion, {
				fromOpacity: 0,
				fromScale: 0.96,
				fromY: 6,
				duration: DURATION_MICRO,
			});
		}
	});

	cleanup(() => {
		panelMotion.stop();
	});

	const confirmLabel = () => props.confirmLabel ?? t("common.confirm");
	const cancelLabel = () => props.cancelLabel ?? t("common.cancel");
	const details = () => props.details ?? [];

	return (
		<Dialog
			testID="confirm-dialog"
			backdropTestID="confirm-dialog-backdrop"
			open={props.open}
			role="alertdialog"
			animation="fade"
			closeOnEscape
			closeOnBackdropPress
			accessibilityLabel={props.title}
			accessibilityDescription={props.description}
			onOpenChange={(event) => {
				if (!event.open) {
					props.onCancel();
				}
			}}
			backdropStyle={{ backgroundColor: dialogPalette().backdrop }}
			class="flex-1 items-center justify-center p-6"
			style={{ pointerEvents: "box-none" }}
		>
			<View
				testID="confirm-dialog-card"
				class="w-[400px] max-w-full gap-4 rounded-[14px] border border-border/80 bg-popover p-5"
				style={{
					...panelMotion.style,
					boxShadow: dialogPalette().shadow,
				}}
			>
				<View class="gap-1.5">
					<Text
						testID="confirm-dialog-title"
						class="text-[15px] leading-5 font-semibold text-popover-foreground"
					>
						{props.title}
					</Text>
					<Text
						testID="confirm-dialog-description"
						class="text-[13px] leading-5 text-muted-foreground"
					>
						{props.description}
					</Text>
				</View>

				<If when={details().length > 0}>
					<View
						testID="confirm-dialog-details"
						class="gap-1 rounded-[10px] border border-border/60 bg-muted/70 px-3 py-2.5"
					>
						<Each of={details()}>
							{(line) => (
								<Text class="text-[12px] leading-4 text-foreground/90">
									{line()}
								</Text>
							)}
						</Each>
					</View>
				</If>

				<If when={props.warning}>
					{(warning) => (
						<View
							testID="confirm-dialog-warning"
							class="rounded-[10px] border px-3 py-2"
							style={{
								backgroundColor: dialogPalette().warningBg,
								borderColor: dialogPalette().warningBorder,
							}}
						>
							<Text class="text-[12px] leading-4 font-medium text-destructive">
								{warning()}
							</Text>
						</View>
					)}
				</If>

				<View class="flex-row items-center justify-end gap-2 pt-1">
					<Button
						testID="confirm-dialog-cancel"
						accessibilityLabel={cancelLabel()}
						onPress={props.onCancel}
						class="h-8 items-center justify-center rounded-[8px] border border-border/80 bg-card px-3.5 transition-all duration-150 hover:border-border hover:bg-secondary/50 active:scale-[0.97] motion-reduce:active:scale-100"
						style={{
							...easeStyle(),
							boxShadow: dialogPalette().controlShadow,
						}}
					>
						<Text class="-translate-y-[0.5px] text-[13px] leading-5 font-medium text-foreground">
							{cancelLabel()}
						</Text>
					</Button>
					<Button
						testID="confirm-dialog-confirm"
						accessibilityLabel={confirmLabel()}
						onPress={props.onConfirm}
						class="h-8 items-center justify-center rounded-[8px] px-3.5 transition-all duration-150 hover:opacity-90 active:scale-[0.97] active:opacity-85 motion-reduce:active:scale-100"
						classList={{
							"bg-destructive": Boolean(props.destructive),
							"bg-primary": !props.destructive,
						}}
						style={easeStyle()}
					>
						<Text class="-translate-y-[0.5px] text-[13px] leading-5 font-medium text-primary-foreground">
							{confirmLabel()}
						</Text>
					</Button>
				</View>
			</View>
		</Dialog>
	);
}
