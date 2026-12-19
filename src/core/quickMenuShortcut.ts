import { computed, signal } from "nsh";
import { GlobalShortcut } from "nsh/desktop";
import { t } from "nsh/i18n";
import {
	isWindowsSystemShortcut,
	setRegisteredShortcut,
	setSystemShortcut,
} from "./hotkey";
import { createLogger } from "./logger";

const log = createLogger("shortcut");

export type ShortcutConflictReason = "conflict" | "failure" | "singleKey";

function formatShortcutConflict(
	reason: ShortcutConflictReason | null,
): string | null {
	switch (reason) {
		case "conflict":
			return t("settings.shortcut.conflict");
		case "failure":
			return t("settings.shortcut.failure");
		case "singleKey":
			return t("settings.shortcut.singleKeyHint");
		default:
			return null;
	}
}

export interface ShortcutBackend {
	register(shortcut: string, onPress: () => void): boolean | Promise<boolean>;
	unregister(shortcut: string): void;
}

export interface ShortcutApplyResult {
	ok: boolean;
	/** Shortcut registered once the attempt settled (the rollback target on failure). */
	active: string | null;
}

/**
 * Owns the quick-menu shortcut registration: `active` is what the system holds, `suspended`
 * what recording released. Every step runs through one queue so awaited registrations never
 * interleave with recording or with each other.
 */
export function createShortcutRegistrar(backend: ShortcutBackend) {
	const shortcutConflictReason = signal<ShortcutConflictReason | null>(null);
	/** Feedback for the latest registration attempt, shown beside the shortcut control. */
	const shortcutConflict = computed(() =>
		formatShortcutConflict(shortcutConflictReason()),
	);
	/** Configured shortcut left unregistered because nothing could be registered instead. */
	const unavailableShortcut = signal<string | null>(null);

	let handler: (() => void) | null = null;
	let active: string | null = null;
	let suspended: string | null = null;
	let queue: Promise<unknown> = Promise.resolve();

	function enqueue<T>(task: () => T | Promise<T>): Promise<T> {
		const run = queue.then(task);
		queue = run.catch(() => undefined);
		return run;
	}

	function release(shortcut: string | null): void {
		if (!shortcut) {
			return;
		}
		try {
			backend.unregister(shortcut);
		} catch {
			// Ignore unregister errors.
		}
	}

	function releaseActive(): void {
		release(active);
		active = null;
	}

	/** Checks availability while no picker handler is attached yet, then releases it. */
	async function probe(shortcut: string): Promise<boolean> {
		try {
			const ok = await backend.register(shortcut, () => {});
			if (ok) {
				release(shortcut);
			}
			shortcutConflictReason.set(ok ? null : "conflict");
			return ok;
		} catch {
			shortcutConflictReason.set(null);
			return true;
		}
	}

	async function applyNow(shortcut: string): Promise<ShortcutApplyResult> {
		const onPress = handler;
		if (!onPress) {
			releaseActive();
			return { ok: await probe(shortcut), active: null };
		}

		const fallback = active ?? suspended;
		suspended = null;
		if (active !== shortcut) {
			releaseActive();
			let reason: ShortcutConflictReason = "conflict";
			try {
				active = (await backend.register(shortcut, onPress)) ? shortcut : null;
			} catch (error) {
				log.warn(`failed to register shortcut ${shortcut}`, error);
				reason = "failure";
			}
			if (!active) {
				if (reason === "conflict") {
					log.warn(`shortcut ${shortcut} is taken by another app`);
				}
				shortcutConflictReason.set(reason);
				if (fallback && fallback !== shortcut) {
					try {
						active = (await backend.register(fallback, onPress))
							? fallback
							: null;
					} catch {
						// Ignore rollback errors.
					}
				}
				unavailableShortcut.set(active ? null : shortcut);
				return { ok: false, active };
			}
		}
		shortcutConflictReason.set(null);
		unavailableShortcut.set(null);
		return { ok: true, active: shortcut };
	}

	return {
		shortcutConflict,
		setShortcutConflict(reason: ShortcutConflictReason | null): void {
			shortcutConflictReason.set(reason);
		},
		unavailableShortcut,
		setHandler(next: (() => void) | null): void {
			handler = next;
		},
		/** Registers `shortcut`, rolling back to the previous one when it is taken. */
		apply(shortcut: string): Promise<ShortcutApplyResult> {
			return enqueue(() => applyNow(shortcut));
		},
		unregister(): Promise<void> {
			return enqueue(releaseActive);
		},
		/** Releases the live shortcut so the keystroke being recorded reaches the recorder. */
		suspend(): Promise<void> {
			return enqueue(() => {
				if (active) {
					suspended = active;
					releaseActive();
				}
			});
		},
		/** Re-registers the shortcut released by `suspend`. */
		resume(): Promise<void> {
			return enqueue(async () => {
				const restore = suspended;
				suspended = null;
				if (restore && handler) {
					await applyNow(restore);
				}
			});
		},
	};
}

const systemBackend: ShortcutBackend = {
	async register(shortcut, onPress) {
		if (isWindowsSystemShortcut(shortcut)) {
			return setSystemShortcut(shortcut, () => onPress());
		}
		const registered = await GlobalShortcut.register(shortcut, onPress);
		if (registered) setRegisteredShortcut(shortcut);
		return registered;
	},
	unregister(shortcut) {
		if (isWindowsSystemShortcut(shortcut)) {
			setSystemShortcut(null);
		} else {
			GlobalShortcut.unregister(shortcut);
			setRegisteredShortcut(null);
		}
	},
};

const registrar = createShortcutRegistrar(systemBackend);

export const { shortcutConflict, setShortcutConflict, unavailableShortcut } =
	registrar;
export const setQuickMenuShortcutHandler = registrar.setHandler;
export const applyQuickMenuShortcut = registrar.apply;
export const unregisterQuickMenuShortcut = registrar.unregister;
export const suspendQuickMenuShortcut = registrar.suspend;
export const resumeQuickMenuShortcut = registrar.resume;
