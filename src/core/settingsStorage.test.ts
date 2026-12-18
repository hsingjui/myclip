import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import {
	buildClearHistoryConfirmContent,
	buildPruneConfirmContent,
	clipboardTextMatchesDeletedClip,
	computeClearSince,
	formatByteSize,
	formatPruneDoneLabel,
	formatShortcutLabel,
	formatUsageSummary,
	keyEventToShortcut,
	parseStoredSettings,
	settingsToStoreLimits,
} from "./settingsStorage";

test("parseStoredSettings merges valid fields and ignores invalid types", () => {
	const defaults = {
		launchAtLogin: false,
		storageRetentionDays: "30",
		quickMenuRowSpacing: 4,
	};

	const merged = parseStoredSettings(
		JSON.stringify({
			launchAtLogin: true,
			storageRetentionDays: "7",
			quickMenuRowSpacing: "not-a-number",
			removedLegacyKey: "ignored",
		}),
		defaults,
	);

	expect(merged.launchAtLogin).toBe(true);
	expect(merged.storageRetentionDays).toBe("7");
	expect(merged.quickMenuRowSpacing).toBe(4);
	expect("removedLegacyKey" in merged).toBe(false);
});

test("parseStoredSettings falls back to defaults on invalid JSON", () => {
	const defaults = { launchAtLogin: false, storageRetentionDays: "30" };
	expect(parseStoredSettings("{broken", defaults)).toEqual(defaults);
	expect(parseStoredSettings(null, defaults)).toEqual(defaults);
});

test("settingsToStoreLimits maps numeric and unlimited options", () => {
	const limited = settingsToStoreLimits({
		storageRetentionDays: "30",
		storageMaxItems: "1000",
		storageMaxBytes: "1073741824",
		storageMaxImageBytes: "20971520",
	});
	expect(limited).toEqual({
		maxAgeDays: 30,
		maxCount: 1000,
		maxBytes: 1073741824,
		maxImageBytes: 20971520,
	});

	const unlimited = settingsToStoreLimits({
		storageRetentionDays: "forever",
		storageMaxItems: "unlimited",
		storageMaxBytes: "unlimited",
		storageMaxImageBytes: "unlimited",
	});
	expect(unlimited).toEqual({
		maxAgeDays: null,
		maxCount: 0,
		maxBytes: 0,
		maxImageBytes: 0,
	});
});

test("computeClearSince calculates 1h, today, and all ranges", () => {
	const now = new Date(2026, 5, 15, 14, 30, 0).getTime();
	expect(computeClearSince("1h", now)).toBe(now - 3_600_000);

	const startOfDay = new Date(2026, 5, 15, 0, 0, 0, 0).getTime();
	expect(computeClearSince("today", now)).toBe(startOfDay);

	expect(computeClearSince("all", now)).toBeUndefined();
});

test("formatByteSize and formatUsageSummary format human-readable sizes", () => {
	expect(formatByteSize(0)).toBe("0 B");
	expect(formatByteSize(512)).toBe("512 B");
	expect(formatByteSize(1536)).toBe("1.5 KB");
	expect(formatByteSize(10 * 1024 * 1024)).toBe("10.0 MB");
	try {
		setLocale("zh");
		expect(formatUsageSummary({ count: 42, bytes: 1024 * 1024 })).toBe(
			"42 条 · 1.0 MB",
		);
		setLocale("en");
		expect(formatUsageSummary({ count: 42, bytes: 1024 * 1024 })).toBe(
			"42 items · 1.0 MB",
		);
		expect(formatUsageSummary({ count: 1, bytes: 512 })).toBe("1 item · 512 B");
	} finally {
		setLocale(null);
	}
});

test("keyEventToShortcut and formatShortcutLabel handle modifiers and platforms", () => {
	const macEvent = {
		key: "v",
		code: "KeyV",
		modifiers: {
			platform: true,
			shift: true,
			control: false,
			alt: false,
			altGraph: false,
		},
	};
	expect(keyEventToShortcut(macEvent, true)).toBe("mod+shift+v");
	expect(formatShortcutLabel("mod+shift+v", true)).toBe("⇧ ⌘ V");
	expect(formatShortcutLabel("mod+shift+v", false)).toBe("Ctrl + Shift + V");

	// Reject bare keys without modifiers
	const bareKey = {
		key: "v",
		code: "KeyV",
		modifiers: {
			platform: false,
			shift: false,
			control: false,
			alt: false,
			altGraph: false,
		},
	};
	expect(keyEventToShortcut(bareKey, true)).toBeNull();

	// Reject modifier-only presses
	const modifierOnly = {
		key: "Meta",
		code: "MetaLeft",
		modifiers: {
			platform: true,
			shift: false,
			control: false,
			alt: false,
			altGraph: false,
		},
	};
	expect(keyEventToShortcut(modifierOnly, true)).toBeNull();
});

test("clipboardTextMatchesDeletedClip normalizes whitespace and avoids short-prefix false positives", () => {
	const items = [
		{ kind: "text" as const, pinned: false, preview: "hello world" },
		{ kind: "text" as const, pinned: false, preview: "a" },
		{ kind: "text" as const, pinned: true, preview: "secret pinned" },
		{ kind: "text" as const, pinned: false, preview: "x".repeat(200) },
	];

	// Multiline clipboard text matches whitespace-collapsed preview
	expect(clipboardTextMatchesDeletedClip("hello\n  world\n", items, true)).toBe(
		true,
	);
	// Short preview "a" must not falsely match unrelated "apple"
	expect(clipboardTextMatchesDeletedClip("apple", items, true)).toBe(false);
	// Pinned clip is preserved when keepPinned=true, matched when keepPinned=false
	expect(clipboardTextMatchesDeletedClip("secret pinned", items, true)).toBe(
		false,
	);
	expect(clipboardTextMatchesDeletedClip("secret pinned", items, false)).toBe(
		true,
	);
	// Truncated 200-char preview matches longer clipboard text by prefix
	expect(
		clipboardTextMatchesDeletedClip(`${"x".repeat(200)} trailing`, items, true),
	).toBe(true);
});

test("buildPruneConfirmContent reflects active limits and pinned toggle", () => {
	const base = {
		storageRetentionDays: "30",
		storageMaxItems: "1000",
		storageMaxBytes: String(1024 * 1024 * 1024),
		storageMaxImageBytes: String(20 * 1024 * 1024),
		storageSaveImages: true,
	};

	try {
		setLocale("zh");
		const keepPinned = buildPruneConfirmContent(base, false);
		expect(keepPinned.title).toBe("确认立即清理？");
		expect(keepPinned.details).toEqual([
			"保留时长：30 天",
			"条数上限：1000 条",
			"占用上限：1 GB",
			"单张图片上限：20 MB",
			"收藏项目：保留（不清理）",
		]);
		expect(keepPinned.warning).toBeUndefined();

		const includePinnedNoImg = buildPruneConfirmContent(
			{
				storageRetentionDays: "forever",
				storageMaxItems: "unlimited",
				storageMaxBytes: "unlimited",
				storageMaxImageBytes: "unlimited",
				storageSaveImages: false,
			},
			true,
		);
		expect(includePinnedNoImg.details).toEqual([
			"保留时长：永久",
			"条数上限：不限制",
			"占用上限：不限制",
			"收藏项目：一并清理",
		]);
		expect(includePinnedNoImg.warning).toContain("本次包含收藏项目");

		setLocale("en");
		const enKeepPinned = buildPruneConfirmContent(base, false);
		expect(enKeepPinned.title).toBe("Clean up history now?");
		expect(enKeepPinned.details).toEqual([
			"Retention period: 30 days",
			"Max items: 1000 items",
			"Max storage: 1 GB",
			"Max size per image: 20 MB",
			"Pinned items: Keep (excluded)",
		]);
	} finally {
		setLocale(null);
	}
});

test("buildClearHistoryConfirmContent reflects range and pinned toggle", () => {
	try {
		setLocale("zh");
		const allKeepPinned = buildClearHistoryConfirmContent("all", false);
		expect(allKeepPinned.title).toBe("确认清空历史？");
		expect(allKeepPinned.description).toContain("全部剪贴板历史");
		expect(allKeepPinned.details).toEqual([
			"清空范围：全部",
			"收藏项目：保留（不清空）",
		]);
		expect(allKeepPinned.warning).toBeUndefined();

		const hourWithPinned = buildClearHistoryConfirmContent("1h", true);
		expect(hourWithPinned.description).toContain("最近 1 小时内");
		expect(hourWithPinned.details).toEqual([
			"清空范围：最近 1 小时",
			"收藏项目：一并清空",
		]);
		expect(hourWithPinned.warning).toContain("本次包含收藏项目");

		setLocale("en");
		const enAll = buildClearHistoryConfirmContent("all", false);
		expect(enAll.title).toBe("Clear clipboard history?");
		expect(enAll.details).toEqual([
			"Range: All",
			"Pinned items: Keep (excluded)",
		]);
	} finally {
		setLocale(null);
	}
});

test("formatPruneDoneLabel summarizes removed clips, orphans, or no-op", () => {
	try {
		setLocale("zh");
		expect(
			formatPruneDoneLabel({
				removedClips: 5,
				freedBytes: 2048,
				removedOrphans: 0,
			}),
		).toBe("已清理 5 条");
		expect(
			formatPruneDoneLabel({
				removedClips: 0,
				freedBytes: 0,
				removedOrphans: 2,
			}),
		).toBe("已清理冗余文件");
		expect(
			formatPruneDoneLabel({
				removedClips: 0,
				freedBytes: 0,
				removedOrphans: 0,
			}),
		).toBe("无需清理");

		setLocale("en");
		expect(
			formatPruneDoneLabel({
				removedClips: 1,
				freedBytes: 512,
				removedOrphans: 0,
			}),
		).toBe("Cleaned 1 item");
		expect(
			formatPruneDoneLabel({
				removedClips: 5,
				freedBytes: 2048,
				removedOrphans: 0,
			}),
		).toBe("Cleaned 5 items");
		expect(
			formatPruneDoneLabel({
				removedClips: 0,
				freedBytes: 0,
				removedOrphans: 0,
			}),
		).toBe("Nothing to clean");
	} finally {
		setLocale(null);
	}
});
