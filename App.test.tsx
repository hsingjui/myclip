import { describe, expect, open, test } from "nsh/test";
import {
	CARET_VERTICAL_GAP,
	CURSOR_OFFSET,
	computePickerPosition,
	computePickerPositionFromTray,
	type DisplayLike,
	isValidCaretRect,
} from "./src/core/positioning";
import type { ClipItem, ClipListQuery } from "./src/types";
import { resolveThumbnailUrl } from "./src/ui/ClipboardView";

const PRIMARY_DISPLAY: DisplayLike = {
	bounds: { origin: { x: 0, y: 0 }, size: { width: 1440, height: 900 } },
	visibleBounds: {
		origin: { x: 0, y: 25 },
		size: { width: 1440, height: 875 },
	},
	primary: true,
};

const LEFT_DISPLAY: DisplayLike = {
	bounds: { origin: { x: -1920, y: 0 }, size: { width: 1920, height: 1080 } },
	visibleBounds: {
		origin: { x: -1920, y: 25 },
		size: { width: 1920, height: 1055 },
	},
	primary: false,
};

const PICKER_SIZE = { width: 384, height: 528 };

function makeSampleClips(): ClipItem[] {
	const items: ClipItem[] = [];
	for (let i = 0; i < 15; i += 1) {
		const kind =
			i === 2 ? "image" : i === 4 ? "files" : i === 6 ? "rich" : "text";
		items.push({
			id: i + 1,
			kind,
			preview: `剪贴板条目 ${i}`,
			meta:
				kind === "image" ? JSON.stringify({ width: 100, height: 100 }) : null,
			sourceApp: "com.apple.TextEdit",
			pinned: i === 1 || i === 11,
			createdAt: 1700000000000 - i * 1000,
			lastUsedAt: 1700000000000 - i * 1000,
			useCount: 1,
			byteSize: 32,
		});
	}
	return items;
}

function createStoreStub(initialItems: ClipItem[]) {
	let items = initialItems.map((item) => ({ ...item }));
	const listCalls: ClipListQuery[] = [];
	const pinnedCalls: Array<{ id: number; pinned: boolean }> = [];
	const removedIds: number[] = [];
	const cleanupDeferredCalls: boolean[] = [];
	const pasteCalls: Array<{
		id: number;
		opts?: { plain?: boolean; restoreFocus?: boolean };
	}> = [];
	const copyCalls: number[] = [];
	let captureCalls = 0;

	function filterItems(query: ClipListQuery): ClipItem[] {
		const filter = query.filter ?? "all";
		const q = (query.query ?? "").trim().toLowerCase();
		return items.filter((item) => {
			if (filter === "pinned" && !item.pinned) return false;
			if (filter === "text" && item.kind !== "text" && item.kind !== "rich") {
				return false;
			}
			if (filter === "image" && item.kind !== "image") return false;
			if (filter === "files" && item.kind !== "files") return false;
			if (q.length > 0 && !item.preview.toLowerCase().includes(q)) return false;
			return true;
		});
	}

	const modules = {
		"myclip-core": {
			"Store.list": (query: ClipListQuery) => {
				listCalls.push(query);
				const filtered = filterItems(query);
				const offset = query.offset ?? 0;
				const limit = query.limit ?? 10;
				return {
					items: filtered.slice(offset, offset + limit),
					total: filtered.length,
				};
			},
			"Store.setPinned": (id: number, pinned: boolean) => {
				pinnedCalls.push({ id, pinned });
				items = items.map((item) =>
					item.id === id ? { ...item, pinned } : item,
				);
			},
			"Store.remove": (id: number) => {
				removedIds.push(id);
				items = items.filter((item) => item.id !== id);
			},
			"Store.setPaused": () => {},
			"Store.setCleanupDeferred": (deferred: boolean) => {
				cleanupDeferredCalls.push(deferred);
			},
			"Store.setLimits": () => {},
			"Store.usage": () => ({ count: items.length, bytes: items.length * 32 }),
			"Store.on": () => () => {},
			"Paste.captureTarget": () => {
				captureCalls += 1;
				return {
					caret: { x: 200, y: 200, width: 2, height: 18 },
					cursor: { x: 400, y: 400 },
					app: "com.apple.TextEdit",
				};
			},
			"Paste.paste": (
				id: number,
				opts?: { plain?: boolean; restoreFocus?: boolean },
			) => {
				pasteCalls.push({ id, opts });
				return "pasted";
			},
			"Paste.copy": (id: number) => {
				copyCalls.push(id);
			},
		},
	};

	return {
		modules,
		listCalls,
		pinnedCalls,
		removedIds,
		cleanupDeferredCalls,
		pasteCalls,
		copyCalls,
		getCaptureCalls: () => captureCalls,
	};
}

describe("picker positioning", () => {
	test("places picker below caret with 4pt gap when space allows", () => {
		const pos = computePickerPosition({
			caret: { x: 300, y: 180, width: 2, height: 20 },
			cursor: { x: 900, y: 700 },
			windowSize: PICKER_SIZE,
			displays: [PRIMARY_DISPLAY],
		});
		expect(pos).toEqual({
			x: 300,
			y: 180 + 20 + CARET_VERTICAL_GAP,
		});
	});

	test("flips above caret when below would overflow display visibleBounds", () => {
		const pos = computePickerPosition({
			caret: { x: 300, y: 700, width: 2, height: 20 },
			cursor: { x: 300, y: 700 },
			windowSize: PICKER_SIZE,
			displays: [PRIMARY_DISPLAY],
		});
		expect(pos).toEqual({
			x: 300,
			y: 700 - CARET_VERTICAL_GAP - PICKER_SIZE.height,
		});
	});

	test("rejects bogus (0, screenH, 0, 0) caret rect and falls back to cursor", () => {
		const bogus = { x: 0, y: 900, width: 0, height: 0 };
		expect(isValidCaretRect(bogus, [PRIMARY_DISPLAY])).toBe(false);

		const pos = computePickerPosition({
			caret: bogus,
			cursor: { x: 500, y: 200 },
			windowSize: PICKER_SIZE,
			displays: [PRIMARY_DISPLAY],
		});
		expect(pos).toEqual({
			x: 500 + CURSOR_OFFSET,
			y: 200 + CURSOR_OFFSET,
		});
	});

	test("flips cursor position at bottom-right corner and clamps to secondary negative-x display", () => {
		const pos = computePickerPosition({
			caret: null,
			cursor: { x: -40, y: 1000 },
			windowSize: PICKER_SIZE,
			displays: [PRIMARY_DISPLAY, LEFT_DISPLAY],
		});
		expect(pos).toEqual({
			x: -40 - CURSOR_OFFSET - PICKER_SIZE.width,
			y: 1000 - CURSOR_OFFSET - PICKER_SIZE.height,
		});
	});

	test("anchors picker cleanly below tray bounds", () => {
		const pos = computePickerPositionFromTray(
			{ origin: { x: 1320, y: 0 }, size: { width: 24, height: 25 } },
			PICKER_SIZE,
			[PRIMARY_DISPLAY],
		);
		expect(pos.x).toBeLessThanOrEqual(1440 - PICKER_SIZE.width);
		expect(pos.y).toBeGreaterThanOrEqual(25);
	});

	test("resolves relative thumbnail paths against dataDir without invalid file URLs", () => {
		const relMeta = JSON.stringify({ thumbPath: "thumbs/abc123.png" });
		expect(resolveThumbnailUrl(relMeta, "/Users/test/Library/MyClip")).toBe(
			"file:///Users/test/Library/MyClip/thumbs/abc123.png",
		);
		expect(resolveThumbnailUrl(relMeta, "/Users/test/Library/MyClip/")).toBe(
			"file:///Users/test/Library/MyClip/thumbs/abc123.png",
		);
		expect(resolveThumbnailUrl(relMeta, null)).toBeNull();
		expect(
			resolveThumbnailUrl(
				JSON.stringify({ thumbPath: "/abs/path/thumb.png" }),
				null,
			),
		).toBe("file:///abs/path/thumb.png");
		expect(
			resolveThumbnailUrl(
				JSON.stringify({ thumbUrl: "file:///already/url.png" }),
				null,
			),
		).toBe("file:///already/url.png");
	});
});

describe("picker window & interactions", () => {
	test("starts hidden in tray-resident mode and summons on reopen without link category or paste queue", async () => {
		const stub = createStoreStub(makeSampleClips());
		const app = await open("./App.tsx", {
			platform: "macos",
			modules: stub.modules,
		});

		expect(app.window("picker").state()?.visible).toBe(false);
		expect(app.window("settings").state()).toBeNull();

		await app.reopen();
		expect(app.window("picker").state()?.visible).toBe(true);
		expect(stub.getCaptureCalls()).toBe(1);

		const texts = app.texts();
		expect(texts).toContain("剪贴板条目 0");
		expect(texts).toContain("剪贴板条目 9");
		expect(texts).not.toContain("剪贴板条目 10");
		expect(texts).toContain("1 / 2");
		expect(texts).toContain("全部");
		expect(texts).toContain("收藏");
		expect(texts).toContain("文本");
		expect(texts).toContain("图片");
		expect(texts).toContain("文件");
		expect(texts).not.toContain("链接");
		expect(app.shows("id:footer-search")).toBe(true);
		expect(app.shows("id:footer-plain-text")).toBe(true);
		expect(app.shows("id:footer-settings")).toBe(true);
	});

	test("supports keyboard navigation, paging, Alt+number, and Space preview", async () => {
		const stub = createStoreStub(makeSampleClips());
		const app = await open("./App.tsx", {
			platform: "macos",
			modules: stub.modules,
		});
		await app.reopen();

		expect(app.accessibility("id:clip-row-0")?.selected).toBe(true);

		await app.keyboard.press("down");
		expect(app.accessibility("id:clip-row-1")?.selected).toBe(true);

		await app.keyboard.press("alt+3");
		expect(app.accessibility("id:clip-row-3")?.selected).toBe(true);

		await app.keyboard.press("space");
		expect(app.shows("id:picker-preview")).toBe(true);
		await app.keyboard.press("space");
		expect(app.shows("id:picker-preview")).toBe(false);

		await app.keyboard.press("tab");
		expect(app.texts()).toContain("2 / 2");
		expect(app.texts()).toContain("剪贴板条目 10");
		expect(app.accessibility("id:clip-row-0")?.selected).toBe(true);

		await app.keyboard.press("shift+tab");
		expect(app.texts()).toContain("1 / 2");
		expect(app.texts()).toContain("剪贴板条目 0");

		// Crossing page boundaries with down/up arrows.
		await app.keyboard.press("alt+9");
		expect(app.accessibility("id:clip-row-9")?.selected).toBe(true);
		await app.keyboard.press("down");
		expect(app.texts()).toContain("2 / 2");
		expect(app.accessibility("id:clip-row-0")?.selected).toBe(true);
		await app.keyboard.press("up");
		expect(app.texts()).toContain("1 / 2");
		expect(app.accessibility("id:clip-row-9")?.selected).toBe(true);

		// Left/right arrow switches category when search is empty.
		await app.keyboard.press("right");
		expect(app.accessibility("id:category-pinned")?.selected).toBe(true);
		await app.keyboard.press("left");
		expect(app.accessibility("id:category-all")?.selected).toBe(true);
	});

	test("filters by category and debounces search with two-step Escape", async () => {
		const stub = createStoreStub(makeSampleClips());
		const app = await open("./App.tsx", {
			platform: "macos",
			modules: stub.modules,
			clock: {},
		});
		await app.reopen();

		await app.press("id:category-pinned");
		expect(app.texts()).toContain("剪贴板条目 1");
		expect(app.texts()).toContain("剪贴板条目 11");
		expect(app.texts()).not.toContain("剪贴板条目 0");

		await app.press("id:category-all");
		await app.press("id:footer-search");
		expect(app.shows("id:picker-search-input")).toBe(true);
		const row9Layout = app.layout("id:clip-row-9");
		expect(row9Layout).not.toBeNull();
		expect(row9Layout?.clipped).toBe(false);

		await app.type("id:picker-search-input", "14");
		await app.clock?.runFor(100);
		expect(app.texts()).toContain("剪贴板条目 14");
		expect(app.texts()).not.toContain("剪贴板条目 0");

		// First Escape clears search and keeps picker visible.
		await app.keyboard.press("escape");
		expect(app.shows("id:picker-search-input")).toBe(false);
		expect(app.window("picker").state()?.visible).toBe(true);

		// Second Escape hides picker.
		await app.keyboard.press("escape");
		expect(app.window("picker").state()?.visible).toBe(false);
	});

	test("supports right-click context menu for pin and delete", async () => {
		const stub = createStoreStub(makeSampleClips());
		const app = await open("./App.tsx", {
			platform: "macos",
			modules: stub.modules,
		});
		await app.reopen();

		await app.rightClick("id:clip-row-0");
		const menuLabels = (app.menu() ?? []).map((entry) => entry.label);
		expect(menuLabels).toContain("粘贴");
		expect(menuLabels).toContain("纯文本粘贴");
		expect(menuLabels).toContain("复制");
		expect(menuLabels).toContain("收藏");
		expect(menuLabels).toContain("删除");

		await app.chooseMenuItem("收藏");
		expect(stub.pinnedCalls).toEqual([{ id: 1, pinned: true }]);

		await app.rightClick("id:clip-row-0");
		await app.chooseMenuItem("删除");
		expect(stub.removedIds).toEqual([1]);
		expect(app.texts()).not.toContain("剪贴板条目 0");
	});

	test("pastes on Enter, Shift+Enter, bare digit, mod+digit in search, and copies on mod+c", async () => {
		const stub = createStoreStub(makeSampleClips());
		const app = await open("./App.tsx", {
			platform: "macos",
			modules: stub.modules,
		});
		await app.reopen();
		expect(stub.cleanupDeferredCalls).toEqual([true]);

		await app.keyboard.press("enter");
		expect(app.window("picker").state()?.visible).toBe(false);
		expect(stub.cleanupDeferredCalls).toEqual([true, false]);
		expect(stub.pasteCalls).toEqual([
			{ id: 1, opts: { plain: false, restoreFocus: false } },
		]);

		await app.reopen();
		await app.keyboard.press("shift+enter");
		expect(app.window("picker").state()?.visible).toBe(false);
		expect(stub.pasteCalls[1]).toEqual({
			id: 1,
			opts: { plain: true, restoreFocus: false },
		});

		await app.reopen();
		await app.keyboard.press("2");
		expect(app.window("picker").state()?.visible).toBe(false);
		expect(stub.pasteCalls[2]).toEqual({
			id: 3,
			opts: { plain: false, restoreFocus: false },
		});

		await app.reopen();
		await app.keyboard.press("mod+c");
		expect(app.window("picker").state()?.visible).toBe(false);
		expect(stub.copyCalls).toEqual([1]);

		await app.reopen();
		await app.press("id:footer-search");
		await app.keyboard.press("mod+1");
		expect(app.window("picker").state()?.visible).toBe(false);
		expect(stub.pasteCalls[3]).toEqual({
			id: 2,
			opts: { plain: false, restoreFocus: false },
		});

		// Pressing Enter while search input is focused invokes paste exactly once.
		await app.reopen();
		await app.press("id:footer-search");
		await app.keyboard.press("enter");
		expect(app.window("picker").state()?.visible).toBe(false);
		expect(stub.pasteCalls).toHaveLength(5);
	});
});
