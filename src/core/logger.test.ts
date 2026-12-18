import { expect, test } from "nsh/test";
import { logDirectoryOf } from "./logger";

test("logDirectoryOf returns the folder of the log file", () => {
	expect(
		logDirectoryOf("C:\\Users\\demo\\AppData\\Roaming\\myclip\\logs\\app.log"),
	).toBe("C:\\Users\\demo\\AppData\\Roaming\\myclip\\logs");
	expect(
		logDirectoryOf(
			"/Users/demo/Library/Application Support/myclip/logs/app.log",
		),
	).toBe("/Users/demo/Library/Application Support/myclip/logs");
	expect(logDirectoryOf(null)).toBe(null);
	expect(logDirectoryOf("app.log")).toBe(null);
});
