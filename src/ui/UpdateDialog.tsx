import {
	cleanup,
	colorScheme,
	createAnimatedValue,
	createMotion,
	effect,
	Image,
	platform,
	reduceMotion,
	Scroll,
	Text,
	token,
	View,
} from "nsh";
import { Button, Dialog } from "nsh/base";
import { t } from "nsh/i18n";
import type { BoxShadowLayer } from "nsh/types";
import appIcon from "../../assets/icon.svg";
import {
	type AppUpdater,
	createReleaseNotes,
	formatUpdateMegabytes,
} from "../core/updater";
import { Reicon } from "./Icon";
import { DURATION_MICRO, easeStyle, jump, playEnter } from "./motion";

interface UpdateDialogPalette {
	backdrop: string;
	shadow: BoxShadowLayer[];
	controlShadow: BoxShadowLayer[];
	nightlyBg: string;
	nightlyBorder: string;
	errorBg: string;
	errorBorder: string;
}

const UPDATE_DIALOG_PALETTE: Record<"light" | "dark", UpdateDialogPalette> = {
	light: {
		backdrop: "rgba(0, 0, 0, 0.32)",
		shadow: [
			{ x: 0, y: 18, blur: 40, color: "rgba(0, 0, 0, 0.18)" },
			{ x: 0, y: 4, blur: 12, color: "rgba(0, 0, 0, 0.08)" },
		],
		controlShadow: [{ x: 0, y: 1, blur: 2, color: "rgba(0, 0, 0, 0.05)" }],
		nightlyBg: "rgba(0, 122, 255, 0.1)",
		nightlyBorder: "rgba(0, 122, 255, 0.24)",
		errorBg: "rgba(220, 38, 38, 0.08)",
		errorBorder: "rgba(220, 38, 38, 0.22)",
	},
	dark: {
		backdrop: "rgba(0, 0, 0, 0.56)",
		shadow: [
			{ x: 0, y: 20, blur: 48, color: "rgba(0, 0, 0, 0.52)" },
			{ x: 0, y: 4, blur: 14, color: "rgba(0, 0, 0, 0.32)" },
		],
		controlShadow: [{ x: 0, y: 1, blur: 2, color: "rgba(0, 0, 0, 0.28)" }],
		nightlyBg: "rgba(10, 132, 255, 0.16)",
		nightlyBorder: "rgba(10, 132, 255, 0.3)",
		errorBg: "rgba(239, 68, 68, 0.14)",
		errorBorder: "rgba(239, 68, 68, 0.3)",
	},
};

function updateDialogPalette(): UpdateDialogPalette {
	return UPDATE_DIALOG_PALETTE[colorScheme()];
}

export function UpdateDialog(props: { update: AppUpdater }) {
	const { update } = props;
	const panelMotion = createMotion({
		initial: { opacity: 0, scale: 0.96, translateY: 6 },
	});
	const progressRatio = createAnimatedValue(0);

	const releaseNotes = createReleaseNotes(
		update.availableVersion,
		update.releaseNotes,
		() => update.dialogOpen() && !update.previewMode(),
		{
			fetchReleaseNotes: update.fetchReleaseNotes,
			openUrl: update.openUrl,
		},
	);

	const downloading = () => update.status() === "downloading";
	const installing = () => update.status() === "installing";
	const readyToRestart = () => update.status() === "ready_to_restart";
	const busy = () => downloading() || installing();
	const progress = () => update.downloadProgress();
	const showDownloadSize = () =>
		downloading() && (progress() !== null || update.downloadedBytes() > 0);
	const isNightly = () => update.availableChannel() === "nightly";

	effect(() => {
		if (update.dialogOpen()) {
			playEnter(panelMotion, {
				fromOpacity: 0,
				fromScale: 0.96,
				fromY: 6,
				duration: DURATION_MICRO,
			});
		}
	});

	effect(() => {
		const pct = progress();
		const next = pct === null ? 0 : Math.min(1, Math.max(0, pct / 100));
		if (reduceMotion()) {
			jump(progressRatio, next);
		} else {
			void progressRatio.timing(next, { duration: 160 });
		}
	});

	cleanup(() => {
		panelMotion.stop();
	});

	const primaryLabel = () => {
		if (installing()) {
			return t("about.installing");
		}
		if (downloading()) {
			return t("about.downloading");
		}
		if (readyToRestart()) {
			return t("about.restartNow");
		}
		if (update.status() === "error") {
			return t("about.retry");
		}
		if (!update.canInstall()) {
			return t("about.goToDownload");
		}
		return t("about.downloadInstall");
	};

	const closeLabel = () =>
		readyToRestart() ? t("about.restartLater") : t("about.close");

	return (
		<Dialog
			testID="update-dialog"
			backdropTestID="update-dialog-backdrop"
			open={update.dialogOpen()}
			animation="fade"
			closeOnEscape
			closeOnBackdropPress
			accessibilityLabel={t("about.updateDialogTitle")}
			onOpenChange={(event) => {
				update.setDialogOpen(event.open);
			}}
			backdropStyle={{ backgroundColor: updateDialogPalette().backdrop }}
			class="flex-1 items-center justify-center p-6"
			style={{ pointerEvents: "box-none" }}
		>
			<View
				testID="update-dialog-card"
				class="w-[460px] max-w-full overflow-hidden rounded-[14px] border border-border/80 bg-popover"
				style={{
					...panelMotion.style,
					boxShadow: updateDialogPalette().shadow,
				}}
			>
				<View class="flex-row items-center gap-3.5 px-5 pt-5 pb-4">
					<Image src={appIcon} style={{ width: 44, height: 44 }} />
					<View class="min-w-0 flex-1 gap-1">
						<View class="flex-row items-center gap-2">
							<Text
								testID="update-dialog-title"
								class="text-[15px] leading-5 font-semibold text-popover-foreground"
							>
								{t("about.updateDialogTitle")}
							</Text>
							<If when={isNightly()}>
								<View
									class="rounded-full border px-2 py-0.5"
									style={{
										backgroundColor: updateDialogPalette().nightlyBg,
										borderColor: updateDialogPalette().nightlyBorder,
									}}
								>
									<Text class="text-[11px] leading-3.5 font-medium text-primary">
										{t("about.nightlyBadge")}
									</Text>
								</View>
							</If>
						</View>
						<Text
							testID="update-dialog-description"
							class="text-[13px] leading-5 text-muted-foreground"
						>
							{t("about.updateDialogDescription", {
								version: update.availableVersion() ?? "",
								current: update.currentVersion,
							})}
						</Text>
					</View>
				</View>

				<View class="flex-row items-center justify-between border-y border-border/60 bg-muted/50 px-5 py-2">
					<Text class="text-[12px] leading-4 font-medium text-muted-foreground">
						{t("about.releaseNotes")}
					</Text>
					<If when={!update.previewMode()}>
						<Button
							testID="update-dialog-github-releases"
							accessibilityLabel="GitHub Releases"
							onPress={() => releaseNotes.openRelease()}
							class="h-7 flex-row items-center gap-1 rounded-[6px] px-2 transition-colors duration-150 hover:bg-secondary/60 active:bg-secondary"
							style={easeStyle()}
						>
							<Text class="text-[12px] leading-4 font-medium text-muted-foreground">
								GitHub Releases
							</Text>
							<Reicon
								name="arrow-up-right"
								color={token("muted-foreground")}
								size={12}
								boxClass="h-3.5 w-3.5"
							/>
						</Button>
					</If>
				</View>

				<Scroll
					testID="update-dialog-notes"
					class="h-[220px]"
					contentClass="px-5 py-4"
					bounces={platform.os !== "macos"}
				>
					<If
						when={update.previewMode()}
						else={
							<View class="gap-2">
								<If when={releaseNotes.loading()}>
									<Text class="text-[13px] leading-5 text-muted-foreground">
										{t("about.releaseNotesLoading")}
									</Text>
								</If>
								<If when={releaseNotes.failed()}>
									<Text class="text-[13px] leading-5 text-muted-foreground">
										{t("about.releaseNotesUnavailable")}
									</Text>
								</If>
								<If
									when={releaseNotes.notes()}
									else={
										<If
											when={!releaseNotes.loading() && !releaseNotes.failed()}
										>
											<Text class="text-[13px] leading-5 text-muted-foreground">
												{t("about.releaseNotesEmpty")}
											</Text>
										</If>
									}
								>
									{(notes) => (
										<Text class="text-[13px] leading-5 text-popover-foreground">
											{notes()}
										</Text>
									)}
								</If>
							</View>
						}
					>
						<Text class="text-[13px] leading-5 text-muted-foreground">
							{t("about.updatePreviewOnly")}
						</Text>
					</If>
				</Scroll>

				<View class="gap-3 border-t border-border/60 px-5 py-4">
					<If when={busy()}>
						<View testID="update-dialog-progress" class="gap-1.5">
							<View class="flex-row items-center justify-between gap-2">
								<Text class="text-[12px] leading-4 text-muted-foreground">
									{installing()
										? t("about.installing")
										: t("about.downloading")}
								</Text>
								<If when={downloading() && progress() !== null}>
									<Text
										testID="update-dialog-percent"
										class="text-[12px] leading-4 font-medium tabular-nums text-foreground"
									>
										{`${progress()}%`}
									</Text>
								</If>
							</View>
							<If when={downloading() && progress() !== null}>
								<View
									role="progressbar"
									accessibilityLabel={t("about.downloadingPercent", {
										percent: progress() ?? 0,
									})}
									class="h-1.5 w-full overflow-hidden rounded-full bg-muted"
								>
									<View
										class="h-full w-full rounded-full bg-primary"
										style={{
											transformOrigin: "left center",
											transform: [{ scaleX: progressRatio }],
										}}
									/>
								</View>
							</If>
							<If when={showDownloadSize()}>
								<Text
									testID="update-dialog-size"
									class="text-[12px] leading-4 tabular-nums text-muted-foreground"
								>
									{() => {
										const downloaded = formatUpdateMegabytes(
											update.downloadedBytes(),
										);
										const totalBytes = update.downloadTotalBytes();
										return totalBytes
											? `${downloaded} / ${formatUpdateMegabytes(totalBytes)}`
											: downloaded;
									}}
								</Text>
							</If>
							<Text class="text-[12px] leading-4 text-muted-foreground">
								{t("about.updateBackgroundHint")}
							</Text>
						</View>
					</If>

					<If when={update.error()}>
						{(errorText) => (
							<View
								testID="update-dialog-error"
								role="alert"
								class="rounded-[10px] border px-3 py-2"
								style={{
									backgroundColor: updateDialogPalette().errorBg,
									borderColor: updateDialogPalette().errorBorder,
								}}
							>
								<Text class="text-[12px] leading-4 text-destructive">
									{errorText()}
								</Text>
							</View>
						)}
					</If>

					<If when={readyToRestart()}>
						<Text
							testID="update-dialog-ready"
							class="text-[12px] leading-4 text-muted-foreground"
						>
							{t("about.updateReadyToRestart")}
						</Text>
					</If>

					<View class="flex-row items-center justify-end gap-2">
						<Button
							testID="update-dialog-close"
							accessibilityLabel={closeLabel()}
							onPress={() => update.setDialogOpen(false)}
							class="h-8 items-center justify-center rounded-[8px] border border-border/80 bg-card px-3.5 transition-all duration-150 hover:border-border hover:bg-secondary/50 active:scale-[0.97] motion-reduce:active:scale-100"
							style={{
								...easeStyle(),
								boxShadow: updateDialogPalette().controlShadow,
							}}
						>
							<Text class="-translate-y-[0.5px] text-[13px] leading-5 font-medium text-foreground">
								{closeLabel()}
							</Text>
						</Button>

						<If
							when={
								update.status() === "available" &&
								update.canInstall() &&
								!update.previewMode()
							}
						>
							<Button
								testID="update-dialog-install-on-quit"
								accessibilityLabel={t("about.installOnQuit")}
								disabled={busy()}
								onPress={() => {
									void update.installUpdate({ onQuit: true });
								}}
								class="h-8 items-center justify-center rounded-[8px] border border-border/80 bg-card px-3.5 transition-all duration-150 hover:border-border hover:bg-secondary/50 active:scale-[0.97] disabled:opacity-50 motion-reduce:active:scale-100"
								style={{
									...easeStyle(),
									boxShadow: updateDialogPalette().controlShadow,
								}}
							>
								<Text class="-translate-y-[0.5px] text-[13px] leading-5 font-medium text-foreground">
									{t("about.installOnQuit")}
								</Text>
							</Button>
						</If>

						<Button
							testID="update-dialog-install"
							accessibilityLabel={primaryLabel()}
							disabled={busy()}
							onPress={() => {
								void update.installUpdate();
							}}
							class="h-8 items-center justify-center rounded-[8px] bg-primary px-3.5 transition-all duration-150 hover:opacity-90 active:scale-[0.97] active:opacity-85 disabled:opacity-50 motion-reduce:active:scale-100"
							style={easeStyle()}
						>
							<Text class="-translate-y-[0.5px] text-[13px] leading-5 font-medium text-primary-foreground">
								{primaryLabel()}
							</Text>
						</Button>
					</View>
				</View>
			</View>
		</Dialog>
	);
}
