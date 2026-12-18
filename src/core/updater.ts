import {
	type Accessor,
	appInfo,
	computed,
	effect,
	locale,
	openUrl as defaultOpenUrl,
	signal,
	Storage,
	untracked,
} from "nsh";
import { Application } from "nsh/desktop";
import { t } from "nsh/i18n";
import {
	type AppUpdate,
	checkForUpdate as defaultCheckForUpdate,
	downloadUpdate as defaultDownloadUpdate,
	installAndRestart as defaultInstallAndRestart,
	installOnQuit as defaultInstallOnQuit,
	type UpdateCheckOptions,
	type UpdateProgress,
} from "nsh/updater";
import nshConfig from "../../nsh.json";
import { createLogger } from "./logger";

const log = createLogger("updater");

export const REPOSITORY_URL = "https://github.com/hsingjui/myclip";
export const RELEASES_URL = `${REPOSITORY_URL}/releases`;
const GITHUB_RELEASE_API_URL =
	"https://api.github.com/repos/hsingjui/myclip/releases/tags";
const RELEASE_NOTES_TIMEOUT_MS = 15_000;
export const NIGHTLY_CHANNEL = "nightly";
export const NIGHTLY_UPDATES_KEY = "myclip:receiveNightlyUpdates:v1";

export type UpdateStatus =
	| "idle"
	| "checking"
	| "latest"
	| "available"
	| "downloading"
	| "ready_to_restart"
	| "installing"
	| "error";

export type UpdateChannel = "stable" | "nightly";

export interface UpdaterApi {
	checkForUpdate: (
		options?: UpdateCheckOptions | null,
	) => Promise<AppUpdate | null>;
	downloadUpdate: (
		onProgress?: ((progress: UpdateProgress) => void) | null,
	) => Promise<void>;
	installOnQuit: () => Promise<void>;
	installAndRestart: () => Promise<void>;
	openUrl: (url: string) => Promise<unknown>;
}

export type ReleaseNotesFetcher = (
	tag: string,
	signal: AbortSignal,
	version: string,
) => Promise<string | null>;

export interface AppUpdaterOptions {
	updater?: Partial<UpdaterApi>;
	fetchReleaseNotes?: ReleaseNotesFetcher;
	autoCheck?: boolean;
	isDev?: boolean;
	currentVersion?: string;
}

function errorMessageOf(caught: unknown): string {
	if (caught instanceof Error) {
		return caught.message.trim();
	}
	if (typeof caught === "string") {
		return caught.trim();
	}
	return "";
}

export function formatUpdateError(caught: unknown): string {
	const message = errorMessageOf(caught);
	if (/public key|signature/i.test(message)) {
		return t("about.updateConfigUnavailable");
	}
	if (/network|fetch/i.test(message)) {
		return t("about.updateServiceUnavailable");
	}
	return message || t("about.updateFailed");
}

export function isNightlyVersion(version: string | null | undefined): boolean {
	return (
		typeof version === "string" &&
		/^v?\d+\.\d+\.\d+-nightly\.\d+$/.test(version)
	);
}

export function releaseTagForVersion(version: string): string {
	if (isNightlyVersion(version)) {
		return NIGHTLY_CHANNEL;
	}
	return version.startsWith("v") ? version : `v${version}`;
}

export function releasePageUrl(version: string | null): string {
	if (!version) {
		return RELEASES_URL;
	}
	return `${RELEASES_URL}/tag/${encodeURIComponent(releaseTagForVersion(version))}`;
}

export function stripReleaseInstallNotes(
	raw: string | null | undefined,
): string | null {
	return (
		raw
			?.replace(/^(?:---[ \t]*\r?\n\s*)?### 下载安装[ \t]*\r?$[\s\S]*/m, "")
			.trim() || null
	);
}

export function formatUpdateMegabytes(
	bytes: number,
	localeTag: string = locale(),
): string {
	const mb = bytes / 1_000_000;
	try {
		const formatted = new Intl.NumberFormat(localeTag, {
			minimumFractionDigits: 1,
			maximumFractionDigits: 1,
		}).format(mb);
		return `${formatted} MB`;
	} catch {
		return `${mb.toFixed(1)} MB`;
	}
}

async function fetchGitHubReleaseNotes(
	tag: string,
	abortSignal: AbortSignal,
	version: string,
): Promise<string | null> {
	const response = await fetch(
		`${GITHUB_RELEASE_API_URL}/${encodeURIComponent(tag)}`,
		{
			headers: { Accept: "application/vnd.github+json" },
			signal: abortSignal,
		},
	);
	if (!response.ok) {
		throw new Error(`GitHub Release: ${response.status}`);
	}
	const data: unknown = await response.json();
	if (
		typeof data !== "object" ||
		data === null ||
		!("body" in data) ||
		(typeof data.body !== "string" && data.body !== null)
	) {
		throw new Error("Invalid GitHub Release body");
	}
	if (
		tag === NIGHTLY_CHANNEL &&
		(!("name" in data) || data.name !== `MyClip Nightly v${version}`)
	) {
		return null;
	}
	return data.body?.trim() || null;
}

export function createAppUpdater(options: AppUpdaterOptions = {}) {
	const updater: UpdaterApi = {
		checkForUpdate: options.updater?.checkForUpdate ?? defaultCheckForUpdate,
		downloadUpdate: options.updater?.downloadUpdate ?? defaultDownloadUpdate,
		installOnQuit: options.updater?.installOnQuit ?? defaultInstallOnQuit,
		installAndRestart:
			options.updater?.installAndRestart ??
			(async () => {
				try {
					await defaultInstallAndRestart();
				} catch (error) {
					await defaultInstallOnQuit();
					Application.restart();
					throw error;
				}
			}),
		openUrl: options.updater?.openUrl ?? defaultOpenUrl,
	};
	const fetchReleaseNotes =
		options.fetchReleaseNotes ?? fetchGitHubReleaseNotes;
	const info = appInfo();
	const isDev = options.isDev ?? info.development;
	const currentVersion =
		options.currentVersion ?? info.version ?? nshConfig.version;
	const autoCheck = options.autoCheck ?? !isDev;

	const status = signal<UpdateStatus>("idle");
	const previewMode = signal(false);
	const dialogOpen = signal(false);
	const availableVersion = signal<string | null>(null);
	const availableChannel = signal<UpdateChannel>("stable");
	const releaseNotes = signal<string | null>(null);
	const updateUrl = signal<string | null>(null);
	const canInstall = signal(true);
	const error = signal<string | null>(null);
	const downloadedBytes = signal(0);
	const downloadTotalBytes = signal<number | null>(null);
	const receiveNightly = signal<boolean | null>(null);
	const savingNightly = signal(false);

	const nightlyLoaded = Storage.getItem(NIGHTLY_UPDATES_KEY).then(
		(saved) => receiveNightly.set(saved === "1"),
		(caught: unknown) => {
			log.warn("failed to load nightly update preference", caught);
			receiveNightly.set(false);
		},
	);

	const canChangeNightly = computed(() => {
		const current = status();
		return (
			receiveNightly() !== null &&
			!savingNightly() &&
			current !== "checking" &&
			current !== "downloading" &&
			current !== "installing" &&
			current !== "ready_to_restart"
		);
	});

	let disposed = false;
	let checking = false;
	let pendingCheck: Promise<void> | null = null;
	let openOnAvailable = false;
	let installing = false;
	let requestId = 0;

	const downloadProgress = computed(() => {
		const total = downloadTotalBytes();
		if (!total || total <= 0) {
			return null;
		}
		return Math.min(100, Math.floor((downloadedBytes() / total) * 100));
	});

	const hasUpdate = computed(() => availableVersion() !== null);

	const setDialogOpen = (open: boolean) => {
		dialogOpen.set(open);
	};

	const checkForUpdates = async ({ openDialog = true } = {}) => {
		if (disposed || savingNightly()) {
			return;
		}
		if (installing || status() === "ready_to_restart") {
			if (openDialog) {
				dialogOpen.set(true);
			}
			return;
		}
		if (checking) {
			if (openDialog) {
				openOnAvailable = true;
			}
			await pendingCheck;
			return;
		}

		openOnAvailable = openDialog;
		checking = true;
		const currentRequest = ++requestId;
		status.set("checking");
		previewMode.set(false);
		error.set(null);
		dialogOpen.set(false);
		availableVersion.set(null);
		releaseNotes.set(null);
		updateUrl.set(null);
		canInstall.set(true);
		downloadedBytes.set(0);
		downloadTotalBytes.set(null);

		const runCheck = (async () => {
			try {
				await nightlyLoaded;
				if (currentRequest !== requestId) {
					return;
				}
				const currentLocale = locale();
				let channel: UpdateChannel = "stable";
				let update = await updater.checkForUpdate({ locale: currentLocale });
				if (currentRequest !== requestId) {
					return;
				}
				// nsh downloads the result of the last check, so only check Nightly
				// after confirming that there is no newer stable release.
				if (!update && receiveNightly()) {
					channel = "nightly";
					update = await updater.checkForUpdate({
						channel: NIGHTLY_CHANNEL,
						locale: currentLocale,
					});
					if (currentRequest !== requestId) {
						return;
					}
				}
				availableChannel.set(channel);
				if (!update) {
					status.set("latest");
					return;
				}
				availableVersion.set(update.version);
				releaseNotes.set(update.notes ?? null);
				updateUrl.set(update.url);
				canInstall.set(update.canInstall);
				status.set("available");
				if (openOnAvailable) {
					dialogOpen.set(true);
				}
			} catch (caught) {
				if (currentRequest !== requestId) {
					return;
				}
				log.warn("failed to check for updates", caught);
				error.set(formatUpdateError(caught));
				status.set("error");
			} finally {
				if (currentRequest === requestId) {
					checking = false;
					pendingCheck = null;
				}
			}
		})();

		pendingCheck = runCheck;
		await runCheck;
	};

	const setReceiveNightly = async (enabled: boolean) => {
		if (disposed || !canChangeNightly() || receiveNightly() === enabled) {
			return;
		}
		savingNightly.set(true);
		try {
			await Storage.setItem(NIGHTLY_UPDATES_KEY, enabled ? "1" : "0");
			receiveNightly.set(enabled);
		} finally {
			savingNightly.set(false);
		}
		await checkForUpdates({ openDialog: false });
	};

	const previewUpdate = () => {
		if (!isDev || installing || savingNightly()) {
			return;
		}
		requestId += 1;
		checking = false;
		previewMode.set(true);
		availableChannel.set(receiveNightly() ? "nightly" : "stable");
		availableVersion.set(
			receiveNightly() ? "99.0.0-nightly.1" : "99.0.0-preview",
		);
		releaseNotes.set(null);
		updateUrl.set(null);
		canInstall.set(true);
		error.set(null);
		downloadedBytes.set(0);
		downloadTotalBytes.set(null);
		status.set("available");
		dialogOpen.set(true);
	};

	const restartToInstall = async () => {
		if (installing) {
			return;
		}
		installing = true;
		status.set("installing");
		error.set(null);
		try {
			await updater.installAndRestart();
		} catch (caught) {
			log.warn("failed to restart for update", caught);
			error.set(formatUpdateError(caught));
			status.set("error");
		} finally {
			installing = false;
		}
	};

	const installUpdate = async (installOptions?: { onQuit?: boolean }) => {
		if (savingNightly()) {
			return;
		}
		if (isDev && previewMode()) {
			error.set(t("about.updatePreviewOnly"));
			return;
		}
		if (status() === "ready_to_restart") {
			if (!installOptions?.onQuit) {
				await restartToInstall();
			}
			return;
		}
		if (status() === "error") {
			await checkForUpdates({ openDialog: true });
			return;
		}
		const version = availableVersion();
		if (!version || checking || installing) {
			return;
		}
		if (!canInstall()) {
			const url = releasePageUrl(version);
			try {
				await updater.openUrl(url);
			} catch (caught) {
				log.warn("failed to open release page", caught);
				error.set(formatUpdateError(caught));
				status.set("error");
			}
			return;
		}

		installing = true;
		status.set("downloading");
		error.set(null);
		downloadedBytes.set(0);
		downloadTotalBytes.set(null);

		try {
			await updater.downloadUpdate((event) => {
				downloadedBytes.set(event.received);
				downloadTotalBytes.set(event.total ?? null);
			});
			status.set("installing");
			if (installOptions?.onQuit) {
				await updater.installOnQuit();
				status.set("ready_to_restart");
				return;
			}
			await updater.installAndRestart();
		} catch (caught) {
			log.warn("failed to install update", caught);
			error.set(formatUpdateError(caught));
			status.set("error");
		} finally {
			installing = false;
		}
	};

	const dispose = () => {
		disposed = true;
		requestId += 1;
		checking = false;
		pendingCheck = null;
	};

	if (autoCheck) {
		void checkForUpdates({ openDialog: false });
	}

	return {
		status,
		previewMode,
		dialogOpen,
		currentVersion,
		availableVersion,
		availableChannel,
		releaseNotes,
		updateUrl,
		canInstall,
		error,
		downloadedBytes,
		downloadTotalBytes,
		downloadProgress,
		hasUpdate,
		isDev,
		fetchReleaseNotes,
		receiveNightly,
		canChangeNightly,
		setReceiveNightly,
		openUrl: updater.openUrl,
		setDialogOpen,
		checkForUpdates,
		installUpdate,
		restartToInstall,
		previewUpdate,
		dispose,
	};
}

export type AppUpdater = ReturnType<typeof createAppUpdater>;

export function createReleaseNotes(
	version: Accessor<string | null>,
	fallbackNotes: Accessor<string | null>,
	enabled: Accessor<boolean>,
	options: {
		fetchReleaseNotes?: ReleaseNotesFetcher;
		openUrl?: (url: string) => Promise<unknown>;
	} = {},
) {
	const fetchNotes = options.fetchReleaseNotes ?? fetchGitHubReleaseNotes;
	const openExternalUrl = options.openUrl ?? defaultOpenUrl;
	const result = signal<{
		version: string;
		notes: string | null;
		failed: boolean;
	} | null>(null);

	effect(() => {
		const isEnabled = enabled();
		const targetVersion = version();
		if (!isEnabled) {
			untracked(() =>
				result.update((current) => (current?.failed ? null : current)),
			);
			return;
		}
		if (!targetVersion) {
			return;
		}
		const existing = untracked(result);
		if (existing?.version === targetVersion) {
			return;
		}

		const tag = releaseTagForVersion(targetVersion);
		const controller = new AbortController();
		let active = true;
		const timeout = setTimeout(
			() => controller.abort(),
			RELEASE_NOTES_TIMEOUT_MS,
		);

		void fetchNotes(tag, controller.signal, targetVersion)
			.then((notes) => {
				if (active) {
					result.set({
						version: targetVersion,
						notes: notes?.trim() || null,
						failed: false,
					});
				}
			})
			.catch(() => {
				if (active) {
					result.set({
						version: targetVersion,
						notes: null,
						failed: true,
					});
				}
			})
			.finally(() => clearTimeout(timeout));

		return () => {
			active = false;
			clearTimeout(timeout);
			controller.abort();
		};
	});

	const currentResult = computed(() => {
		const targetVersion = version();
		const current = result();
		return targetVersion !== null && current?.version === targetVersion
			? current
			: null;
	});

	const notes = computed(() =>
		stripReleaseInstallNotes(currentResult()?.notes ?? fallbackNotes()),
	);

	const loading = computed(
		() => enabled() && version() !== null && currentResult() === null,
	);

	const failed = computed(() => currentResult()?.failed ?? false);

	const openRelease = () => {
		const url = releasePageUrl(version());
		void openExternalUrl(url).catch((caught: unknown) => {
			log.warn("failed to open GitHub Release", caught);
		});
	};

	return {
		notes,
		loading,
		failed,
		openRelease,
	};
}

let sharedUpdater: AppUpdater | null = null;

export function getAppUpdater(): AppUpdater {
	if (!sharedUpdater) {
		sharedUpdater = createAppUpdater({ autoCheck: false });
	}
	return sharedUpdater;
}

export function initAppUpdater(): AppUpdater {
	const updater = getAppUpdater();
	if (!updater.isDev && updater.status() === "idle") {
		void updater.checkForUpdates({ openDialog: false });
	}
	return updater;
}

export function disposeAppUpdater(): void {
	sharedUpdater?.dispose();
	sharedUpdater = null;
}
