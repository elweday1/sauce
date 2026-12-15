/**
 * Compositor-Agnostic Event-Bus Bridges for Niri (`src/modules/niri/config-bridges.ts`).
 *
 * Exposes Niri's input, cursor, and keybind configuration strictly through generic
 * `compositor:*` retained topics and write intents so Settings panes and other modules
 * never need to know which Wayland compositor is running.
 */

import type { ModuleContext } from '#host';
import {
	NiriConfigStore,
	type CompositorCursorConfig,
	type CompositorInputConfig,
	type KeybindOverrideSpec
} from './config-store.ts';
import {
	applyPopupAnimSelection,
	isValidPopupAnimSelection,
	listPopupAnimPresets,
	readCurrentPopupAnimPreset,
	sanitizePopupAnimKdl,
	type ThemePopupShaderContext
} from './popup-animations.ts';

export interface NiriConfigBridgeHandle {
	refresh(): void;
	dispose(): void;
}

export function attachNiriConfigBridges(ctx: ModuleContext): NiriConfigBridgeHandle {
	const store = new NiriConfigStore();

	const emitInput = ctx.register?.<Record<string, unknown>>('compositor:input', {
		retain: true,
		singleton: true
	});
	const emitCursor = ctx.register?.<Record<string, unknown>>('compositor:cursor', {
		retain: true,
		singleton: true
	});
	const emitKeybinds = ctx.register?.<Record<string, unknown>>('compositor:keybinds', {
		retain: true,
		singleton: true
	});
	const emitPopupAnim = ctx.register?.<Record<string, unknown>>('compositor:popup-animation', {
		retain: true,
		singleton: true
	});

	let disposed = false;
	let refreshSeq = 0;
	let latestThemeCtx: ThemePopupShaderContext = {};
	let activated = false;
	let refreshPending = false;

	function publishPopupAnim(): void {
		if (disposed) return;
		emitPopupAnim?.({
			backend: 'niri',
			writable: store.available,
			preset: readCurrentPopupAnimPreset(),
			presets: listPopupAnimPresets()
		});
	}

	function publishAll(): void {
		if (disposed) return;
		activated = true;
		refreshPending = false;
		publishPopupAnim();
		const seq = ++refreshSeq;
		void store
			.readAllAsync()
			.then(({ input, cursor, binds }) => {
				if (disposed || seq !== refreshSeq) return;
				emitInput?.({ ...input });
				emitCursor?.({ ...cursor });
				emitKeybinds?.({
					backend: 'niri',
					writable: store.available,
					binds
				});
			})
			.catch(() => {});
	}

	function ensureConfigLoaded(): void {
		if (disposed) return;
		if (!activated || refreshPending) {
			publishAll();
		}
	}

	// Defer `niri-cfg dump` until first config read (Settings open) or write; avoid spawning at shell boot.
	sanitizePopupAnimKdl();
	publishPopupAnim();

	const unsubs = [
		ctx.on('host:settings-open', () => {
			if (disposed) return;
			sanitizePopupAnimKdl(latestThemeCtx);
			ensureConfigLoaded();
		}),
		ctx.on('compositor:set-input', (patch: Partial<CompositorInputConfig>) => {
			if (disposed || !patch || typeof patch !== 'object') return;
			activated = true;
			void store
				.saveInputAndCursor(patch, undefined)
				.then((res) => {
					if (disposed) return;
					emitInput?.({ ...res.input });
					if (!res.ok) {
						ctx.emit('toast', {
							id: 'niri-config-error',
							kind: 'feedback',
							level: 'error',
							icon: 'error',
							title: 'Niri Config Validation Failed',
							body: 'Reverted input change because niri validate rejected it',
							durationMs: 3200
						});
					}
				})
				.catch(() => {});
		}),

		ctx.on('compositor:set-cursor', (patch: Partial<CompositorCursorConfig>) => {
			if (disposed || !patch || typeof patch !== 'object') return;
			activated = true;
			void store
				.saveInputAndCursor(undefined, patch)
				.then((res) => {
					if (disposed) return;
					emitCursor?.({ ...res.cursor });
					if (!res.ok) {
						ctx.emit('toast', {
							id: 'niri-config-error',
							kind: 'feedback',
							level: 'error',
							icon: 'error',
							title: 'Niri Config Validation Failed',
							body: 'Reverted cursor change because niri validate rejected it',
							durationMs: 3200
						});
					}
				})
				.catch(() => {});
		}),

		ctx.on('compositor:set-keybind', (spec: KeybindOverrideSpec & { replaceKey?: string }) => {
			if (disposed || !spec?.key || !spec?.action) return;
			activated = true;
			void store
				.setKeybind(spec, spec.replaceKey)
				.then((res) => {
					if (disposed) return;
					emitKeybinds?.({
						backend: 'niri',
						writable: store.available,
						binds: res.binds
					});
					if (!res.ok) {
						ctx.emit('toast', {
							id: 'niri-config-error',
							kind: 'feedback',
							level: 'error',
							icon: 'error',
							title: 'Invalid Keybind',
							body: `Niri rejected "${spec.key} { ${spec.action}; }" — reverted`,
							durationMs: 3600
						});
					} else {
						ctx.emit('toast', {
							id: 'niri-config-saved',
							kind: 'feedback',
							level: 'success',
							icon: 'keyboard',
							title: 'Shortcut Updated',
							body: `${spec.key} → ${spec.action}`,
							durationMs: 2200
						});
					}
				})
				.catch(() => {});
		}),

		ctx.on('compositor:delete-keybind', (payload: { key?: string }) => {
			if (disposed) return;
			activated = true;
			const key = String(payload?.key ?? '').trim();
			if (!key) return;
			void store
				.deleteKeybind(key)
				.then((res) => {
					if (disposed) return;
					emitKeybinds?.({
						backend: 'niri',
						writable: store.available,
						binds: res.binds
					});
					if (!res.ok) {
						ctx.emit('toast', {
							id: 'niri-config-error',
							kind: 'feedback',
							level: 'error',
							icon: 'error',
							title: 'Delete Keybind Failed',
							body: `Could not remove shortcut "${key}" — reverted`,
							durationMs: 3200
						});
					}
				})
				.catch(() => {});
		}),

		ctx.on('compositor:reset-keybind', (payload: { key?: string }) => {
			if (disposed) return;
			activated = true;
			const key = String(payload?.key ?? '').trim();
			if (!key) return;
			void store
				.resetKeybind(key)
				.then((res) => {
					if (disposed) return;
					emitKeybinds?.({
						backend: 'niri',
						writable: store.available,
						binds: res.binds
					});
					if (!res.ok) {
						ctx.emit('toast', {
							id: 'niri-config-error',
							kind: 'feedback',
							level: 'error',
							icon: 'error',
							title: 'Reset Keybind Failed',
							body: `Could not reset shortcut "${key}" — reverted`,
							durationMs: 3200
						});
					}
				})
				.catch(() => {});
		}),

		ctx.on(
			'compositor:save-output',
			(patch: {
				name?: string;
				enabled?: boolean;
				mode?: string;
				scale?: number;
				x?: number;
				y?: number;
				transform?: string;
				vrr?: 'off' | 'on' | 'on-demand';
			}) => {
				if (disposed || !patch?.name) return;
				activated = true;
				void store
					.saveOutputPatch(patch as { name: string } & typeof patch)
					.then((ok) => {
						if (disposed) return;
						if (!ok) {
							ctx.emit('toast', {
								id: 'niri-output-error',
								kind: 'feedback',
								level: 'error',
								icon: 'monitor',
								title: 'Display Save Failed',
								body: `Could not persist ${patch.name} to Niri config`,
								durationMs: 3200
							});
						}
					})
					.catch(() => {});
			}
		),

		ctx.on('compositor:set-animations', (patch: { off?: boolean; slowdown?: number }) => {
			if (disposed || !patch || typeof patch !== 'object') return;
			activated = true;
			void store
				.saveAnimationsPatch(patch)
				.then((ok) => {
					if (disposed) return;
					if (patch.off !== true && sanitizePopupAnimKdl(latestThemeCtx)) {
						publishPopupAnim();
					}
					if (!ok) {
						ctx.emit('toast', {
							id: 'niri-anim-error',
							kind: 'feedback',
							level: 'error',
							icon: 'animation',
							title: 'Animation Sync Failed',
							body: 'Could not update Niri animations block',
							durationMs: 2800
						});
					}
				})
				.catch(() => {});
		}),

		ctx.on<Record<string, any>>('host:theme-changed', (ev) => {
			if (disposed || !ev || typeof ev !== 'object') return;
			const assets = ev.assets && typeof ev.assets === 'object' ? ev.assets : undefined;
			const mot = ev.motion && typeof ev.motion === 'object' ? ev.motion : undefined;
			latestThemeCtx = {
				openShaderPath:
					typeof assets?.['popup-open-shader'] === 'string'
						? assets['popup-open-shader']
						: undefined,
				closeShaderPath:
					typeof assets?.['popup-close-shader'] === 'string'
						? assets['popup-close-shader']
						: undefined,
				feel: typeof mot?.feel === 'string' ? mot.feel : undefined,
				reduceMotion: Boolean(mot?.reduceMotion)
			};
			if (readCurrentPopupAnimPreset() === 'theme') {
				applyPopupAnimSelection('theme', latestThemeCtx);
				publishPopupAnim();
			}
		}),

		ctx.on('compositor:set-popup-animation', (payload: { preset?: string }) => {
			if (disposed || !payload?.preset || !isValidPopupAnimSelection(payload.preset)) return;
			const ok = applyPopupAnimSelection(payload.preset, latestThemeCtx);
			publishPopupAnim();
			if (!ok) {
				ctx.emit('toast', {
					id: 'niri-popup-anim-error',
					kind: 'feedback',
					level: 'error',
					icon: 'animation',
					title: 'Popup Shader Sync Failed',
					body: 'Could not update Niri popup-animations config',
					durationMs: 2800
				});
			}
		}),

		ctx.on('compositor:refresh-config', () => {
			sanitizePopupAnimKdl(latestThemeCtx);
			if (!activated) {
				// Niri emits initial ConfigLoaded immediately on stream connect; defer `niri-cfg dump` until Settings opens.
				refreshPending = true;
				publishPopupAnim();
				return;
			}
			publishAll();
		})
	];

	return {
		refresh: publishAll,
		dispose() {
			if (disposed) return;
			disposed = true;
			for (const off of unsubs) off();
			emitInput?.dispose();
			emitCursor?.dispose();
			emitKeybinds?.dispose();
			emitPopupAnim?.dispose();
		}
	};
}
