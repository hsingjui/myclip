import { platform } from "nsh";
import type { Display } from "nsh/desktop";
import type { Bounds, Point, Size } from "nsh/types";

export const CARET_VERTICAL_GAP = 4;
export const CURSOR_OFFSET = 8;
const MAX_CARET_HEIGHT = 200;

export interface ShadowPad {
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
	readonly left: number;
}

/** Transparent outer inset around macOS popup cards reserved for custom drop shadows. */
const MACOS_POPUP_SHADOW_PAD: ShadowPad = {
	top: 14,
	right: 18,
	bottom: 24,
	left: 18,
};

const ZERO_SHADOW_PAD: ShadowPad = {
	top: 0,
	right: 0,
	bottom: 0,
	left: 0,
};

export function usesCustomPopupShadow(): boolean {
	return platform.os === "macos";
}

export function popupShadowPad(): ShadowPad {
	return usesCustomPopupShadow() ? MACOS_POPUP_SHADOW_PAD : ZERO_SHADOW_PAD;
}

export function expandSizeForShadow(size: Size): Size {
	const pad = popupShadowPad();
	return {
		width: size.width + pad.left + pad.right,
		height: size.height + pad.top + pad.bottom,
	};
}

export function expandBoundsForShadow(bounds: Bounds): Bounds {
	const pad = popupShadowPad();
	return {
		origin: {
			x: bounds.origin.x - pad.left,
			y: bounds.origin.y - pad.top,
		},
		size: {
			width: bounds.size.width + pad.left + pad.right,
			height: bounds.size.height + pad.top + pad.bottom,
		},
	};
}

export function insetBoundsFromShadow(bounds: Bounds): Bounds {
	const pad = popupShadowPad();
	return {
		origin: {
			x: bounds.origin.x + pad.left,
			y: bounds.origin.y + pad.top,
		},
		size: {
			width: Math.max(0, bounds.size.width - pad.left - pad.right),
			height: Math.max(0, bounds.size.height - pad.top - pad.bottom),
		},
	};
}

export interface ScreenRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export type DisplayLike = Pick<Display, "bounds" | "visibleBounds" | "primary">;

export type PickerPopupPosition = "caret" | "mouse" | "center";
export type PickerFallbackPosition = "mouse" | "center";

export interface PickerPlacement {
	origin: Point;
	anchor: "top" | "center" | "bottom";
}

export interface PickerPositionInput {
	caret: ScreenRect | null;
	focusedInput?: ScreenRect | null;
	cursor: Point;
	windowSize: Size;
	displays: readonly DisplayLike[];
	position?: PickerPopupPosition;
	fallbackPosition?: PickerFallbackPosition;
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
	return isValidAnchorRect(rect, displays) && rect.height < MAX_CARET_HEIGHT;
}

function isValidAnchorRect(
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
	if (rect.width < 0 || rect.height <= 0) {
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

function computeCenteredOrigin(
	cursor: Point,
	windowSize: Size,
	displays: readonly DisplayLike[],
): Point {
	const display =
		findDisplayForPoint(cursor, displays) ??
		displays.find((d) => d.primary) ??
		displays[0] ??
		null;
	if (!display) {
		return { x: 0, y: 0 };
	}
	const { origin, size } = display.visibleBounds;
	const minX = origin.x;
	const maxX = origin.x + size.width - windowSize.width;
	const minY = origin.y;
	const maxY = origin.y + size.height - windowSize.height;
	return {
		x: Math.round(
			clamp(origin.x + (size.width - windowSize.width) / 2, minX, maxX),
		),
		y: Math.round(
			clamp(origin.y + (size.height - windowSize.height) / 2, minY, maxY),
		),
	};
}

export function computePickerPosition(input: PickerPositionInput): Point {
	return computePickerPlacement(input).origin;
}

/** Positions the picker and records the edge that stays fixed as it resizes. */
export function computePickerPlacement(
	input: PickerPositionInput,
): PickerPlacement {
	const {
		caret,
		focusedInput,
		cursor,
		windowSize,
		displays,
		position = "caret",
		fallbackPosition = "mouse",
	} = input;

	const textAnchor =
		position === "caret"
			? isValidCaretRect(caret, displays)
				? caret
				: isValidAnchorRect(focusedInput, displays) && focusedInput.width > 0
					? focusedInput
					: null
			: null;

	if (
		position === "center" ||
		(position === "caret" && !textAnchor && fallbackPosition === "center")
	) {
		return {
			origin: computeCenteredOrigin(cursor, windowSize, displays),
			anchor: "center",
		};
	}

	const { x, y, width, height } = textAnchor ?? {
		...cursor,
		width: 0,
		height: 0,
	};
	const gap = textAnchor ? CARET_VERTICAL_GAP : CURSOR_OFFSET;
	const below = y + height + gap;
	const right = x + width + gap;
	const display = findDisplayForPoint({ x, y: y + height / 2 }, displays);

	if (!display) {
		return {
			origin: { x: Math.round(textAnchor ? x : right), y: Math.round(below) },
			anchor: "top",
		};
	}

	const { origin, size } = display.visibleBounds;
	const minX = origin.x;
	const maxX = origin.x + size.width - windowSize.width;
	const minY = origin.y;
	const maxY = origin.y + size.height - windowSize.height;

	const above = y - gap - windowSize.height;
	const left = x - gap - windowSize.width;
	const side = right <= maxX || right - maxX <= minX - left ? right : left;
	let pickerX = textAnchor ? x : side;
	let opensBelow = below <= maxY || below - maxY <= minY - above;
	let pickerY = opensBelow ? below : above;

	// Use a side before clamping a vertically overflowing panel over the text.
	if (
		textAnchor &&
		below > maxY &&
		above < minY &&
		(right <= maxX || left >= minX)
	) {
		pickerX = side;
		pickerY = y;
		opensBelow = true;
	}

	return {
		origin: {
			x: Math.round(clamp(pickerX, minX, maxX)),
			y: Math.round(clamp(pickerY, minY, maxY)),
		},
		anchor: opensBelow ? "top" : "bottom",
	};
}

export function computePickerPositionFromTray(
	trayBounds: Bounds,
	windowSize: Size,
	displays: readonly DisplayLike[],
): Point {
	return computePickerPlacementFromTray(trayBounds, windowSize, displays)
		.origin;
}

export function computePickerPlacementFromTray(
	trayBounds: Bounds,
	windowSize: Size,
	displays: readonly DisplayLike[],
): PickerPlacement {
	const anchor: Point = {
		x: trayBounds.origin.x + trayBounds.size.width / 2,
		y: trayBounds.origin.y + trayBounds.size.height / 2,
	};
	const display = findDisplayForPoint(anchor, displays);
	if (!display) {
		return {
			origin: {
				x: Math.round(trayBounds.origin.x),
				y: Math.round(trayBounds.origin.y + trayBounds.size.height + 4),
			},
			anchor: "top",
		};
	}

	const { origin, size } = display.visibleBounds;
	const minX = origin.x;
	const maxX = origin.x + size.width - windowSize.width;
	const minY = origin.y;
	const maxY = origin.y + size.height - windowSize.height;

	const belowY = trayBounds.origin.y + trayBounds.size.height + 4;
	const opensBelow = belowY <= maxY;
	const y = opensBelow ? belowY : trayBounds.origin.y - 4 - windowSize.height;
	const x =
		trayBounds.origin.x + trayBounds.size.width / 2 - windowSize.width / 2;

	return {
		origin: {
			x: Math.round(clamp(x, minX, maxX)),
			y: Math.round(clamp(y, minY, maxY)),
		},
		anchor: opensBelow ? "top" : "bottom",
	};
}

export const PREVIEW_GAP = 8;

export type PreviewSide = "left" | "right";

export interface PreviewLayoutInput {
	pickerBounds: Bounds;
	rowCenterY: number;
	cardSize: Size;
	displays: readonly DisplayLike[];
}

export interface PreviewLayout {
	side: PreviewSide;
	windowBounds: Bounds;
	cardSize: Size;
}

/**
 * Places the floating preview popover beside the picker window (preferring right,
 * flipping left when near the right display edge) and centers it vertically on
 * `rowCenterY`, clamped within the display's visible bounds.
 */
export function computePreviewLayout(input: PreviewLayoutInput): PreviewLayout {
	const { pickerBounds, rowCenterY, cardSize, displays } = input;
	const pickerCenter: Point = {
		x: pickerBounds.origin.x + pickerBounds.size.width / 2,
		y: pickerBounds.origin.y + pickerBounds.size.height / 2,
	};
	const display = findDisplayForPoint(pickerCenter, displays);
	const anchorY = pickerBounds.origin.y + rowCenterY;
	const windowSize: Size = {
		width: Math.round(cardSize.width),
		height: Math.round(cardSize.height),
	};

	const rightCardX =
		pickerBounds.origin.x + pickerBounds.size.width + PREVIEW_GAP;
	const leftCardX = pickerBounds.origin.x - PREVIEW_GAP - cardSize.width;

	if (!display) {
		const cardY = Math.round(anchorY - cardSize.height / 2);
		return {
			side: "right",
			cardSize,
			windowBounds: {
				origin: {
					x: Math.round(rightCardX),
					y: cardY,
				},
				size: windowSize,
			},
		};
	}

	const { origin: visOrigin, size: visSize } = display.visibleBounds;
	const margin = 8;
	const rightSpace = visOrigin.x + visSize.width - margin - rightCardX;
	const leftSpace =
		pickerBounds.origin.x - PREVIEW_GAP - (visOrigin.x + margin);

	const side: PreviewSide =
		rightSpace >= cardSize.width
			? "right"
			: leftSpace >= cardSize.width
				? "left"
				: leftSpace > rightSpace
					? "left"
					: "right";

	const rawCardX = side === "right" ? rightCardX : leftCardX;
	const minCardX = visOrigin.x + margin;
	const maxCardX = visOrigin.x + visSize.width - margin - cardSize.width;
	const cardX = Math.round(clamp(rawCardX, minCardX, maxCardX));

	const minCardY = visOrigin.y + margin;
	const maxCardY = visOrigin.y + visSize.height - margin - cardSize.height;
	const cardY = Math.round(
		clamp(anchorY - cardSize.height / 2, minCardY, maxCardY),
	);

	return {
		side,
		cardSize,
		windowBounds: {
			origin: {
				x: cardX,
				y: cardY,
			},
			size: windowSize,
		},
	};
}
