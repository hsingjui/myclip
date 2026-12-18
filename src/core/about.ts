import process from "process";
import { appInfo, openUrl, platform } from "nsh";
import { isAvailable, openPath } from "nsh/desktop";
import { t } from "nsh/i18n";
import nshConfig from "../../nsh.json";
import { createLogger, logDirectoryOf, logFilePath } from "./logger";

const log = createLogger("about");

export interface AboutMetadata {
	name: string;
	version: string;
	build: number;
	development: boolean;
	os: string;
	osVersion: string;
	arch: string;
	dataDir: string | null;
	logDir: string | null;
}

export interface AboutLinkItem {
	id: string;
	label: string;
	displayUrl: string;
	url: string;
}

export function getAboutProjectLinks(): readonly AboutLinkItem[] {
	return [
		{
			id: "github",
			label: t("about.links.github"),
			displayUrl: "hsingjui/myclip",
			url: "https://github.com/hsingjui/myclip",
		},
		{
			id: "releases",
			label: t("about.links.releases"),
			displayUrl: "Releases",
			url: "https://github.com/hsingjui/myclip/releases",
		},
		{
			id: "issues",
			label: t("about.links.issues"),
			displayUrl: "Issues",
			url: "https://github.com/hsingjui/myclip/issues",
		},
	];
}

export function getAboutMetadata(): AboutMetadata {
	const info = appInfo();
	return {
		name: info.name ?? nshConfig.name,
		version: info.version ?? nshConfig.version,
		build: info.build ?? nshConfig.build,
		development: info.development,
		os: platform.os,
		osVersion: platform.version,
		arch: process.arch ?? "",
		dataDir: process.dataDir ?? null,
		logDir: logDirectoryOf(logFilePath()),
	};
}

export function formatShortVersion(
	meta: Pick<AboutMetadata, "version">,
): string {
	return `v${meta.version}`;
}

export function formatVersionDetail(
	meta: Pick<AboutMetadata, "version" | "build" | "development">,
): string {
	const base = `${meta.version} (Build ${meta.build})`;
	return meta.development ? `${base} · Dev` : base;
}

export function formatOsLabel(os: string, osVersion: string): string {
	const osName =
		os === "macos"
			? "macOS"
			: os === "windows"
				? "Windows"
				: os === "linux"
					? "Linux"
					: os;
	const trimmedVersion = osVersion.trim();
	return trimmedVersion.length > 0 && trimmedVersion !== "0.0"
		? `${osName} ${trimmedVersion}`
		: osName;
}

export function formatArchLabel(os: string, arch: string): string {
	if (arch === "aarch64" || arch === "arm64") {
		return os === "macos" ? "Apple Silicon" : "ARM64";
	}
	if (arch === "x86_64" || arch === "x64") {
		return os === "macos" ? "Intel" : "x64";
	}
	return arch;
}

export function formatPlatformSummary(
	meta: Pick<AboutMetadata, "os" | "osVersion" | "arch">,
): string {
	const osLabel = formatOsLabel(meta.os, meta.osVersion);
	const archLabel = formatArchLabel(meta.os, meta.arch);
	return archLabel.length > 0 ? `${osLabel} · ${archLabel}` : osLabel;
}

export async function openAboutUrl(url: string): Promise<boolean> {
	try {
		const result = await openUrl(url);
		return result.opened;
	} catch (error) {
		log.warn(`failed to open ${url}`, error);
		return false;
	}
}

async function openDirectory(dir: string | null): Promise<boolean> {
	if (!isAvailable || !dir) {
		return false;
	}
	try {
		await openPath(dir);
		return true;
	} catch (error) {
		log.warn(`failed to open ${dir}`, error);
		return false;
	}
}

export function openDataDirectory(
	dataDir: string | null = getAboutMetadata().dataDir,
): Promise<boolean> {
	return openDirectory(dataDir);
}

export function openLogDirectory(
	logDir: string | null = getAboutMetadata().logDir,
): Promise<boolean> {
	return openDirectory(logDir);
}
