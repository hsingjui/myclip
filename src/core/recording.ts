import { signal } from "nsh";
import { Capture } from "myclip-core";
import { createLogger } from "./logger";
import { setStorePaused } from "./store";

const log = createLogger("capture");
const paused = signal(false);

export function recordingPaused(): boolean {
	return paused();
}

export function startRecording(): void {
	try {
		Capture.start();
	} catch (error) {
		log.warn("failed to start clipboard capture", error);
	}
}

export function toggleRecordingPaused(): void {
	const next = !paused();
	try {
		setStorePaused(next);
		paused.set(next);
	} catch (error) {
		log.warn("failed to change clipboard recording state", error);
	}
}
