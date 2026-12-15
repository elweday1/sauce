/**
 * Reactive config revision for Svelte surfaces.
 *
 * `ctx.config` is a plain object the host mutates in place on `host:setting-changed`, so
 * `$derived` blocks reading it never re-run. Call `useConfigRev(() => ctx)` during component
 * init and read `.value` inside `$derived` / `$effect` to re-evaluate whenever this module's
 * settings (or the whole config on profile switch) change.
 */
import type { ModuleContext } from '#host/types';

export function useConfigRev(getCtx: () => ModuleContext<any> | null | undefined): { readonly value: number } {
	let rev = $state(0);
	$effect(() => {
		const c = getCtx();
		if (!c) return;
		const bump = () => {
			rev += 1;
		};
		const offChanged = c.on('host:setting-changed', (ev) => {
			if (ev?.moduleId === c.id) bump();
		});
		const offApplied = c.on('host:config-applied', bump);
		return () => {
			offChanged?.();
			offApplied?.();
		};
	});
	return {
		get value() {
			return rev;
		}
	};
}
