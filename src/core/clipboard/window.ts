import { batch, platform } from "nsh";
import { displays, isAvailable, Window } from "nsh/desktop";
import type { Bounds } from "nsh/types";
import { createLogger } from "../logger";
import { captureTarget } from "../paste";
import {
	isAccessibilityDenied,
	refreshAccessibilityStatus,
} from "../permissions";
import {
	computePickerPosition,
	computePickerPositionFromTray,
	expandBoundsForShadow,
	insetBoundsFromShadow,
	type PickerFallbackPosition,
	type PickerPopupPosition,
} from "../positioning";
import { settingsValues } from "../preferences";
import { setStoreCleanupDeferred } from "../store";
import { bumpFetchRequestSeq, clearSearchTimer, fetchPickerPage } from "./list";
import {
	cancelHoverPreview,
	resetPreviewWindowShown,
	setActivePreview,
} from "./preview";
import {
	closeRowContextMenu,
	fallbackAppDisplayName,
	listTransitionDirection,
	pageIndex,
	pickerBounds,
	pickerFooterClosing,
	pickerHovered,
	pickerOrigin,
	pickerShowVersion,
	pickerSize,
	pickerVisible,
	searchActive,
	searchCursor,
	searchInputFocused,
	searchQuery,
	selectedIndex,
	targetAppName,
} from "./state";

const log = createLogger("clipboard");

const HOVER_LEAVE_DELAY_MS = 80;
const FOOTER_COLLAPSE_SETTLE_MS = 200;

let pickerHoverLeaveTimer: ReturnType<typeof setTimeout> | null = null;
let pickerFooterShrinkTimer: ReturnType<typeof setTimeout> | null = null;
let lastAppliedPickerBounds: Bounds | null = null;
let pendingClipboardActions = 0;

function clearPickerHoverLeaveTimer(): void {
	if (pickerHoverLeaveTimer !== null) {
		clearTimeout(pickerHoverLeaveTimer);
		pickerHoverLeaveTimer = null;
	}
}

function clearPickerFooterShrinkTimer(): void {
	if (pickerFooterShrinkTimer !== null) {
		clearTimeout(pickerFooterShrinkTimer);
		pickerFooterShrinkTimer = null;
	}
}

export function resumeCleanupWhenIdle(): void {
	// Hiding the picker must not let cleanup delete a clip before copy or paste reads it.
	if (pickerVisible() || pendingClipboardActions > 0) {
		return;
	}
	try {
		setStoreCleanupDeferred(false);
	} catch {
		// Ignore when store is unavailable.
	}
}

export function enterClipboardAction(): void {
	pendingClipboardActions += 1;
}

export function leaveClipboardAction(): void {
	pendingClipboardActions -= 1;
	resumeCleanupWhenIdle();
}

export function setPickerHovered(hovered: boolean): void {
	clearPickerHoverLeaveTimer();
	if (hovered) {
		clearPickerFooterShrinkTimer();
		batch(() => {
			pickerFooterClosing.set(false);
			pickerHovered.set(true);
		});
		return;
	}
	pickerHoverLeaveTimer = setTimeout(() => {
		pickerHoverLeaveTimer = null;
		if (!pickerHovered()) {
			return;
		}
		clearPickerFooterShrinkTimer();
		batch(() => {
			pickerFooterClosing.set(true);
			pickerHovered.set(false);
		});
		pickerFooterShrinkTimer = setTimeout(() => {
			pickerFooterShrinkTimer = null;
			pickerFooterClosing.set(false);
		}, FOOTER_COLLAPSE_SETTLE_MS);
	}, HOVER_LEAVE_DELAY_MS);
}

export function handlePickerBoundsChange(windowBounds: Bounds): void {
	const bounds = insetBoundsFromShadow(windowBounds);
	const applied = lastAppliedPickerBounds;
	if (
		applied &&
		Math.abs(applied.origin.x - bounds.origin.x) < 1 &&
		Math.abs(applied.origin.y - bounds.origin.y) < 1
	) {
		return;
	}
	lastAppliedPickerBounds = bounds;
	pickerOrigin.set(bounds.origin);
}

export function syncPickerWindowSize(): void {
	if (!isAvailable || !pickerVisible()) {
		return;
	}
	const bounds = pickerBounds();
	const last = lastAppliedPickerBounds;
	if (
		last &&
		Math.abs(last.origin.x - bounds.origin.x) < 0.5 &&
		Math.abs(last.origin.y - bounds.origin.y) < 0.5 &&
		Math.abs(last.size.width - bounds.size.width) < 0.5 &&
		Math.abs(last.size.height - bounds.size.height) < 0.5
	) {
		return;
	}
	const win = Window.get("picker");
	if (!win) {
		return;
	}
	lastAppliedPickerBounds = bounds;
	win.setBounds(expandBoundsForShadow(bounds));
}

export function hidePicker(): void {
	bumpFetchRequestSeq();
	clearSearchTimer();
	cancelHoverPreview();
	clearPickerHoverLeaveTimer();
	clearPickerFooterShrinkTimer();
	lastAppliedPickerBounds = null;
	resetPreviewWindowShown();
	batch(() => {
		pickerVisible.set(false);
		closeRowContextMenu();
		pickerHovered.set(false);
		pickerFooterClosing.set(false);
		searchInputFocused.set(false);
		setActivePreview(null);
	});
	resumeCleanupWhenIdle();
	if (isAvailable) {
		Window.get("preview")?.hide();
		Window.get("picker")?.hide();
	}
}

export function showPicker(options?: { trayBounds?: Bounds | null }): void {
	clearSearchTimer();
	cancelHoverPreview();
	clearPickerHoverLeaveTimer();
	clearPickerFooterShrinkTimer();
	try {
		setStoreCleanupDeferred(true);
	} catch {
		// Ignore when store is unavailable.
	}

	batch(() => {
		closeRowContextMenu();
		searchQuery.set("");
		searchCursor.set(0);
		searchActive.set(false);
		searchInputFocused.set(false);
		pickerHovered.set(false);
		pickerFooterClosing.set(false);
		listTransitionDirection.set("none");
		setActivePreview(null);
		pageIndex.set(0);
		selectedIndex.set(0);
	});

	const size = pickerSize();
	const currentDisplays = displays();
	let origin = { x: 0, y: 0 };

	const { quickMenuPopupPosition, quickMenuFallbackPosition } =
		settingsValues();
	const position: PickerPopupPosition =
		quickMenuPopupPosition === "mouse" || quickMenuPopupPosition === "center"
			? quickMenuPopupPosition
			: "caret";
	const fallbackPosition: PickerFallbackPosition =
		quickMenuFallbackPosition === "center" ? "center" : "mouse";

	let target: ReturnType<typeof captureTarget> | null = null;
	try {
		target = captureTarget(!options?.trayBounds && position === "caret");
		targetAppName.set(
			target.appName ?? fallbackAppDisplayName(target.app) ?? null,
		);
	} catch (error) {
		log.warn("failed to capture paste target", error);
		targetAppName.set(null);
	}

	if (options?.trayBounds) {
		origin = computePickerPositionFromTray(
			options.trayBounds,
			size,
			currentDisplays,
		);
	} else if (target) {
		origin = computePickerPosition({
			caret: target.caret ?? null,
			focusedInput: target.focusedInput,
			cursor: target.cursor,
			windowSize: size,
			displays: currentDisplays,
			position,
			fallbackPosition,
		});
	} else {
		origin = computePickerPosition({
			caret: null,
			cursor: { x: 0, y: 0 },
			windowSize: size,
			displays: currentDisplays,
			position,
			fallbackPosition,
		});
	}

	pickerOrigin.set(origin);
	lastAppliedPickerBounds = { origin, size };
	batch(() => {
		pickerShowVersion.update((v) => v + 1);
		pickerVisible.set(true);
	});

	void fetchPickerPage("first");
	if (isAccessibilityDenied()) {
		void refreshAccessibilityStatus();
	}

	if (isAvailable) {
		const win = Window.get("picker");
		if (win) {
			win.setBounds(expandBoundsForShadow({ origin, size }));
			win.show();
			// Per Stage 0 macOS V1/V2: non-activating NSPanel must be focused after show()
			// to become key window and receive keyboard/IME input without activating the app.
			if (platform.os === "macos") {
				win.focus();
			}
		}
	}
}

export function togglePicker(options?: { trayBounds?: Bounds | null }): void {
	if (pickerVisible()) {
		hidePicker();
	} else {
		showPicker(options);
	}
}

export function handlePickerFocusChange(focused: boolean): void {
	if (!focused && pickerVisible()) {
		hidePicker();
	}
}
