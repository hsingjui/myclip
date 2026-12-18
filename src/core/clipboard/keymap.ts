import { keymap, platform } from "nsh";
import type { KeyEvent } from "nsh/types";
import {
	type CapturedKeyEvent,
	captureBrowseKeys,
	onOutsidePickerPress,
} from "../hotkey";
import { createLogger } from "../logger";
import {
	activateClip,
	copyClip,
	deleteClip,
	handleRowContextMenuKey,
	togglePinClip,
} from "./actions";
import {
	backspaceSearch,
	clearSearch,
	deleteSearchForward,
	insertSearchText,
	moveSearchCursor,
	moveSelection,
	nextPage,
	openSearch,
	prevPage,
	selectIndex,
	setSearchCursorTo,
	setSearchInput,
	shiftCategory,
} from "./list";
import { togglePreview } from "./preview";
import {
	clipItems,
	contextMenuOpen,
	digitToRowIndex,
	pickerVisible,
	searchActive,
	searchInputFocused,
	searchQuery,
	selectedClip,
} from "./state";
import { hidePicker } from "./window";

const log = createLogger("clipboard");

let stopOutsidePress: (() => void) | null = null;
let browseKeysCaptured = false;

function isPrintableSearchKey(e: KeyEvent): boolean {
	if (e.modifiers.control || e.modifiers.alt || e.modifiers.platform) {
		return false;
	}
	return e.key.length === 1;
}

function isPrintableTriggerKey(e: KeyEvent): boolean {
	if (!isPrintableSearchKey(e)) {
		return false;
	}
	if (e.key === " " || (e.key >= "0" && e.key <= "9")) {
		return false;
	}
	return true;
}

export function handleCapturedBrowseKey(event: CapturedKeyEvent): void {
	if (!pickerVisible()) {
		return;
	}
	if (contextMenuOpen()) {
		if (event.kind === "navigation") {
			handleRowContextMenuKey(event.key);
		}
		return;
	}
	if (event.kind === "printable") {
		if (searchActive()) {
			insertSearchText(event.key);
		} else {
			openSearch(event.key);
		}
		return;
	}

	const key = event.key;
	if (event.ctrl && !event.alt) {
		const lower = key.toLowerCase();
		if (lower === "c") {
			const item = selectedClip();
			if (item) {
				void copyClip(item);
			}
			return;
		}
		if (!event.shift && lower === "p") {
			const item = selectedClip();
			if (item) {
				void togglePinClip(item);
			}
			return;
		}
		if (!event.shift && lower === "f") {
			openSearch();
			return;
		}
		if (!event.shift && key === "Backspace") {
			if (searchActive() && searchQuery().length > 0) {
				setSearchInput("", 0);
			}
			return;
		}
		if (!event.shift && key.length === 1 && key >= "0" && key <= "9") {
			const item = clipItems()[digitToRowIndex(Number(key))];
			if (item) {
				void activateClip(item);
			}
			return;
		}
		return;
	}

	if (event.alt && !event.ctrl) {
		if (key.length === 1 && key >= "0" && key <= "9") {
			selectIndex(digitToRowIndex(Number(key)));
		}
		return;
	}

	switch (key) {
		case "ArrowUp":
			moveSelection(-1);
			break;
		case "ArrowDown":
			moveSelection(1);
			break;
		case "ArrowLeft":
			if (searchActive() && searchQuery().length > 0) {
				moveSearchCursor(-1);
			} else {
				shiftCategory(-1);
			}
			break;
		case "ArrowRight":
			if (searchActive() && searchQuery().length > 0) {
				moveSearchCursor(1);
			} else {
				shiftCategory(1);
			}
			break;
		case "Home":
			if (searchActive()) {
				setSearchCursorTo(0);
			}
			break;
		case "End":
			if (searchActive()) {
				setSearchCursorTo(Array.from(searchQuery()).length);
			}
			break;
		case "Backspace":
			if (searchActive()) {
				backspaceSearch();
			}
			break;
		case "Tab":
			if (event.shift) {
				prevPage();
			} else {
				nextPage();
			}
			break;
		case "Enter": {
			const item = selectedClip();
			if (item) {
				void activateClip(item, { invertPlain: event.shift });
			}
			break;
		}
		case "Escape":
			if (searchActive()) {
				clearSearch();
			} else {
				hidePicker();
			}
			break;
		case " ":
			if (searchActive() && searchQuery().length > 0) {
				insertSearchText(" ");
			} else if (searchQuery().length === 0) {
				togglePreview();
			}
			break;
		case "Delete":
			if (searchActive()) {
				deleteSearchForward();
			} else {
				const item = selectedClip();
				if (item) {
					void deleteClip(item);
				}
			}
			break;
		default:
			if (!event.shift && key.length === 1 && key >= "0" && key <= "9") {
				if (searchActive()) {
					insertSearchText(key);
				} else {
					const item = clipItems()[digitToRowIndex(Number(key))];
					if (item) {
						void activateClip(item);
					}
				}
			}
			break;
	}
}

export function syncWindowsPickerHooks(os: string = platform.os): void {
	if (os !== "windows") {
		return;
	}
	const visible = pickerVisible();

	if (visible) {
		if (!stopOutsidePress) {
			try {
				stopOutsidePress = onOutsidePickerPress(() => {
					if (pickerVisible()) {
						hidePicker();
					}
				});
			} catch (error) {
				log.warn("failed to install outside-press hook", error);
				stopOutsidePress = null;
			}
		}
	} else if (stopOutsidePress) {
		const stop = stopOutsidePress;
		stopOutsidePress = null;
		try {
			stop();
		} catch {
			// Ignore hook teardown errors.
		}
	}

	if (visible) {
		if (!browseKeysCaptured) {
			try {
				captureBrowseKeys(handleCapturedBrowseKey);
				browseKeysCaptured = true;
			} catch (error) {
				log.warn("failed to capture browse keys", error);
				browseKeysCaptured = false;
			}
		}
	} else if (browseKeysCaptured) {
		browseKeysCaptured = false;
		try {
			captureBrowseKeys(null);
		} catch {
			// Ignore hook teardown errors.
		}
	}
}

export function teardownWindowsPickerHooks(): void {
	if (browseKeysCaptured) {
		browseKeysCaptured = false;
		try {
			captureBrowseKeys(null);
		} catch {
			// Ignore hook teardown errors.
		}
	}
	if (stopOutsidePress) {
		const stop = stopOutsidePress;
		stopOutsidePress = null;
		try {
			stop();
		} catch {
			// Ignore hook teardown errors.
		}
	}
}

/**
 * Activates search mode immediately when a printable non-digit key is pressed
 * while browsing the picker, and buffers subsequent keystrokes until the search
 * `<Input>` actually receives focus (structured shortcuts are bound via `bindPickerKeymap`).
 */
export function handlePickerKeyDown(e: KeyEvent): boolean {
	if (!pickerVisible() || e.isComposing || contextMenuOpen()) {
		return false;
	}
	if (!searchActive()) {
		if (isPrintableTriggerKey(e)) {
			openSearch(e.key);
			return true;
		}
		return false;
	}
	if (searchInputFocused()) {
		return false;
	}
	if (isPrintableSearchKey(e)) {
		setSearchInput(searchQuery() + e.key);
		return true;
	}
	if (
		e.key === "Backspace" &&
		!e.modifiers.control &&
		!e.modifiers.alt &&
		!e.modifiers.platform
	) {
		const current = searchQuery();
		if (current.length > 0) {
			setSearchInput(Array.from(current).slice(0, -1).join(""));
			return true;
		}
	}
	return false;
}

function canBrowse(): boolean {
	return pickerVisible() && !contextMenuOpen();
}

export function bindPickerKeymap(): void {
	const alwaysBindings: Record<string, () => void> = {
		escape: () => {
			if (!pickerVisible() || handleRowContextMenuKey("Escape")) return;
			if (searchActive()) {
				clearSearch();
			} else {
				hidePicker();
			}
		},
		tab: () => {
			if (!canBrowse()) return;
			nextPage();
		},
		"shift+tab": () => {
			if (!canBrowse()) return;
			prevPage();
		},
		enter: () => {
			if (!pickerVisible() || handleRowContextMenuKey("Enter")) return;
			const item = selectedClip();
			if (item) {
				void activateClip(item);
			}
		},
		"shift+enter": () => {
			if (!canBrowse()) return;
			const item = selectedClip();
			if (item) {
				void activateClip(item, { invertPlain: true });
			}
		},
		"mod+f": () => {
			if (!canBrowse()) return;
			openSearch();
		},
	};

	for (let digit = 0; digit <= 9; digit += 1) {
		const rowIdx = digitToRowIndex(digit);
		alwaysBindings[`alt+${digit}`] = () => {
			if (!canBrowse()) return;
			selectIndex(rowIdx);
		};
		alwaysBindings[`mod+${digit}`] = () => {
			if (!canBrowse()) return;
			const item = clipItems()[rowIdx];
			if (item) {
				void activateClip(item);
			}
		};
	}

	keymap.bind(alwaysBindings, {
		when: "always",
		overFocused: true,
		scope: "window",
	});

	keymap.bind(
		{
			up: () => {
				if (!pickerVisible() || handleRowContextMenuKey("ArrowUp")) return;
				moveSelection(-1);
			},
			down: () => {
				if (!pickerVisible() || handleRowContextMenuKey("ArrowDown")) return;
				moveSelection(1);
			},
		},
		{
			when: "always",
			repeat: true,
			overFocused: true,
			scope: "window",
		},
	);

	const browseBindings: Record<string, () => void> = {
		"mod+c": () => {
			if (!canBrowse()) return;
			const item = selectedClip();
			if (item) {
				void copyClip(item);
			}
		},
		"mod+p": () => {
			if (!canBrowse()) return;
			const item = selectedClip();
			if (item) {
				void togglePinClip(item);
			}
		},
		delete: () => {
			if (!canBrowse()) return;
			const item = selectedClip();
			if (item) {
				void deleteClip(item);
			}
		},
		space: () => {
			if (!canBrowse()) return;
			if (searchQuery().length === 0) {
				togglePreview();
			}
		},
		left: () => {
			if (!canBrowse()) return;
			if (searchQuery().length === 0) {
				shiftCategory(-1);
			}
		},
		right: () => {
			if (!canBrowse()) return;
			if (searchQuery().length === 0) {
				shiftCategory(1);
			}
		},
	};

	if (platform.os === "macos") {
		browseBindings["ctrl+f"] = () => {
			if (!canBrowse()) return;
			openSearch();
		};
	}

	for (let digit = 0; digit <= 9; digit += 1) {
		const rowIdx = digitToRowIndex(digit);
		browseBindings[String(digit)] = () => {
			if (!canBrowse() || searchActive()) return;
			const item = clipItems()[rowIdx];
			if (item) {
				void activateClip(item);
			}
		};
	}

	keymap.bind(browseBindings, {
		when: "notEditing",
		overFocused: "pointer",
		scope: "window",
	});
}
