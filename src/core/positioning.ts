import type { Display } from "nsh/desktop";
import type { Bounds, Point, Size } from "nsh/types";

export const CARET_VERTICAL_GAP = 4;
export const CURSOR_OFFSET = 8;
const MAX_CARET_HEIGHT = 200;

export interface ScreenRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export type DisplayLike = Pick<Display, "bounds" | "visibleBounds" | "primary">;

export interface PickerPositionInput {
	caret: ScreenRect | null;
	cursor: Point;
	windowSize: Size;
	displays: readonly DisplayLike[];
}

function clamp(value: number, min: number, max: number): number {
	if (max < min) {
		return min;
	}
	return Math.min(Math.max(value, min), max);
}

function pointInBounds(point: Point, bounds: Bounds): boolean {
	return (
		point.x >= bounds.origin.x &&
		point.x <= bounds.origin.x + bounds.size.width &&
		point.y >= bounds.origin.y &&
		point.y <= bounds.origin.y + bounds.size.height
	);
}

function distanceSquaredToBounds(point: Point, bounds: Bounds): number {
	const dx =
		point.x < bounds.origin.x
			? bounds.origin.x - point.x
			: point.x > bounds.origin.x + bounds.size.width
				? point.x - (bounds.origin.x + bounds.size.width)
				: 0;
	const dy =
		point.y < bounds.origin.y
			? bounds.origin.y - point.y
			: point.y > bounds.origin.y + bounds.size.height
				? point.y - (bounds.origin.y + bounds.size.height)
				: 0;
	return dx * dx + dy * dy;
}

export function isValidCaretRect(
	rect: ScreenRect | null | undefined,
	displays: readonly DisplayLike[],
): rect is ScreenRect {
	if (!rect) {
		return false;
	}
	if (
		!Number.isFinite(rect.x) ||
		!Number.isFinite(rect.y) ||
		!Number.isFinite(rect.width) ||
		!Number.isFinite(rect.height)
	) {
		return false;
	}
	if (
		rect.width < 0 ||
		rect.height <= 0 ||
		rect.height >= MAX_CARET_HEIGHT
	) {
		return false;
	}
	if (displays.length > 0) {
		const insideAny = displays.some(
			(d) =>
				rect.x >= d.bounds.origin.x &&
				rect.x <= d.bounds.origin.x + d.bounds.size.width &&
				rect.y >= d.bounds.origin.y &&
				rect.y < d.bounds.origin.y + d.bounds.size.height,
		);
		if (!insideAny) {
			return false;
		}
	}
	return true;
}

export function findDisplayForPoint(
	point: Point,
	displays: readonly DisplayLike[],
): DisplayLike | null {
	if (displays.length === 0) {
		return null;
	}
	const containing = displays.find((d) => pointInBounds(point, d.bounds));
	if (containing) {
		return containing;
	}
	let nearest = displays[0];
	let bestDist = distanceSquaredToBounds(point, nearest.bounds);
	for (let i = 1; i < displays.length; i++) {
		const dist = distanceSquaredToBounds(point, displays[i].bounds);
		if (dist < bestDist) {
			bestDist = dist;
			nearest = displays[i];
		}
	}
	return nearest;
}

/**
 * Computes the picker window's top-left origin in NSH screen coordinates:
 * - Prefers valid text caret: below caret by 4 pt, left-aligned; flips above caret
 *   when overflowing bottom, flips left when overflowing right, then clamps to visibleBounds.
 * - Falls back to mouse cursor: right and below cursor by 8 pt; flips left/above when
 *   overflowing visibleBounds, then clamps.
 */
export function computePickerPosition(input: PickerPositionInput): Point {
	const { caret, cursor, windowSize, displays } = input;
	const validCaret = isValidCaretRect(caret, displays) ? caret : null;
	const anchor: Point = validCaret
		? { x: validCaret.x, y: validCaret.y + validCaret.height / 2 }
		: cursor;
	const display = findDisplayForPoint(anchor, displays);

	if (!display) {
		if (validCaret) {
			return {
				x: Math.round(validCaret.x),
				y: Math.round(validCaret.y + validCaret.height + CARET_VERTICAL_GAP),
			};
		}
		return {
			x: Math.round(cursor.x + CURSOR_OFFSET),
			y: Math.round(cursor.y + CURSOR_OFFSET),
		};
	}

	const { origin, size } = display.visibleBounds;
	const minX = origin.x;
	const maxX = origin.x + size.width - windowSize.width;
	const minY = origin.y;
	const maxY = origin.y + size.height - windowSize.height;

	let x: number;
	let y: number;

	if (validCaret) {
		x = validCaret.x;
		if (x + windowSize.width > origin.x + size.width) {
			x = validCaret.x + validCaret.width - windowSize.width;
		}
		y = validCaret.y + validCaret.height + CARET_VERTICAL_GAP;
		if (y + windowSize.height > origin.y + size.height) {
			y = validCaret.y - CARET_VERTICAL_GAP - windowSize.height;
		}
	} else {
		x = cursor.x + CURSOR_OFFSET;
		if (x + windowSize.width > origin.x + size.width) {
			x = cursor.x - CURSOR_OFFSET - windowSize.width;
		}
		y = cursor.y + CURSOR_OFFSET;
		if (y + windowSize.height > origin.y + size.height) {
			y = cursor.y - CURSOR_OFFSET - windowSize.height;
		}
	}

	return {
		x: Math.round(clamp(x, minX, maxX)),
		y: Math.round(clamp(y, minY, maxY)),
	};
}

/**
 * Computes picker origin anchored to a tray icon click rectangle.
 */
export function computePickerPositionFromTray(
	trayBounds: Bounds,
	windowSize: Size,
	displays: readonly DisplayLike[],
): Point {
	const anchor: Point = {
		x: trayBounds.origin.x + trayBounds.size.width / 2,
		y: trayBounds.origin.y + trayBounds.size.height / 2,
	};
	const display = findDisplayForPoint(anchor, displays);
	if (!display) {
		return {
			x: Math.round(trayBounds.origin.x),
			y: Math.round(trayBounds.origin.y + trayBounds.size.height + 4),
		};
	}

	const { origin, size } = display.visibleBounds;
	const minX = origin.x;
	const maxX = origin.x + size.width - windowSize.width;
	const minY = origin.y;
	const maxY = origin.y + size.height - windowSize.height;

	const belowY = trayBounds.origin.y + trayBounds.size.height + 4;
	const y =
		belowY + windowSize.height <= origin.y + size.height
			? belowY
			: trayBounds.origin.y - 4 - windowSize.height;
	const x = trayBounds.origin.x + trayBounds.size.width / 2 - windowSize.width / 2;

	return {
		x: Math.round(clamp(x, minX, maxX)),
		y: Math.round(clamp(y, minY, maxY)),
	};
}
