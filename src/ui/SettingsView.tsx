import {
	cleanup,
	colorScheme,
	computed,
	createMotion,
	effect,
	reduceMotion,
	Scroll,
	Text,
	token,
	View,
} from "nsh";
import { Button, TitleBar } from "nsh/base";
import { t } from "nsh/i18n";
import type { ViewRef } from "nsh/types";
import { formatShortVersion, getAboutMetadata } from "../core/about";
import { getAppUpdater } from "../core/updater";
import type {
	SettingsConfirmRequest,
	SettingsPageId,
	SettingsValues,
} from "../core/settings";
import {
	activeSettingsPage,
	cancelShortcutRecording,
	canGoBack,
	canGoForward,
	confirmSettingsAction,
	dismissSettingsConfirm,
	goBackSettingsPage,
	goForwardSettingsPage,
	handleShortcutRecordingKeyDown,
	isMacOS,
	pendingSettingsConfirm,
	recordingShortcutKey,
	selectSettingsPage,
	settingsNavDirection,
	settingsValues,
	sidebarOpen,
	toggleSidebar,
} from "../core/settings";
import { AboutView } from "./AboutView";
import { ConfirmDialog } from "./ConfirmDialog";
import { Reicon } from "./Icon";
import {
	animateLayoutEase,
	DURATION_MICRO,
	DURATION_PANEL,
	DURATION_REDUCED,
	DURATION_SIDEBAR,
	EASE_OUT_CSS,
	easeStyle,
	playEnter,
} from "./motion";
import { SettingRow } from "./SettingsControls";
import type {
	SettingRowDef,
	SettingsIconName,
	SettingsSectionDef,
} from "./settings/schema";
import {
	activeSettingsNavItem,
	getQuickMenuMaterialOptions,
	getSettingsPageSections,
	visibleSettingsNavItems,
} from "./settings/schema";
import { UpdateDialog } from "./UpdateDialog";

const NAV_ICON_COLORS: Record<SettingsPageId, { light: string; dark: string }> =
	{
		general: { light: "#5c667a", dark: "#94a0b8" },
		permissions: { light: "#148a78", dark: "#42c2ae" },
		"quick-menu": { light: "#1f6fe0", dark: "#5a9eff" },
		paste: { light: "#8456c4", dark: "#b089e8" },
		storage: { light: "#5c667a", dark: "#94a0b8" },
		about: { light: "#3d7a9e", dark: "#6fb3db" },
	};

function ToolbarIconButton(props: {
	icon: SettingsIconName;
	label: string;
	disabled?: boolean;
	onPress: () => void;
}) {
	return (
		<Button
			disabled={props.disabled}
			accessibilityLabel={props.label}
			onPress={props.onPress}
			class="h-8 w-8 items-center justify-center rounded-[8px] transition-all duration-150 hover:bg-secondary active:scale-[0.92] active:bg-border/70 disabled:opacity-30 disabled:active:scale-100 motion-reduce:active:scale-100"
			style={easeStyle()}
		>
			<Reicon name={props.icon} color={token("muted-foreground")} />
		</Button>
	);
}

function SidebarRevealToggle() {
	const motion = createMotion({ initial: { opacity: 0, translateX: -6 } });
	playEnter(motion, {
		fromOpacity: 0,
		fromX: -6,
		duration: DURATION_MICRO,
	});
	cleanup(() => {
		motion.stop();
	});

	return (
		<View style={motion.style}>
			<ToolbarIconButton
				icon="sidebar"
				label={t("settings.toolbar.toggleSidebar")}
				onPress={toggleSidebar}
			/>
		</View>
	);
}

function isMacOnlyRow(row: SettingRowDef): boolean {
	return (
		row.kind === "accessibility-drag" ||
		(row.kind === "action" &&
			(row.id === "open-accessibility-settings" ||
				row.id === "open-accessibility-guide"))
	);
}

function resolveSettingRow(
	row: SettingRowDef,
	mac: boolean,
	values: SettingsValues,
): SettingRowDef | null {
	if (!mac && isMacOnlyRow(row)) {
		return null;
	}
	if (
		row.kind === "select" &&
		row.key === "quickMenuFallbackPosition" &&
		values.quickMenuPopupPosition !== "caret"
	) {
		return null;
	}
	if (
		row.kind === "number" &&
		row.key === "quickMenuHoverPreviewDelay" &&
		!values.quickMenuHoverPreview
	) {
		return null;
	}
	if (
		row.kind === "slider" &&
		row.key === "quickMenuBackdropOpacity" &&
		values.quickMenuBackdropMaterial === "solid"
	) {
		return null;
	}
	if (
		row.kind === "select" &&
		row.key === "storageMaxImageBytes" &&
		!values.storageSaveImages
	) {
		return null;
	}
	if (mac && row.kind === "select" && row.key === "quickMenuBackdropMaterial") {
		return { ...row, options: getQuickMenuMaterialOptions(true) };
	}
	return row;
}

function settingRowKey(row: SettingRowDef): string {
	switch (row.kind) {
		case "action":
			return `action:${row.id}`;
		case "usage":
		case "prune-history":
		case "clear-history":
		case "accessibility-status":
		case "accessibility-drag":
			return row.kind;
		default:
			return `${row.kind}:${row.key}`;
	}
}

function currentSections(): readonly SettingsSectionDef[] {
	const sections = getSettingsPageSections(activeSettingsPage());
	const mac = isMacOS();
	const values = settingsValues();
	const filtered: SettingsSectionDef[] = [];
	for (const section of sections) {
		const groups: SettingsSectionDef["groups"][number][] = [];
		for (const group of section.groups) {
			const rows: SettingRowDef[] = [];
			for (const row of group) {
				const resolved = resolveSettingRow(row, mac, values);
				if (resolved) {
					rows.push(resolved);
				}
			}
			if (rows.length > 0) {
				groups.push(rows);
			}
		}
		if (groups.length > 0) {
			filtered.push({
				id: section.id,
				title: section.title,
				groups,
			});
		}
	}
	return filtered;
}

function SettingsSectionsView() {
	return (
		<View class="w-full gap-8">
			<Each of={currentSections()} key={(section) => section.id}>
				{(section) => (
					<View class="gap-3">
						<Text class="px-1 text-[14px] leading-5 font-medium text-muted-foreground">
							{section().title}
						</Text>
						<View class="gap-3">
							<Each of={section().groups} key="index">
								{(group) => (
									<View class="overflow-hidden rounded-[12px] border border-border/60 bg-muted/70">
										<Each of={group()} key={settingRowKey}>
											{(row, index) => (
												<View>
													<If when={index() > 0}>
														<View class="mx-4 h-px bg-border/50" />
													</If>
													<SettingRow row={row()} />
												</View>
											)}
										</Each>
									</View>
								)}
							</Each>
						</View>
					</View>
				)}
			</Each>
		</View>
	);
}

export function SettingsView() {
	let rootRef: ViewRef | undefined;
	const contentMotion = createMotion();
	const titleMotion = createMotion();
	let prevSidebarOpen = sidebarOpen();
	let prevPage = activeSettingsPage();

	effect(() => {
		const open = sidebarOpen();
		if (open !== prevSidebarOpen) {
			prevSidebarOpen = open;
			animateLayoutEase(rootRef, DURATION_SIDEBAR);
		}
	});

	effect(() => {
		const page = activeSettingsPage();
		if (page === prevPage) {
			return;
		}
		prevPage = page;
		const dir = settingsNavDirection();
		const fromX = dir === "back" ? -14 : dir === "forward" ? 14 : 0;
		const fromY = dir === "tab" ? 6 : 0;
		const duration = dir === "tab" ? 165 : DURATION_PANEL;
		playEnter(contentMotion, {
			fromOpacity: 0,
			fromX,
			fromY,
			duration,
		});
		playEnter(titleMotion, {
			fromOpacity: 0,
			fromX: fromX * 0.5,
			fromY: fromY * 0.5,
			duration,
		});
	});

	effect(() => {
		if (recordingShortcutKey()) {
			rootRef?.focus();
		}
	});

	cleanup(() => {
		cancelShortcutRecording();
		dismissSettingsConfirm();
		contentMotion.stop();
		titleMotion.stop();
	});

	const shownConfirm = computed(
		(previous: SettingsConfirmRequest | null | undefined) =>
			pendingSettingsConfirm() ?? previous ?? null,
	);
	const aboutMeta = getAboutMetadata();
	const shortVersion = formatShortVersion(aboutMeta);
	const updater = getAppUpdater();

	return (
		<View
			ref={(node) => {
				rootRef = node;
			}}
			focusable
			captureKeys={recordingShortcutKey() ? "all" : "none"}
			class="flex-1 flex-row bg-background"
			onKeyDown={handleShortcutRecordingKeyDown}
		>
			<View
				class="overflow-hidden border-sidebar-border bg-sidebar"
				style={{
					pointerEvents: sidebarOpen() ? "auto" : "none",
					width: sidebarOpen() ? 208 : 0,
					borderRightWidth: sidebarOpen() ? 1 : 0,
				}}
			>
				<View
					class="w-[208px] flex-1 shrink-0"
					style={{
						opacity: sidebarOpen() ? 1 : 0,
						transform:
							reduceMotion() || sidebarOpen()
								? "translateX(0px)"
								: "translateX(-10px)",
						transitionProperty: "opacity, transform",
						transitionDuration: reduceMotion()
							? `${DURATION_REDUCED}ms`
							: sidebarOpen()
								? "160ms"
								: "100ms",
						transitionDelay: !reduceMotion() && sidebarOpen() ? "30ms" : "0ms",
						transitionTimingFunction: EASE_OUT_CSS,
					}}
				>
					<TitleBar class="h-12 flex-row items-center bg-sidebar">
						<View class="flex-1 flex-row items-center justify-end px-3">
							<ToolbarIconButton
								icon="sidebar"
								label={t("settings.toolbar.toggleSidebar")}
								onPress={toggleSidebar}
							/>
						</View>
					</TitleBar>

					<Scroll
						class="min-h-0 flex-1"
						contentClass="px-3 pt-1 pb-3"
						scrollbar={false}
					>
						<View class="gap-1">
							<Each of={visibleSettingsNavItems()} key={(item) => item.id}>
								{(item) => {
									const selected = () => activeSettingsPage() === item().id;
									return (
										<Button
											testID={`settings-nav-${item().id}`}
											selected={selected()}
											role="tab"
											accessibilityLabel={item().label}
											onPress={() => selectSettingsPage(item().id)}
											class="h-9 flex-row items-center gap-2 rounded-[8px] px-3 transition-all duration-150 active:scale-[0.985] motion-reduce:active:scale-100"
											classList={{
												"bg-sidebar-accent": selected(),
												"hover:bg-sidebar-accent/60": !selected(),
											}}
											style={easeStyle()}
										>
											<View
												class="transition-transform duration-150 motion-reduce:scale-100"
												classList={{
													"scale-105": selected(),
													"scale-100": !selected(),
												}}
												style={easeStyle()}
											>
												<Reicon
													name={item().icon}
													color={NAV_ICON_COLORS[item().id][colorScheme()]}
												/>
											</View>
											<Text
												class="-translate-y-[0.5px] flex-1 text-[14px] leading-5 transition-colors duration-150"
												classList={{
													"font-medium text-foreground": selected(),
													"font-normal text-sidebar-foreground": !selected(),
												}}
												style={easeStyle()}
											>
												{item().label}
											</Text>
											<If when={item().id === "about" && updater.hasUpdate()}>
												<View
													testID="settings-nav-about-update-dot"
													class="h-2 w-2 rounded-full bg-primary"
												/>
											</If>
										</Button>
									);
								}}
							</Each>
						</View>
					</Scroll>

					<View class="px-6 py-4">
						<Text
							testID="settings-sidebar-version"
							class="text-[12px] leading-4 font-normal tabular-nums text-muted-foreground/80"
						>
							{`${aboutMeta.name} ${shortVersion}`}
						</Text>
					</View>
				</View>
			</View>

			<View class="min-w-0 flex-1 bg-background">
				<TitleBar class="h-12 flex-row items-center bg-background">
					<View class="flex-1 flex-row items-center gap-3 px-8">
						<View class="-ml-2 flex-row items-center gap-1">
							<If when={!sidebarOpen()}>
								<SidebarRevealToggle />
							</If>
							<ToolbarIconButton
								icon="chevron-left"
								label={t("settings.toolbar.back")}
								disabled={!canGoBack()}
								onPress={goBackSettingsPage}
							/>
							<ToolbarIconButton
								icon="chevron-right"
								label={t("settings.toolbar.forward")}
								disabled={!canGoForward()}
								onPress={goForwardSettingsPage}
							/>
						</View>
						<View style={titleMotion.style}>
							<Text class="-translate-y-[0.5px] text-[18px] leading-6 font-semibold text-foreground">
								{activeSettingsNavItem().label}
							</Text>
						</View>
					</View>
				</TitleBar>

				<Scroll
					class="min-h-0 flex-1 bg-background"
					contentClass="px-8 pt-4 pb-12"
				>
					<View class="w-full gap-8" style={contentMotion.style}>
						<If
							when={activeSettingsPage() === "about"}
							else={<SettingsSectionsView />}
						>
							<AboutView update={updater} />
						</If>
					</View>
				</Scroll>
			</View>

			<ConfirmDialog
				open={pendingSettingsConfirm() !== null}
				title={shownConfirm()?.title ?? ""}
				description={shownConfirm()?.description ?? ""}
				details={shownConfirm()?.details}
				warning={shownConfirm()?.warning}
				confirmLabel={shownConfirm()?.confirmLabel}
				cancelLabel={shownConfirm()?.cancelLabel}
				destructive={shownConfirm()?.destructive}
				onConfirm={confirmSettingsAction}
				onCancel={dismissSettingsConfirm}
			/>

			<UpdateDialog update={updater} />
		</View>
	);
}
