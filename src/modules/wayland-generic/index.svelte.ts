/**
 * Generic Wayland Compositor Capability Provider (`src/providers/compositor/wayland-generic.svelte.ts`).
 *
 * Works across ANY Wayland compositor supporting standard staging protocols
 * (`ext-workspace-v1`, `ext-foreign-toplevel-list-v1`, `wl_output` v4) via our persistent
 * zero-fork native daemon `dist/native/shell-wayland` (Niri, Hyprland, Sway, River,
 * COSMIC, Labwc, Wayfire, etc.).
 *
 * Design invariants:
 * - ZERO import-time or constructor side effects.
 * - Spawns `shell-wayland` exclusively inside `start()` and cleanly releases everything in `stop()`.
 */

import type {
	CompositorContract,
	OutputInfo,
	OutputMode,
	OutputTransform,
	WindowId,
	WindowInfo,
	WorkspaceId,
	WorkspaceInfo
} from '#modules/niri/types';
import { execAsync, getGI } from '#gtk';
import { getEnv } from '#host/env';
import { HOST_API_VERSION, type ModuleBehavior, type ModuleContext } from '#host';
import { findNativeBinary, spawnNdjsonDaemon, type NdjsonDaemonHandle } from './util.ts';

interface ShellWaylandOutputMsg {
	name?: string;
	description?: string | null;
	make?: string | null;
	model?: string | null;
	x?: number;
	y?: number;
	width?: number;
	height?: number;
	physicalWidth?: number;
	physicalHeight?: number;
	refreshMhz?: number;
	scale?: number;
	transform?: string;
}

function normalizeWaylandTransform(raw: string | undefined): OutputTransform {
	switch (raw) {
		case '90':
		case '180':
		case '270':
		case 'flipped':
		case 'flipped-90':
		case 'flipped-180':
		case 'flipped-270':
			return raw;
		default:
			return 'normal';
	}
}

interface ShellWaylandWorkspaceMsg {
	id?: string;
	name?: string;
	coordinates?: number[];
	active?: boolean;
	urgent?: boolean;
	hidden?: boolean;
	groupId?: number | null;
	output?: string | null;
	outputs?: string[];
}

interface ShellWaylandWindowMsg {
	id?: string;
	identifier?: string;
	title?: string;
	appId?: string;
}

interface ShellWaylandStateMsg {
	event?: string;
	capabilities?: {
		workspaces?: boolean;
		toplevels?: boolean;
	};
	outputs?: ShellWaylandOutputMsg[];
	workspaces?: ShellWaylandWorkspaceMsg[];
	windows?: ShellWaylandWindowMsg[];
}

class WaylandGenericCompositorProvider implements CompositorContract {
	readonly id = 'wayland-generic';
	readonly apiVersion = HOST_API_VERSION;

	outputs = $state.raw<OutputInfo[]>([]);
	workspaces = $state.raw<WorkspaceInfo[]>([]);
	windows = $state.raw<WindowInfo[]>([]);
	#focusedOutputName = $state<string>('');
	#isFullscreen = $state<boolean>(false);
	#lastEmittedActiveMonitor: string | null = null;

	#ctx: ModuleContext;
	#started = false;
	#daemon: NdjsonDaemonHandle | null = null;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
	}

	get focusedOutput(): OutputInfo | null {
		if (this.outputs.length === 0) return null;
		const byName = this.#focusedOutputName
			? this.outputs.find((o) => o.name === this.#focusedOutputName)
			: undefined;
		return byName ?? this.outputs.find((o) => o.focused) ?? this.outputs[0] ?? null;
	}

	get focusedWindow(): WindowInfo | null {
		return this.windows.find((w) => w.focused) ?? null;
	}

	get isFullscreen(): boolean {
		return this.#isFullscreen;
	}

	hasMaximizedOrTiledOn(_output: string): boolean {
		// Generic `ext-foreign-toplevel-list-v1` does not report per-output floating/maximized geometry
		return false;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#ctx.scope.add(() => this.stop());

		const bin = findNativeBinary('shell-wayland');
		if (!bin) return;

		this.#daemon = spawnNdjsonDaemon({
			argv: [bin],
			initialBackoffMs: 500,
			maxBackoffMs: 8000,
			onMessage: (msg) => {
				if (!this.#started || !msg || typeof msg !== 'object') return;
				const ev = msg as ShellWaylandStateMsg;
				if (ev.event === 'state') {
					this.#applyStateSnapshot(ev);
				}
			}
		});
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#lastEmittedActiveMonitor = null;
		if (this.#daemon) {
			this.#daemon.stop();
			this.#daemon = null;
		}
	}

	#applyStateSnapshot(msg: ShellWaylandStateMsg): void {
		const rawWorkspaces = Array.isArray(msg.workspaces) ? msg.workspaces : [];
		const rawOutputs = Array.isArray(msg.outputs) ? msg.outputs : [];
		const rawWindows = Array.isArray(msg.windows) ? msg.windows : [];

		// Derive focused output from first active workspace's output (or first output)
		let activeOutput = '';
		for (const ws of rawWorkspaces) {
			if (ws.active && ws.output) {
				activeOutput = String(ws.output);
				break;
			}
		}
		if (!activeOutput && rawOutputs.length > 0) {
			activeOutput = String(rawOutputs[0].name ?? '');
		}
		this.#focusedOutputName = activeOutput;

		const nextOutputs: OutputInfo[] = rawOutputs.map((o, idx) => {
			const name = String(o.name ?? `output-${idx + 1}`);
			const make = String(o.make ?? '').trim();
			const model = String(o.model ?? '').trim();
			const rawScale = Number(o.scale ?? 1);
			const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
			const hasPhysical =
				typeof o.physicalWidth === 'number' &&
				typeof o.physicalHeight === 'number' &&
				o.physicalWidth > 0 &&
				o.physicalHeight > 0;
			const rawW = Math.max(0, Number(o.width ?? 0));
			const rawH = Math.max(0, Number(o.height ?? 0));
			const physW = hasPhysical ? Math.max(0, Number(o.physicalWidth)) : rawW;
			const physH = hasPhysical ? Math.max(0, Number(o.physicalHeight)) : rawH;
			const logicalW = hasPhysical ? rawW : physW > 0 ? Math.round(physW / scale) : 0;
			const logicalH = hasPhysical ? rawH : physH > 0 ? Math.round(physH / scale) : 0;
			const refreshHz =
				typeof o.refreshMhz === 'number' && o.refreshMhz > 0
					? +(o.refreshMhz / 1000).toFixed(2)
					: 60;
			const mode: OutputMode = {
				width: physW,
				height: physH,
				refreshHz,
				preferred: true,
				current: true
			};

			return {
				name,
				make,
				model,
				serial: '',
				edidKey: `${make}:${model}:${name}`,
				x: Number(o.x ?? 0),
				y: Number(o.y ?? 0),
				width: logicalW,
				height: logicalH,
				scale,
				refreshHz,
				transform: normalizeWaylandTransform(o.transform),
				vrrSupported: false,
				vrrEnabled: false,
				focused: Boolean(activeOutput && name === activeOutput),
				enabled: true,
				modes: physW > 0 && physH > 0 ? [mode] : []
			};
		});

		const nextWorkspaces: WorkspaceInfo[] = rawWorkspaces
			.filter((w) => !w.hidden)
			.map((w, index) => {
				const coords = Array.isArray(w.coordinates) ? w.coordinates : [];
				const coordIdx =
					coords.length > 0 && Number.isFinite(Number(coords[0]))
						? Number(coords[0]) + 1
						: index + 1;
				const active = Boolean(w.active);
				const outName = typeof w.output === 'string' && w.output ? w.output : null;
				return {
					id: String(w.id ?? `ws-${index + 1}`),
					idx: coordIdx,
					name: typeof w.name === 'string' && w.name.trim().length > 0 ? w.name.trim() : null,
					output: outName,
					active,
					focused: active && (!activeOutput || outName === activeOutput),
					urgent: Boolean(w.urgent),
					windowCount: 0
				};
			});

		const nextWindows: WindowInfo[] = rawWindows.map((t, index) => {
			const id = String(t.id ?? t.identifier ?? `win-${index + 1}`);
			return {
				id,
				title: String(t.title ?? ''),
				appId: String(t.appId ?? ''),
				workspaceId: null,
				output: null,
				focused: false,
				floating: false,
				fullscreen: false,
				urgent: false
			};
		});

		this.outputs = nextOutputs;
		this.workspaces = nextWorkspaces;
		this.windows = nextWindows;
		this.#isFullscreen = false;

		const nextConnector = this.focusedOutput?.name ?? null;
		if (nextConnector !== this.#lastEmittedActiveMonitor) {
			this.#lastEmittedActiveMonitor = nextConnector;
			this.#ctx.emit('host:active-monitor', { connector: nextConnector });
		}
	}

	async focusWorkspace(idOrIdx: WorkspaceId): Promise<void> {
		if (!this.#daemon) return;
		const key = String(idOrIdx).trim();
		if (!key) return;

		// Prefer exact workspace ID or name; fall back to 1-based idx match
		let targetId = key;
		const byId = this.workspaces.find((w) => String(w.id) === key);
		if (byId) {
			targetId = String(byId.id);
		} else {
			const byName = this.workspaces.find((w) => w.name === key);
			if (byName) {
				targetId = String(byName.id);
			} else if (typeof idOrIdx === 'number' || /^\d+$/.test(key)) {
				const num = Number(key);
				const byIdx = this.workspaces.find((w) => w.idx === num);
				if (byIdx) targetId = String(byIdx.id);
			}
		}

		// Sanitize against newline injection on line-delimited stdin
		const cleanTarget = targetId.replace(/[\r\n]/g, '');
		if (cleanTarget) {
			this.#daemon.sendLine(`activate-workspace ${cleanTarget}`);
		}
	}

	async focusWindow(_id: WindowId): Promise<void> {
		// `ext-foreign-toplevel-list-v1` is read-only (no focus action in protocol)
	}

	async closeWindow(_id: WindowId): Promise<void> {
		// `ext-foreign-toplevel-list-v1` is read-only (no close action in protocol)
	}

	async moveWindowToWorkspace(_windowId: WindowId, _workspaceIdOrIdx: WorkspaceId): Promise<void> {
		// Not supported by generic Wayland staging protocols
	}

	async toggleWindowFloating(_id?: WindowId): Promise<void> {
		// Not supported by generic Wayland staging protocols
	}

	async toggleWindowFullscreen(_id?: WindowId): Promise<void> {
		// Not supported by generic Wayland staging protocols
	}

	async setOutputsPower(on: boolean): Promise<void> {
		const GLib = getGI('GLib', '2.0');
		if (!GLib?.find_program_in_path?.('wlopm')) return;
		try {
			await execAsync(['wlopm', on ? '--on' : '--off', '*']);
		} catch {
			// ignore if compositor lacks wlr-output-power-management-v1
		}
	}
}

/** Headless module for generic Wayland compositors (`provides: 'compositor'`). */
export const waylandGenericModule: ModuleBehavior = {
	probe(): boolean {
		const display = getEnv('WAYLAND_DISPLAY');
		if (!display || !display.trim()) return false;
		return findNativeBinary('shell-wayland') !== null;
	},

	async start(ctx: ModuleContext) {
		const instance = new WaylandGenericCompositorProvider(ctx);
		await instance.start();
		ctx.provide<CompositorContract>('compositor', instance);
		return () => instance.stop();
	}
};

export default waylandGenericModule;
