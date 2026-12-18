import { Animated, reduceMotion, untracked } from "nsh";
import type {
	AnimatedValue,
	CompositeAnimation,
	Motion,
	MotionSpring,
} from "nsh";
import type { ViewRef, ViewStyle } from "nsh/types";

/**
 * Unified Apple-grade motion language for MyClip.
 *
 * One primary deceleration curve (exponential ease-out: crisp frame-1 response,
 * soft tail settle), one accelerated exit curve (35% shorter), and two
 * interruptible physical springs reserved for tactile micro-widgets & sliding
 * indicators. Every helper honors system `reduceMotion()`.
 */
export const EASE_OUT: [number, number, number, number] = [0.22, 1, 0.36, 1];
export const EASE_OUT_CSS = "cubic-bezier(0.22, 1, 0.36, 1)" as const;

export const EASE_IN: [number, number, number, number] = [0.55, 0, 1, 0.45];
export const EASE_IN_CSS = "cubic-bezier(0.55, 0, 1, 0.45)" as const;

/** Critically damped (~0.92), zero-wobble interruptible spring for sliding pills. */
export const SPRING_CRISP: MotionSpring = {
	stiffness: 520,
	damping: 42,
	mass: 1,
};

/** Snappy micro-settle (~1.7% overshoot) for tactile switches & check badges. */
export const SPRING_POP: MotionSpring = {
	stiffness: 520,
	damping: 34,
	mass: 1,
};

export const SPRING_SWITCH_CSS = "spring(540, 36)" as const;

export const DURATION_PRESS = 90;
export const DURATION_MICRO = 135;
export const DURATION_PANEL = 180;
export const DURATION_EXIT = 115;
export const DURATION_SIDEBAR = 210;
export const DURATION_REDUCED = 115;

export function easeStyle(extra?: ViewStyle): ViewStyle {
	return {
		transitionTimingFunction: EASE_OUT_CSS,
		...extra,
	};
}

export function switchThumbTiming(): ViewStyle["transitionTimingFunction"] {
	return reduceMotion() ? EASE_OUT_CSS : SPRING_SWITCH_CSS;
}

/**
 * Jumps an animated value at once, untracked: a step an effect takes on
 * purpose, not a value derived from what it read.
 */
export function jump(value: AnimatedValue, to: number): void {
	untracked(() => value.set(to));
}

export interface EnterMotionOptions {
	fromX?: number;
	fromY?: number;
	fromScale?: number;
	fromOpacity?: number;
	duration?: number;
}

/**
 * Interruptible entrance animation. Under `reduceMotion()`, strips all spatial
 * movement and scale, keeping only a soft in-place opacity fade.
 */
export function playEnter(
	motion: Motion,
	options: EnterMotionOptions = {},
): void {
	const {
		fromX = 0,
		fromY = 0,
		fromScale = 1,
		fromOpacity = 0,
		duration = DURATION_PANEL,
	} = options;

	motion.stop();
	if (reduceMotion()) {
		jump(motion.translateX, 0);
		jump(motion.translateY, 0);
		jump(motion.scale, 1);
		jump(motion.opacity, Math.min(1, Math.max(0, fromOpacity)));
		void motion.play({
			keyframes: { opacity: [Math.min(1, Math.max(0, fromOpacity)), 1] },
			duration: DURATION_REDUCED,
			easing: EASE_OUT,
			ignoreReduceMotion: true,
		});
		return;
	}

	jump(motion.translateX, fromX);
	jump(motion.translateY, fromY);
	jump(motion.scale, fromScale);
	jump(motion.opacity, fromOpacity);
	void motion.play({
		keyframes: {
			opacity: [fromOpacity, 1],
			translateX: [fromX, 0],
			translateY: [fromY, 0],
			scale: [fromScale, 1],
		},
		duration,
		easing: EASE_OUT,
	});
}

/**
 * Subtle confirmation micro-pop for checkmarks, pin dots, and completion badges.
 */
export function playPop(motion: Motion, fromScale = 0.84): void {
	motion.stop();
	jump(motion.translateX, 0);
	jump(motion.translateY, 0);
	if (reduceMotion()) {
		jump(motion.scale, 1);
		jump(motion.opacity, 0);
		void motion.opacity.timing(1, {
			duration: DURATION_REDUCED,
			easing: EASE_OUT,
		});
		return;
	}
	jump(motion.scale, fromScale);
	jump(motion.opacity, 0);
	void motion.opacity.timing(1, {
		duration: DURATION_MICRO,
		easing: EASE_OUT,
	});
	void motion.scale.spring(1, SPRING_POP);
}

/**
 * Restrained Apple-style horizontal head-shake for rejected/conflicting input.
 * Skipped under `reduceMotion()`.
 */
export function playShake(motion: Motion): void {
	if (reduceMotion()) {
		return;
	}
	motion.stop();
	jump(motion.translateY, 0);
	jump(motion.scale, 1);
	jump(motion.opacity, 1);
	void motion.play({
		keyframes: {
			translateX: [0, -5, 5, -3.5, 2, 0],
		},
		duration: 280,
		easing: EASE_OUT,
	});
}

/**
 * Velocity-preserving interruptible spring for sliding selection highlights and
 * tab indicators. Snaps immediately when `immediate` or `reduceMotion()`.
 */
export function springTo(
	value: AnimatedValue,
	to: number,
	immediate = false,
): void {
	if (!Number.isFinite(to)) {
		return;
	}
	if (immediate || reduceMotion()) {
		jump(value, to);
		return;
	}
	void value.spring(to, SPRING_CRISP);
}

/**
 * Animates a view's next layout commit with the shared ease-out curve.
 * No-op under `reduceMotion()`.
 */
export function animateLayoutEase(
	ref: ViewRef | undefined,
	duration = DURATION_MICRO,
): void {
	if (!ref || reduceMotion()) {
		return;
	}
	ref.animateLayout({
		type: "bezier",
		duration,
		bezier: EASE_OUT,
	});
}

/**
 * Calm ambient opacity pulse for live waiting/recording indicators.
 * Automatically returns a stop handle and rests cleanly at `1` under `reduceMotion()`.
 */
export function startPulse(
	value: AnimatedValue,
	minOpacity = 0.35,
	halfDuration = 900,
): () => void {
	if (reduceMotion()) {
		jump(value, 1);
		return () => {};
	}
	jump(value, 1);
	const loop: CompositeAnimation = Animated.loop(
		Animated.sequence([
			Animated.timing(value, {
				toValue: minOpacity,
				duration: halfDuration,
				easing: EASE_OUT,
			}),
			Animated.timing(value, {
				toValue: 1,
				duration: halfDuration,
				easing: EASE_OUT,
			}),
		]),
	);
	void loop.start();
	return () => {
		loop.stop();
		jump(value, 1);
	};
}

/**
 * Subtle directional nudge for the compact drag-into-Accessibility guide arrow.
 * Rests cleanly at `0` under `reduceMotion()`.
 */
export function startNudge(
	value: AnimatedValue,
	offset = -4,
	duration = 1600,
): () => void {
	if (reduceMotion()) {
		jump(value, 0);
		return () => {};
	}
	jump(value, 0);
	const loop: CompositeAnimation = Animated.loop(
		Animated.sequence([
			Animated.timing(value, {
				toValue: offset,
				duration: Math.round(duration * 0.42),
				easing: EASE_OUT,
			}),
			Animated.timing(value, {
				toValue: 0,
				duration: Math.round(duration * 0.38),
				easing: EASE_OUT,
			}),
			Animated.delay(Math.round(duration * 0.2)),
		]),
	);
	void loop.start();
	return () => {
		loop.stop();
		jump(value, 0);
	};
}
