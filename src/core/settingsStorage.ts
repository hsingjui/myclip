import type { KeyEvent } from "nsh";
import { Storage } from "nsh";
import { t } from "nsh/i18n";
import type { ClipItem, PruneResult, StoreLimits, StoreUsage } from "../types";
import { createLogger } from "./logger";

const log = createLogger("settings");

export const SETTINGS_STORAGE_KEY = "myclip:settings:v1";
const MS_PER_HOUR = 3_600_000;
const MAX_PREVIEW_CHARS = 200;

export type ClearHistoryRange = "1h" | "today" | "all";

export interface StorageLimitSettings {
	storageRetentionDays: string;
	storageMaxItems: string;
	storageMaxBytes: string;
	storageMaxImageBytes: string;
}

export const DEFAULT_STORE_LIMITS = {
	maxAgeDays: 30,
	maxCount: 1000,
	maxBytes: 1024 * 1024 * 1024,
	maxImageBytes: 20 * 1024 * 1024,
} as const satisfies StoreLimits;

function parsePositiveInt(
	raw: string,
	fallback: number,
	max = Number.MAX_SAFE_INTEGER,
): number {
	const parsed = Number(raw);
	return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= max
		? parsed
		: fallback;
}

/**
 * Safely merges persisted JSON with defaults, dropping unknown or mistyped keys.
 */
export function parseStoredSettings<T extends object>(
	raw: string | null,
	defaults: T,
): T {
	if (!raw) {
		return { ...defaults };
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed)
		) {
			return { ...defaults };
		}
		const record = parsed as Record<string, unknown>;
		const result = { ...defaults } as Record<string, unknown>;
		for (const key of Object.keys(defaults)) {
			const candidate = record[key];
			if (candidate !== undefined && typeof candidate === typeof result[key]) {
				result[key] = candidate;
			}
		}
		return result as T;
	} catch (error) {
		log.warn("stored settings are corrupt, using defaults", error);
		return { ...defaults };
	}
}

/**
 * Converts UI storage settings strings into the Rust `Store.setLimits` payload.
 */
export function settingsToStoreLimits(
	values: StorageLimitSettings,
): StoreLimits {
	const maxAgeDays =
		values.storageRetentionDays === "forever"
			? null
			: parsePositiveInt(
					values.storageRetentionDays,
					DEFAULT_STORE_LIMITS.maxAgeDays,
					0xffffffff,
				);
	const maxCount =
		values.storageMaxItems === "unlimited"
			? 0
			: parsePositiveInt(
					values.storageMaxItems,
					DEFAULT_STORE_LIMITS.maxCount,
					0xffffffff,
				);
	const maxBytes =
		values.storageMaxBytes === "unlimited"
			? 0
			: parsePositiveInt(values.storageMaxBytes, DEFAULT_STORE_LIMITS.maxBytes);
	const maxImageBytes =
		values.storageMaxImageBytes === "unlimited"
			? 0
			: parsePositiveInt(
					values.storageMaxImageBytes,
					DEFAULT_STORE_LIMITS.maxImageBytes,
				);

	return {
		maxAgeDays,
		maxCount,
		maxBytes,
		maxImageBytes,
	};
}

/**
 * Computes the `since` epoch-ms lower bound for `Store.clear`.
 */
export function computeClearSince(
	range: ClearHistoryRange,
	nowMs: number = Date.now(),
): number | undefined {
	if (range === "all") {
		return undefined;
	}
	if (range === "1h") {
		return Math.max(0, nowMs - MS_PER_HOUR);
	}
	const startOfDay = new Date(nowMs);
	startOfDay.setHours(0, 0, 0, 0);
	return startOfDay.getTime();
}

/**
 * Checks whether the current system clipboard text matches a clip about to be deleted.
 * Normalizes whitespace to match Rust `make_text_preview` and requires an exact match
 * for non-truncated previews so short clips cannot falsely match unrelated clipboard text.
 */
export function clipboardTextMatchesDeletedClip(
	currentText: string,
	items: readonly Pick<ClipItem, "kind" | "pinned" | "preview">[],
	keepPinned: boolean,
): boolean {
	const normalized = currentText.trim().split(/\s+/).join(" ");
	if (normalized.length === 0) {
		return false;
	}
	return items.some((item) => {
		if (keepPinned && item.pinned) {
			return false;
		}
		if (item.kind !== "text" && item.kind !== "rich") {
			return false;
		}
		if (item.preview.length === 0) {
			return false;
		}
		return item.preview.length >= MAX_PREVIEW_CHARS
			? normalized.startsWith(item.preview)
			: normalized === item.preview;
	});
}

/**
 * Formats a byte count into a compact human-readable label.
 */
export function formatByteSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) {
		return "0 B";
	}
	const kb = 1024;
	const mb = kb * 1024;
	const gb = mb * 1024;
	if (bytes < kb) {
		return `${Math.round(bytes)} B`;
	}
	if (bytes < mb) {
		return `${(bytes / kb).toFixed(1)} KB`;
	}
	if (bytes < gb) {
		return `${(bytes / mb).toFixed(1)} MB`;
	}
	return `${(bytes / gb).toFixed(2)} GB`;
}

export function formatUsageSummary(usage: StoreUsage): string {
	const size = formatByteSize(usage.bytes);
	return usage.count === 1
		? t("settings.storage.usageSummaryOne", { size })
		: t("settings.storage.usageSummary", { count: usage.count, size });
}

function formatByteLimitLabel(bytes: number): string {
	if (bytes <= 0) {
		return t("common.unlimited");
	}
	const gb = 1024 * 1024 * 1024;
	const mb = 1024 * 1024;
	if (bytes >= gb && bytes % gb === 0) {
		return `${bytes / gb} GB`;
	}
	if (bytes >= mb && bytes % mb === 0) {
		return `${bytes / mb} MB`;
	}
	return formatByteSize(bytes);
}

export interface ConfirmContent {
	title: string;
	description: string;
	details: string[];
	warning?: string;
	confirmLabel: string;
}

/**
 * Builds the confirmation dialog content shown before running an on-demand rule-based cleanup.
 */
export function buildPruneConfirmContent(
	values: StorageLimitSettings & { storageSaveImages: boolean },
	includePinned: boolean,
): ConfirmContent {
	const limits = settingsToStoreLimits(values);
	const retentionValue =
		limits.maxAgeDays == null
			? t("common.forever")
			: limits.maxAgeDays === 1
				? t("settings.option.retentionDays.one")
				: t("settings.option.retentionDays.many", { count: limits.maxAgeDays });
	const maxItemsValue =
		limits.maxCount === 0
			? t("common.unlimited")
			: t("settings.option.maxItems.many", { count: limits.maxCount });
	const details = [
		t("settings.storage.confirmPrune.detailRetention", {
			value: retentionValue,
		}),
		t("settings.storage.confirmPrune.detailMaxItems", {
			value: maxItemsValue,
		}),
		t("settings.storage.confirmPrune.detailMaxBytes", {
			value: formatByteLimitLabel(limits.maxBytes),
		}),
	];
	if (values.storageSaveImages) {
		details.push(
			t("settings.storage.confirmPrune.detailMaxImageBytes", {
				value: formatByteLimitLabel(limits.maxImageBytes),
			}),
		);
	}
	details.push(
		t("settings.storage.confirmPrune.detailPinned", {
			value: includePinned
				? t("settings.storage.confirmPrune.pinnedInclude")
				: t("settings.storage.confirmPrune.pinnedKeep"),
		}),
	);
	return {
		title: t("settings.storage.confirmPrune.title"),
		description: t("settings.storage.confirmPrune.description"),
		details,
		warning: includePinned
			? t("settings.storage.confirmPrune.warning")
			: undefined,
		confirmLabel: t("settings.storage.confirmPrune.confirmLabel"),
	};
}

function getClearRangeLabel(range: ClearHistoryRange): string {
	switch (range) {
		case "1h":
			return t("settings.option.clearRange.oneHour");
		case "today":
			return t("settings.option.clearRange.today");
		case "all":
			return t("settings.option.clearRange.all");
	}
}

/**
 * Builds the confirmation dialog content shown before clearing clipboard history.
 */
export function buildClearHistoryConfirmContent(
	range: ClearHistoryRange,
	includePinned: boolean,
): ConfirmContent {
	const rangeLabel = getClearRangeLabel(range);
	const description =
		range === "all"
			? t("settings.storage.confirmClear.descriptionAll")
			: range === "1h"
				? t("settings.storage.confirmClear.descriptionOneHour")
				: t("settings.storage.confirmClear.descriptionToday");
	return {
		title: t("settings.storage.confirmClear.title"),
		description,
		details: [
			t("settings.storage.confirmClear.detailRange", { value: rangeLabel }),
			t("settings.storage.confirmClear.detailPinned", {
				value: includePinned
					? t("settings.storage.confirmClear.pinnedInclude")
					: t("settings.storage.confirmClear.pinnedKeep"),
			}),
		],
		warning: includePinned
			? t("settings.storage.confirmClear.warning")
			: undefined,
		confirmLabel: t("settings.storage.confirmClear.confirmLabel"),
	};
}

/**
 * Formats the transient button feedback label after an on-demand cleanup finishes.
 */
export function formatPruneDoneLabel(result: PruneResult): string {
	if (result.removedClips > 0) {
		return result.removedClips === 1
			? t("settings.storage.prune.doneCountOne")
			: t("settings.storage.prune.doneCount", { count: result.removedClips });
	}
	if (result.removedOrphans > 0) {
		return t("settings.storage.prune.doneOrphans");
	}
	return t("settings.storage.prune.doneNothing");
}

const MODIFIER_ONLY_KEYS = new Set([
	"Shift",
	"Control",
	"Alt",
	"Meta",
	"OS",
	"Super",
	"AltGraph",
	"CapsLock",
	"Dead",
	"Unidentified",
]);

const CODE_TO_KEY: Record<string, string> = {
	Space: "space",
	Semicolon: ";",
	Comma: ",",
	Period: ".",
	Slash: "/",
	Backslash: "\\",
	BracketLeft: "[",
	BracketRight: "]",
	Minus: "-",
	Equal: "=",
	Backquote: "`",
	Quote: "'",
};

export function normalizeShortcutKey(
	event: Pick<KeyEvent, "key" | "code">,
): string | null {
	if (MODIFIER_ONLY_KEYS.has(event.key)) {
		return null;
	}
	if (event.code.startsWith("Key") && event.code.length === 4) {
		return event.code.slice(3).toLowerCase();
	}
	if (event.code.startsWith("Digit") && event.code.length === 6) {
		return event.code.slice(5);
	}
	if (event.code in CODE_TO_KEY) {
		return CODE_TO_KEY[event.code];
	}
	if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(event.key)) {
		return event.key.toLowerCase();
	}
	const lower = event.key.toLowerCase();
	if (lower === " " || lower === "space") {
		return "space";
	}
	if (lower.length === 1) {
		return lower;
	}
	switch (lower) {
		case "enter":
		case "tab":
		case "backspace":
		case "delete":
			return lower;
		case "arrowup":
		case "up":
			return "up";
		case "arrowdown":
		case "down":
			return "down";
		case "arrowleft":
		case "left":
			return "left";
		case "arrowright":
		case "right":
			return "right";
		default:
			return null;
	}
}

const FUNCTION_KEY_PATTERN = /^f([1-9]|1[0-9]|2[0-4])$/;

/**
 * Converts a keyboard event into a canonical NSH shortcut string (e.g. `"mod+shift+v"` or `"f8"`).
 * Allows single function keys (`F1`–`F24`) without modifiers; rejects modifier-only presses
 * and bare non-function keys that would hijack normal typing globally.
 */
export function keyEventToShortcut(
	event: Pick<KeyEvent, "key" | "code" | "modifiers">,
	isMac: boolean,
): string | null {
	const key = normalizeShortcutKey(event);
	if (!key) {
		return null;
	}
	const { control, alt, shift, platform } = event.modifiers;
	if (!control && !alt && !platform && !FUNCTION_KEY_PATTERN.test(key)) {
		return null;
	}

	const parts: string[] = [];
	if (isMac) {
		if (platform) parts.push("mod");
		if (control) parts.push("ctrl");
	} else {
		if (control) parts.push("mod");
		if (platform) parts.push("meta");
	}
	if (alt) parts.push("alt");
	if (shift) parts.push("shift");
	parts.push(key);
	return parts.join("+");
}

const KEY_DISPLAY_NAMES: Record<string, string> = {
	space: "Space",
	enter: "Enter",
	tab: "Tab",
	backspace: "Backspace",
	delete: "Delete",
	up: "↑",
	down: "↓",
	left: "←",
	right: "→",
	arrowup: "↑",
	arrowdown: "↓",
	arrowleft: "←",
	arrowright: "→",
};

/**
 * Formats a canonical NSH shortcut string (`"mod+shift+v"`) for display on the current OS.
 */
export function formatShortcutLabel(shortcut: string, isMac: boolean): string {
	const tokens = shortcut
		.split("+")
		.map((part) => part.trim().toLowerCase())
		.filter(Boolean);
	if (tokens.length === 0) {
		return shortcut;
	}

	const key = tokens[tokens.length - 1];
	const mods = new Set(tokens.slice(0, -1));
	const displayKey = KEY_DISPLAY_NAMES[key] ?? key.toUpperCase();

	if (isMac) {
		const symbols: string[] = [];
		if (mods.has("ctrl")) symbols.push("⌃");
		if (mods.has("alt")) symbols.push("⌥");
		if (mods.has("shift")) symbols.push("⇧");
		if (mods.has("mod") || mods.has("meta")) symbols.push("⌘");
		symbols.push(displayKey);
		return symbols.join(" ");
	}

	const labels: string[] = [];
	if (mods.has("mod") || mods.has("ctrl")) labels.push("Ctrl");
	if (mods.has("meta")) labels.push("Win");
	if (mods.has("alt")) labels.push("Alt");
	if (mods.has("shift")) labels.push("Shift");
	labels.push(displayKey);
	return labels.join(" + ");
}

export async function readStoredSettings<T extends object>(
	defaults: T,
): Promise<T> {
	try {
		const raw = await Storage.getItem(SETTINGS_STORAGE_KEY);
		return parseStoredSettings(raw, defaults);
	} catch (error) {
		log.warn("failed to read settings, using defaults", error);
		return { ...defaults };
	}
}

export async function writeStoredSettings<T extends object>(
	values: T,
): Promise<void> {
	try {
		await Storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(values));
	} catch (error) {
		log.warn("failed to save settings", error);
		// Ignore storage quota/availability errors in non-persistent environments.
	}
}
