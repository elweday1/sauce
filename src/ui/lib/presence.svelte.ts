/**
 * Unified `Presence` state machine with analytical spring physics.
 *
 * Replaces ad-hoc `isOpen` + `isClosing` booleans, manual hide `setTimeout`s,
 * and `reveal-child` / CSS split-brain. Reversing mid-flight always preserves
 * live `value` and `velocity`.
 */

export type PresencePhase = 'hidden' | 'entering' | 'open' | 'exiting';

export interface PresenceSpringConfig {
	/** Natural response duration in seconds (matches compositor analytical spring). */
	readonly response?: number;
	/** Damping ratio (`1.0` = critically damped, `<1` = slight bounce). */
	readonly damping?: number;
	/** Settle threshold for both position and velocity. */
	readonly epsilon?: number;
}

export interface PresenceSnapshot {
	readonly phase: PresencePhase;
	readonly target: 0 | 1;
	readonly value: number;
	readonly velocity: number;
	readonly mounted: boolean;
	readonly settled: boolean;
}

export interface PresenceController {
	readonly phase: PresencePhase;
	readonly target: 0 | 1;
	readonly value: number;
	readonly velocity: number;
	readonly mounted: boolean;
	readonly settled: boolean;
	open(opts?: { instant?: boolean }): void;
	close(opts?: { instant?: boolean }): void;
	toggle(opts?: { instant?: boolean }): void;
	/** Advances the spring by `dtSeconds` (clamped for stability) and returns updated snapshot. */
	step(dtSeconds: number): PresenceSnapshot;
	snapshot(): PresenceSnapshot;
}

export interface PresenceOptions extends PresenceSpringConfig {
	readonly initialOpen?: boolean;
	readonly reducedMotion?: () => boolean;
	readonly onPhaseChange?: (phase: PresencePhase, snap: PresenceSnapshot) => void;
}

export function createPresence(opts: PresenceOptions = {}): PresenceController {
	const response = Math.max(0.05, opts.response ?? 0.28);
	const damping = Math.max(0.2, Math.min(2.0, opts.damping ?? 0.92));
	const epsilon = Math.max(1e-5, opts.epsilon ?? 0.002);
	const reducedMotion = opts.reducedMotion ?? (() => false);

	let target: 0 | 1 = opts.initialOpen ? 1 : 0;
	let value = target;
	let velocity = 0;
	let phase: PresencePhase = target === 1 ? 'open' : 'hidden';

	const omega = (2 * Math.PI) / response;
	const stiffness = omega * omega;
	const dampingCoeff = 2 * damping * omega;

	const snapshot = (): PresenceSnapshot => ({
		phase,
		target,
		value,
		velocity,
		mounted: phase !== 'hidden',
		settled: phase === 'hidden' || phase === 'open'
	});

	const setPhase = (next: PresencePhase): void => {
		if (next === phase) return;
		phase = next;
		opts.onPhaseChange?.(phase, snapshot());
	};

	const setTarget = (nextTarget: 0 | 1, instant = false): void => {
		target = nextTarget;
		if (instant || reducedMotion()) {
			value = nextTarget;
			velocity = 0;
			setPhase(nextTarget === 1 ? 'open' : 'hidden');
			return;
		}
		if (nextTarget === 1) {
			if (value === 1 && Math.abs(velocity) < epsilon) {
				setPhase('open');
			} else {
				setPhase('entering');
			}
		} else {
			if (value === 0 && Math.abs(velocity) < epsilon) {
				setPhase('hidden');
			} else {
				setPhase('exiting');
			}
		}
	};

	const step = (rawDt: number): PresenceSnapshot => {
		if (phase === 'hidden' || phase === 'open') return snapshot();
		const dt = Math.max(0, Math.min(0.05, rawDt));
		if (dt === 0) return snapshot();

		// Semi-implicit Euler in sub-steps keeps analytical stiffness rock-solid at any refresh rate.
		const subSteps = dt > 0.012 ? 4 : 2;
		const h = dt / subSteps;
		for (let i = 0; i < subSteps; i++) {
			const accel = stiffness * (target - value) - dampingCoeff * velocity;
			velocity += accel * h;
			value += velocity * h;
		}

		const posErr = Math.abs(target - value);
		if (posErr <= epsilon && Math.abs(velocity) <= epsilon * 2) {
			value = target;
			velocity = 0;
			setPhase(target === 1 ? 'open' : 'hidden');
		}
		return snapshot();
	};

	return {
		get phase(): PresencePhase {
			return phase;
		},
		get target(): 0 | 1 {
			return target;
		},
		get value(): number {
			return value;
		},
		get velocity(): number {
			return velocity;
		},
		get mounted(): boolean {
			return phase !== 'hidden';
		},
		get settled(): boolean {
			return phase === 'hidden' || phase === 'open';
		},
		open(o) {
			setTarget(1, o?.instant);
		},
		close(o) {
			setTarget(0, o?.instant);
		},
		toggle(o) {
			setTarget(target === 1 ? 0 : 1, o?.instant);
		},
		step,
		snapshot
	};
}
