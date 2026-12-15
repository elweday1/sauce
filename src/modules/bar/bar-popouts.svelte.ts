/**
 * Per-Monitor Popouts & Shared Popover Host Registry (`src/modules/bar/bar-popouts.svelte.ts`).
 *
 * Fixes P0 multi-monitor clobber & hotplug unplug bugs:
 * - Every popout controller and `SharedPopoverHost` is keyed by `(popoutId, monitorKey)`
 *   so mounting monitor B never overwrites monitor A and unplugging monitor B never deletes
 *   monitor A's registration.
 * - `open(id, subpage?)` deterministically targets `compositor?.focusedOutput?.name` and
 *   falls back to the first registered monitor when compositor focus is unavailable.
 */

import type { CompositorContract } from './deps.types.ts';

export interface PopoutController {
	open: (subpage?: string, anchorWidget?: any) => void;
	close: () => void;
	isOpen: () => boolean;
}

export interface SharedPopoverHostController {
	open: (submoduleId: string, subpage?: string, anchorWidget?: any) => boolean;
	close: (immediateUnmount?: boolean) => void;
	isOpen: () => boolean;
	getActiveId: () => string | null;
	getActiveSubpage: () => string | null;
	wasRecentlyAutohideClosed?: (id: string, windowMs?: number) => boolean;
}

export interface ActivePopoutSnapshot {
	readonly popoutId: string;
	readonly subpage: string | null;
	readonly monitorKey: string;
}

export interface OpenPopoutOptions {
	monitorKey?: string | null;
	anchorWidget?: any;
	fromHoverScrub?: boolean;
}

export class BarPopoutsRegistry {
	barVisible = $state(true);
	/** Reactive map of `monitorKey -> currently open popout snapshot` for pill active states & auto-hide hold. */
	activeByMonitor = $state<Record<string, ActivePopoutSnapshot | null>>({});

	#controllers = new Map<string, Map<string, PopoutController>>();
	#hosts = new Map<string, SharedPopoverHostController>();
	#monitorOrder: string[] = [];
	#compositor: CompositorContract | null = null;
	#lastHoverScrub: { monitorKey: string; popoutId: string; at: number } | null = null;

	setCompositor(compositor: CompositorContract | null): void {
		this.#compositor = compositor;
	}

	#trackMonitor(monitorKey: string): void {
		if (!this.#monitorOrder.includes(monitorKey)) {
			this.#monitorOrder.push(monitorKey);
		}
	}

	#pruneMonitorIfUnused(monitorKey: string): void {
		if (this.#hosts.has(monitorKey)) return;
		for (const byMon of this.#controllers.values()) {
			if (byMon.has(monitorKey)) return;
		}
		const idx = this.#monitorOrder.indexOf(monitorKey);
		if (idx >= 0) this.#monitorOrder.splice(idx, 1);
		if (monitorKey in this.activeByMonitor) {
			const next = { ...this.activeByMonitor };
			delete next[monitorKey];
			this.activeByMonitor = next;
		}
	}

	/** Registers a monitor's single shared lazy popover host (`SharedPopoverHost`). */
	registerHost(monitorKey: string, host: SharedPopoverHostController): () => void {
		const key = monitorKey || 'default';
		this.#hosts.set(key, host);
		this.#trackMonitor(key);
		return () => {
			if (this.#hosts.get(key) === host) {
				this.#hosts.delete(key);
				this.#pruneMonitorIfUnused(key);
			}
		};
	}

	/** Registers a standalone popout controller scoped to `(popoutId, monitorKey)`. */
	register(popoutId: string, monitorKey: string, controller: PopoutController): () => void {
		const key = monitorKey || 'default';
		let byMon = this.#controllers.get(popoutId);
		if (!byMon) {
			byMon = new Map();
			this.#controllers.set(popoutId, byMon);
		}
		byMon.set(key, controller);
		this.#trackMonitor(key);

		return () => {
			const currentMap = this.#controllers.get(popoutId);
			if (currentMap && currentMap.get(key) === controller) {
				currentMap.delete(key);
				if (currentMap.size === 0) {
					this.#controllers.delete(popoutId);
				}
				this.#pruneMonitorIfUnused(key);
			}
		};
	}

	/** Updates reactive open/closed tracking for a monitor (invoked by `SharedPopoverHost` & controllers). */
	notifyState(monitorKey: string, popoutId: string | null, subpage: string | null = null): void {
		const key = monitorKey || 'default';
		const prev = this.activeByMonitor[key];
		if (!popoutId) {
			if (!prev) return;
			this.activeByMonitor = { ...this.activeByMonitor, [key]: null };
			return;
		}
		if (prev && prev.popoutId === popoutId && prev.subpage === subpage) return;
		this.activeByMonitor = {
			...this.activeByMonitor,
			[key]: { popoutId, subpage, monitorKey: key }
		};
	}

	/** Resolves which monitor should receive a popout command. */
	resolveTargetMonitor(preferredMonitorKey?: string | null): string | null {
		if (preferredMonitorKey) {
			if (
				this.#hosts.has(preferredMonitorKey) ||
				this.#monitorOrder.includes(preferredMonitorKey)
			) {
				return preferredMonitorKey;
			}
		}

		const focusedName = this.#compositor?.focusedOutput?.name;
		if (focusedName) {
			if (this.#hosts.has(focusedName) || this.#monitorOrder.includes(focusedName)) {
				return focusedName;
			}
			// Match EDID-prefixed keys ending with `:<connector>`
			const suffixMatch = this.#monitorOrder.find((k) => k.endsWith(`:${focusedName}`));
			if (suffixMatch) return suffixMatch;
		}

		return this.#monitorOrder[0] ?? null;
	}

	showBar(): void {
		this.barVisible = true;
	}

	hideBar(): void {
		this.closeAll();
		this.barVisible = false;
	}

	toggleBar(): boolean {
		if (this.barVisible) {
			this.closeAll();
			this.barVisible = false;
		} else {
			this.barVisible = true;
		}
		return this.barVisible;
	}

	/** Closes every open popout across all monitors except an optional exempt `(monitorKey, popoutId)`. */
	closeAll(except?: { monitorKey?: string; popoutId?: string; keepHost?: boolean }): void {
		if (!except) {
			this.#lastHoverScrub = null;
		}
		for (const [monKey, host] of this.#hosts) {
			if (
				except?.monitorKey === monKey &&
				(except.keepHost || !except.popoutId || host.getActiveId() === except.popoutId)
			) {
				continue;
			}
			try {
				if (host.isOpen()) host.close();
			} catch {
				// ignore destroyed widget
			}
			this.notifyState(monKey, null);
		}

		for (const [popoutId, byMon] of this.#controllers) {
			for (const [monKey, ctrl] of byMon) {
				if (except?.monitorKey === monKey && except?.popoutId === popoutId) continue;
				try {
					if (ctrl.isOpen()) ctrl.close();
				} catch {
					// ignore
				}
				if (this.activeByMonitor[monKey]?.popoutId === popoutId) {
					this.notifyState(monKey, null);
				}
			}
		}
	}

	/** Opens `popoutId` (with optional `subpage`) on the resolved monitor. */
	open(popoutId: string, subpage?: string, opts: OpenPopoutOptions = {}): boolean {
		const targetKey = this.resolveTargetMonitor(opts.monitorKey);
		if (!targetKey) return false;

		if (!this.barVisible) {
			this.barVisible = true;
		}

		const explicitCtrl = this.#controllers.get(popoutId)?.get(targetKey);
		const host = this.#hosts.get(targetKey);

		// Close any popouts open on other monitors or standalone controllers,
		// while keeping the target monitor's SharedPopoverHost open for seamless switching!
		this.closeAll({
			monitorKey: targetKey,
			popoutId,
			keepHost: !explicitCtrl && Boolean(host)
		});

		if (explicitCtrl) {
			try {
				explicitCtrl.open(subpage, opts.anchorWidget);
				this.notifyState(targetKey, popoutId, subpage ?? null);
				this.#lastHoverScrub = opts.fromHoverScrub
					? { monitorKey: targetKey, popoutId, at: Date.now() }
					: null;
				return true;
			} catch {
				return false;
			}
		}

		if (!host) return false;
		try {
			const ok = host.open(popoutId, subpage, opts.anchorWidget);
			if (ok) {
				this.notifyState(targetKey, popoutId, subpage ?? null);
				this.#lastHoverScrub = opts.fromHoverScrub
					? { monitorKey: targetKey, popoutId, at: Date.now() }
					: null;
			}
			return ok;
		} catch {
			return false;
		}
	}

	/** Closes a specific popout or all popouts on the specified (or all) monitor(s). */
	close(popoutId?: string, monitorKey?: string | null): boolean {
		let closedAny = false;
		this.#lastHoverScrub = null;

		const targetKeys = monitorKey ? [monitorKey] : [...this.#monitorOrder];
		for (const monKey of targetKeys) {
			if (popoutId) {
				const ctrl = this.#controllers.get(popoutId)?.get(monKey);
				if (ctrl) {
					try {
						ctrl.close();
						closedAny = true;
					} catch {
						// ignore
					}
					if (this.activeByMonitor[monKey]?.popoutId === popoutId) {
						this.notifyState(monKey, null);
					}
				}
				const host = this.#hosts.get(monKey);
				if (host && host.getActiveId() === popoutId && host.isOpen()) {
					try {
						host.close();
						closedAny = true;
					} catch {
						// ignore
					}
					this.notifyState(monKey, null);
				}
			} else {
				const host = this.#hosts.get(monKey);
				if (host && host.isOpen()) {
					try {
						host.close();
						closedAny = true;
					} catch {
						// ignore
					}
					this.notifyState(monKey, null);
				}
				for (const [ctrlId, byMon] of this.#controllers) {
					const ctrl = byMon.get(monKey);
					if (ctrl && ctrl.isOpen()) {
						try {
							ctrl.close();
							closedAny = true;
						} catch {
							// ignore
						}
						if (this.activeByMonitor[monKey]?.popoutId === ctrlId) {
							this.notifyState(monKey, null);
						}
					}
				}
			}
		}

		return closedAny;
	}

	/** Toggles `popoutId` on the resolved monitor; switches directly to `subpage` if a new subpage is requested. */
	toggle(popoutId: string, subpage?: string, opts: OpenPopoutOptions = {}): boolean {
		const targetKey = this.resolveTargetMonitor(opts.monitorKey);
		if (!targetKey) return false;

		const current = this.activeByMonitor[targetKey];
		const isSameOpen =
			this.isOpen(popoutId, targetKey) &&
			(!subpage || current?.subpage === subpage);

		if (isSameOpen) {
			if (
				this.#lastHoverScrub &&
				this.#lastHoverScrub.monitorKey === targetKey &&
				this.#lastHoverScrub.popoutId === popoutId &&
				Date.now() - this.#lastHoverScrub.at <= 450
			) {
				this.#lastHoverScrub = null;
				return true;
			}
			this.#lastHoverScrub = null;
			this.close(popoutId, targetKey);
			return false;
		}
		const host = this.#hosts.get(targetKey);
		if (host?.wasRecentlyAutohideClosed?.(popoutId, 120)) {
			return false;
		}
		return this.open(popoutId, subpage, { ...opts, monitorKey: targetKey });
	}

	/** Returns `true` if `popoutId` is currently open on `monitorKey` (or any monitor when omitted). */
	isOpen(popoutId: string, monitorKey?: string | null): boolean {
		const keys = monitorKey ? [monitorKey] : [...this.#monitorOrder];
		for (const key of keys) {
			const ctrl = this.#controllers.get(popoutId)?.get(key);
			if (ctrl) {
				try {
					if (ctrl.isOpen()) return true;
				} catch {
					// ignore
				}
			}
			const host = this.#hosts.get(key);
			if (host && host.getActiveId() === popoutId) {
				try {
					if (host.isOpen()) return true;
				} catch {
					// ignore
				}
			}
		}
		return false;
	}

	/** Returns `true` if ANY popout is currently open on `monitorKey` (or any monitor when omitted). */
	hasAnyOpen(monitorKey?: string | null): boolean {
		if (monitorKey) {
			return Boolean(this.activeByMonitor[monitorKey]);
		}
		return Object.values(this.activeByMonitor).some(Boolean);
	}

	/** Snapshot of registered monitors and open popouts for IPC `bar status`. */
	snapshot(): {
		barVisible: boolean;
		monitors: string[];
		active: ActivePopoutSnapshot[];
	} {
		const active = Object.values(this.activeByMonitor).filter(
			(s): s is ActivePopoutSnapshot => Boolean(s)
		);
		return {
			barVisible: this.barVisible,
			monitors: [...this.#monitorOrder],
			active
		};
	}

	reset(): void {
		this.closeAll();
		this.#lastHoverScrub = null;
		this.#controllers.clear();
		this.#hosts.clear();
		this.#monitorOrder.length = 0;
		this.#compositor = null;
		this.activeByMonitor = {};
		this.barVisible = true;
	}
}

export const barPopouts = new BarPopoutsRegistry();
