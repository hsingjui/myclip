import { Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
	chooseRowContextMenuAction,
	closeRowContextMenu,
	pickerBounds,
	rowContextMenu,
	rowContextMenuIndex,
} from "../../core/clipboard";

const ROW_MENU_WIDTH = 184;
const ROW_MENU_ITEM_HEIGHT = 32;
const ROW_MENU_SEPARATOR_HEIGHT = 9;
const ROW_MENU_MARGIN = 8;
const ROW_MENU_PADDING = 4;

function fitMenuAxis(at: number, menuSize: number, windowSize: number): number {
	const max = windowSize - menuSize - ROW_MENU_MARGIN;
	const start = at > max ? at - menuSize : at;
	return Math.max(ROW_MENU_MARGIN, Math.min(start, max));
}

export function ClipRowMenu() {
	return (
		<If when={rowContextMenu()}>
			{(menu) => {
				const height = () => {
					let separators = 0;
					for (const action of menu().actions) {
						if (action.separatorBefore) {
							separators += 1;
						}
					}
					return (
						menu().actions.length * ROW_MENU_ITEM_HEIGHT +
						separators * ROW_MENU_SEPARATOR_HEIGHT +
						2 * (ROW_MENU_PADDING + 1)
					);
				};
				return (
					<View class="absolute inset-0" style={{ zIndex: 1 }}>
						<View
							class="absolute inset-0"
							focusable={false}
							onPress={closeRowContextMenu}
							onContextMenu={closeRowContextMenu}
						/>
						<View
							testID="clip-row-menu"
							role="menu"
							accessibilityLabel={t("clipboard.menu.a11y")}
							class="absolute rounded-[12px] border border-border bg-popover"
							style={{
								left: fitMenuAxis(
									menu().position.x,
									ROW_MENU_WIDTH,
									pickerBounds().size.width,
								),
								top: fitMenuAxis(
									menu().position.y,
									height(),
									pickerBounds().size.height,
								),
								width: ROW_MENU_WIDTH,
								height: height(),
								padding: ROW_MENU_PADDING,
							}}
						>
							<Each of={menu().actions} key={(action) => action.id}>
								{(action, index) => (
									<>
										<If when={Boolean(action().separatorBefore)}>
											<View
												class="shrink-0 justify-center"
												style={{ height: ROW_MENU_SEPARATOR_HEIGHT }}
											>
												<View class="h-px bg-border" />
											</View>
										</If>
										<View
											accessible
											role="menuitem"
											focusable={false}
											testID={`clip-row-menu-${action().id}`}
											accessibilityLabel={action().label}
											accessibilityState={{
												selected: rowContextMenuIndex() === index(),
											}}
											onMouseEnter={() => rowContextMenuIndex.set(index())}
											onPress={() => chooseRowContextMenuAction(index())}
											class="shrink-0 justify-center rounded-[8px] px-[8px]"
											classList={{
												"bg-muted": rowContextMenuIndex() === index(),
											}}
											style={{ height: ROW_MENU_ITEM_HEIGHT }}
										>
											<Text
												class="text-[14px] leading-[20px]"
												classList={{
													"text-destructive": action().id === "delete",
													"text-popover-foreground": action().id !== "delete",
												}}
												style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
											>
												{action().label}
											</Text>
										</View>
									</>
								)}
							</Each>
						</View>
					</View>
				);
			}}
		</If>
	);
}
