import { colorScheme, Scroll, Text, token, View } from "nsh";
import type { KeyEvent } from "nsh";
import { Button, TitleBar } from "nsh/base";
import type {
	SettingRowDef,
	SettingsIconName,
	SettingsPageId,
	SettingsSectionDef,
} from "../core/settings";
import {
	activeSettingsNavItem,
	activeSettingsPage,
	cancelShortcutRecording,
	canGoBack,
	canGoForward,
	commitRecordedShortcut,
	goBackSettingsPage,
	goForwardSettingsPage,
	initSettings,
	isMacOS,
	recordingShortcutKey,
	SETTINGS_NAV_GROUPS,
	SETTINGS_PAGES,
	selectSettingsPage,
	sidebarOpen,
	toggleSidebar,
} from "../core/settings";
import { keyEventToShortcut } from "../core/settingsStorage";
import { Reicon } from "./Icon";
import { SettingRow } from "./SettingsControls";

const NAV_ICON_COLORS: Record<SettingsPageId, { light: string; dark: string }> =
	{
		general: { light: "#5c667a", dark: "#94a0b8" },
		permissions: { light: "#148a78", dark: "#42c2ae" },
		shortcuts: { light: "#6258cc", dark: "#938aeb" },
		"quick-menu": { light: "#1f6fe0", dark: "#5a9eff" },
		"paste-format": { light: "#8456c4", dark: "#b089e8" },
		lists: { light: "#2f8f5b", dark: "#5bc289" },
		rules: { light: "#c75060", dark: "#e87c8a" },
		storage: { light: "#5c667a", dark: "#94a0b8" },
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
			class="h-8 w-8 items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-secondary active:bg-border/70 disabled:opacity-30"
		>
			<Reicon name={props.icon} color={token("muted-foreground")} />
		</Button>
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

function currentSections(): readonly SettingsSectionDef[] {
	const sections = SETTINGS_PAGES[activeSettingsPage()];
	if (isMacOS()) {
		return sections;
	}
	const filtered: SettingsSectionDef[] = [];
	for (const section of sections) {
		const groups: SettingsSectionDef["groups"][number][] = [];
		for (const group of section.groups) {
			const rows = group.filter((row) => !isMacOnlyRow(row));
			if (rows.length > 0) {
				groups.push(rows);
			}
		}
		if (groups.length > 0) {
			filtered.push({
				title: section.title,
				groups,
			});
		}
	}
	return filtered;
}

function handleShortcutKeyDown(event: KeyEvent) {
	const key = recordingShortcutKey();
	if (!key) {
		return;
	}
	if (event.key === "Escape") {
		cancelShortcutRecording();
		return;
	}
	const shortcut = keyEventToShortcut(event, isMacOS());
	if (shortcut) {
		commitRecordedShortcut(key, shortcut);
	}
}

export function SettingsView() {
	void initSettings();

	return (
		<View
			class="flex-1 flex-row bg-background"
			onKeyDown={handleShortcutKeyDown}
		>
			<If when={sidebarOpen()}>
				<View class="w-[208px] border-r border-sidebar-border bg-sidebar">
					<TitleBar class="h-12 flex-row items-center bg-sidebar">
						<View class="flex-1 flex-row items-center justify-end px-3">
							<ToolbarIconButton
								icon="sidebar"
								label="切换侧边栏"
								onPress={toggleSidebar}
							/>
						</View>
					</TitleBar>

					<Scroll
						class="min-h-0 flex-1"
						contentClass="gap-4 px-3 pt-1 pb-4"
						scrollbar={false}
					>
						<Each of={SETTINGS_NAV_GROUPS}>
							{(group) => (
								<View class="gap-1">
									<Each of={group()} key={(item) => item.id}>
										{(item) => {
											const selected = () => activeSettingsPage() === item().id;
											return (
												<Button
													selected={selected()}
													role="tab"
													accessibilityLabel={item().label}
													onPress={() => selectSettingsPage(item().id)}
													class="h-9 flex-row items-center gap-2 rounded-[8px] px-3 transition-colors duration-150"
													classList={{
														"bg-sidebar-accent": selected(),
														"hover:bg-sidebar-accent/60": !selected(),
													}}
												>
													<Reicon
														name={item().icon}
														color={NAV_ICON_COLORS[item().id][colorScheme()]}
													/>
													<Text
														class="-translate-y-[0.5px] text-[14px] leading-5"
														classList={{
															"font-medium text-foreground": selected(),
															"font-normal text-sidebar-foreground":
																!selected(),
														}}
													>
														{item().label}
													</Text>
												</Button>
											);
										}}
									</Each>
								</View>
							)}
						</Each>
					</Scroll>
				</View>
			</If>

			<View class="min-w-0 flex-1 bg-background">
				<TitleBar class="h-12 flex-row items-center bg-background">
					<View class="flex-1 flex-row items-center gap-3 px-8">
						<View class="-ml-2 flex-row items-center gap-1">
							<If when={!sidebarOpen()}>
								<ToolbarIconButton
									icon="sidebar"
									label="切换侧边栏"
									onPress={toggleSidebar}
								/>
							</If>
							<ToolbarIconButton
								icon="chevron-left"
								label="后退"
								disabled={!canGoBack()}
								onPress={goBackSettingsPage}
							/>
							<ToolbarIconButton
								icon="chevron-right"
								label="前进"
								disabled={!canGoForward()}
								onPress={goForwardSettingsPage}
							/>
						</View>
						<Text class="-translate-y-[0.5px] text-[18px] leading-6 font-semibold text-foreground">
							{activeSettingsNavItem().label}
						</Text>
					</View>
				</TitleBar>

				<Scroll
					class="min-h-0 flex-1 bg-background"
					contentClass="px-8 pt-4 pb-12"
				>
					<View class="w-full max-w-[560px] gap-8">
						<Each of={currentSections()} key={(section) => section.title}>
							{(section) => (
								<View class="gap-3">
									<Text class="px-1 text-[14px] leading-5 font-medium text-muted-foreground">
										{section().title}
									</Text>
									<View class="gap-3">
										<Each of={section().groups}>
											{(group) => (
												<View class="rounded-[12px] bg-muted p-1">
													<Each of={group()}>
														{(row) => <SettingRow row={row()} />}
													</Each>
												</View>
											)}
										</Each>
									</View>
								</View>
							)}
						</Each>
					</View>
				</Scroll>
			</View>
		</View>
	);
}
