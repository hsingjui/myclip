import {
	cleanup,
	colorScheme,
	createMotion,
	Image,
	Text,
	token,
	View,
} from "nsh";
import { Button, Switch } from "nsh/base";
import { t } from "nsh/i18n";
import type { BoxShadowLayer } from "nsh/types";
import appIcon from "../../assets/icon.svg";
import {
	type AboutLinkItem,
	formatPlatformSummary,
	formatVersionDetail,
	getAboutMetadata,
	getAboutProjectLinks,
	openAboutUrl,
	openDataDirectory,
	openLogDirectory,
} from "../core/about";
import { type AppUpdater, getAppUpdater } from "../core/updater";
import { Reicon } from "./Icon";
import { easeStyle, playEnter, switchThumbTiming } from "./motion";

interface AboutPalette {
	controlShadow: BoxShadowLayer[];
	thumbShadow: BoxShadowLayer[];
	updateBadgeBg: string;
}

const ABOUT_PALETTE: Record<"light" | "dark", AboutPalette> = {
	light: {
		controlShadow: [{ x: 0, y: 1, blur: 2, color: "rgba(0, 0, 0, 0.05)" }],
		thumbShadow: [
			{ x: 0, y: 1, blur: 3, color: "rgba(0, 0, 0, 0.2)" },
			{ x: 0, y: 0.5, blur: 1, color: "rgba(0, 0, 0, 0.1)" },
		],
		updateBadgeBg: "rgba(0, 122, 255, 0.1)",
	},
	dark: {
		controlShadow: [{ x: 0, y: 1, blur: 2, color: "rgba(0, 0, 0, 0.28)" }],
		thumbShadow: [
			{ x: 0, y: 1, blur: 3, color: "rgba(0, 0, 0, 0.4)" },
			{ x: 0, y: 0.5, blur: 1, color: "rgba(0, 0, 0, 0.2)" },
		],
		updateBadgeBg: "rgba(10, 132, 255, 0.16)",
	},
};

function aboutPalette(): AboutPalette {
	return ABOUT_PALETTE[colorScheme()];
}

function DirectoryRow(props: {
	label: string;
	accessibilityLabel: string;
	testID: string;
	onOpen: () => void;
}) {
	return (
		<View>
			<View class="mx-4 h-px bg-border/50" />
			<View class="min-h-12 flex-row items-center justify-between gap-4 px-4 py-2">
				<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-foreground">
					{props.label}
				</Text>
				<Button
					testID={props.testID}
					accessibilityLabel={props.accessibilityLabel}
					onPress={props.onOpen}
					class="h-8 shrink-0 items-center justify-center rounded-[8px] border border-border/80 bg-card px-3 transition-all duration-150 hover:border-border hover:bg-secondary/50 active:scale-[0.97] motion-reduce:active:scale-100"
					style={{
						...easeStyle(),
						boxShadow: aboutPalette().controlShadow,
					}}
				>
					<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-foreground">
						{t("about.open")}
					</Text>
				</Button>
			</View>
		</View>
	);
}

function AboutLinkGroup(props: {
	title: string;
	items: readonly AboutLinkItem[];
	testIdPrefix: string;
}) {
	return (
		<View class="gap-3">
			<Text class="px-1 text-[14px] leading-5 font-medium text-muted-foreground">
				{props.title}
			</Text>
			<View class="overflow-hidden rounded-[12px] border border-border/60 bg-muted/70">
				<Each of={props.items} key={(item) => item.id}>
					{(item, index) => (
						<View>
							<If when={index() > 0}>
								<View class="mx-4 h-px bg-border/50" />
							</If>
							<Button
								testID={`${props.testIdPrefix}-${item().id}`}
								accessibilityLabel={item().label}
								onPress={() => {
									void openAboutUrl(item().url);
								}}
								class="min-h-12 flex-row items-center justify-between gap-4 px-4 py-2 transition-colors duration-150 hover:bg-secondary/50 active:bg-secondary/80"
								style={easeStyle()}
							>
								<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-foreground">
									{item().label}
								</Text>
								<View class="flex-row items-center gap-2">
									<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-normal text-muted-foreground">
										{item().displayUrl}
									</Text>
									<Reicon
										name="arrow-up-right"
										color={token("muted-foreground")}
										size={14}
										boxClass="h-4 w-4"
									/>
								</View>
							</Button>
						</View>
					)}
				</Each>
			</View>
		</View>
	);
}

function AboutUpdatesGroup(props: { update: AppUpdater }) {
	const { update } = props;
	const status = () => update.status();
	const progress = () => update.downloadProgress();

	const actionLabel = () => {
		switch (status()) {
			case "checking":
				return t("about.checking");
			case "downloading": {
				const pct = progress();
				return pct === null
					? t("about.downloading")
					: t("about.downloadingPercent", { percent: pct });
			}
			case "installing":
				return t("about.installing");
			case "ready_to_restart":
				return t("about.restartNow");
			case "available":
				return t("about.viewUpdate");
			default:
				return t("about.checkForUpdates");
		}
	};

	const handleUpdatePress = () => {
		const current = status();
		if (
			current === "available" ||
			current === "downloading" ||
			current === "installing" ||
			current === "ready_to_restart"
		) {
			update.setDialogOpen(true);
			return;
		}
		void update.checkForUpdates({ openDialog: true });
	};

	return (
		<View class="gap-3">
			<Text class="px-1 text-[14px] leading-5 font-medium text-muted-foreground">
				{t("about.updates")}
			</Text>
			<View class="overflow-hidden rounded-[12px] border border-border/60 bg-muted/70">
				<View class="min-h-12 flex-row items-center justify-between gap-4 px-4 py-2.5">
					<View class="min-w-0 flex-1 gap-0.5">
						<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-foreground">
							{t("about.checkForUpdates")}
						</Text>
						<If when={status() === "error" && update.error()}>
							{(errorText) => (
								<Text
									testID="about-update-error"
									class="text-[12px] leading-4 text-destructive"
								>
									{errorText()}
								</Text>
							)}
						</If>
					</View>

					<View class="flex-row items-center gap-2">
						<If when={status() === "latest"}>
							<Text
								testID="about-update-latest"
								class="-translate-y-[0.5px] text-[13px] leading-5 text-muted-foreground"
							>
								{t("about.latest")}
							</Text>
						</If>
						<If
							when={
								status() === "available" || status() === "ready_to_restart"
									? update.availableVersion()
									: null
							}
						>
							{(version) => (
								<View
									testID="about-update-available"
									class="rounded-full px-2.5 py-0.5"
									style={{ backgroundColor: aboutPalette().updateBadgeBg }}
								>
									<Text class="text-[12px] leading-4 font-medium tabular-nums text-primary">
										{t("about.availableBadge", { version: version() })}
									</Text>
								</View>
							)}
						</If>

						<Button
							testID="about-update-check"
							accessibilityLabel={actionLabel()}
							disabled={status() === "checking"}
							onPress={handleUpdatePress}
							class="h-8 shrink-0 items-center justify-center rounded-[8px] border border-border/80 bg-card px-3 transition-all duration-150 hover:border-border hover:bg-secondary/50 active:scale-[0.97] disabled:opacity-50 motion-reduce:active:scale-100"
							style={{
								...easeStyle(),
								boxShadow: aboutPalette().controlShadow,
							}}
						>
							<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-foreground">
								{actionLabel()}
							</Text>
						</Button>

						<If when={update.isDev}>
							<Button
								testID="about-update-preview"
								accessibilityLabel={t("about.previewUpdate")}
								onPress={() => update.previewUpdate()}
								class="h-8 shrink-0 items-center justify-center rounded-[8px] border border-border/80 bg-card px-3 transition-all duration-150 hover:border-border hover:bg-secondary/50 active:scale-[0.97] motion-reduce:active:scale-100"
								style={{
									...easeStyle(),
									boxShadow: aboutPalette().controlShadow,
								}}
							>
								<Text class="-translate-y-[0.5px] text-[13px] leading-5 font-medium text-muted-foreground">
									{t("about.previewUpdate")}
								</Text>
							</Button>
						</If>
					</View>
				</View>

				<View class="mx-4 h-px bg-border/50" />

				<View class="min-h-12 flex-row items-center justify-between gap-4 px-4 py-2.5">
					<View class="min-w-0 flex-1 gap-0.5">
						<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-foreground">
							{t("about.nightlyUpdates")}
						</Text>
						<Text class="text-[12px] leading-4 text-muted-foreground">
							{t("about.nightlyUpdatesHelp")}
						</Text>
					</View>

					<Switch
						testID="about-nightly-switch"
						checked={update.receiveNightly() ?? false}
						disabled={!update.canChangeNightly()}
						hitSlop={4}
						accessibilityLabel={t("about.nightlyUpdates")}
						onChange={(event) => {
							void update.setReceiveNightly(event.checked);
						}}
						trackClass="h-6 w-10 justify-center rounded-full bg-input/90 p-0.5 transition-colors duration-150 hover:bg-input checked:bg-primary checked:hover:bg-primary disabled:opacity-50"
						trackStyle={easeStyle()}
						thumbClass="h-5 w-5 rounded-full bg-primary-foreground transition-transform duration-150 checked:translate-x-4 active:scale-95 motion-reduce:active:scale-100"
						thumbStyle={{
							transitionTimingFunction: switchThumbTiming(),
							boxShadow: aboutPalette().thumbShadow,
						}}
					/>
				</View>
			</View>
		</View>
	);
}

export function AboutView(props: { update?: AppUpdater }) {
	const meta = getAboutMetadata();
	const update = props.update ?? getAppUpdater();
	const heroMotion = createMotion({ initial: { opacity: 0, scale: 0.94 } });

	playEnter(heroMotion, {
		fromOpacity: 0,
		fromScale: 0.94,
		duration: 220,
	});

	cleanup(() => {
		heroMotion.stop();
	});

	return (
		<View testID="settings-about-view" class="w-full gap-8">
			<View class="items-center gap-3 pt-2">
				<View style={heroMotion.style}>
					<Image src={appIcon} style={{ width: 80, height: 80 }} />
				</View>
				<View class="items-center gap-2">
					<Text class="text-[22px] leading-7 font-semibold text-foreground">
						{meta.name}
					</Text>
					<View class="rounded-full border border-border/60 bg-muted/70 px-3 py-1">
						<Text
							testID="about-version"
							class="-translate-y-[0.5px] text-[13px] leading-4 font-medium tabular-nums text-muted-foreground"
						>
							{formatVersionDetail(meta)}
						</Text>
					</View>
				</View>
			</View>

			<AboutUpdatesGroup update={update} />

			<View class="gap-3">
				<Text class="px-1 text-[14px] leading-5 font-medium text-muted-foreground">
					{t("about.runtimeInfo")}
				</Text>
				<View class="overflow-hidden rounded-[12px] border border-border/60 bg-muted/70">
					<View class="min-h-12 flex-row items-center justify-between gap-4 px-4 py-2">
						<Text class="-translate-y-[0.5px] text-[14px] leading-5 font-medium text-foreground">
							{t("about.systemEnv")}
						</Text>
						<Text
							testID="about-platform"
							class="-translate-y-[0.5px] text-[14px] leading-5 font-normal tabular-nums text-muted-foreground"
						>
							{formatPlatformSummary(meta)}
						</Text>
					</View>

					<If when={meta.dataDir}>
						{(dataDir) => (
							<DirectoryRow
								label={t("about.dataDir")}
								accessibilityLabel={t("about.openDataDirA11y")}
								testID="about-open-data-dir"
								onOpen={() => {
									void openDataDirectory(dataDir());
								}}
							/>
						)}
					</If>

					<If when={meta.logDir}>
						{(logDir) => (
							<DirectoryRow
								label={t("about.logDir")}
								accessibilityLabel={t("about.openLogDirA11y")}
								testID="about-open-log-dir"
								onOpen={() => {
									void openLogDirectory(logDir());
								}}
							/>
						)}
					</If>
				</View>
			</View>

			<AboutLinkGroup
				title={t("about.project")}
				items={getAboutProjectLinks()}
				testIdPrefix="about-link"
			/>
		</View>
	);
}
