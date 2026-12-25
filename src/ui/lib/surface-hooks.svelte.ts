/**
 * Reusable Reactive Surface Composable Hooks (`src/ui/lib/surface-hooks.svelte.ts`).
 *
 * Eliminates repeated deferred-list timers, clipboard feedback timers, monitor geometry
 * sizing boilerplate, and optional capability lookups across pills, tiles, panels, and overlays.
 */

import type { ModuleContext } from '#host';
import { announce } from './a11y.ts';
import { popoverMaxBodyHeight } from './popover-metrics.ts';
import { copyToClipboard, MonitorQuery, SignalScope, type MonitorSnapshot } from './surface.ts';

export interface DeferredReadyHandle {
	readonly ready: boolean;
}

/**
 * Defers heavy list/grid rendering until `delayMs` after `isActive()` becomes `true`,
 * letting popover/modal entrance animations render their first frame immediately.
 */
export function useDeferredReady(
	isActive: () => boolean,
	delayMs = 16
): DeferredReadyHandle {
	let ready = $state(false);
	$effect(() => {
		if (!isActive()) {
			ready = false;
			return;
		}
		if (delayMs <= 0) {
			ready = true;
			return;
		}
		const scope = new SignalScope();
		scope.timeout(delayMs, () => {
			ready = true;
		});
		return () => scope.dispose();
	});
	return {
		get ready() {
			return ready;
		}
	};
}

export interface CopyFeedbackOptions {
	readonly id?: string;
	readonly announceWidget?: any;
	readonly announcement?: string;
}

export interface CopyFeedbackHandle {
	readonly copied: boolean;
	readonly copiedId: string | null;
	readonly copiedValue: string | null;
	isCopied(id?: string): boolean;
	copy(text: string, opts?: CopyFeedbackOptions): void;
	mark(value: string, id?: string): void;
	clear(): void;
}

/**
 * Manages transient clipboard copy feedback with automatic timer cleanup on unmount.
 */
export function useCopyFeedback(resetMs = 1600): CopyFeedbackHandle {
	let copiedId = $state<string | null>(null);
	let copiedValue = $state<string | null>(null);
	const scope = new SignalScope();
	let cancelReset: (() => void) | null = null;

	function clear(): void {
		cancelReset?.();
		cancelReset = null;
		copiedId = null;
		copiedValue = null;
	}

	function mark(value: string, id?: string): void {
		clear();
		copiedId = id ?? value;
		copiedValue = value;
		if (resetMs > 0) {
			cancelReset = scope.timeout(resetMs, () => {
				cancelReset = null;
				copiedId = null;
				copiedValue = null;
			});
		}
	}

	function copy(text: string, opts?: CopyFeedbackOptions): void {
		copyToClipboard(text);
		mark(text, opts?.id);
		if (opts?.announceWidget) {
			announce(opts.announceWidget, opts.announcement ?? `Copied ${text}`, 'medium');
		}
	}

	$effect(() => () => {
		clear();
		scope.dispose();
	});

	return {
		get copied() {
			return copiedValue !== null;
		},
		get copiedId() {
			return copiedId;
		},
		get copiedValue() {
			return copiedValue;
		},
		isCopied(id?: string) {
			return id === undefined ? copiedValue !== null : copiedId === id;
		},
		copy,
		mark,
		clear
	};
}

export interface MonitorMetricsOptions {
	getMonitor?: () => any;
	fallbackWidth?: number;
	fallbackHeight?: number;
}

export interface MonitorMetricsHandle {
	readonly monitors: readonly MonitorSnapshot[];
	readonly primary: MonitorSnapshot | null;
	readonly width: number;
	readonly height: number;
	readonly scale: number;
	dialogWidth(maxWidth: number, minWidth?: number, margin?: number): number;
	maxBodyHeight(base: number): number;
}

/**
 * Reactive monitor geometry & responsive modal/popover sizing backed by `MonitorQuery`.
 */
export function useMonitorMetrics(opts: MonitorMetricsOptions = {}): MonitorMetricsHandle {
	const fallbackW = opts.fallbackWidth ?? 1920;
	const fallbackH = opts.fallbackHeight ?? 1080;
	const query = new MonitorQuery();

	const metrics = $derived.by(() => {
		const list = query.current;
		const primary = list[0] ?? null;
		let width = primary?.width && primary.width > 0 ? primary.width : fallbackW;
		let height = primary?.height && primary.height > 0 ? primary.height : fallbackH;
		let scale = primary?.scale && primary.scale > 0 ? primary.scale : 1;

		try {
			const explicit = opts.getMonitor?.();
			const geom = explicit?.get_geometry?.();
			if (geom && Number(geom.width) > 0 && Number(geom.height) > 0) {
				width = Number(geom.width);
				height = Number(geom.height);
			}
			const explicitScale = Number(explicit?.get_scale?.() ?? explicit?.get_scale_factor?.() ?? 0);
			if (explicitScale > 0) scale = explicitScale;
		} catch {
			// keep queried/fallback dimensions
		}

		return { monitors: list, primary, width, height, scale };
	});

	return {
		get monitors() { return metrics.monitors; },
		get primary() { return metrics.primary; },
		get width() { return metrics.width; },
		get height() { return metrics.height; },
		get scale() { return metrics.scale; },
		dialogWidth(maxWidth: number, minWidth = 280, margin = 32): number {
			return Math.max(minWidth, Math.min(maxWidth, metrics.width - margin));
		},
		maxBodyHeight(base: number): number {
			return popoverMaxBodyHeight(metrics.height, base);
		}
	};
}

export interface CapabilityHostLike {
	readonly registry?: { useOptional<T>(token: any): T | undefined };
}

/**
 * Resolves an optional capability from either the module context (`ctx.useOptional`)
 * or fallback host registry (`host.registry.useOptional`).
 */
export function useCapability<T>(
	getCtx: () => Pick<ModuleContext<any>, 'useOptional'> | null | undefined,
	getHost: (() => CapabilityHostLike | null | undefined) | null | undefined,
	capName: string
): { readonly value: T | undefined } {
	const resolved = $derived<T | undefined>(
		getCtx()?.useOptional<T>(capName) ?? getHost?.()?.registry?.useOptional<T>(capName)
	);
	return {
		get value() {
			return resolved;
		}
	};
}
