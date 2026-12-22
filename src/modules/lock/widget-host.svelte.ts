/**
 * Lock Screen Widget & Session Provider Host (`src/modules/lock/widget-host.svelte.ts`).
 *
 * Implements `#ui`'s `LockWidgetHostContract` using Svelte 5 runes so `lock` owns
 * the authentication screen UI while plugin modules like `greeter` attach solely
 * through the `'session-lock'` capability with zero cross-module imports.
 */

import type {
	LockSessionProvider,
	LockWidgetHostContract,
	LockWidgetSlot,
	LockWidgetSpec
} from '#ui';

export type { LockSessionProvider, LockWidgetHostContract, LockWidgetSlot, LockWidgetSpec };

export class LockWidgetHost implements LockWidgetHostContract {
	#widgets = $state<LockWidgetSpec[]>([]);
	#provider = $state.raw<LockSessionProvider | null>(null);

	get provider(): LockSessionProvider | null {
		return this.#provider;
	}

	widgetsFor(slot: LockWidgetSlot): readonly LockWidgetSpec[] {
		return this.#widgets
			.filter((w) => w.slot === slot)
			.sort((a, b) => (a.order ?? 50) - (b.order ?? 50));
	}

	registerWidget(spec: LockWidgetSpec): () => void {
		this.#widgets = [...this.#widgets.filter((w) => w.id !== spec.id), spec];
		return () => {
			this.#widgets = this.#widgets.filter((w) => w.id !== spec.id);
		};
	}

	registerProvider(provider: LockSessionProvider): () => void {
		this.#provider = provider;
		return () => {
			if (this.#provider === provider) {
				this.#provider = null;
			}
		};
	}
}

export const lockHost = new LockWidgetHost();
