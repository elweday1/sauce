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
	CompositorKeyboardLayoutsFacet,
	CompositorOutputConfigFacet,
	OutputInfo,
	OutputMode,
	OutputTransform,
	WindowId,
	WindowInfo,
	WorkspaceId,
	WorkspaceInfo
} from './types.ts';
import { execAsync, getAllDbusProperties, getGI } from '#gtk';
import { callDbusMethod } from '#gtk/dbus';
import { getEnv } from '#host/env';
import { HOST_API_VERSION, type ModuleBehavior, type ModuleContext } from '#host';
import { findNativeBinary, spawnNdjsonDaemon, type NdjsonDaemonHandle } from '#host/native';

interface ShellWaylandOutputModeMsg {
	width?: number;
	height?: number;
	refreshMhz?: number;
	preferred?: boolean;
	current?: boolean;
}

interface ShellWaylandOutputMsg {
	name?: string;
	description?: string | null;
	make?: string | null;
	model?: string | null;
	serial?: string | null;
	x?: number;
	y?: number;
	width?: number;
	height?: number;
	physicalWidth?: number;
	physicalHeight?: number;
	refreshMhz?: number;
	scale?: number;
	enabled?: boolean;
	vrrSupported?: boolean;
	vrrEnabled?: boolean;
	transform?: string;
	modes?: ShellWaylandOutputModeMsg[];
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
	output?: string | null;
	outputs?: string[];
	focused?: boolean;
	maximized?: boolean;
	fullscreen?: boolean;
	minimized?: boolean;
}

interface ShellWaylandKeyboardLayoutsMsg {
	names?: string[];
	currentIdx?: number;
}

interface ShellWaylandStateMsg {
	event?: string;
	capabilities?: {
		workspaces?: boolean;
		toplevels?: boolean;
		wlrToplevels?: boolean;
		keyboardLayouts?: boolean;
		outputConfig?: boolean;
		outputPower?: boolean;
	};
	outputs?: ShellWaylandOutputMsg[];
	workspaces?: ShellWaylandWorkspaceMsg[];
	windows?: ShellWaylandWindowMsg[];
	keyboardLayouts?: ShellWaylandKeyboardLayoutsMsg;
}

/** Try switching keyboard/input layout via Fcitx5 or IBus session D-Bus when compositor IPC is unavailable. */
async function tryImeSwitchLayout(mode: 'next' | 'index', idx?: number): Promise<boolean> {
	// 1. Fcitx5 Controller1 D-Bus
	try {
		if (mode === 'next') {
			await callDbusMethod({
				bus: 'session',
				name: 'org.fcitx.Fcitx5',
				path: '/controller',
				iface: 'org.fcitx.Fcitx.Controller1',
				method: 'NextInputMethod',
				timeoutMs: 1200
			});
			return true;
		}
		if (typeof idx === 'number' && idx >= 0) {
			const res = await callDbusMethod({
				bus: 'session',
				name: 'org.fcitx.Fcitx5',
				path: '/controller',
				iface: 'org.fcitx.Fcitx.Controller1',
				method: 'AvailableInputMethods',
				timeoutMs: 1200
			});
			const list = Array.isArray(res) ? res[0] : res;
			if (Array.isArray(list) && idx < list.length) {
				const entry = list[idx];
				const uniqueName = Array.isArray(entry) ? String(entry[0] ?? '') : '';
				if (uniqueName) {
					await callDbusMethod({
						bus: 'session',
						name: 'org.fcitx.Fcitx5',
						path: '/controller',
						iface: 'org.fcitx.Fcitx.Controller1',
						method: 'SetCurrentIM',
						signature: '(s)',
						args: [uniqueName],
						timeoutMs: 1200
					});
					return true;
				}
			}
		}
	} catch {
		// Fcitx5 not running
	}

	// 2. IBus D-Bus (standard GNOME/Wayland IME)
	try {
		const rawEngines = await callDbusMethod({
			bus: 'session',
			name: 'org.freedesktop.IBus',
			path: '/org/freedesktop/IBus',
			iface: 'org.freedesktop.IBus',
			method: 'ListActiveEngines',
			timeoutMs: 1200
		});
		const engines = Array.isArray(rawEngines) && Array.isArray(rawEngines[0]) ? rawEngines[0] : [];
		if (engines.length > 1) {
			let targetIdx = typeof idx === 'number' ? idx : 0;
			if (mode === 'next') {
				const cur = await callDbusMethod({
					bus: 'session',
					name: 'org.freedesktop.IBus',
					path: '/org/freedesktop/IBus',
					iface: 'org.freedesktop.IBus',
					method: 'GetGlobalEngine',
					timeoutMs: 1200
				});
				const curName = String((Array.isArray(cur) ? cur[0] : cur)?.name ?? '');
				const curPos = engines.findIndex((e: any) => String(e?.name ?? '') === curName);
				targetIdx = ((curPos >= 0 ? curPos : 0) + 1) % engines.length;
			}
			const target = engines[targetIdx];
			const targetName = String(target?.name ?? '');
			if (targetName) {
				await callDbusMethod({
					bus: 'session',
					name: 'org.freedesktop.IBus',
					path: '/org/freedesktop/IBus',
					iface: 'org.freedesktop.IBus',
					method: 'SetGlobalEngine',
					signature: '(s)',
					args: [targetName],
					timeoutMs: 1200
				});
				return true;
			}
		}
	} catch {
		// IBus not running
	}

	return false;
}

class WaylandGenericCompositorProvider implements CompositorContract {
	readonly id = 'wayland-generic';
	readonly apiVersion = HOST_API_VERSION;

	outputs = $state.raw<OutputInfo[]>([]);
	workspaces = $state.raw<WorkspaceInfo[]>([]);
	windows = $state.raw<WindowInfo[]>([]);
	#focusedOutputName = $state<string>('');
	#isFullscreen = $state<boolean>(false);
	#maximizedOutputs = $state.raw<Set<string>>(new Set());
	#hasWlrToplevels = false;
	#hasOutputConfig = $state(false);
	#hasOutputPower = false;
	#kbdNames = $state.raw<string[]>([]);
	#kbdIdx = $state<number>(0);
	#lastEmittedActiveMonitor: string | null = null;

	#ctx: ModuleContext;
	#started = false;
	#daemon: NdjsonDaemonHandle | null = null;

	readonly keyboardLayouts: CompositorKeyboardLayoutsFacet;
	readonly #outputConfigImpl: CompositorOutputConfigFacet;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
		const self = this;
		this.keyboardLayouts = {
			get names(): string[] {
				return self.#kbdNames;
			},
			get currentIdx(): number {
				return self.#kbdIdx;
			},
			get currentName(): string {
				return self.#kbdNames[self.#kbdIdx] ?? '';
			},
			async switchNext(): Promise<void> {
				await tryImeSwitchLayout('next');
			},
			async switchTo(idx: number): Promise<void> {
				await tryImeSwitchLayout('index', idx);
			}
		};
		const sanitizeOut = (o: string) => String(o).replace(/[\r\n\s]/g, '');
		this.#outputConfigImpl = {
			async setMode(output: string, width: number, height: number, refreshHz?: number): Promise<void> {
				const out = sanitizeOut(output);
				if (!self.#daemon || !out) return;
				const mhz = refreshHz && refreshHz > 0 ? Math.round(refreshHz * 1000) : 0;
				self.#daemon.sendLine(`output-mode ${out} ${Math.round(width)} ${Math.round(height)} ${mhz}`);
			},
			async setScale(output: string, scale: number): Promise<void> {
				const out = sanitizeOut(output);
				if (!self.#daemon || !out || !Number.isFinite(scale) || scale <= 0) return;
				self.#daemon.sendLine(`output-scale ${out} ${scale.toFixed(4)}`);
			},
			async setTransform(output: string, transform: OutputTransform): Promise<void> {
				const out = sanitizeOut(output);
				if (!self.#daemon || !out) return;
				self.#daemon.sendLine(`output-transform ${out} ${normalizeWaylandTransform(transform)}`);
			},
			async setVrr(output: string, enabled: boolean): Promise<void> {
				const out = sanitizeOut(output);
				if (!self.#daemon || !out) return;
				self.#daemon.sendLine(`output-vrr ${out} ${enabled ? 1 : 0}`);
			},
			async setPosition(output: string, x: number, y: number): Promise<void> {
				const out = sanitizeOut(output);
				if (!self.#daemon || !out) return;
				self.#daemon.sendLine(`output-position ${out} ${Math.round(x)} ${Math.round(y)}`);
			},
			async setEnabled(output: string, enabled: boolean): Promise<void> {
				const out = sanitizeOut(output);
				if (!self.#daemon || !out) return;
				self.#daemon.sendLine(`output-enabled ${out} ${enabled ? 1 : 0}`);
			}
		};
	}

	get outputConfig(): CompositorOutputConfigFacet | undefined {
		return this.#hasOutputConfig ? this.#outputConfigImpl : undefined;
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

	hasMaximizedOn(output: string): boolean {
		if (!output) return false;
		return this.#maximizedOutputs.has(output);
	}

	hasMaximizedOrTiledOn(output: string): boolean {
		// Standard `zwlr_foreign_toplevel_manager_v1` reports MAXIMIZED/FULLSCREEN per output
		// (compositor-agnostic fallback; does not distinguish non-maximized tiled vs floating)
		return this.hasMaximizedOn(output);
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#ctx.scope.add(() => this.stop());

		// Hydrate fallback XKB layout list from systemd-localed until wl_keyboard keymap arrives
		void this.#hydrateLocale1Layouts();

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

	async #hydrateLocale1Layouts(): Promise<void> {
		try {
			const props = await getAllDbusProperties({
				bus: 'system',
				name: 'org.freedesktop.locale1',
				path: '/org/freedesktop/locale1',
				iface: 'org.freedesktop.locale1'
			});
			if (!this.#started || this.#kbdNames.length > 0) return;
			const raw = String(props?.X11Layout ?? '');
			const list = raw
				.split(',')
				.map((s) => s.trim().toUpperCase())
				.filter(Boolean);
			if (list.length > 0) {
				this.#kbdNames = list;
				this.#kbdIdx = 0;
			}
		} catch {
			// optional D-Bus fallback
		}
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#lastEmittedActiveMonitor = null;
		this.#hasWlrToplevels = false;
		this.#hasOutputConfig = false;
		this.#hasOutputPower = false;
		this.#maximizedOutputs = new Set();
		this.#isFullscreen = false;
		if (this.#daemon) {
			this.#daemon.stop();
			this.#daemon = null;
		}
	}

	#applyStateSnapshot(msg: ShellWaylandStateMsg): void {
		const rawWorkspaces = Array.isArray(msg.workspaces) ? msg.workspaces : [];
		const rawOutputs = Array.isArray(msg.outputs) ? msg.outputs : [];
		const rawWindows = Array.isArray(msg.windows) ? msg.windows : [];
		this.#hasWlrToplevels = Boolean(msg.capabilities?.wlrToplevels);
		this.#hasOutputConfig = Boolean(msg.capabilities?.outputConfig);
		this.#hasOutputPower = Boolean(msg.capabilities?.outputPower);

		// Derive focused output from active workspace, else focused toplevel's output, else first output
		let activeOutput = '';
		for (const ws of rawWorkspaces) {
			if (ws.active && ws.output) {
				activeOutput = String(ws.output);
				break;
			}
		}
		if (!activeOutput) {
			const focusedWin = rawWindows.find((w) => w.focused && w.output);
			if (focusedWin?.output) {
				activeOutput = String(focusedWin.output);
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

			const serial = String(o.serial ?? '').trim();
			const modes: OutputMode[] =
				Array.isArray(o.modes) && o.modes.length > 0
					? o.modes
							.filter((m) => Number(m.width ?? 0) > 0 && Number(m.height ?? 0) > 0)
							.map((m) => ({
								width: Number(m.width ?? 0),
								height: Number(m.height ?? 0),
								refreshHz:
									typeof m.refreshMhz === 'number' && m.refreshMhz > 0
										? +(m.refreshMhz / 1000).toFixed(2)
										: 60,
								preferred: Boolean(m.preferred),
								current: Boolean(m.current)
							}))
					: physW > 0 && physH > 0
						? [mode]
						: [];

			return {
				name,
				make,
				model,
				serial,
				edidKey: serial ? `${make}:${model}:${serial}` : `${make}:${model}:${name}`,
				x: Number(o.x ?? 0),
				y: Number(o.y ?? 0),
				width: logicalW,
				height: logicalH,
				scale,
				refreshHz,
				transform: normalizeWaylandTransform(o.transform),
				vrrSupported: Boolean(o.vrrSupported),
				vrrEnabled: Boolean(o.vrrEnabled),
				focused: Boolean(activeOutput && name === activeOutput),
				enabled: o.enabled !== undefined ? Boolean(o.enabled) : true,
				modes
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

		const maxOutputs = new Set<string>();
		let anyFullscreen = false;

		const nextWindows: WindowInfo[] = rawWindows.map((t, index) => {
			const id = String(t.id ?? t.identifier ?? `win-${index + 1}`);
			const outName = typeof t.output === 'string' && t.output ? t.output : null;
			const fullscreen = Boolean(t.fullscreen);
			const maximized = Boolean(t.maximized);
			const minimized = Boolean(t.minimized);
			if (fullscreen && !minimized) {
				anyFullscreen = true;
			}
			if ((maximized || fullscreen) && !minimized) {
				const outs = Array.isArray(t.outputs) && t.outputs.length > 0 ? t.outputs : outName ? [outName] : [];
				for (const o of outs) {
					if (typeof o === 'string' && o) maxOutputs.add(o);
				}
			}
			return {
				id,
				title: String(t.title ?? ''),
				appId: String(t.appId ?? ''),
				workspaceId: null,
				output: outName,
				focused: Boolean(t.focused),
				floating: false,
				fullscreen,
				urgent: false
			};
		});

		this.outputs = nextOutputs;
		this.workspaces = nextWorkspaces;
		this.windows = nextWindows;
		this.#isFullscreen = anyFullscreen;
		this.#maximizedOutputs = maxOutputs;

		const kl = msg.keyboardLayouts;
		if (kl && Array.isArray(kl.names) && kl.names.length > 0) {
			const names = kl.names.map((n) => String(n ?? '').trim()).filter(Boolean);
			if (names.length > 0) {
				this.#kbdNames = names;
				const rawIdx = Number(kl.currentIdx ?? 0);
				this.#kbdIdx = Number.isFinite(rawIdx)
					? Math.max(0, Math.min(names.length - 1, rawIdx))
					: 0;
			}
		}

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

	async focusWindow(id: WindowId): Promise<void> {
		if (!this.#daemon || !this.#hasWlrToplevels) return;
		const clean = String(id).replace(/[\r\n\s]/g, '');
		if (clean) {
			this.#daemon.sendLine(`activate-window ${clean}`);
		}
	}

	async closeWindow(id: WindowId): Promise<void> {
		if (!this.#daemon || !this.#hasWlrToplevels) return;
		const clean = String(id).replace(/[\r\n\s]/g, '');
		if (clean) {
			this.#daemon.sendLine(`close-window ${clean}`);
		}
	}

	async moveWindowToWorkspace(_windowId: WindowId, _workspaceIdOrIdx: WorkspaceId): Promise<void> {
		// Not supported by generic Wayland staging/wlr toplevel protocols
	}

	async toggleWindowFloating(_id?: WindowId): Promise<void> {
		// Not supported by generic Wayland staging/wlr toplevel protocols
	}

	async toggleWindowFullscreen(id?: WindowId): Promise<void> {
		if (!this.#daemon || !this.#hasWlrToplevels) return;
		const target =
			id !== undefined
				? this.windows.find((w) => String(w.id) === String(id))
				: this.focusedWindow;
		if (!target) return;
		const clean = String(target.id).replace(/[\r\n\s]/g, '');
		if (clean) {
			this.#daemon.sendLine(`set-fullscreen ${clean} ${target.fullscreen ? 0 : 1}`);
		}
	}

	async setOutputsPower(on: boolean): Promise<void> {
		if (this.#daemon && this.#hasOutputPower) {
			this.#daemon.sendLine(`set-outputs-power ${on ? 1 : 0}`);
			return;
		}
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
