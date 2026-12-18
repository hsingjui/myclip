import { batch } from "nsh";
import { t } from "nsh/i18n";
import type { Point } from "nsh/types";
import type { ClipItem } from "../../types";
import { isClipFilesMissing } from "../fileStatus";
import { createLogger } from "../logger";
import {
	copyClip as nativeCopyClip,
	pasteClip as nativePasteClip,
} from "../paste";
import {
	clearPasteFallbackNotice,
	handleCopiedOnlyPaste,
} from "../permissions";
import { settingsValues } from "../preferences";
import { removeClip, setClipPinned } from "../store";
import { fetchPickerPage } from "./list";
import { cancelHoverPreview, setActivePreview } from "./preview";
import {
	closeRowContextMenu,
	pickerActionErrorKind,
	pickerVisible,
	rowContextMenu,
	rowContextMenuIndex,
} from "./state";
import {
	enterClipboardAction,
	hidePicker,
	leaveClipboardAction,
} from "./window";

const log = createLogger("clipboard");

export function openRowContextMenu(
	item: ClipItem,
	position: Point,
	fromKeyboard: boolean,
): void {
	cancelHoverPreview();
	batch(() => {
		setActivePreview(null);
		rowContextMenuIndex.set(fromKeyboard ? 0 : -1);
		rowContextMenu.set({
			position,
			actions: [
				{
					id: "paste",
					label: t("clipboard.menu.paste"),
					run: () => void pasteClip(item, { plain: false }),
				},
				{
					id: "paste-plain",
					label:
						item.kind === "files"
							? t("clipboard.menu.pastePaths")
							: t("clipboard.menu.pastePlain"),
					run: () => void pasteClip(item, { plain: true }),
				},
				{
					id: "copy",
					label: t("clipboard.menu.copy"),
					run: () => void copyClip(item),
				},
				{
					id: "pin",
					label: item.pinned
						? t("clipboard.menu.unpin")
						: t("clipboard.menu.pin"),
					run: () => void togglePinClip(item),
				},
				{
					id: "delete",
					label: t("clipboard.menu.delete"),
					run: () => void deleteClip(item),
				},
			],
		});
	});
}

export function chooseRowContextMenuAction(index: number): void {
	const action = rowContextMenu()?.actions[index];
	if (action) {
		closeRowContextMenu();
		action.run();
	}
}

export function handleRowContextMenuKey(key: string): boolean {
	const menu = rowContextMenu();
	if (!menu) {
		return false;
	}
	if (key === "Escape") {
		closeRowContextMenu();
	} else if (key === "Enter") {
		chooseRowContextMenuAction(rowContextMenuIndex());
	} else if (key === "ArrowUp" || key === "ArrowDown") {
		const index = rowContextMenuIndex();
		const count = menu.actions.length;
		const next =
			key === "ArrowUp" ? (index < 0 ? count - 1 : index - 1) : index + 1;
		rowContextMenuIndex.set((next + count) % count);
	}
	return true;
}

export async function pasteClip(
	item: ClipItem,
	opts?: { plain?: boolean },
): Promise<void> {
	if (!pickerVisible() || isClipFilesMissing(item)) {
		return;
	}
	const plain = opts?.plain ?? settingsValues().pasteAsPlainTextDefault;
	pickerActionErrorKind.set(null);
	clearPasteFallbackNotice();
	enterClipboardAction();
	try {
		hidePicker();
		const outcome = await nativePasteClip(item.id, {
			plain,
			restoreFocus: false,
		});
		if (outcome === "copiedOnly") {
			log.info(`clip ${item.id} copied only, paste shortcut not sent`);
			void handleCopiedOnlyPaste();
		}
	} catch (error) {
		log.error(`failed to paste clip ${item.id}`, error);
		// Native paste refuses clips it cannot write (e.g. all files missing); writing the
		// preview instead would paste the wrong content and record it as a new clip.
		pickerActionErrorKind.set("paste");
	} finally {
		leaveClipboardAction();
	}
}

export async function copyClip(
	item: ClipItem,
	opts?: { plain?: boolean },
): Promise<void> {
	if (!pickerVisible() || isClipFilesMissing(item)) {
		return;
	}
	const plain = opts?.plain ?? settingsValues().pasteAsPlainTextDefault;
	pickerActionErrorKind.set(null);
	clearPasteFallbackNotice();
	enterClipboardAction();
	try {
		hidePicker();
		await nativeCopyClip(
			item.id,
			opts?.plain !== undefined || plain ? { plain } : undefined,
		);
	} catch (error) {
		log.error(`failed to copy clip ${item.id}`, error);
		// See `pasteClip`: no preview-text fallback for clips native copy refuses.
		pickerActionErrorKind.set("copy");
	} finally {
		leaveClipboardAction();
	}
}

export async function activateClip(
	item: ClipItem,
	opts?: { plain?: boolean; invertPlain?: boolean },
): Promise<void> {
	const { quickMenuDefaultAction, pasteAsPlainTextDefault } = settingsValues();
	const plain =
		opts?.plain ??
		(opts?.invertPlain ? !pasteAsPlainTextDefault : pasteAsPlainTextDefault);
	if (quickMenuDefaultAction === "copy-only") {
		await copyClip(item, { plain });
	} else {
		await pasteClip(item, { plain });
	}
}

export async function togglePinClip(item: ClipItem): Promise<void> {
	await setClipPinned(item.id, !item.pinned);
	await fetchPickerPage("clamp", { animateMutation: true });
}

export async function deleteClip(item: ClipItem): Promise<void> {
	await removeClip(item.id);
	await fetchPickerPage("clamp", { animateMutation: true });
}
