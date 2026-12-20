import {
	cleanup,
	computed,
	createAnimatedValue,
	effect,
	linkedSignal,
	platform,
	reduceMotion,
	Text,
	token,
	View,
} from "nsh";
import { Input } from "nsh/base";
import { t } from "nsh/i18n";
import type { InputRef } from "nsh/types";
import {
	closeRowContextMenu,
	pickerVisible,
	rowContextMenu,
	searchActive,
	searchCursor,
	searchQuery,
	setSearchInput,
	setSearchInputFocused,
	submitPickerSelection,
} from "../../core/clipboard";
import { Reicon } from "../Icon";
import {
	DURATION_EXIT,
	DURATION_MICRO,
	DURATION_REDUCED,
	EASE_IN,
	EASE_OUT,
	jump,
} from "../motion";
import { quickMenuSurface } from "./surface";

const SEARCH_BAR_HEIGHT = 32;
const SEARCH_BAR_ENTER_OFFSET_Y = 8;
const SEARCH_BAR_ENTER_SCALE = 0.95;
const WINDOWS_SEARCH_BEFORE_LIMIT = 14;
const SEARCH_CARET_BLINK_MS = 530;

function shouldBlinkSearchCaret(): boolean {
	// Typing or moving the caret restarts the blink.
	searchQuery();
	searchCursor();
	return pickerVisible() && searchActive() && !reduceMotion();
}

function WindowsSearchField() {
	const caretVisible = linkedSignal(() => {
		shouldBlinkSearchCaret();
		return true;
	});

	const parts = computed(() => {
		const chars = Array.from(searchQuery());
		const pos = Math.max(0, Math.min(chars.length, searchCursor()));
		const beforeChars = chars.slice(0, pos);
		const before =
			beforeChars.length > WINDOWS_SEARCH_BEFORE_LIMIT
				? `…${beforeChars.slice(-WINDOWS_SEARCH_BEFORE_LIMIT).join("")}`
				: beforeChars.join("");
		const after = chars.slice(pos).join("");
		return { empty: chars.length === 0, before, after };
	});

	effect(() => {
		if (!shouldBlinkSearchCaret()) {
			return;
		}
		const timer = setInterval(() => {
			caretVisible.update((v) => !v);
		}, SEARCH_CARET_BLINK_MS);
		return () => clearInterval(timer);
	});

	return (
		<View
			testID="picker-search-input"
			class="min-w-0 flex-1 flex-row items-center overflow-hidden"
		>
			<If
				when={!parts().empty}
				else={
					<>
						<View
							testID="picker-search-caret"
							class="mr-[1px] h-[14px] w-[1.5px] shrink-0 rounded-[1px] bg-primary"
							style={{ opacity: caretVisible() ? 1 : 0 }}
						/>
						<Text
							class="min-w-0 flex-1 text-[13px] leading-[18px] text-muted-foreground"
							style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
						>
							{t("clipboard.search")}
						</Text>
					</>
				}
			>
				<If when={parts().before.length > 0}>
					<Text
						class="shrink-0 text-[13px] leading-[18px] font-medium text-foreground"
						style={{ numberOfLines: 1 }}
					>
						{parts().before}
					</Text>
				</If>
				<View
					testID="picker-search-caret"
					class="h-[14px] w-[1.5px] shrink-0 rounded-[1px] bg-primary"
					style={{ opacity: caretVisible() ? 1 : 0 }}
				/>
				<If when={parts().after.length > 0}>
					<Text
						class="min-w-0 flex-1 text-[13px] leading-[18px] font-medium text-foreground"
						style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
					>
						{parts().after}
					</Text>
				</If>
			</If>
		</View>
	);
}

export function FloatingSearchBar() {
	const searchSurface = computed(() => {
		const surface = quickMenuSurface();
		// Blur the list beneath this overlay, not the desktop behind the window.
		const backdropFilter = surface.windowsBackdrop
			? "blur(20px)"
			: surface.backdropFilter;
		return {
			macosBackdrop: surface.macosBackdrop
				? { ...surface.macosBackdrop, blending: "withinWindow" as const }
				: undefined,
			style: {
				height: SEARCH_BAR_HEIGHT,
				glassEffect: surface.glassEffect,
				glassTintColor: surface.glassTintColor,
				backdropFilter,
				backgroundColor:
					surface.macosBackdrop || backdropFilter
						? surface.backgroundColor
						: token("popover"),
			},
		};
	});
	let inputRef: InputRef | undefined;
	let focusRequested = false;
	let closeTimer: ReturnType<typeof setTimeout> | null = null;
	const initialActive = searchActive();
	const exitFinished = linkedSignal(() => {
		pickerVisible();
		searchActive();
		return false;
	});
	const rendered = computed((prev: boolean | undefined) => {
		const visible = pickerVisible();
		const active = searchActive();
		const finished = exitFinished();
		if (!visible) {
			return false;
		}
		if (active) {
			return true;
		}
		return Boolean(prev) && !finished;
	});
	const exitPreviewText = computed((prev: string | undefined) =>
		searchActive() ? searchQuery() : (prev ?? ""),
	);
	const opacity = createAnimatedValue(initialActive ? 1 : 0);
	const translateY = createAnimatedValue(
		initialActive ? 0 : SEARCH_BAR_ENTER_OFFSET_Y,
	);
	const scale = createAnimatedValue(initialActive ? 1 : SEARCH_BAR_ENTER_SCALE);
	let lastActive = initialActive;

	const clearCloseTimer = () => {
		if (closeTimer !== null) {
			clearTimeout(closeTimer);
			closeTimer = null;
		}
	};

	const stopAnimations = () => {
		void opacity.stop();
		void translateY.stop();
		void scale.stop();
	};

	const resetHidden = () => {
		clearCloseTimer();
		stopAnimations();
		jump(opacity, 0);
		jump(translateY, SEARCH_BAR_ENTER_OFFSET_Y);
		jump(scale, SEARCH_BAR_ENTER_SCALE);
	};

	// Keep exitPreviewText subscribed while searchActive() is true so prev captures the last query.
	effect(() => {
		exitPreviewText();
	});

	effect(() => {
		const visible = pickerVisible();
		const active = searchActive();

		if (!visible) {
			lastActive = false;
			resetHidden();
			return;
		}
		if (active === lastActive) {
			return;
		}
		lastActive = active;
		clearCloseTimer();
		stopAnimations();

		if (active) {
			if (reduceMotion()) {
				jump(translateY, 0);
				jump(scale, 1);
				void opacity.timing(1, {
					duration: DURATION_REDUCED,
					easing: EASE_OUT,
				});
				return;
			}
			void opacity.timing(1, {
				duration: DURATION_MICRO,
				easing: EASE_OUT,
			});
			void translateY.timing(0, {
				duration: DURATION_MICRO,
				easing: EASE_OUT,
			});
			void scale.timing(1, {
				duration: DURATION_MICRO,
				easing: EASE_OUT,
			});
			return;
		}

		const exitDuration = reduceMotion() ? DURATION_REDUCED : DURATION_EXIT;
		if (reduceMotion()) {
			jump(translateY, 0);
			jump(scale, 1);
			void opacity.timing(0, {
				duration: exitDuration,
				easing: EASE_IN,
			});
		} else {
			void opacity.timing(0, {
				duration: exitDuration,
				easing: EASE_IN,
			});
			void translateY.timing(SEARCH_BAR_ENTER_OFFSET_Y, {
				duration: exitDuration,
				easing: EASE_IN,
			});
			void scale.timing(SEARCH_BAR_ENTER_SCALE, {
				duration: exitDuration,
				easing: EASE_IN,
			});
		}
		closeTimer = setTimeout(() => {
			closeTimer = null;
			if (!searchActive()) {
				exitFinished.set(true);
				opacity.set(0);
				translateY.set(SEARCH_BAR_ENTER_OFFSET_Y);
				scale.set(SEARCH_BAR_ENTER_SCALE);
			}
		}, exitDuration);
	});

	cleanup(() => {
		clearCloseTimer();
		stopAnimations();
	});

	return (
		<View
			style={{
				position: "absolute",
				right: 10,
				bottom: 6,
				pointerEvents: searchActive() ? "auto" : "none",
				opacity,
				transform: [{ translateY }, { scale }],
			}}
		>
			<If when={rendered()}>
				<View
					testID="picker-search-bar"
					macos={{ backdrop: searchSurface().macosBackdrop }}
					class="w-[172px] flex-row items-center gap-[8px] rounded-[10px] border border-border px-[11px]"
					style={searchSurface().style}
				>
					<Reicon
						name="search"
						size={14}
						boxClass="h-[14px] w-[14px] shrink-0"
						color={token("muted-foreground")}
					/>
					<If
						when={searchActive()}
						else={
							<Text
								class="min-w-0 flex-1 text-[13px] leading-[18px]"
								classList={{
									"text-foreground": exitPreviewText().length > 0,
									"text-muted-foreground": exitPreviewText().length === 0,
								}}
								style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
							>
								{exitPreviewText().length > 0
									? exitPreviewText()
									: t("clipboard.search")}
							</Text>
						}
					>
						<If
							when={platform.os === "windows"}
							else={
								<Input
									testID="picker-search-input"
									ref={(node) => {
										inputRef = node;
										focusRequested = false;
									}}
									value={searchQuery()}
									placeholder={t("clipboard.search")}
									autoFocus
									submitBehavior="submit"
									onLayout={() => {
										if (
											focusRequested ||
											!inputRef ||
											!pickerVisible() ||
											!searchActive()
										) {
											return;
										}
										focusRequested = true;
										inputRef.focus();
									}}
									onFocus={() => {
										if (!pickerVisible() || !searchActive()) {
											return;
										}
										setSearchInputFocused(true);
										const len = searchQuery().length;
										if (len > 0) {
											inputRef?.setSelection(len);
										}
									}}
									onBlur={() => {
										setSearchInputFocused(false);
									}}
									onChange={(e) => {
										closeRowContextMenu();
										setSearchInput(e.value);
									}}
									onSubmit={() => {
										if (!rowContextMenu()) submitPickerSelection();
									}}
									class="min-w-0 flex-1 bg-transparent text-[13px] leading-[18px] font-medium text-foreground"
								/>
							}
						>
							<WindowsSearchField />
						</If>
					</If>
				</View>
			</If>
		</View>
	);
}
