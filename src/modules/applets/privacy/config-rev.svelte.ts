import type { ModuleContext } from '#host';

/** Reactive revision bumped whenever one of this module's owned settings (or the whole config) changes. */
let revision = $state(0);

/** Read inside `$derived` / `$effect` so config-derived values re-evaluate on live setting changes. */
export function configRevision(): number {
	return revision;
}

/**
 * Subscribes to `host:setting-changed` (filtered to this module) and `host:config-applied`
 * (profile switch / config reload) for the lifetime of `ctx.scope`, and invokes `onChange`
 * after the reactive revision is bumped. Call once from `start()`.
 */
export function watchModuleConfig(ctx: ModuleContext<any>, onChange?: (key: string | null) => void): void {
	ctx.scope.add(
		ctx.on('host:setting-changed', (ev) => {
			if (ev?.moduleId !== ctx.id) return;
			revision += 1;
			onChange?.(ev.key ?? null);
		})
	);
	ctx.scope.add(
		ctx.on('host:config-applied', () => {
			revision += 1;
			onChange?.(null);
		})
	);
}
