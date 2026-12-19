import { batch, platform, reduceMotion, untracked } from "nsh";
import { displays, isAvailable, Window } from "nsh/desktop";
import type { Bounds } from "nsh/types";
import { createLogger } from "../logger";
import { captureTarget } from "../paste";
import {
	isAccessibilityDenied,
	refreshAccessibilityStatus,
} from "../permissions";
import {
	computePickerPlacement,
	computePickerPlacementFromTray,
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
	animatedClipListHeight,
	clipListHeight,
	clipListPointerScreenY,
	closeRowContextMenu,
	contextMenuOpen,
	fallbackAppDisplayName,
	listTransitionDirection,
	pageIndex,
	pickerBounds,
	pickerFooterClosing,
	pickerFooterHeight,
	pickerHovered,
	pickerPlacement,
	pickerShowVersion,
	pickerSize,
	pickerVisible,
	searchActive,
	searchCursor,
	searchInputFocused,
	searchQuery,
	selectedIndex,
	targetAppName,
	targetClipListHeight,
} from "./state";

const log = createLogger("clipboard");

const HOVER_LEAVE_DELAY_MS = 80;
const FOOTER_COLLAPSE_SETTLE_MS = 200;
const PICKER_RESIZE_DURATION_MS = 160;

let pickerResizeFrame: number | undefined;
let pickerResizeTarget: { height: number; animate: boolean } | null = null;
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
	// Resize notifications can arrive a frame late; only a same-size move reanchors the picker.
	if (
		!applied ||
		Math.abs(applied.size.width - bounds.size.width) >= 1 ||
		Math.abs(applied.size.height - bounds.size.height) >= 1 ||
		(Math.abs(applied.origin.x - bounds.origin.x) < 1 &&
			Math.abs(applied.origin.y - bounds.origin.y) < 1)
	) {
		return;
	}
	lastAppliedPickerBounds = bounds;
	pickerPlacement.update((placement) => ({
		...placement,
		origin: bounds.origin,
		bodyHeight: bounds.size.height - pickerFooterHeight(),
	}));
}

function resetPickerResize(height: number | null = null): void {
	cancelAnimationFrame(pickerResizeFrame);
	pickerResizeFrame = undefined;
	pickerResizeTarget = null;
	animatedClipListHeight.set(height);
}

function syncPickerListHeight(): void {
	const target = targetClipListHeight();
	const animate = isAvailable && !reduceMotion() && !contextMenuOpen();
	if (
		target === pickerResizeTarget?.height &&
		animate === pickerResizeTarget.animate
	) {
		return;
	}
	cancelAnimationFrame(pickerResizeFrame);
	pickerResizeFrame = undefined;
	pickerResizeTarget = { height: target, animate };
	const from = untracked(clipListHeight);
	if (from === target) {
		return;
	}
	const duration = animate ? PICKER_RESIZE_DURATION_MS : 0;
	let start: number | undefined;
	const step = (now: number) => {
		start ??= now;
		const progress = duration === 0 ? 1 : Math.min(1, (now - start) / duration);
		const eased = 1 - (1 - progress) ** 3;
		pickerResizeFrame = progress < 1 ? requestAnimationFrame(step) : undefined;
		animatedClipListHeight.set(Math.round(from + (target - from) * eased));
	};
	pickerResizeFrame = requestAnimationFrame(step);
}

export function syncPickerWindowSize(): void {
	if (!pickerVisible()) {
		return;
	}
	syncPickerListHeight();
	if (!isAvailable) {
		return;
	}
	const bounds = pickerBounds();
	const last = lastAppliedPickerBounds;
	const sameOrigin =
		last !== null &&
		Math.abs(last.origin.x - bounds.origin.x) < 0.5 &&
		Math.abs(last.origin.y - bounds.origin.y) < 0.5;
	if (
		sameOrigin &&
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
	const windowBounds = expandBoundsForShadow(bounds);
	win.setBounds(sameOrigin ? { size: windowBounds.size } : windowBounds);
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
		clipListPointerScreenY.set(null);
		resetPickerResize();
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
		clipListPointerScreenY.set(null);
		pickerHovered.set(false);
		pickerFooterClosing.set(false);
		listTransitionDirection.set("none");
		setActivePreview(null);
		pageIndex.set(0);
		selectedIndex.set(0);
		// Seed the displayed height before the first page load can resize it.
		resetPickerResize(isAvailable ? targetClipListHeight() : null);
	});

	const size = pickerSize();
	const currentDisplays = displays();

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

	const placement = options?.trayBounds
		? computePickerPlacementFromTray(options.trayBounds, size, currentDisplays)
		: computePickerPlacement({
				caret: target?.caret ?? null,
				focusedInput: target?.focusedInput,
				cursor: target?.cursor ?? { x: 0, y: 0 },
				windowSize: size,
				displays: currentDisplays,
				position,
				fallbackPosition,
			});

	const bounds = batch(() => {
		const footerHeight = pickerFooterHeight();
		pickerPlacement.set({
			...placement,
			bodyHeight: size.height - footerHeight,
		});
		const initialBounds = pickerBounds();
		pickerPlacement.set({
			...placement,
			origin: initialBounds.origin,
			bodyHeight: initialBounds.size.height - footerHeight,
		});
		lastAppliedPickerBounds = initialBounds;
		pickerShowVersion.update((v) => v + 1);
		pickerVisible.set(true);
		return initialBounds;
	});

	void fetchPickerPage("first");
	if (isAccessibilityDenied()) {
		void refreshAccessibilityStatus();
	}

	if (isAvailable) {
		const win = Window.get("picker");
		if (win) {
			win.setBounds(expandBoundsForShadow(bounds));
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
