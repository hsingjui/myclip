import { Clipboard, computed, signal } from "nsh";
import { t } from "nsh/i18n";
import type { PruneResult } from "../../types";
import { createLogger } from "../logger";
import { settingsValues } from "../preferences";
import type { ClearHistoryRange } from "../settingsStorage";
import {
	buildClearHistoryConfirmContent,
	buildPruneConfirmContent,
	clipboardTextMatchesDeletedClip,
	computeClearSince,
	formatPruneDoneLabel,
} from "../settingsStorage";
import { clearClips, listClips, pruneClips } from "../store";
import { refreshStoreUsage } from "./state";
import type {
	ClearHistoryStatus,
	PruneHistoryStatus,
	SettingsConfirmRequest,
} from "./types";

const log = createLogger("settings");

export const clearHistoryRange = signal<ClearHistoryRange>("all");
export const clearHistoryIncludePinned = signal(false);
export const clearHistoryStatus = signal<ClearHistoryStatus>("idle");
export const pruneIncludePinned = signal(false);
export const pruneHistoryStatus = signal<PruneHistoryStatus>("idle");
const pruneHistoryLastResult = signal<PruneResult | null>(null);
export const pruneHistoryDoneLabel = computed(() => {
	const result = pruneHistoryLastResult();
	return result
		? formatPruneDoneLabel(result)
		: t("settings.storage.prune.done");
});
export const pendingSettingsConfirm = signal<SettingsConfirmRequest | null>(
	null,
);

let clearHistoryResetTimer: ReturnType<typeof setTimeout> | null = null;
let pruneHistoryResetTimer: ReturnType<typeof setTimeout> | null = null;

export function dismissSettingsConfirm(): void {
	if (pendingSettingsConfirm() !== null) {
		pendingSettingsConfirm.set(null);
	}
}

export function requestPruneHistoryConfirm(): void {
	if (pruneHistoryStatus() === "pending" || pendingSettingsConfirm() !== null) {
		return;
	}
	const content = buildPruneConfirmContent(
		settingsValues(),
		pruneIncludePinned(),
	);
	pendingSettingsConfirm.set({
		kind: "prune",
		...content,
		cancelLabel: t("common.cancel"),
		destructive: true,
	});
}

export function requestClearHistoryConfirm(): void {
	if (clearHistoryStatus() === "pending" || pendingSettingsConfirm() !== null) {
		return;
	}
	const content = buildClearHistoryConfirmContent(
		clearHistoryRange(),
		clearHistoryIncludePinned(),
	);
	pendingSettingsConfirm.set({
		kind: "clear",
		...content,
		cancelLabel: t("common.cancel"),
		destructive: true,
	});
}

export function confirmSettingsAction(): void {
	const request = pendingSettingsConfirm();
	if (!request) {
		return;
	}
	pendingSettingsConfirm.set(null);
	if (request.kind === "prune") {
		void pruneHistoryNow();
	} else {
		void clearHistoryNow();
	}
}

export async function pruneHistoryNow(): Promise<void> {
	if (pruneHistoryStatus() === "pending") {
		return;
	}
	const includePinned = pruneIncludePinned();
	if (pruneHistoryResetTimer !== null) {
		clearTimeout(pruneHistoryResetTimer);
		pruneHistoryResetTimer = null;
	}
	pruneHistoryStatus.set("pending");
	let outcome: PruneHistoryStatus = "error";
	try {
		const result = await pruneClips({ keepPinned: !includePinned });
		pruneHistoryLastResult.set(result);
		await refreshStoreUsage();
		outcome = "done";
	} catch (error) {
		log.error("failed to prune history", error);
		// Surface the failure on the button instead of an unhandled rejection.
	} finally {
		pruneHistoryStatus.set(outcome);
		pruneHistoryResetTimer = setTimeout(() => {
			pruneHistoryResetTimer = null;
			pruneHistoryStatus.set("idle");
		}, 2000);
	}
}

export async function clearHistoryNow(): Promise<void> {
	if (clearHistoryStatus() === "pending") {
		return;
	}
	if (clearHistoryResetTimer !== null) {
		clearTimeout(clearHistoryResetTimer);
		clearHistoryResetTimer = null;
	}
	clearHistoryStatus.set("pending");
	let outcome: ClearHistoryStatus = "error";
	try {
		const range = clearHistoryRange();
		const keepPinned = !clearHistoryIncludePinned();
		const since = computeClearSince(range);

		// Per docs/technical-design.md §2.5: when clearing all history, also clear
		// the system clipboard if its current text belongs to a deleted clip.
		let clipboardTextToClear: string | undefined;
		if (since === undefined) {
			try {
				if (await Clipboard.hasText()) {
					const currentText = await Clipboard.readText();
					if (currentText.trim().length > 0) {
						const { items } = await listClips({ limit: 50 });
						if (
							clipboardTextMatchesDeletedClip(currentText, items, keepPinned)
						) {
							clipboardTextToClear = currentText;
						}
					}
				}
			} catch {
				// Ignore clipboard read failures.
			}
		}

		await clearClips({ since, keepPinned });
		if (clipboardTextToClear !== undefined) {
			try {
				if ((await Clipboard.readText()) === clipboardTextToClear) {
					await Clipboard.writeText("");
				}
			} catch {
				// Ignore clipboard access failures.
			}
		}
		await refreshStoreUsage();
		outcome = "done";
	} catch (error) {
		log.error("failed to clear history", error);
		// Surface the failure on the button instead of an unhandled rejection.
	} finally {
		clearHistoryStatus.set(outcome);
		clearHistoryResetTimer = setTimeout(() => {
			clearHistoryResetTimer = null;
			clearHistoryStatus.set("idle");
		}, 1500);
	}
}
