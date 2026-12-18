import process from "process";

// Packaged desktop builds write console.* to NSH's rolling log file
// (logs/app.log, rotated at 5 MB, three old files kept); dev builds print to
// the `nsh run` terminal only. Never log clip contents.

export interface Logger {
	debug(message: string, ...data: unknown[]): void;
	info(message: string, ...data: unknown[]): void;
	warn(message: string, ...data: unknown[]): void;
	error(message: string, ...data: unknown[]): void;
}

export function createLogger(scope: string): Logger {
	const prefix = `[${scope}]`;
	return {
		debug: (message, ...data) => console.debug(prefix, message, ...data),
		info: (message, ...data) => console.info(prefix, message, ...data),
		warn: (message, ...data) => console.warn(prefix, message, ...data),
		error: (message, ...data) => console.error(prefix, message, ...data),
	};
}

export function logFilePath(): string | null {
	return process.logFile ?? null;
}

export function logDirectoryOf(file: string | null): string | null {
	if (!file) {
		return null;
	}
	const index = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
	return index > 0 ? file.slice(0, index) : null;
}
