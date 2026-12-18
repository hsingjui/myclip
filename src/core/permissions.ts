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
	openAccessibilitySettings,
} from "./paste";

const log = createLogger("permissions");

export const ONBOARDING_STORAGE_KEY = "myclip:onboarding:v1";
export const ACCESSIBILITY_POLL_INTERVAL_MS = 1000;
export const APP_BUNDLE_ID = appInfo().id ?? nshConfig.id;
export const TCC_RESET_COMMAND = `tccutil reset Accessibility ${APP_BUNDLE_ID}`;

export const ONBOARDING_FULL_SIZE = { width: 420, height: 348 } as const;
export const ONBOARDING_COMPACT_SIZE = { width: 244, height: 276 } as const;

export type OnboardingStep = "accessibility" | "shortcut";
export type OnboardingTrigger = "first-launch" | "paste-fallback" | "settings";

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
export const onboardingTrigger = signal<OnboardingTrigger>("first-launch");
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

function applyOnboardingWindowLayout(
	compact: boolean,
	animated = false,
	win = isAvailable ? Window.get("onboarding") : null,
): void {
	if (!win) {
		return;
	}
	const shouldAnimate = animated && !reduceMotion();
	const primary = displays().find((d) => d.primary) ?? displays()[0];
	if (compact) {
		win.setBounds({
			...computeCompactOnboardingBounds(primary?.visibleBounds),
			animated: shouldAnimate,
		});
	} else if (primary) {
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
		accessibilityStatus() !== "denied"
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
		if (onboardingOpen() && onboardingStep() === "accessibility") {
			if (onboardingTrigger() === "first-launch") {
				batch(() => {
					onboardingCompact.set(false);
					onboardingStep.set("shortcut");
				});
				applyOnboardingWindowLayout(false, true);
			} else {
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
	applyOnboardingWindowLayout(onboardingCompact(), false, win);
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

export function closeOnboarding(): void {
	batch(() => {
		onboardingOpen.set(false);
		onboardingCompact.set(false);
	});
	syncAccessibilityPolling();
}

export function skipOnboarding(): void {
	promptedOnPaste = false;
	closeOnboarding();
	void writeOnboardingState({ ...storedState, completed: true });
}

export function completeOnboarding(): void {
	closeOnboarding();
	void writeOnboardingState({ ...storedState, completed: true });
}

export function openSystemAccessibilityAndCompact(): void {
	openAccessibilitySettings();
	if (!onboardingOpen()) {
		openOnboarding("settings", true);
		return;
	}
	onboardingCompact.set(true);
	applyOnboardingWindowLayout(true, true);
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
	initialized = false;
	permissionsSettingsVisible = false;
	promptedOnPaste = false;
	batch(() => {
		onboardingOpen.set(false);
		onboardingCompact.set(false);
		pasteFallbackReason.set(null);
	});
}
