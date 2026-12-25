import { describe, expect, open, test } from "nsh/test";
import type { KeyEvent } from "nsh/types";
import {
	clearSearch,
	clipItems,
	handleCapturedBrowseKey,
	handlePickerKeyDown,
	pickerVisible,
	previewItem,
	SEARCH_DEBOUNCE_MS,
	searchActive,
	searchCursor,
	searchQuery,
	selectedIndex,
	setSearchInputFocused,
	syncWindowsPickerHooks,
	teardownWindowsPickerHooks,
} from "./src/core/clipboard";
import {
	type CapturedKeyEvent,
	isWindowsSystemShortcut,
} from "./src/core/hotkey";
import {
	computeCompactOnboardingBounds,
	parseOnboardingState,
} from "./src/core/permissions";
import {
	CARET_VERTICAL_GAP,
	CURSOR_OFFSET,
	computePickerPosition,
	computePickerPositionFromTray,
	type DisplayLike,
	isValidCaretRect,
} from "./src/core/positioning";
import {
	formatByteSize,
	parseClipMeta,
	resolveThumbnailUrl,
} from "./src/core/clipMeta";
import type { ClipItem, ClipListQuery } from "./src/types";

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

function makeKeyEvent(key: string): KeyEvent {
	return {
		key,
		code: "",
		modifiers: {
			control: false,
			alt: false,
			shift: false,
			platform: false,
			altGraph: false,
		},
		repeat: false,
		defaultPrevented: false,
		timestamp: 0,
		cancelled: false,
		isComposing: false,
	};
}

function captureBrowseKey(
	kind: CapturedKeyEvent["kind"],
	key: string,
	ctrl = false,
): void {
	handleCapturedBrowseKey({
		kind,
		key,
		vkCode: 0,
		scanCode: 0,
		shift: false,
		ctrl,
		alt: false,
	});
}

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
	const copyOpts: Array<{ id: number; opts?: { plain?: boolean } }> = [];
	const captureOptionCalls: Array<{
		saveImages: boolean;
		saveFiles: boolean;
		autoDeduplicate: boolean;
		privacyFilter: boolean;
	}> = [];
	const pasteOptionCalls: Array<{
		moveToTop: boolean;
		trimWhitespace: boolean;
		stripTrackingParams: boolean;
	}> = [];
	const pruneCalls: Array<{ keepPinned: boolean }> = [];
	const clearCalls: Array<{ since?: number; keepPinned: boolean }> = [];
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
			"Capture.start": () => {},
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
			"Store.clear": (opts: { since?: number; keepPinned: boolean }) => {
				clearCalls.push(opts);
			},
			"Store.prune": (opts: { keepPinned: boolean }) => {
				pruneCalls.push(opts);
				return { removedClips: 0, freedBytes: 0, removedOrphans: 0 };
			},
			"Store.setCaptureOptions": (opts: {
				saveImages: boolean;
				saveFiles: boolean;
				autoDeduplicate: boolean;
				privacyFilter: boolean;
			}) => {
				captureOptionCalls.push(opts);
			},
			"Store.usage": () => ({ count: items.length, bytes: items.length * 32 }),
			"Store.on": () => () => {},
			"Paste.setOptions": (opts: {
				moveToTop: boolean;
				trimWhitespace: boolean;
				stripTrackingParams: boolean;
			}) => {
				pasteOptionCalls.push(opts);
			},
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
			"Paste.copy": (id: number, opts?: { plain?: boolean }) => {
				copyCalls.push(id);
				copyOpts.push({ id, opts });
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
		copyOpts,
		captureOptionCalls,
		pasteOptionCalls,
		pruneCalls,
		clearCalls,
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

	test("reads file icon and total size from files clip metadata", () => {
		const item = {
			id: 1,
			kind: "files",
			preview: "report.pdf",
			byteSize: 10,
			meta: JSON.stringify({
				fileCount: 1,
				totalSize: 1536,
				iconPath: "/abs/file-icons/ext-pdf.png",
			}),
			createdAt: 0,
			lastUsedAt: 0,
			useCount: 0,
			pinned: false,
		} as const;
		const meta = parseClipMeta(item);
		expect(meta.fileIconUrl).toBe("file:///abs/file-icons/ext-pdf.png");
		expect(meta.totalSize).toBe(1536);
		expect(formatByteSize(1536)).toBe("2 KB");
		expect(formatByteSize(3 * 1024 ** 3)).toBe("3.0 GB");
		expect(
			parseClipMeta({ ...item, meta: JSON.stringify({ fileCount: 2 }) })
				.totalSize,
		).toBeNull();
		expect(
			parseClipMeta({
				...item,
				meta: JSON.stringify({
					fileCount: 1,
					thumbPath: "/abs/thumbs/photo.png",
					iconPath: "/abs/file-icons/ext-png.png",
				}),
			}).fileIconUrl,
		).toBe("file:///abs/thumbs/photo.png");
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
			locale: "zh-CN",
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
		expect(texts).toContain("全部");
		expect(texts).toContain("收藏");
		expect(texts).toContain("文本");
		expect(texts).toContain("图片");
		expect(texts).toContain("文件");
		expect(texts).not.toContain("链接");
		await app.hover("id:picker-root");
		await app.waitFor("id:footer-next-page");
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

		await app.keyboard.press("alt+4");
		expect(app.accessibility("id:clip-row-3")?.selected).toBe(true);

		await app.keyboard.press("space");
		expect(app.shows("id:picker-preview")).toBe(true);
		await app.keyboard.press("space");
		expect(app.shows("id:picker-preview")).toBe(false);

		await app.keyboard.press("tab");
		expect(stub.listCalls.at(-1)?.offset).toBe(10);
		expect(app.texts()).toContain("剪贴板条目 10");
		expect(app.accessibility("id:clip-row-0")?.selected).toBe(true);

		await app.keyboard.press("shift+tab");
		expect(stub.listCalls.at(-1)?.offset).toBe(0);
		expect(app.texts()).toContain("剪贴板条目 0");

		// Crossing page boundaries with down/up arrows.
		await app.keyboard.press("alt+0");
		expect(app.accessibility("id:clip-row-9")?.selected).toBe(true);
		await app.keyboard.press("down");
		expect(stub.listCalls.at(-1)?.offset).toBe(10);
		expect(app.accessibility("id:clip-row-0")?.selected).toBe(true);
		await app.keyboard.press("up");
		expect(stub.listCalls.at(-1)?.offset).toBe(0);
		expect(app.accessibility("id:clip-row-9")?.selected).toBe(true);

		// Right opens the preview; left returns to the list without changing category.
		await app.keyboard.press("right");
		expect(app.shows("id:picker-preview")).toBe(true);
		await app.keyboard.press("left");
		expect(app.shows("id:picker-preview")).toBe(false);
		expect(app.accessibility("id:category-all")?.selected).toBe(true);
	});

	test("closes picker and preview on single Escape or focus loss", async () => {
		const stub = createStoreStub(makeSampleClips());
		const app = await open("./App.tsx", {
			platform: "macos",
			modules: stub.modules,
		});
		await app.reopen();

		await app.keyboard.press("space");
		expect(app.shows("id:picker-preview")).toBe(true);

		await app.keyboard.press("escape");
		expect(app.window("picker").state()?.visible).toBe(false);
		expect(app.shows("id:picker-preview")).toBe(false);

		await app.reopen();
		await app.keyboard.press("space");
		expect(app.shows("id:picker-preview")).toBe(true);

		// Focusing another window blurs the picker and closes both picker and preview.
		await app.hover("id:picker-root");
		await app.waitFor("id:footer-settings");
		await app.press("id:footer-settings");
		expect(app.window("settings").state()?.visible).toBe(true);
		expect(app.window("picker").state()?.visible).toBe(false);
		expect(app.shows("id:picker-preview")).toBe(false);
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
		await app.keyboard.press("mod+f");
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

	test("ignores an old search response while the next query is debouncing", async () => {
		const stub = createStoreStub(makeSampleClips());
		let oldQueryStartedResolve: (() => void) | undefined;
		const oldQueryStarted = new Promise<void>((resolve) => {
			oldQueryStartedResolve = resolve;
		});
		let finishOldQuery: (() => void) | undefined;
		const oldQueryPending = new Promise<void>((resolve) => {
			finishOldQuery = resolve;
		});
		const app = await open("./App.tsx", {
			platform: "macos",
			modules: {
				...stub.modules,
				"myclip-core": {
					...stub.modules["myclip-core"],
					"Store.list": async (query: ClipListQuery) => {
						const result = stub.modules["myclip-core"]["Store.list"](query);
						if (query.query === "1") {
							oldQueryStartedResolve?.();
							await oldQueryPending;
						}
						return result;
					},
				},
			},
			clock: {},
		});
		await app.reopen();
		await app.keyboard.press("mod+f");
		app.clock?.pause();
		await app.type("id:picker-search-input", "1");
		const oldQueryRun = app.clock?.runFor(SEARCH_DEBOUNCE_MS);
		await oldQueryStarted;
		expect(stub.listCalls[stub.listCalls.length - 1]?.query).toBe("1");

		await app.type("id:picker-search-input", "4");
		finishOldQuery?.();
		await oldQueryRun;
		expect(app.texts()).toContain("剪贴板条目 0");
		expect(app.texts()).not.toContain("剪贴板条目 14");

		await app.clock?.runFor(SEARCH_DEBOUNCE_MS);
		expect(app.texts()).toContain("剪贴板条目 14");
		expect(app.texts()).not.toContain("剪贴板条目 0");
	});

	test("buffers fast typing in browse mode before search input receives focus", () => {
		// Unit-level verification of pre-focus buffering in handlePickerKeyDown.
		pickerVisible.set(true);
		clearSearch();
		expect(handlePickerKeyDown(makeKeyEvent("R"))).toBe(true);
		expect(searchActive()).toBe(true);
		expect(handlePickerKeyDown(makeKeyEvent("i"))).toBe(true);
		expect(handlePickerKeyDown(makeKeyEvent("c"))).toBe(true);
		expect(handlePickerKeyDown(makeKeyEvent("h"))).toBe(true);
		expect(searchQuery()).toBe("Rich");

		// Digits, spaces, and Backspace also buffer cleanly before focus arrives.
		expect(handlePickerKeyDown(makeKeyEvent(" "))).toBe(true);
		expect(handlePickerKeyDown(makeKeyEvent("2"))).toBe(true);
		expect(searchQuery()).toBe("Rich 2");
		expect(handlePickerKeyDown(makeKeyEvent("Backspace"))).toBe(true);
		expect(handlePickerKeyDown(makeKeyEvent("Backspace"))).toBe(true);
		expect(searchQuery()).toBe("Rich");

		// Once <Input> gains focus, handlePickerKeyDown stops intercepting keys.
		setSearchInputFocused(true);
		expect(handlePickerKeyDown(makeKeyEvent("x"))).toBe(false);
		expect(searchQuery()).toBe("Rich");

		// Clearing search resets focus state so a new browse-mode burst buffers again.
		clearSearch();
		expect(searchActive()).toBe(false);
		expect(handlePickerKeyDown(makeKeyEvent("A"))).toBe(true);
		expect(handlePickerKeyDown(makeKeyEvent("b"))).toBe(true);
		expect(searchQuery()).toBe("Ab");

		clearSearch();
		pickerVisible.set(false);
	});

	test("文本 category displays both plain text and rich clips", async () => {
		const items = makeSampleClips();
		items[6] = {
			...items[6],
			kind: "rich",
			preview: "Rich text sample",
		};
		const stub = createStoreStub(items);
		const app = await open("./App.tsx", {
			platform: "macos",
			modules: stub.modules,
		});
		await app.reopen();

		await app.press("id:category-text");
		expect(stub.listCalls.at(-1)?.filter).toBe("text");
		expect(app.texts()).toContain("剪贴板条目 0");
		expect(app.texts()).toContain("Rich text sample");
		expect(app.texts()).not.toContain("剪贴板条目 2");
		expect(app.texts()).not.toContain("剪贴板条目 4");
	});

	test("supports right-click context menu for pin and delete", async () => {
		const stub = createStoreStub(makeSampleClips());
		const app = await open("./App.tsx", {
			platform: "macos",
			locale: "zh-CN",
			modules: stub.modules,
		});
		await app.reopen();

		await app.rightClick("id:clip-row-0");
		expect(app.shows("id:clip-row-menu")).toBe(true);
		const texts = app.texts();
		expect(texts).toContain("粘贴");
		expect(texts).toContain("纯文本粘贴");
		expect(texts).toContain("复制");
		expect(texts).toContain("收藏");
		expect(texts).toContain("删除");

		await app.press("id:clip-row-menu-pin");
		expect(stub.pinnedCalls).toEqual([{ id: 1, pinned: true }]);
		expect(app.shows("id:clip-row-menu")).toBe(false);

		await app.rightClick("id:clip-row-0");
		expect(app.shows("id:clip-row-menu")).toBe(true);
		await app.press("id:clip-row-menu-delete");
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
			id: 2,
			opts: { plain: false, restoreFocus: false },
		});

		await app.reopen();
		await app.keyboard.press("mod+c");
		expect(app.window("picker").state()?.visible).toBe(false);
		expect(stub.copyCalls).toEqual([1]);

		await app.reopen();
		await app.keyboard.press("mod+f");
		await app.keyboard.press("mod+1");
		expect(app.window("picker").state()?.visible).toBe(false);
		expect(stub.pasteCalls[3]).toEqual({
			id: 1,
			opts: { plain: false, restoreFocus: false },
		});

		// Pressing Enter while search input is focused invokes paste exactly once.
		await app.reopen();
		await app.keyboard.press("mod+f");
		await app.keyboard.press("enter");
		expect(app.window("picker").state()?.visible).toBe(false);
		expect(stub.pasteCalls).toHaveLength(5);
	});
});

describe("macOS Accessibility onboarding & permissions", () => {
	test("parses onboarding state safely and computes compact floating bounds", () => {
		expect(parseOnboardingState(null)).toEqual({
			completed: false,
			everGranted: false,
		});
		expect(parseOnboardingState("not-json")).toEqual({
			completed: false,
			everGranted: false,
		});
		expect(
			parseOnboardingState(
				JSON.stringify({ completed: true, everGranted: true, extra: 1 }),
			),
		).toEqual({
			completed: true,
			everGranted: true,
		});

		const bounds = computeCompactOnboardingBounds(
			PRIMARY_DISPLAY.visibleBounds,
		);
		expect(bounds.size).toEqual({ width: 244, height: 276 });
		expect(bounds.origin.x).toBe(1440 - 244 - 24);
		expect(bounds.origin.y).toBeGreaterThanOrEqual(25);
	});

	test("opens onboarding on unauthorized macOS first launch, shrinks on Open Settings, polls AXIsProcessTrusted, and advances to shortcut step", async () => {
		let accessState: "denied" | "granted" = "denied";
		let openSettingsCalls = 0;
		let dragCalls = 0;

		const stub = createStoreStub(makeSampleClips());
		const modules = {
			"myclip-core": {
				...stub.modules["myclip-core"],
				"Paste.accessibility": () => accessState,
				"Paste.openAccessibilitySettings": () => {
					openSettingsCalls += 1;
				},
				"Paste.beginAppIconDrag": () => {
					dragCalls += 1;
				},
			},
		};

		const app = await open("./App.tsx", {
			platform: "macos",
			locale: "zh-CN",
			modules,
			clock: {},
		});

		await app.waitFor("id:onboarding-accessibility-view");
		const onboardingWin = app.window("onboarding");
		expect(onboardingWin.state()?.visible).toBe(true);
		expect(app.shows("id:onboarding-accessibility-view")).toBe(true);
		expect(app.texts()).toContain("授权辅助功能");
		expect(app.texts()).toContain("未授权");

		// Clicking "打开系统设置" opens Accessibility settings and switches to compact floating mode.
		await app.press("id:onboarding-open-settings");
		expect(openSettingsCalls).toBe(1);
		expect(app.shows("id:onboarding-compact-view")).toBe(true);
		expect(app.texts()).toContain("拖入辅助功能列表");

		// Pressing down on the draggable app icon invokes native beginAppIconDrag.
		await app.press("id:onboarding-drag-icon");
		expect(dragCalls).toBe(1);

		// Grant Accessibility and advance the 1s polling timer -> automatically advances to shortcut step.
		accessState = "granted";
		await app.clock?.runFor(1100);
		expect(app.shows("id:onboarding-shortcut-view")).toBe(true);
		expect(app.texts()).toContain("设置唤起快捷键");

		await app.press("id:onboarding-finish");
		expect(onboardingWin.state()).toBeNull();
	});

	test("shows copiedOnly guidance and prompts compact onboarding when unauthorized paste falls back", async () => {
		let accessState: "denied" | "granted" = "denied";
		const stub = createStoreStub(makeSampleClips());
		const modules = {
			"myclip-core": {
				...stub.modules["myclip-core"],
				"Paste.accessibility": () => accessState,
				"Paste.openAccessibilitySettings": () => {},
				"Paste.beginAppIconDrag": () => {},
				"Paste.paste": () => "copiedOnly",
			},
		};

		const app = await open("./App.tsx", {
			platform: "macos",
			locale: "zh-CN",
			modules,
			clock: {},
		});

		// Skip initial onboarding.
		await app.waitFor("id:onboarding-accessibility-view");
		const onboardingWin = app.window("onboarding");
		expect(onboardingWin.state()?.visible).toBe(true);
		await app.press("id:onboarding-skip");
		expect(onboardingWin.state()).toBeNull();

		// Summon picker -> shows unauthorized indicator -> paste returns copiedOnly -> re-opens compact floating prompt.
		await app.reopen();
		expect(app.shows("id:picker-accessibility-notice")).toBe(true);
		await app.keyboard.press("enter");
		expect(app.window("picker").state()?.visible).toBe(false);
		expect(app.window("onboarding").state()?.visible).toBe(true);
		expect(app.shows("id:onboarding-compact-view")).toBe(true);

		// Re-open picker while still unauthorized -> shows copiedOnly hint ("已复制，按 ⌘V").
		await app.reopen();
		expect(app.texts()).toContain("已复制，按 ⌘V");

		// Grant permission -> polling closes the compact prompt and clears notice.
		accessState = "granted";
		await app.clock?.runFor(1100);
		expect(app.window("onboarding").state()).toBeNull();
		expect(app.shows("id:picker-accessibility-notice")).toBe(false);
	});

	test("wires Settings > 权限 with live Accessibility status, drag icon, and open system settings", async () => {
		let accessState: "denied" | "granted" = "denied";
		let openSettingsCalls = 0;
		let dragCalls = 0;

		const stub = createStoreStub(makeSampleClips());
		const modules = {
			"myclip-core": {
				...stub.modules["myclip-core"],
				"Paste.accessibility": () => accessState,
				"Paste.openAccessibilitySettings": () => {
					openSettingsCalls += 1;
				},
				"Paste.beginAppIconDrag": () => {
					dragCalls += 1;
				},
			},
		};

		const app = await open("./App.tsx", {
			platform: "macos",
			locale: "zh-CN",
			modules,
			clock: {},
		});

		await app.waitFor("id:onboarding-accessibility-view");
		await app.press("id:onboarding-skip");
		await app.reopen();
		await app.hover("id:picker-root");
		await app.waitFor("id:footer-settings");
		await app.press("id:footer-settings");

		const settingsWin = app.window("settings");
		expect(settingsWin.state()?.visible).toBe(true);
		await app.press("label:权限");
		expect(app.shows("id:settings-accessibility-status")).toBe(true);
		expect(app.texts()).toContain("未授权");

		await app.press("id:settings-drag-icon");
		expect(dragCalls).toBe(1);

		await app.press("label:打开系统设置");
		expect(openSettingsCalls).toBe(1);

		// Polling updates Settings > 权限 status immediately when granted.
		accessState = "granted";
		await app.clock?.runFor(1100);
		expect(app.texts()).toContain("已授权");
	});

	test("stops AXIsProcessTrusted polling when onboarding and Settings > 权限 are inactive", async () => {
		let pollCalls = 0;
		const stub = createStoreStub(makeSampleClips());
		const modules = {
			"myclip-core": {
				...stub.modules["myclip-core"],
				"Paste.accessibility": () => {
					pollCalls += 1;
					return "denied";
				},
				"Paste.openAccessibilitySettings": () => {},
				"Paste.beginAppIconDrag": () => {},
			},
		};

		const app = await open("./App.tsx", {
			platform: "macos",
			locale: "zh-CN",
			modules,
			clock: {},
		});

		await app.waitFor("id:onboarding-accessibility-view");
		await app.press("id:onboarding-skip");
		const afterSkip = pollCalls;

		// No polling should fire while onboarding and Settings > 权限 are both closed.
		await app.clock?.runFor(3500);
		expect(pollCalls).toBe(afterSkip);

		// Opening Settings > 权限 resumes 1s polling.
		await app.reopen();
		await app.hover("id:picker-root");
		await app.waitFor("id:footer-settings");
		await app.press("id:footer-settings");
		await app.press("label:权限");
		const afterOpenSettings = pollCalls;
		await app.clock?.runFor(2200);
		expect(pollCalls).toBeGreaterThanOrEqual(afterOpenSettings + 2);

		// Navigating away from 权限 stops polling again.
		await app.press("label:常规");
		const afterLeavePermissions = pollCalls;
		await app.clock?.runFor(2500);
		expect(pollCalls).toBe(afterLeavePermissions);
	});

	test("shows Ctrl+V copiedOnly guidance on Windows without opening macOS onboarding", async () => {
		const stub = createStoreStub(makeSampleClips());
		const modules = {
			"myclip-core": {
				...stub.modules["myclip-core"],
				"Paste.accessibility": () => "notNeeded",
				"Paste.openAccessibilitySettings": () => {},
				"Paste.beginAppIconDrag": () => {},
				"Paste.paste": () => "copiedOnly",
				"Hotkey.captureKeys": () => {},
				"Hotkey.onOutsidePress": () => () => {},
				"Hotkey.setSystemShortcut": () => true,
			},
		};

		const app = await open("./App.tsx", {
			platform: "windows",
			locale: "zh-CN",
			modules,
			clock: {},
		});

		expect(app.window("onboarding").state()).toBeNull();
		await app.reopen();
		await app.hover("id:picker-root");
		await app.waitFor("id:footer-plain-text");
		await app.press("id:footer-plain-text");

		// Must not open macOS Accessibility onboarding on Windows.
		expect(app.window("onboarding").state()).toBeNull();

		await app.reopen();
		await app.waitFor("id:picker-accessibility-notice");
		expect(app.shows("id:picker-accessibility-notice")).toBe(true);
		expect(app.texts()).toContain("已复制，按 Ctrl+V");
		expect(app.texts()).not.toContain("已复制，按 ⌘V");

		// Clicking the notice on Windows dismisses it rather than opening macOS onboarding.
		await app.press("id:picker-accessibility-notice");
		expect(app.window("onboarding").state()).toBeNull();
		expect(app.shows("id:picker-accessibility-notice")).toBe(false);
	});
});

describe("Windows hotkey wiring, focus order, and permissions view", () => {
	test("identifies Win/Meta shortcuts as Windows system shortcuts", () => {
		expect(isWindowsSystemShortcut("win+v", "windows")).toBe(true);
		expect(isWindowsSystemShortcut("meta+v", "windows")).toBe(true);
		expect(isWindowsSystemShortcut("win+shift+v", "windows")).toBe(true);
		expect(isWindowsSystemShortcut("mod+shift+v", "windows")).toBe(false);
		expect(isWindowsSystemShortcut("meta+v", "macos")).toBe(false);
	});

	test("wires captureBrowseKeys and onOutsidePickerPress lifecycle on Windows", async () => {
		let captureKeysCalls = 0;
		let outsidePressCalls = 0;

		const stub = createStoreStub(makeSampleClips());
		const modules = {
			"myclip-core": {
				...stub.modules["myclip-core"],
				"Paste.accessibility": () => "notNeeded",
				"Hotkey.captureKeys": () => {
					captureKeysCalls += 1;
				},
				"Hotkey.onOutsidePress": () => {
					outsidePressCalls += 1;
					return () => {};
				},
				"Hotkey.setSystemShortcut": () => true,
			},
		};

		const app = await open("./App.tsx", {
			platform: "windows",
			modules,
			clock: {},
		});

		await app.reopen();
		expect(app.window("picker").state()?.visible).toBe(true);
		expect(captureKeysCalls).toBe(1);
		expect(outsidePressCalls).toBe(1);

		// Entering search mode on Windows keeps the picker non-activating and keeps key capture active.
		await app.hover("id:picker-root");
		await app.waitFor("id:footer-search");
		await app.press("id:footer-search");
		await app.clock?.runFor(20);
		expect(app.shows("id:picker-search-input")).toBe(true);
		expect(app.window("picker").state()?.focused).not.toBe(true);
		expect(captureKeysCalls).toBe(1);
	});

	test("Windows captured Escape closes both preview and picker in a single press", () => {
		clipItems.set(makeSampleClips());
		selectedIndex.set(0);
		pickerVisible.set(true);
		clearSearch();

		captureBrowseKey("navigation", " ");
		expect(previewItem()?.id).toBe(1);

		captureBrowseKey("navigation", "Escape");
		expect(pickerVisible()).toBe(false);
		expect(previewItem()).toBeNull();
	});

	test("pastes without stealing or restoring focus on Windows", async () => {
		const events: string[] = [];

		const stub = createStoreStub(makeSampleClips());
		const modules = {
			"myclip-core": {
				...stub.modules["myclip-core"],
				"Paste.accessibility": () => "notNeeded",
				"Paste.restoreTargetFocus": () => {
					events.push("restoreTargetFocus");
					return true;
				},
				"Store.setCleanupDeferred": (deferred: boolean) => {
					if (!deferred) {
						events.push("resumeCleanup");
					}
					stub.modules["myclip-core"]["Store.setCleanupDeferred"](deferred);
				},
				"Paste.paste": (
					id: number,
					opts?: { plain?: boolean; restoreFocus?: boolean },
				) => {
					expect(app.window("picker").state()?.visible).toBe(false);
					events.push(`paste:${id}`);
					return stub.modules["myclip-core"]["Paste.paste"](id, opts);
				},
				"Hotkey.captureKeys": () => {},
				"Hotkey.onOutsidePress": () => () => {},
				"Hotkey.setSystemShortcut": () => true,
			},
		};

		const app = await open("./App.tsx", {
			platform: "windows",
			modules,
			clock: {},
		});

		// 1. Browse mode paste
		await app.reopen();
		await app.hover("id:picker-root");
		await app.waitFor("id:footer-plain-text");
		await app.press("id:footer-plain-text");
		await app.clock?.runFor(20);
		expect(events).toEqual(["paste:1", "resumeCleanup"]);
		expect(stub.pasteCalls[0]).toEqual({
			id: 1,
			opts: { plain: true, restoreFocus: false },
		});

		// 2. Search mode keeps picker unfocused and pastes without restoring focus
		events.length = 0;
		await app.reopen();
		await app.hover("id:picker-root");
		await app.waitFor("id:footer-search");
		await app.press("id:footer-search");
		await app.clock?.runFor(10);
		expect(app.shows("id:picker-search-input")).toBe(true);
		expect(app.window("picker").state()?.focused).not.toBe(true);
		await app.press("id:clip-row-0");
		await app.clock?.runFor(20);
		expect(events).toEqual(["paste:1", "resumeCleanup"]);
		expect(stub.pasteCalls[1]).toEqual({
			id: 1,
			opts: { plain: false, restoreFocus: false },
		});
	});

	test("wires Hotkey.setSystemShortcut for Win+V on Windows", async () => {
		const systemShortcutCalls: Array<string | null> = [];

		const stub = createStoreStub(makeSampleClips());
		const modules = {
			"myclip-core": {
				...stub.modules["myclip-core"],
				"Paste.accessibility": () => "notNeeded",
				"Hotkey.captureKeys": () => {},
				"Hotkey.onOutsidePress": () => () => {},
				"Hotkey.setSystemShortcut": (shortcut: string | null) => {
					systemShortcutCalls.push(shortcut);
					return true;
				},
			},
		};

		const app = await open("./App.tsx", {
			platform: "windows",
			modules,
			clock: {},
			storage: {
				"myclip:settings:v1": JSON.stringify({ shortcutQuickMenu: "meta+v" }),
			},
		});

		await app.clock?.runFor(20);
		expect(systemShortcutCalls).toContain("meta+v");
	});

	test("hides macOS-only 权限 tab in Settings on Windows", async () => {
		const stub = createStoreStub(makeSampleClips());
		const modules = {
			"myclip-core": {
				...stub.modules["myclip-core"],
				"Paste.accessibility": () => "notNeeded",
				"Hotkey.captureKeys": () => {},
				"Hotkey.onOutsidePress": () => () => {},
				"Hotkey.setSystemShortcut": () => true,
			},
		};

		const app = await open("./App.tsx", {
			platform: "windows",
			locale: "zh-CN",
			modules,
			clock: {},
		});

		await app.reopen();
		await app.hover("id:picker-root");
		await app.waitFor("id:footer-settings");
		await app.press("id:footer-settings");

		const texts = app.texts();
		expect(texts).toContain("常规");
		expect(texts).toContain("快捷菜单");
		expect(texts).toContain("粘贴");
		expect(texts).toContain("存储");
		expect(texts).not.toContain("权限");
		expect(app.shows("id:settings-accessibility-status")).toBe(false);
		expect(app.shows("id:settings-drag-icon")).toBe(false);
	});

	test("Windows non-activating search handles typing, cursor movement, and editing", () => {
		pickerVisible.set(true);
		clearSearch();

		captureBrowseKey("printable", "a");
		captureBrowseKey("printable", "c");
		captureBrowseKey("navigation", "1");
		expect(searchActive()).toBe(true);
		expect(searchQuery()).toBe("ac1");
		expect(searchCursor()).toBe(3);

		// Move left twice and insert 'b' between 'a' and 'c'.
		captureBrowseKey("navigation", "ArrowLeft");
		captureBrowseKey("navigation", "ArrowLeft");
		expect(searchCursor()).toBe(1);
		captureBrowseKey("printable", "b");
		expect(searchQuery()).toBe("abc1");
		expect(searchCursor()).toBe(2);

		// Delete forward removes 'c', Backspace removes 'b'.
		captureBrowseKey("navigation", "Delete");
		expect(searchQuery()).toBe("ab1");
		captureBrowseKey("navigation", "Backspace");
		expect(searchQuery()).toBe("a1");
		expect(searchCursor()).toBe(1);

		// Home/End jump to boundaries, Ctrl+Backspace clears text while staying in search.
		captureBrowseKey("navigation", "End");
		expect(searchCursor()).toBe(2);
		captureBrowseKey("navigation", "Home");
		expect(searchCursor()).toBe(0);
		captureBrowseKey("navigation", "Backspace", true);
		expect(searchActive()).toBe(true);
		expect(searchQuery()).toBe("");
		expect(searchCursor()).toBe(0);

		// Escape exits search mode; macOS handlePickerKeyDown still buffers unfocused keys.
		captureBrowseKey("navigation", "Escape");
		expect(searchActive()).toBe(false);
		setSearchInputFocused(false);
		expect(handlePickerKeyDown(makeKeyEvent("x"))).toBe(true);
		expect(searchQuery()).toBe("x");

		syncWindowsPickerHooks("windows");
		clearSearch();
		teardownWindowsPickerHooks();
		pickerVisible.set(false);
	});
});

describe("settings pages & runtime wiring", () => {
	test("exposes reorganized 5-page navigation without Rules and gates dependent rows", async () => {
		const stub = createStoreStub(makeSampleClips());
		const app = await open("./App.tsx", {
			platform: "macos",
			locale: "zh-CN",
			modules: stub.modules,
			storage: {
				"myclip:settings:v1": JSON.stringify({
					quickMenuPopupPosition: "mouse",
					quickMenuHoverPreview: false,
					quickMenuBackdropMaterial: "solid",
					storageSaveImages: false,
				}),
			},
		});

		await app.reopen();
		await app.hover("id:picker-root");
		await app.waitFor("id:footer-settings");
		await app.press("id:footer-settings");

		const generalTexts = app.texts();
		expect(generalTexts).toContain("常规");
		expect(generalTexts).toContain("权限");
		expect(generalTexts).toContain("快捷菜单");
		expect(generalTexts).toContain("粘贴");
		expect(generalTexts).toContain("存储");
		expect(generalTexts).not.toContain("规则");
		expect(generalTexts).not.toContain("列表");
		expect(generalTexts).not.toContain("粘贴格式");
		expect(generalTexts).toContain("基础");
		expect(generalTexts).toContain("唤起快捷菜单");
		expect(generalTexts).toContain("外观模式");

		// Dependent rows on 快捷菜单 are hidden when their parent option makes them inert.
		await app.press("label:快捷菜单");
		const quickMenuTexts = app.texts();
		expect(quickMenuTexts).toContain("弹出与预览");
		expect(quickMenuTexts).toContain("窗口样式");
		expect(quickMenuTexts).toContain("弹出位置");
		expect(quickMenuTexts).not.toContain("备用位置");
		expect(quickMenuTexts).toContain("鼠标悬停时自动预览");
		expect(quickMenuTexts).not.toContain("悬停预览延迟");
		expect(quickMenuTexts).toContain("显示快速选择序号");
		expect(quickMenuTexts).not.toContain("背景不透明度");

		// 粘贴 groups default action, move-to-top, and text format toggles together.
		await app.press("label:粘贴");
		const pasteTexts = app.texts();
		expect(pasteTexts).toContain("行为");
		expect(pasteTexts).toContain("文本处理");
		expect(pasteTexts).toContain("默认行为");
		expect(pasteTexts).toContain("使用后移至顶部");
		expect(pasteTexts).toContain("默认纯文本粘贴");
		expect(pasteTexts).toContain("去除首尾空白字符");
		expect(pasteTexts).toContain("清理链接追踪参数");

		// 存储 hides 单张图片上限 when 记录图片 is turned off, and syncs native capture/paste options.
		await app.press("label:存储");
		const storageTexts = app.texts();
		expect(storageTexts).toContain("记录内容");
		expect(storageTexts).toContain("自动清理");
		expect(storageTexts).toContain("空间与手动清理");
		expect(storageTexts).toContain("自动合并重复记录");
		expect(storageTexts).toContain("记录图片");
		expect(storageTexts).toContain("记录文件");
		expect(storageTexts).not.toContain("单张图片上限");
		expect(stub.captureOptionCalls.at(-1)).toEqual({
			saveImages: false,
			saveFiles: true,
			autoDeduplicate: true,
			privacyFilter: true,
		});
		expect(stub.pasteOptionCalls.at(-1)).toEqual({
			moveToTop: true,
			trimWhitespace: false,
			stripTrackingParams: true,
		});
	});

	test("applies listShowItemIndex, quickMenuDefaultAction, and pasteAsPlainTextDefault in picker", async () => {
		const stub = createStoreStub(makeSampleClips());
		const app = await open("./App.tsx", {
			platform: "macos",
			modules: stub.modules,
			storage: {
				"myclip:settings:v1": JSON.stringify({
					listShowItemIndex: false,
					quickMenuDefaultAction: "copy-only",
					pasteAsPlainTextDefault: true,
				}),
			},
		});

		await app.reopen();
		expect(app.shows("id:clip-row-index-0")).toBe(false);

		// Clicking a row honors copy-only + pasteAsPlainTextDefault.
		await app.press("id:clip-row-0");
		expect(stub.pasteCalls).toHaveLength(0);
		expect(stub.copyOpts).toEqual([{ id: 1, opts: { plain: true } }]);

		// Shift+Enter inverts pasteAsPlainTextDefault while still respecting copy-only.
		await app.reopen();
		await app.keyboard.press("shift+enter");
		expect(stub.pasteCalls).toHaveLength(0);
		expect(stub.copyOpts[1]).toEqual({ id: 1, opts: { plain: false } });
	});

	test("requires custom confirmation before clearing history and handles failure", async () => {
		const stub = createStoreStub(makeSampleClips());
		const app = await open("./App.tsx", {
			platform: "macos",
			locale: "zh-CN",
			clock: {},
			modules: {
				...stub.modules,
				"myclip-core": {
					...stub.modules["myclip-core"],
					"Store.clear": (opts: { since?: number; keepPinned: boolean }) => {
						stub.clearCalls.push(opts);
						if (stub.clearCalls.length > 1) {
							throw new Error("disk full");
						}
					},
				},
			},
		});

		await openSettingsFromPicker(app);
		await app.press("label:存储");

		// Cancelling the custom confirmation dialog must not call Store.clear.
		await app.press("id:settings-clear-now");
		expect(app.shows("id:confirm-dialog-card")).toBe(true);
		const findByTestId = (
			nodes: ReturnType<typeof app.layoutTree>,
			id: string,
		): ReturnType<typeof app.layoutTree>[number] | null => {
			for (const node of nodes) {
				if (node.testID === id) return node;
				const found = findByTestId(node.children, id);
				if (found) return found;
			}
			return null;
		};
		const cardNode = findByTestId(app.layoutTree(), "confirm-dialog-card");
		expect(cardNode).not.toBeNull();
		expect(cardNode!.frame.x).toBeGreaterThan(100);
		expect(cardNode!.frame.y).toBeGreaterThan(100);
		expect(cardNode!.frame.width).toBe(400);
		expect(app.texts()).toContain("确认清空历史？");
		expect(app.texts()).toContain("清空范围：全部");
		expect(app.texts()).toContain("收藏项目：保留（不清空）");
		expect(app.shows("id:confirm-dialog-warning")).toBe(false);
		expect(app.dialogs()).toHaveLength(0);

		await app.press("id:confirm-dialog-cancel");
		expect(app.shows("id:confirm-dialog-card")).toBe(false);
		expect(stub.clearCalls).toHaveLength(0);

		// Confirming with 含收藏 enabled shows warning and passes keepPinned: false.
		await app.press("id:settings-clear-include-pinned");
		await app.press("id:settings-clear-now");
		expect(app.shows("id:confirm-dialog-warning")).toBe(true);
		await app.press("id:confirm-dialog-confirm");
		await app.clock?.runFor(20);
		expect(app.shows("id:confirm-dialog-card")).toBe(false);
		expect(stub.clearCalls).toEqual([{ keepPinned: false }]);
		expect(app.texts()).toContain("已清空");

		await app.clock?.runFor(1600);
		expect(app.texts()).toContain("清空历史");

		// Failure surfaces on the button and resets back to idle.
		await app.press("id:settings-clear-now");
		await app.press("id:confirm-dialog-confirm");
		await app.clock?.runFor(20);
		expect(app.texts()).toContain("清空失败");

		await app.clock?.runFor(1600);
		expect(app.texts()).toContain("清空历史");
		expect(app.texts()).not.toContain("清空失败");
	});

	test("requires custom confirmation before pruning and respects the pinned toggle", async () => {
		const stub = createStoreStub(makeSampleClips());
		let pruneCount = 0;
		const app = await open("./App.tsx", {
			platform: "macos",
			locale: "zh-CN",
			clock: {},
			modules: {
				...stub.modules,
				"myclip-core": {
					...stub.modules["myclip-core"],
					"Store.prune": (opts: { keepPinned: boolean }) => {
						stub.pruneCalls.push(opts);
						pruneCount += 1;
						return pruneCount === 1
							? { removedClips: 3, freedBytes: 96, removedOrphans: 0 }
							: { removedClips: 0, freedBytes: 0, removedOrphans: 0 };
					},
				},
			},
		});

		await openSettingsFromPicker(app);
		await app.press("label:存储");
		expect(app.shows("id:settings-prune-include-pinned")).toBe(true);
		expect(app.shows("id:settings-prune-now")).toBe(true);

		// Cancelling the custom confirmation dialog must not invoke Store.prune.
		await app.press("id:settings-prune-now");
		expect(app.shows("id:confirm-dialog-card")).toBe(true);
		expect(app.texts()).toContain("确认立即清理？");
		expect(app.texts()).toContain("收藏项目：保留（不清理）");
		expect(app.shows("id:confirm-dialog-warning")).toBe(false);
		expect(app.dialogs()).toHaveLength(0);

		await app.press("id:confirm-dialog-cancel");
		expect(app.shows("id:confirm-dialog-card")).toBe(false);
		expect(stub.pruneCalls).toHaveLength(0);

		// Confirming with default toggle runs Store.prune({ keepPinned: true }).
		await app.press("id:settings-prune-now");
		await app.press("id:confirm-dialog-confirm");
		await app.clock?.runFor(20);
		expect(app.shows("id:confirm-dialog-card")).toBe(false);
		expect(stub.pruneCalls).toEqual([{ keepPinned: true }]);
		expect(app.texts()).toContain("已清理 3 条");

		await app.clock?.runFor(2100);
		expect(app.texts()).toContain("立即清理");

		// Enabling 清理收藏项目 shows the warning banner and passes keepPinned: false.
		await app.press("id:settings-prune-include-pinned");
		await app.press("id:settings-prune-now");
		expect(app.shows("id:confirm-dialog-warning")).toBe(true);
		expect(app.texts()).toContain("收藏项目：一并清理");
		await app.press("id:confirm-dialog-confirm");
		await app.clock?.runFor(20);
		expect(stub.pruneCalls).toEqual([
			{ keepPinned: true },
			{ keepPinned: false },
		]);
		expect(app.texts()).toContain("无需清理");
	});

	test("shows a prune failure and returns to idle", async () => {
		const stub = createStoreStub(makeSampleClips());
		const app = await open("./App.tsx", {
			platform: "macos",
			locale: "zh-CN",
			clock: {},
			modules: {
				...stub.modules,
				"myclip-core": {
					...stub.modules["myclip-core"],
					"Store.prune": () => {
						throw new Error("io error");
					},
				},
			},
		});

		await openSettingsFromPicker(app);
		await app.press("label:存储");
		await app.press("id:settings-prune-now");
		await app.press("id:confirm-dialog-confirm");
		await app.clock?.runFor(20);
		expect(app.texts()).toContain("清理失败");

		await app.clock?.runFor(2100);
		expect(app.texts()).toContain("立即清理");
		expect(app.texts()).not.toContain("清理失败");
	});

	test("rolls the page back when a page fetch fails", async () => {
		const stub = createStoreStub(makeSampleClips());
		const offsets: number[] = [];
		const app = await open("./App.tsx", {
			platform: "macos",
			modules: {
				...stub.modules,
				"myclip-core": {
					...stub.modules["myclip-core"],
					"Store.list": (query: ClipListQuery) => {
						offsets.push(query.offset ?? 0);
						if ((query.offset ?? 0) > 0) {
							throw new Error("busy");
						}
						return stub.modules["myclip-core"]["Store.list"](query);
					},
				},
			},
		});

		await app.reopen();
		offsets.length = 0;
		await app.keyboard.press("tab");
		await app.keyboard.press("tab");
		expect(offsets).toEqual([10, 10]);
	});
});

describe("i18n & language switching", () => {
	test("defaults to the user system language for English and Chinese locales", async () => {
		const enStub = createStoreStub(makeSampleClips());
		const enApp = await open("./App.tsx", {
			platform: "macos",
			locale: "en-US",
			modules: enStub.modules,
		});
		await enApp.reopen();
		expect(enApp.texts()).toContain("All");
		expect(enApp.texts()).toContain("Pinned");
		await enApp.hover("id:picker-root");
		await enApp.waitFor("id:footer-settings");
		await enApp.press("id:footer-settings");
		expect(enApp.texts()).toContain("General");
		expect(enApp.texts()).toContain("Language");
		expect(enApp.texts()).toContain("Follow System");

		const zhStub = createStoreStub(makeSampleClips());
		const zhApp = await open("./App.tsx", {
			platform: "macos",
			locale: "zh-CN",
			modules: zhStub.modules,
		});
		await zhApp.reopen();
		expect(zhApp.texts()).toContain("全部");
		expect(zhApp.texts()).toContain("收藏");
		await zhApp.hover("id:picker-root");
		await zhApp.waitFor("id:footer-settings");
		await zhApp.press("id:footer-settings");
		expect(zhApp.texts()).toContain("常规");
		expect(zhApp.texts()).toContain("语言");
		expect(zhApp.texts()).toContain("跟随系统");
	});

	test("switches language reactively in Settings and returns to system default", async () => {
		const stub = createStoreStub(makeSampleClips());
		const app = await open("./App.tsx", {
			platform: "macos",
			locale: "en-US",
			modules: stub.modules,
		});

		await openSettingsFromPicker(app);
		expect(app.texts()).toContain("General");
		expect(app.texts()).toContain("Language");

		// Switch from Follow System (en-US) to Simplified Chinese.
		await app.press("label:Language");
		await app.press("简体中文");
		expect(app.texts()).toContain("常规");
		expect(app.texts()).toContain("语言");
		expect(app.texts()).toContain("快捷菜单");

		// About page also reflects the switched language.
		await app.press("id:settings-nav-about");
		expect(app.texts()).toContain("运行信息");
		expect(app.texts()).toContain("GitHub 仓库");

		// Switch to English explicitly.
		await app.press("label:常规");
		await app.press("label:语言");
		await app.press("English");
		expect(app.texts()).toContain("General");
		expect(app.texts()).toContain("Language");
		expect(app.texts()).toContain("Quick Menu");

		// Switch back to Follow System (en-US).
		await app.press("label:Language");
		await app.press("Follow System");
		expect(app.texts()).toContain("General");
		expect(app.texts()).toContain("Follow System");
	});

	test("honors persisted language override and keeps backward compatibility when language is absent", async () => {
		const zhOverrideStub = createStoreStub(makeSampleClips());
		const zhOverrideApp = await open("./App.tsx", {
			platform: "macos",
			locale: "en-US",
			modules: zhOverrideStub.modules,
			storage: {
				"myclip:settings:v1": JSON.stringify({ language: "zh" }),
			},
		});
		await openSettingsFromPicker(zhOverrideApp);
		expect(zhOverrideApp.texts()).toContain("常规");
		expect(zhOverrideApp.texts()).toContain("简体中文");

		const legacyStub = createStoreStub(makeSampleClips());
		const legacyApp = await open("./App.tsx", {
			platform: "macos",
			locale: "en-US",
			modules: legacyStub.modules,
			storage: {
				"myclip:settings:v1": JSON.stringify({ appearance: "dark" }),
			},
		});
		await openSettingsFromPicker(legacyApp);
		expect(legacyApp.texts()).toContain("General");
		expect(legacyApp.texts()).toContain("Follow System");
	});
});

async function openSettingsFromPicker(app: Awaited<ReturnType<typeof open>>) {
	await app.reopen();
	await app.hover("id:picker-root");
	await app.waitFor("id:footer-settings");
	await app.press("id:footer-settings");
}
