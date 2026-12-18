import { Storage } from "nsh";
import { describe, expect, test } from "nsh/test";
import type {
	AppUpdate,
	UpdateCheckOptions,
	UpdateProgress,
} from "nsh/updater";
import {
	createAppUpdater,
	formatUpdateError,
	formatUpdateMegabytes,
	isNightlyVersion,
	NIGHTLY_CHANNEL,
	NIGHTLY_UPDATES_KEY,
	releasePageUrl,
	releaseTagForVersion,
	RELEASES_URL,
	stripReleaseInstallNotes,
} from "./updater";

describe("updater helpers", () => {
	test("identifies nightly versions and builds release tags and URLs", () => {
		expect(isNightlyVersion("1.0.1-nightly.42")).toBe(true);
		expect(isNightlyVersion("v1.0.1-nightly.42")).toBe(true);
		expect(isNightlyVersion("1.0.1-beta.1")).toBe(false);
		expect(isNightlyVersion("1.0.1")).toBe(false);
		expect(isNightlyVersion(null)).toBe(false);

		expect(releaseTagForVersion("1.2.3")).toBe("v1.2.3");
		expect(releaseTagForVersion("v1.2.3")).toBe("v1.2.3");
		expect(releaseTagForVersion("1.2.4-nightly.9")).toBe(NIGHTLY_CHANNEL);

		expect(releasePageUrl(null)).toBe(RELEASES_URL);
		expect(releasePageUrl("1.2.3")).toBe(`${RELEASES_URL}/tag/v1.2.3`);
		expect(releasePageUrl("1.2.4-nightly.9")).toBe(
			`${RELEASES_URL}/tag/nightly`,
		);
	});

	test("strips appended download table from release notes", () => {
		const raw = [
			"### Highlights",
			"- Faster paste",
			"",
			"### 下载安装",
			"| 平台 | 文件 |",
		].join("\n");
		expect(stripReleaseInstallNotes(raw)).toBe(
			"### Highlights\n- Faster paste",
		);
		expect(stripReleaseInstallNotes("   ### 下载安装\n...")).toBe(
			"### 下载安装\n...",
		);
		expect(stripReleaseInstallNotes("### 下载安装\n...")).toBeNull();
		expect(stripReleaseInstallNotes(null)).toBeNull();
	});

	test("formats megabytes and maps updater errors", () => {
		expect(formatUpdateMegabytes(12_500_000, "en-US")).toBe("12.5 MB");
		expect(formatUpdateMegabytes(0, "en-US")).toBe("0.0 MB");

		expect(
			formatUpdateError(new Error("invalid signature")).length,
		).toBeGreaterThan(0);
		expect(
			formatUpdateError(new Error("network timeout")).length,
		).toBeGreaterThan(0);
		expect(formatUpdateError(new Error("disk full"))).toBe("disk full");
	});
});

describe("createAppUpdater", () => {
	test("checks stable first and falls back to nightly only when opted in", async () => {
		await Storage.setItem(NIGHTLY_UPDATES_KEY, "1");
		const calls: Array<UpdateCheckOptions | null | undefined> = [];
		const nightlyUpdate: AppUpdate = {
			version: "1.0.1-nightly.15",
			notes: "Nightly build",
			url: `${RELEASES_URL}/tag/nightly`,
			canInstall: true,
			shell: false,
		};

		const updater = createAppUpdater({
			autoCheck: false,
			isDev: false,
			currentVersion: "1.0.0",
			updater: {
				checkForUpdate: async (opts) => {
					calls.push(opts);
					return opts?.channel === NIGHTLY_CHANNEL ? nightlyUpdate : null;
				},
			},
		});

		await updater.checkForUpdates({ openDialog: true });
		expect(calls.length).toBe(2);
		expect(calls[0]?.channel).toBeUndefined();
		expect(calls[1]?.channel).toBe(NIGHTLY_CHANNEL);
		expect(updater.status()).toBe("available");
		expect(updater.availableChannel()).toBe("nightly");
		expect(updater.availableVersion()).toBe("1.0.1-nightly.15");
		expect(updater.dialogOpen()).toBe(true);

		updater.dispose();
		await Storage.removeItem(NIGHTLY_UPDATES_KEY);
	});

	test("stops after finding a newer stable release even when nightly is enabled", async () => {
		await Storage.setItem(NIGHTLY_UPDATES_KEY, "1");
		const calls: Array<UpdateCheckOptions | null | undefined> = [];
		const stableUpdate: AppUpdate = {
			version: "1.1.0",
			notes: "Stable release",
			url: `${RELEASES_URL}/tag/v1.1.0`,
			canInstall: true,
			shell: false,
		};

		const updater = createAppUpdater({
			autoCheck: false,
			isDev: false,
			currentVersion: "1.0.0",
			updater: {
				checkForUpdate: async (opts) => {
					calls.push(opts);
					return stableUpdate;
				},
			},
		});

		await updater.checkForUpdates({ openDialog: false });
		expect(calls.length).toBe(1);
		expect(updater.availableChannel()).toBe("stable");
		expect(updater.availableVersion()).toBe("1.1.0");
		expect(updater.dialogOpen()).toBe(false);

		updater.dispose();
		await Storage.removeItem(NIGHTLY_UPDATES_KEY);
	});

	test("persists nightly toggle, downloads with progress, and supports installOnQuit", async () => {
		await Storage.removeItem(NIGHTLY_UPDATES_KEY);
		let installOnQuitCalls = 0;
		let installAndRestartCalls = 0;

		const updater = createAppUpdater({
			autoCheck: false,
			isDev: false,
			currentVersion: "1.0.0",
			updater: {
				checkForUpdate: async (opts) =>
					opts?.channel === NIGHTLY_CHANNEL
						? {
								version: "1.0.1-nightly.20",
								notes: "Nightly",
								url: `${RELEASES_URL}/tag/nightly`,
								canInstall: true,
								shell: false,
							}
						: null,
				downloadUpdate: async (onProgress) => {
					const events: UpdateProgress[] = [
						{ received: 5_000_000, total: 10_000_000 },
						{ received: 10_000_000, total: 10_000_000 },
					];
					for (const ev of events) {
						onProgress?.(ev);
					}
				},
				installOnQuit: async () => {
					installOnQuitCalls += 1;
				},
				installAndRestart: async () => {
					installAndRestartCalls += 1;
				},
			},
		});

		await updater.checkForUpdates({ openDialog: false });
		expect(updater.status()).toBe("latest");

		await updater.setReceiveNightly(true);
		expect(await Storage.getItem(NIGHTLY_UPDATES_KEY)).toBe("1");
		expect(updater.receiveNightly()).toBe(true);
		expect(updater.status()).toBe("available");
		expect(updater.availableVersion()).toBe("1.0.1-nightly.20");

		await updater.installUpdate({ onQuit: true });
		expect(updater.downloadProgress()).toBe(100);
		expect(installOnQuitCalls).toBe(1);
		expect(installAndRestartCalls).toBe(0);
		expect(updater.status()).toBe("ready_to_restart");

		await updater.installUpdate();
		expect(installAndRestartCalls).toBe(1);

		updater.dispose();
		await Storage.removeItem(NIGHTLY_UPDATES_KEY);
	});

	test("opens release page instead of downloading when canInstall is false", async () => {
		const openedUrls: string[] = [];
		let downloaded = false;

		const updater = createAppUpdater({
			autoCheck: false,
			isDev: false,
			currentVersion: "1.0.0",
			updater: {
				checkForUpdate: async () => ({
					version: "1.2.0",
					notes: null,
					url: "https://example.com/archive.tar.gz",
					canInstall: false,
					shell: false,
				}),
				downloadUpdate: async () => {
					downloaded = true;
				},
				openUrl: async (url) => {
					openedUrls.push(url);
				},
			},
		});

		await updater.checkForUpdates({ openDialog: false });
		await updater.installUpdate();
		expect(downloaded).toBe(false);
		expect(openedUrls).toEqual([`${RELEASES_URL}/tag/v1.2.0`]);

		updater.dispose();
	});
});
