/**
 * Standalone Power Menu Module (`src/modules/powermenu/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 */

import type { ModuleBehavior, ModuleContext } from '#host';
import { powerMenuStore } from './state.svelte.ts';

function watchPowerMenuFields(
	fields: readonly (keyof typeof powerMenuStore)[],
	onChange: () => void
): () => void {
	const restores: Array<() => void> = [];
	const proto = Object.getPrototypeOf(powerMenuStore) as object | null;
	for (const key of fields) {
		const ownDesc = Object.getOwnPropertyDescriptor(powerMenuStore, key);
		const protoDesc = proto ? Object.getOwnPropertyDescriptor(proto, key) : undefined;
		if (protoDesc && protoDesc.configurable && (protoDesc.get || protoDesc.set)) {
			Object.defineProperty(powerMenuStore, key, {
				configurable: true,
				enumerable: protoDesc.enumerable,
				...(protoDesc.get ? { get: () => protoDesc.get!.call(powerMenuStore) } : {}),
				...(protoDesc.set
					? {
							set: (value: unknown) => {
								protoDesc.set!.call(powerMenuStore, value);
								onChange();
							}
						}
					: {})
			});
			restores.push(() => {
				if (ownDesc) Object.defineProperty(powerMenuStore, key, ownDesc);
				else Reflect.deleteProperty(powerMenuStore, key);
			});
		} else if (ownDesc && ownDesc.configurable && 'value' in ownDesc && ownDesc.writable) {
			let current = ownDesc.value;
			Object.defineProperty(powerMenuStore, key, {
				configurable: true,
				enumerable: ownDesc.enumerable,
				get: () => current,
				set: (value: unknown) => {
					current = value;
					onChange();
				}
			});
			restores.push(() => Object.defineProperty(powerMenuStore, key, ownDesc));
		}
	}
	return () => {
		for (let i = restores.length - 1; i >= 0; i--) restores[i]!();
	};
}

export const powermenuModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./PowerMenuOverlay.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	start(ctx: ModuleContext) {
		const syncSurface = () => {
			ctx.setSurfaceActive?.(powerMenuStore.isOpen || powerMenuStore.busyAction !== null);
		};
		const unbind = powerMenuStore.bindContext(ctx);
		const unwatch = watchPowerMenuFields(['isOpen', 'busyAction'], syncSurface);
		const offOpen = ctx.on('powermenu:open', () => {
			powerMenuStore.open();
		});
		const offClose = ctx.on('powermenu:close', () => {
			powerMenuStore.close();
		});
		const offCloseAll = ctx.on('surface:close-all', () => {
			powerMenuStore.close();
		});
		const offToggle = ctx.on('powermenu:toggle', () => {
			powerMenuStore.toggle();
		});
		syncSurface();
		return () => {
			offOpen();
			offClose();
			offCloseAll();
			offToggle();
			unwatch();
			unbind();
		};
	},

	ipc() {
		return {
			open() {
				powerMenuStore.open();
				return { open: true };
			},

			close() {
				powerMenuStore.close();
				return { open: false };
			},

			toggle() {
				const open = powerMenuStore.toggle();
				return { open };
			},

			status() {
				return {
					open: powerMenuStore.isOpen
				};
			}
		};
	}
};

export default powermenuModule;
