/**
 * Central shell bar visibility & popout popover controller registry (Svelte 5 reactive class).
 */

import { toast } from './toast.svelte.ts';

export type PopoutId =
	| 'dash'
	| 'control-center'
	| 'notifications'
	| 'processlist'
	| 'media'
	| 'weather'
	| 'prayer'
	| 'battery'
	| 'tray'
	| 'workspace-dock';

export interface PopoutController {
	open: (arg?: string) => void;
	close: () => void;
	isOpen: () => boolean;
}

export class PopoutsService {
	barVisible = $state(true);
	#registry = new Map<PopoutId, PopoutController>();

	register(id: PopoutId, controller: PopoutController): () => void {
		this.#registry.set(id, controller);
		return () => {
			if (this.#registry.get(id) === controller) this.#registry.delete(id);
		};
	}

	showBar() {
		this.barVisible = true;
	}

	hideBar() {
		this.closeAll();
		this.barVisible = false;
	}

	toggleBar(): boolean {
		if (this.barVisible) this.closeAll();
		this.barVisible = !this.barVisible;
		return this.barVisible;
	}

	closeAll(except?: PopoutId) {
		for (const [id, ctrl] of this.#registry) {
			if (id === except) continue;
			try {
				if (ctrl.isOpen()) ctrl.close();
			} catch {
				// ignore
			}
		}
	}

	open(id: PopoutId, arg?: string): boolean {
		const ctrl = this.#registry.get(id);
		if (!ctrl) return false;
		if (!this.barVisible) this.barVisible = true;
		toast.dismiss();
		this.closeAll(id);
		try {
			ctrl.open(arg);
			return true;
		} catch {
			return false;
		}
	}

	close(id: PopoutId): boolean {
		const ctrl = this.#registry.get(id);
		if (!ctrl) return false;
		try {
			ctrl.close();
			return true;
		} catch {
			return false;
		}
	}

	toggle(id: PopoutId, arg?: string): boolean {
		const ctrl = this.#registry.get(id);
		if (!ctrl) return false;
		try {
			if (ctrl.isOpen() && !arg) {
				ctrl.close();
				return false;
			}
			if (!this.barVisible) this.barVisible = true;
			this.closeAll(id);
			ctrl.open(arg);
			return true;
		} catch {
			return false;
		}
	}

	isOpen(id: PopoutId): boolean {
		try {
			return Boolean(this.#registry.get(id)?.isOpen());
		} catch {
			return false;
		}
	}

	registeredIds(): PopoutId[] {
		return Array.from(this.#registry.keys());
	}
}

export const popouts = new PopoutsService();
