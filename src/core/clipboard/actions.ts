import { batch } from "nsh";
import { t } from "nsh/i18n";
import type { Point } from "nsh/types";
import type { ClipItem } from "../../types";
import { isClipFilesMissing } from "../fileStatus";
import { createLogger } from "../logger";
import {
	copyClip as nativeCopyClip,
	copyText as nativeCopyText,
	pasteClip as nativePasteClip,
	pasteText as nativePasteText,
} from "../paste";
import {
	clearPasteFallbackNotice,
	handleCopiedOnlyPaste,
} from "../permissions";
import { settingsValues } from "../preferences";
import {
	formatSmartLabel,
	resolveClipPreviewSmartContent,
	type SmartAction,
} from "../smartContent";
import { getClipPreview, removeClip, setClipPinned } from "../store";
import { fetchPickerPage } from "./list";
import {
	cacheClipPreview,
	cancelHoverPreview,
	getCachedClipPreview,
	setActivePreview,
} from "./preview";
import {
	closeRowContextMenu,
	pickerActionErrorKind,
	pickerVisible,
	previewDetail,
	previewSmartOpen,
	type RowMenuAction,
	rowContextMenu,
	rowContextMenuIndex,
	selectedClip,
} from "./state";
import {
	enterClipboardAction,
	hidePicker,
	leaveClipboardAction,
} from "./window";

const log = createLogger("clipboard");

let contextMenuSeq = 0;

function buildRowContextMenuActions(
	item: ClipItem,
	smartActions: readonly SmartAction[],
): RowMenuAction[] {
	const actions: RowMenuAction[] = [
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
	];

	smartActions.forEach((smartAction, index) => {
		actions.push({
			id: smartAction.id,
			label: formatSmartLabel(smartAction.label),
			separatorBefore: index === 0,
			run: () => void activateText(smartAction.value),
		});
	});

	actions.push(
		{
			id: "pin",
			label: item.pinned ? t("clipboard.menu.unpin") : t("clipboard.menu.pin"),
			separatorBefore: true,
			run: () => void togglePinClip(item),
		},
		{
			id: "delete",
			label: t("clipboard.menu.delete"),
			run: () => void deleteClip(item),
		},
	);

	return actions;
}

export function openRowContextMenu(
	item: ClipItem,
	position: Point,
	fromKeyboard: boolean,
): void {
	const seq = ++contextMenuSeq;
	cancelHoverPreview();

	const isTextClip = item.kind === "text" || item.kind === "rich";
	const cachedPreview = isTextClip ? getCachedClipPreview(item.id) : undefined;
	const initialSmartActions = cachedPreview
		? (resolveClipPreviewSmartContent(cachedPreview)?.actions ?? [])
		: [];

	batch(() => {
		setActivePreview(null);
		rowContextMenuIndex.set(fromKeyboard ? 0 : -1);
		rowContextMenu.set({
			itemId: item.id,
			position,
			actions: buildRowContextMenuActions(item, initialSmartActions),
		});
	});

	if (isTextClip && !cachedPreview) {
		void getClipPreview(item.id)
			.then((detail) => {
				if (detail) {
					cacheClipPreview(detail);
				}
				const current = rowContextMenu();
				if (seq !== contextMenuSeq || !current || current.itemId !== item.id) {
					return;
				}
				const smartActions =
					resolveClipPreviewSmartContent(detail)?.actions ?? [];
				const nextActions = buildRowContextMenuActions(item, smartActions);
				if (
					nextActions.length === current.actions.length &&
					nextActions.every((a, i) => a.id === current.actions[i]?.id)
				) {
					return;
				}
				const selectedId = current.actions[rowContextMenuIndex()]?.id;
				batch(() => {
					rowContextMenuIndex.set(
						nextActions.findIndex((a) => a.id === selectedId),
					);
					rowContextMenu.set({ ...current, actions: nextActions });
				});
			})
			.catch(() => {
				// Ignore preview fetch failures; base menu actions remain usable.
			});
	}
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

export function submitPickerSelection(invertPlain = false): void {
	const item = selectedClip();
	if (!item) return;

	const detail = !invertPlain && previewSmartOpen() ? previewDetail() : null;
	if (detail?.id === item.id) {
		const preview = resolveClipPreviewSmartContent(detail)?.preview;
		if (preview?.type === "code") {
			void activateText(preview.primaryAction.value);
			return;
		}
		if (preview?.rows.length === 1) {
			void activateText(preview.rows[0].value);
			return;
		}
	}
	void activateClip(item, { invertPlain });
}

export async function pasteText(text: string): Promise<void> {
	if (!pickerVisible()) {
		return;
	}
	pickerActionErrorKind.set(null);
	clearPasteFallbackNotice();
	enterClipboardAction();
	try {
		hidePicker();
		const outcome = await nativePasteText(text, { restoreFocus: false });
		if (outcome === "copiedOnly") {
			log.info("transformed text copied only, paste shortcut not sent");
			void handleCopiedOnlyPaste();
		}
	} catch (error) {
		log.error("failed to paste transformed text", error);
		pickerActionErrorKind.set("paste");
	} finally {
		leaveClipboardAction();
	}
}

export async function copyText(text: string): Promise<void> {
	if (!pickerVisible()) {
		return;
	}
	pickerActionErrorKind.set(null);
	clearPasteFallbackNotice();
	enterClipboardAction();
	try {
		hidePicker();
		await nativeCopyText(text);
	} catch (error) {
		log.error("failed to copy transformed text", error);
		pickerActionErrorKind.set("copy");
	} finally {
		leaveClipboardAction();
	}
}

export async function activateText(text: string): Promise<void> {
	if (settingsValues().quickMenuDefaultAction === "copy-only") {
		await copyText(text);
	} else {
		await pasteText(text);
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
