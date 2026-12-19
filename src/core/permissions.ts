import {
	appInfo,
	batch,
	Clipboard,
	computed,
	platform,
	reduceMotion,
	signal,
	Storage,
} from "nsh";
import { displays, isAvailable, Window, type WindowRef } from "nsh/desktop";
import { t } from "nsh/i18n";
import type { Bounds } from "nsh/types";
import nshConfig from "../../nsh.json";
import { createLogger } from "./logger";
import {
	type AccessibilityStatus,
	beginAppIconDrag,
	getAccessibilityStatus,
	getSystemSettingsBounds,
	openAccessibilitySettings,
	type TargetRect,
} from "./paste";

const log = createLogger("permissions");

export const ONBOARDING_STORAGE_KEY = "myclip:onboarding:v1";
export const ACCESSIBILITY_POLL_INTERVAL_MS = 1000;
const SETTINGS_FOLLOW_INTERVAL_MS = 300;
const SETTINGS_WAIT_INTERVAL_MS = 60;
const SETTINGS_WAIT_TIMEOUT_MS = 1000;
const SETTINGS_DOCK_GAP = 12;
const SETTINGS_DOCK_TOP_OFFSET = 72;
const SETTINGS_DETACH_THRESHOLD = 24;
const SETTINGS_ANIMATION_GRACE_MS = 450;
export const APP_BUNDLE_ID = appInfo().id ?? nshConfig.id;
export const TCC_RESET_COMMAND = `tccutil reset Accessibility ${APP_BUNDLE_ID}`;

export const ONBOARDING_FULL_SIZE = { width: 460, height: 468 } as const;
export const ONBOARDING_COMPACT_SIZE = { width: 244, height: 276 } as const;

export type OnboardingStep = "accessibility" | "shortcut";
export type OnboardingTrigger = "first-launch" | "paste-fallback" | "settings";
export type OnboardingPreviewView = "accessibility" | "compact" | "shortcut";
export type CompactDockSide = "right" | "left";

export interface OnboardingStoredState {
	completed: boolean;
	everGranted: boolean;
}

const DEFAULT_ONBOARDING_STATE: OnboardingStoredState = {
	completed: false,
	everGranted: false,
};

export const accessibilityStatus = signal<AccessibilityStatus>("notNeeded");
export const onboardingOpen = signal(false);
export const onboardingStep = signal<OnboardingStep>("accessibility");
export const onboardingCompact = signal(false);
export const onboardingCompactDockSide = signal<CompactDockSide>("right");
export const onboardingTrigger = signal<OnboardingTrigger>("first-launch");
export const onboardingPreviewMode = signal(false);
export const everGrantedAccessibility = signal(false);
const pasteFallbackReason = signal<"accessibility" | "manual" | null>(null);
export const pasteFallbackNotice = computed(() => {
	switch (pasteFallbackReason()) {
		case "accessibility":
			return t("permissions.copiedAccessibilityNotice");
		case "manual":
			return t("permissions.copiedManualNotice");
		default:
			return null;
	}
});
export const tccCommandCopied = signal(false);

export const isAccessibilityDenied = computed(
	() => platform.os === "macos" && accessibilityStatus() === "denied",
);

export const stalePermissionHintVisible = computed(
	() => isAccessibilityDenied() && everGrantedAccessibility(),
);

export const accessibilityStatusLabel = computed(() => {
	switch (accessibilityStatus()) {
		case "granted":
			return t("permissions.status.granted");
		case "denied":
			return t("permissions.status.denied");
		case "notNeeded":
			return t("permissions.status.notNeeded");
	}
});

let pollTimer: ReturnType<typeof setInterval> | null = null;
let followTimer: ReturnType<typeof setInterval> | null = null;
let dockWaitTimer: ReturnType<typeof setInterval> | null = null;
let lastCompactOrigin: { x: number; y: number } | null = null;
let lastCompactMoveAt = 0;
let compactFollowDetached = false;
let storedState: OnboardingStoredState = { ...DEFAULT_ONBOARDING_STATE };
let promptedOnPaste = false;
let initialized = false;
let permissionsSettingsVisible = false;
let permissionsSessionId = 0;

export function parseOnboardingState(
	raw: string | null,
): OnboardingStoredState {
	if (!raw) {
		return { ...DEFAULT_ONBOARDING_STATE };
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed)
		) {
			return { ...DEFAULT_ONBOARDING_STATE };
		}
		const record = parsed as Record<string, unknown>;
		return {
			completed:
				typeof record.completed === "boolean" ? record.completed : false,
			everGranted:
				typeof record.everGranted === "boolean" ? record.everGranted : false,
		};
	} catch {
		return { ...DEFAULT_ONBOARDING_STATE };
	}
}

async function readOnboardingState(): Promise<OnboardingStoredState> {
	try {
		const raw = await Storage.getItem(ONBOARDING_STORAGE_KEY);
		return parseOnboardingState(raw);
	} catch {
		return { ...DEFAULT_ONBOARDING_STATE };
	}
}

async function writeOnboardingState(
	next: OnboardingStoredState,
): Promise<void> {
	storedState = next;
	try {
		await Storage.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify(next));
	} catch (error) {
		log.warn("failed to save onboarding state", error);
		// Ignore storage errors in non-persistent environments.
	}
}

export function computeCompactOnboardingBounds(
	visibleBounds: Bounds | undefined,
): Bounds {
	if (!visibleBounds) {
		return {
			origin: { x: 80, y: 120 },
			size: { ...ONBOARDING_COMPACT_SIZE },
		};
	}
	// Place floating drag guide on the right side of the primary display so it sits
	// beside macOS System Settings without covering its Accessibility list.
	const margin = 24;
	const x = Math.max(
		visibleBounds.origin.x + margin,
		visibleBounds.origin.x +
			visibleBounds.size.width -
			ONBOARDING_COMPACT_SIZE.width -
			margin,
	);
	const y = Math.round(
		visibleBounds.origin.y +
			Math.max(
				margin,
				(visibleBounds.size.height - ONBOARDING_COMPACT_SIZE.height) / 3,
			),
	);
	return {
		origin: { x, y },
		size: { ...ONBOARDING_COMPACT_SIZE },
	};
}

export interface CompactOnboardingPlacement {
	bounds: Bounds;
	dockSide: CompactDockSide;
}

function findDisplayBoundsForRect(
	rect: TargetRect,
	allDisplays: readonly { visibleBounds: Bounds; primary?: boolean }[],
	fallback: Bounds | undefined,
): Bounds | undefined {
	const cx = rect.x + rect.width / 2;
	const cy = rect.y + rect.height / 2;
	const containing = allDisplays.find(({ visibleBounds: vb }) => {
		return (
			cx >= vb.origin.x &&
			cx <= vb.origin.x + vb.size.width &&
			cy >= vb.origin.y &&
			cy <= vb.origin.y + vb.size.height
		);
	});
	return containing?.visibleBounds ?? fallback;
}

export function computeCompactOnboardingPlacement(
	visibleBounds: Bounds | undefined,
	settingsBounds: TargetRect | null,
	allDisplays: readonly { visibleBounds: Bounds; primary?: boolean }[] = [],
): CompactOnboardingPlacement {
	if (!settingsBounds) {
		return {
			bounds: computeCompactOnboardingBounds(visibleBounds),
			dockSide: "right",
		};
	}

	const w = ONBOARDING_COMPACT_SIZE.width;
	const h = ONBOARDING_COMPACT_SIZE.height;
	const vb = findDisplayBoundsForRect(
		settingsBounds,
		allDisplays,
		visibleBounds,
	);
	const rightX = Math.round(
		settingsBounds.x + settingsBounds.width + SETTINGS_DOCK_GAP,
	);
	const leftX = Math.round(settingsBounds.x - w - SETTINGS_DOCK_GAP);
	// Anchor relative to the top of System Settings so panel height changes don't jitter Y.
	const rawY = Math.round(settingsBounds.y + SETTINGS_DOCK_TOP_OFFSET);

	if (!vb) {
		return {
			bounds: {
				origin: { x: rightX, y: rawY },
				size: { ...ONBOARDING_COMPACT_SIZE },
			},
			dockSide: "right",
		};
	}

	const margin = SETTINGS_DOCK_GAP;
	const minX = vb.origin.x + margin;
	const maxX = Math.max(minX, vb.origin.x + vb.size.width - w - margin);
	const minY = vb.origin.y + margin;
	const maxY = Math.max(minY, vb.origin.y + vb.size.height - h - margin);

	let x: number;
	let dockSide: CompactDockSide;
	if (rightX <= maxX) {
		x = rightX;
		dockSide = "right";
	} else if (leftX >= minX) {
		x = leftX;
		dockSide = "left";
	} else {
		const spaceRight =
			vb.origin.x + vb.size.width - (settingsBounds.x + settingsBounds.width);
		const spaceLeft = settingsBounds.x - vb.origin.x;
		if (spaceRight >= spaceLeft) {
			x = maxX;
			dockSide = "right";
		} else {
			x = minX;
			dockSide = "left";
		}
	}

	const y = Math.min(maxY, Math.max(minY, rawY));
	return {
		bounds: {
			origin: { x, y },
			size: { ...ONBOARDING_COMPACT_SIZE },
		},
		dockSide,
	};
}

function stopCompactSettingsWait(): void {
	if (dockWaitTimer !== null) {
		clearInterval(dockWaitTimer);
		dockWaitTimer = null;
	}
}

function stopCompactSettingsFollow(): void {
	stopCompactSettingsWait();
	if (followTimer !== null) {
		clearInterval(followTimer);
		followTimer = null;
	}
	lastCompactOrigin = null;
	compactFollowDetached = false;
}

function applyCompactPlacement(
	settingsBounds: TargetRect | null,
	animated: boolean,
	win = isAvailable ? Window.get("onboarding") : null,
): void {
	if (!win) {
		return;
	}
	const allDisplays = displays();
	const primary = allDisplays.find((d) => d.primary) ?? allDisplays[0];
	const placement = computeCompactOnboardingPlacement(
		primary?.visibleBounds,
		settingsBounds,
		allDisplays,
	);
	onboardingCompactDockSide.set(placement.dockSide);
	lastCompactOrigin = { ...placement.bounds.origin };
	lastCompactMoveAt = Date.now();
	win.setBounds({
		...placement.bounds,
		animated: animated && !reduceMotion(),
	});
}

function waitAndDockToSystemSettings(
	animated: boolean,
	onReady?: () => void,
	win = isAvailable ? Window.get("onboarding") : null,
): void {
	stopCompactSettingsFollow();
	compactFollowDetached = false;

	if (platform.os !== "macos") {
		if (onReady) {
			onReady();
			return;
		}
		applyCompactPlacement(null, animated, win);
		return;
	}

	const immediate = getSystemSettingsBounds();
	if (immediate) {
		if (onReady) {
			onReady();
			return;
		}
		applyCompactPlacement(immediate, animated, win);
		startCompactSettingsFollow();
		return;
	}

	const startedAt = Date.now();
	let lastSeen: TargetRect | null = null;
	dockWaitTimer = setInterval(() => {
		if (!onReady && (!onboardingOpen() || !onboardingCompact())) {
			stopCompactSettingsWait();
			return;
		}
		const rect = getSystemSettingsBounds();
		const stabilized =
			rect !== null &&
			lastSeen !== null &&
			Math.abs(rect.x - lastSeen.x) < 2 &&
			Math.abs(rect.y - lastSeen.y) < 2 &&
			Math.abs(rect.width - lastSeen.width) < 2;
		if (rect) {
			lastSeen = rect;
		}
		if (stabilized || Date.now() - startedAt >= SETTINGS_WAIT_TIMEOUT_MS) {
			stopCompactSettingsWait();
			if (onReady) {
				onReady();
				return;
			}
			const targetWin = isAvailable ? Window.get("onboarding") : null;
			applyCompactPlacement(lastSeen, animated, targetWin);
			startCompactSettingsFollow();
		}
	}, SETTINGS_WAIT_INTERVAL_MS);
}

function syncCompactWindowToSystemSettings(
	animated: boolean,
	win = isAvailable ? Window.get("onboarding") : null,
): void {
	if (!win || !onboardingOpen() || !onboardingCompact()) {
		stopCompactSettingsFollow();
		return;
	}
	if (compactFollowDetached) {
		return;
	}
	const settingsBounds = getSystemSettingsBounds();
	if (!settingsBounds) {
		return;
	}

	// Stop auto-docking once the user manually drags the compact guide elsewhere.
	if (
		lastCompactOrigin &&
		Date.now() - lastCompactMoveAt > SETTINGS_ANIMATION_GRACE_MS
	) {
		const currentOrigin = win.state()?.bounds.origin;
		if (
			currentOrigin &&
			(Math.abs(currentOrigin.x - lastCompactOrigin.x) >
				SETTINGS_DETACH_THRESHOLD ||
				Math.abs(currentOrigin.y - lastCompactOrigin.y) >
					SETTINGS_DETACH_THRESHOLD)
		) {
			compactFollowDetached = true;
			return;
		}
	}

	const allDisplays = displays();
	const primary = allDisplays.find((d) => d.primary) ?? allDisplays[0];
	const placement = computeCompactOnboardingPlacement(
		primary?.visibleBounds,
		settingsBounds,
		allDisplays,
	);
	onboardingCompactDockSide.set(placement.dockSide);

	const { x, y } = placement.bounds.origin;
	if (
		lastCompactOrigin &&
		Math.abs(lastCompactOrigin.x - x) < 2 &&
		Math.abs(lastCompactOrigin.y - y) < 2
	) {
		return;
	}

	lastCompactOrigin = { x, y };
	lastCompactMoveAt = Date.now();
	win.setBounds({
		...placement.bounds,
		animated: animated && !reduceMotion(),
	});
}

function startCompactSettingsFollow(): void {
	if (platform.os !== "macos" || followTimer !== null) {
		return;
	}
	followTimer = setInterval(() => {
		syncCompactWindowToSystemSettings(true);
	}, SETTINGS_FOLLOW_INTERVAL_MS);
}

function applyOnboardingWindowLayout(
	compact: boolean,
	animated = false,
	win = isAvailable ? Window.get("onboarding") : null,
): void {
	if (!win) {
		return;
	}
	const shouldAnimate = animated && !reduceMotion();
	const allDisplays = displays();
	const primary = allDisplays.find((d) => d.primary) ?? allDisplays[0];
	if (compact) {
		stopCompactSettingsWait();
		compactFollowDetached = false;
		const settingsBounds =
			platform.os === "macos" ? getSystemSettingsBounds() : null;
		applyCompactPlacement(settingsBounds, shouldAnimate, win);
		startCompactSettingsFollow();
	} else if (primary) {
		stopCompactSettingsFollow();
		const vb = primary.visibleBounds;
		win.setBounds({
			origin: {
				x: Math.round(
					vb.origin.x + (vb.size.width - ONBOARDING_FULL_SIZE.width) / 2,
				),
				y: Math.round(
					vb.origin.y + (vb.size.height - ONBOARDING_FULL_SIZE.height) / 2,
				),
			},
			size: { ...ONBOARDING_FULL_SIZE },
			animated: shouldAnimate,
		});
	} else {
		stopCompactSettingsFollow();
	}
}

export function stopAccessibilityPolling(): void {
	if (pollTimer !== null) {
		clearInterval(pollTimer);
		pollTimer = null;
	}
}

function shouldPollAccessibility(): boolean {
	if (
		!initialized ||
		platform.os !== "macos" ||
		accessibilityStatus() !== "denied" ||
		onboardingPreviewMode()
	) {
		return false;
	}
	return (
		(onboardingOpen() && onboardingStep() === "accessibility") ||
		permissionsSettingsVisible
	);
}

export function syncAccessibilityPolling(): void {
	if (shouldPollAccessibility()) {
		startAccessibilityPolling();
	} else {
		stopAccessibilityPolling();
	}
}

export function setPermissionsSettingsVisible(visible: boolean): void {
	if (permissionsSettingsVisible === visible) {
		return;
	}
	permissionsSettingsVisible = visible;
	if (visible && platform.os === "macos") {
		void refreshAccessibilityStatus();
	} else {
		syncAccessibilityPolling();
	}
}

export function startAccessibilityPolling(): void {
	if (platform.os !== "macos" || pollTimer !== null) {
		return;
	}
	pollTimer = setInterval(() => {
		void refreshAccessibilityStatus();
	}, ACCESSIBILITY_POLL_INTERVAL_MS);
}

export async function refreshAccessibilityStatus(): Promise<AccessibilityStatus> {
	const sessionId = permissionsSessionId;
	const status =
		platform.os === "macos" ? await getAccessibilityStatus() : "notNeeded";
	if (sessionId !== permissionsSessionId) {
		return status;
	}
	accessibilityStatus.set(status);

	if (status === "granted") {
		stopAccessibilityPolling();
		pasteFallbackReason.set(null);
		if (!everGrantedAccessibility()) {
			everGrantedAccessibility.set(true);
			void writeOnboardingState({ ...storedState, everGranted: true });
		}
		if (
			!onboardingPreviewMode() &&
			onboardingOpen() &&
			onboardingStep() === "accessibility"
		) {
			if (onboardingTrigger() === "first-launch") {
				batch(() => {
					onboardingCompact.set(false);
					onboardingStep.set("shortcut");
				});
				applyOnboardingWindowLayout(false, true);
			} else {
				stopCompactSettingsFollow();
				batch(() => {
					onboardingCompact.set(false);
					onboardingOpen.set(false);
				});
			}
		}
	} else {
		syncAccessibilityPolling();
	}

	return status;
}

export async function initPermissions(): Promise<void> {
	if (initialized) {
		await refreshAccessibilityStatus();
		return;
	}
	initialized = true;
	const sessionId = permissionsSessionId;
	const loaded = await readOnboardingState();
	if (sessionId !== permissionsSessionId) {
		return;
	}
	storedState = loaded;
	everGrantedAccessibility.set(loaded.everGranted);

	const status = await refreshAccessibilityStatus();
	if (sessionId !== permissionsSessionId) {
		return;
	}
	if (platform.os === "macos" && status === "denied" && !loaded.completed) {
		openOnboarding("first-launch", false);
	}
}

export function presentOnboardingWindow(win: WindowRef): void {
	if (!(onboardingCompact() && dockWaitTimer !== null)) {
		applyOnboardingWindowLayout(onboardingCompact(), false, win);
	}
	win.focus();
}

export function openOnboarding(
	trigger: OnboardingTrigger = "settings",
	compact = false,
): void {
	if (platform.os !== "macos") {
		return;
	}
	const win = isAvailable ? Window.get("onboarding") : null;
	batch(() => {
		onboardingPreviewMode.set(false);
		onboardingTrigger.set(trigger);
		onboardingStep.set("accessibility");
		onboardingCompact.set(compact);
		onboardingOpen.set(true);
		tccCommandCopied.set(false);
	});
	void refreshAccessibilityStatus();
	if (win) {
		presentOnboardingWindow(win);
	}
}

export function previewOnboarding(
	view: OnboardingPreviewView = "accessibility",
): void {
	if (!appInfo().development) {
		return;
	}
	const win = isAvailable ? Window.get("onboarding") : null;
	batch(() => {
		onboardingPreviewMode.set(true);
		onboardingTrigger.set("first-launch");
		onboardingStep.set(view === "shortcut" ? "shortcut" : "accessibility");
		onboardingCompact.set(view === "compact");
		onboardingOpen.set(true);
		tccCommandCopied.set(false);
	});
	if (win) {
		presentOnboardingWindow(win);
	}
}

export function closeOnboarding(): void {
	stopCompactSettingsFollow();
	batch(() => {
		onboardingPreviewMode.set(false);
		onboardingOpen.set(false);
		onboardingCompact.set(false);
	});
	syncAccessibilityPolling();
}

export function skipOnboarding(): void {
	const preview = onboardingPreviewMode();
	promptedOnPaste = false;
	closeOnboarding();
	if (!preview) {
		void writeOnboardingState({ ...storedState, completed: true });
	}
}

export function completeOnboarding(): void {
	const preview = onboardingPreviewMode();
	closeOnboarding();
	if (!preview) {
		void writeOnboardingState({ ...storedState, completed: true });
	}
}

export function openSystemAccessibilityAndCompact(): void {
	openAccessibilitySettings();
	if (onboardingPreviewMode()) {
		onboardingCompact.set(true);
		waitAndDockToSystemSettings(true);
		return;
	}
	if (!onboardingOpen()) {
		if (platform.os !== "macos") {
			return;
		}
		waitAndDockToSystemSettings(false, () => {
			openOnboarding("settings", true);
		});
		return;
	}
	onboardingCompact.set(true);
	waitAndDockToSystemSettings(true);
	startAccessibilityPolling();
}

export function expandOnboarding(): void {
	onboardingCompact.set(false);
	applyOnboardingWindowLayout(false, true);
}

export function triggerAppIconDrag(): void {
	beginAppIconDrag();
}

export function clearPasteFallbackNotice(): void {
	pasteFallbackReason.set(null);
}

export async function handleCopiedOnlyPaste(): Promise<void> {
	const status = await refreshAccessibilityStatus();
	if (platform.os === "macos" && status === "denied") {
		pasteFallbackReason.set("accessibility");
		if (!promptedOnPaste) {
			promptedOnPaste = true;
			openOnboarding("paste-fallback", true);
		}
		return;
	}
	pasteFallbackReason.set("manual");
}

export async function copyTccResetCommand(): Promise<void> {
	try {
		await Clipboard.writeText(TCC_RESET_COMMAND);
		tccCommandCopied.set(true);
	} catch {
		// Ignore clipboard errors in restricted test environments.
	}
}

export function cleanupPermissions(): void {
	permissionsSessionId += 1;
	stopAccessibilityPolling();
	stopCompactSettingsFollow();
	initialized = false;
	permissionsSettingsVisible = false;
	promptedOnPaste = false;
	batch(() => {
		onboardingPreviewMode.set(false);
		onboardingOpen.set(false);
		onboardingCompact.set(false);
		pasteFallbackReason.set(null);
	});
}
