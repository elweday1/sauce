/**
 * Generic, Material-Agnostic Shape / Field / Driver Runtime (`src/host/shape-field.ts`).
 *
 * Pure TypeScript (zero GTK / Node static imports, zero theme names).
 * Unifies geometry, composition, and frame-locked animation drivers into a single
 * `FrameState` snapshot that feeds BOTH layout/hit-testing AND GPU shaders identically.
 */

export type ShapeRole = 'surface' | 'control' | 'accent' | 'badge';
export type FieldComposeMode = 'separate' | 'union' | 'smooth-union' | 'subtract';
export type DriverKind = 'spring' | 'linear' | 'instant';
export type MergeMode = 'none' | 'travel-bell';
export type EmergeOrigin = 'source-center' | 'edge' | 'center' | 'stack';

export interface DriverSpec {
	readonly kind: DriverKind;
	readonly stiffness?: number;
	readonly dampingRatio?: number;
	readonly durationMs?: number;
	readonly releaseThreshold?: number;
}

export interface DriverState {
	value: number;
	velocity: number;
	readonly spec: DriverSpec;
}

export interface FieldConfig {
	readonly compose: FieldComposeMode;
	readonly maxNodes: number;
	readonly merge: {
		readonly mode: MergeMode;
		readonly radius: number;
	};
}

export interface ShapeNode {
	readonly id: string;
	readonly cx: number;
	readonly cy: number;
	readonly hw: number;
	readonly hh: number;
	/** `[topLeft, topRight, bottomRight, bottomLeft]` corner radii in px. */
	readonly radii: readonly [number, number, number, number];
	readonly role: ShapeRole;
	/** Per-node smooth-union merge radius in px (0 when crisp/separate). */
	readonly merge: number;
	/** Normalized press driver value `0..1` (or overshooting slightly on spring). */
	readonly press: number;
	/** Instantaneous motion speed along the active driver axis. */
	readonly velocity: number;
}

export interface GpuFieldUniforms {
	readonly u_node_count: number;
	readonly u_compose: number; // 0=separate, 1=union, 2=smooth-union, 3=subtract
	readonly u_centers: Float32Array;
	readonly u_half_sizes: Float32Array;
	readonly u_radii: Float32Array;
	readonly u_merges: Float32Array;
	readonly u_roles: Float32Array;
	readonly u_press: Float32Array;
	readonly u_velocity: Float32Array;
	readonly u_expansion: number;
	readonly u_travel: number;
}

export interface FrameState {
	readonly nodes: readonly ShapeNode[];
	readonly drivers: Readonly<Record<string, number>>;
	readonly velocities: Readonly<Record<string, number>>;
	readonly expansion: number;
	readonly travel: number;
	readonly compose: FieldComposeMode;
	toUniforms(): GpuFieldUniforms;
}

const ROLE_TO_ID: Record<ShapeRole, number> = {
	surface: 0,
	control: 1,
	accent: 2,
	badge: 3
};

const COMPOSE_TO_ID: Record<FieldComposeMode, number> = {
	separate: 0,
	union: 1,
	'smooth-union': 2,
	subtract: 3
};

/** Creates a new animation driver state from a declarative theme spec. */
export function createDriver(spec: DriverSpec, initial = 0): DriverState {
	return { value: initial, velocity: 0, spec };
}

/**
 * Advances a driver by `dt` seconds toward `target`.
 * Returns `true` when settled cleanly at `target`.
 */
export function stepDriver(state: DriverState, target: number, dt: number): boolean {
	const safeDt = Math.max(0, Math.min(0.05, dt));
	const kind = state.spec.kind;
	if (kind === 'instant' || safeDt === 0) {
		state.value = target;
		state.velocity = 0;
		return true;
	}
	if (kind === 'linear') {
		const durSec = Math.max(0.01, (state.spec.durationMs ?? 180) / 1000);
		const step = safeDt / durSec;
		const diff = target - state.value;
		if (Math.abs(diff) <= step) {
			state.value = target;
			state.velocity = 0;
			return true;
		}
		const dir = diff > 0 ? 1 : -1;
		state.velocity = dir / durSec;
		state.value += dir * step;
		return false;
	}
	// Critically/under-damped spring (mass = 1)
	const k = Math.max(1, state.spec.stiffness ?? 260);
	const zeta = Math.max(0.1, state.spec.dampingRatio ?? 0.8);
	const c = 2 * zeta * Math.sqrt(k);
	const force = -k * (state.value - target) - c * state.velocity;
	state.velocity += force * safeDt;
	state.value += state.velocity * safeDt;
	if (Math.abs(state.value - target) < 0.0005 && Math.abs(state.velocity) < 0.005) {
		state.value = target;
		state.velocity = 0;
		return true;
	}
	return false;
}

/** Computes a travel-only smooth-union merge radius (`0` at rest, peaks at `t = 0.5`). */
export function computeFieldMergeRadius(
	compose: FieldComposeMode,
	mode: MergeMode,
	radius: number,
	progress: number
): number {
	if (compose !== 'smooth-union' || mode !== 'travel-bell' || radius <= 0) return 0;
	const t = Math.max(0, Math.min(1, progress));
	return radius * 4 * t * (1 - t);
}

/** Packs a `FrameState` into fixed-size typed arrays matching the standard GPU shader contract. */
export function packFieldUniforms(
	nodes: readonly ShapeNode[],
	maxNodes: number,
	compose: FieldComposeMode,
	expansion: number,
	travel: number
): GpuFieldUniforms {
	const cap = Math.max(1, maxNodes);
	const count = Math.min(cap, nodes.length);
	const u_centers = new Float32Array(cap * 2);
	const u_half_sizes = new Float32Array(cap * 2);
	const u_radii = new Float32Array(cap * 4);
	const u_merges = new Float32Array(cap);
	const u_roles = new Float32Array(cap);
	const u_press = new Float32Array(cap);
	const u_velocity = new Float32Array(cap);

	for (let i = 0; i < count; i++) {
		const n = nodes[i];
		u_centers[i * 2] = n.cx;
		u_centers[i * 2 + 1] = n.cy;
		u_half_sizes[i * 2] = n.hw;
		u_half_sizes[i * 2 + 1] = n.hh;
		u_radii[i * 4] = n.radii[0];
		u_radii[i * 4 + 1] = n.radii[1];
		u_radii[i * 4 + 2] = n.radii[2];
		u_radii[i * 4 + 3] = n.radii[3];
		u_merges[i] = compose === 'separate' ? 0 : n.merge;
		u_roles[i] = ROLE_TO_ID[n.role] ?? 0;
		u_press[i] = n.press;
		u_velocity[i] = n.velocity;
	}

	return {
		u_node_count: count,
		u_compose: COMPOSE_TO_ID[compose] ?? 0,
		u_centers,
		u_half_sizes,
		u_radii,
		u_merges,
		u_roles,
		u_press,
		u_velocity,
		u_expansion: expansion,
		u_travel: travel
	};
}

export interface FieldController {
	setDriverTarget(name: string, target: number): void;
	registerDriver(name: string, spec: DriverSpec, initial?: number): void;
	step(dt: number): boolean;
	snapshot(nodes: readonly ShapeNode[], expansionDriver?: string): FrameState;
}

/** Creates a generic, theme-driven `Field` + `Driver` coordinator. */
export function createFieldController(config: FieldConfig): FieldController {
	const drivers = new Map<string, { state: DriverState; target: number }>();

	return {
		registerDriver(name, spec, initial = 0) {
			drivers.set(name, { state: createDriver(spec, initial), target: initial });
		},
		setDriverTarget(name, target) {
			const entry = drivers.get(name);
			if (entry) entry.target = target;
		},
		step(dt) {
			let settled = true;
			for (const entry of drivers.values()) {
				if (!stepDriver(entry.state, entry.target, dt)) settled = false;
			}
			return settled;
		},
		snapshot(nodes, expansionDriver = 'expansion') {
			const values: Record<string, number> = {};
			const vels: Record<string, number> = {};
			for (const [k, entry] of drivers.entries()) {
				values[k] = entry.state.value;
				vels[k] = entry.state.velocity;
			}
			const exp = Math.max(0, Math.min(1, values[expansionDriver] ?? 1));
			const travel = Math.max(0, Math.min(1, 4 * exp * (1 - exp)));
			const activeMerge = computeFieldMergeRadius(
				config.compose,
				config.merge.mode,
				config.merge.radius,
				exp
			);
			const framed = nodes.slice(0, config.maxNodes).map((n) => ({
				...n,
				merge: config.compose === 'separate' ? 0 : Math.max(n.merge, activeMerge)
			}));
			return {
				nodes: framed,
				drivers: values,
				velocities: vels,
				expansion: exp,
				travel,
				compose: config.compose,
				toUniforms: () => packFieldUniforms(framed, config.maxNodes, config.compose, exp, travel)
			};
		}
	};
}
