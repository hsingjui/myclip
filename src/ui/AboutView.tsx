import {
	cleanup,
	colorScheme,
	createMotion,
	Image,
	Text,
	token,
	View,
} from "nsh";
import { Button } from "nsh/base";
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
import { Reicon } from "./Icon";
import { easeStyle, playEnter } from "./motion";

interface AboutPalette {
	controlShadow: BoxShadowLayer[];
}

const ABOUT_PALETTE: Record<"light" | "dark", AboutPalette> = {
	light: {
		controlShadow: [{ x: 0, y: 1, blur: 2, color: "rgba(0, 0, 0, 0.05)" }],
	},
	dark: {
		controlShadow: [{ x: 0, y: 1, blur: 2, color: "rgba(0, 0, 0, 0.28)" }],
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

export function AboutView() {
	const meta = getAboutMetadata();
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
