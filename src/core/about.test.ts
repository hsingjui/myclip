import { exists } from "fs/promises";
import process from "process";
import { expect, test } from "nsh/test";
import nshConfig from "../../nsh.json";
import {
	formatArchLabel,
	formatOsLabel,
	formatPlatformSummary,
	formatShortVersion,
	formatVersionDetail,
	getAboutProjectLinks,
	openDataDirectory,
} from "./about";

test("formatShortVersion and formatVersionDetail format release and dev versions", () => {
	expect(formatShortVersion({ version: "1.2.3" })).toBe("v1.2.3");
	expect(
		formatVersionDetail({ version: "1.2.3", build: 12, development: false }),
	).toBe("1.2.3 (Build 12)");
	expect(
		formatVersionDetail({ version: "1.2.3", build: 12, development: true }),
	).toBe("1.2.3 (Build 12) · Dev");
});

test("formatOsLabel and formatArchLabel normalize platform names", () => {
	expect(formatOsLabel("macos", "15.3")).toBe("macOS 15.3");
	expect(formatOsLabel("windows", "10.0")).toBe("Windows 10.0");
	expect(formatOsLabel("linux", "0.0")).toBe("Linux");

	expect(formatArchLabel("macos", "aarch64")).toBe("Apple Silicon");
	expect(formatArchLabel("macos", "x86_64")).toBe("Intel");
	expect(formatArchLabel("windows", "x64")).toBe("x64");
	expect(formatArchLabel("windows", "arm64")).toBe("ARM64");
});

test("formatPlatformSummary combines OS and architecture", () => {
	expect(
		formatPlatformSummary({
			os: "macos",
			osVersion: "15.2",
			arch: "aarch64",
		}),
	).toBe("macOS 15.2 · Apple Silicon");
	expect(
		formatPlatformSummary({
			os: "windows",
			osVersion: "",
			arch: "",
		}),
	).toBe("Windows");
});

test("project links expose valid HTTPS URLs", () => {
	for (const item of getAboutProjectLinks()) {
		expect(item.id.length).toBeGreaterThan(0);
		expect(item.label.length).toBeGreaterThan(0);
		expect(item.url.startsWith("https://")).toBe(true);
	}
});

test("manifest grants filesystem read access for opening the data directory", async () => {
	expect(nshConfig.capabilities.fs.read).toContain("${dataDir}");
	expect(nshConfig.capabilities.fs.read).toContain("/");
	if (process.dataDir) {
		expect(typeof (await exists(process.dataDir))).toBe("boolean");
	}
	expect(await openDataDirectory(null)).toBe(false);
});
