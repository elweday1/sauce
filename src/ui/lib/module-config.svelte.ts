import type { ModuleContext } from '#host';

export interface NumberOpts {
	min?: number;
	max?: number;
	round?: boolean;
}

export interface ModuleConfigHandle<T extends Record<string, unknown>> {
	/** Reactive revision; bumps on every setting change / config apply for this module. */
	readonly revision: number;
	/** Raw value: camelCase key first, then kebab-case, then the default. */
	get<K extends keyof T & string>(key: K): T[K];
	/** Finite number, optionally rounded/clamped; falls back to the default when invalid. */
	number<K extends keyof T & string>(key: K, opts?: NumberOpts): number;
	boolean<K extends keyof T & string>(key: K): boolean;
	string<K extends keyof T & string>(key: K): string;
}

const kebab = (key: string): string => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/**
 * Rune-based module config reader. Resolves camelCase then kebab-case keys from `ctx.config`,
 * falls back to `defaults`, and re-evaluates inside `$derived`/`$effect` when this module's
 * settings change or a config is applied. Subscriptions live for `ctx.scope`.
 * Call once from `start()`.
 */
export function useModuleConfig<T extends Record<string, unknown>>(
	ctx: ModuleContext<any>,
	defaults: T,
	onChange?: (key: string | null) => void
): ModuleConfigHandle<T> {
	let revision = $state(0);
	ctx.scope.add(
		ctx.on('host:setting-changed', (ev: any) => {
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
	const raw = (key: string): unknown => {
		void revision;
		const cfg = (ctx.config ?? {}) as Record<string, unknown>;
		return cfg[key] ?? cfg[kebab(key)] ?? (defaults as Record<string, unknown>)[key];
	};
	const handle: ModuleConfigHandle<T> = {
		get revision() {
			return revision;
		},
		get: (key) => raw(key) as any,
		number: (key, opts = {}) => {
			let n = Number(raw(key));
			if (!Number.isFinite(n)) n = Number((defaults as any)[key]);
			if (opts.round) n = Math.round(n);
			if (opts.min !== undefined) n = Math.max(opts.min, n);
			if (opts.max !== undefined) n = Math.min(opts.max, n);
			return n;
		},
		boolean: (key) => Boolean(raw(key)),
		string: (key) => String(raw(key) ?? '')
	};
	return handle;
}

/**
 * Reactive config revision for Svelte surfaces.
 *
 * `ctx.config` is mutated in place on `host:setting-changed`, so `$derived` blocks reading it
 * won't re-run unless they read `.value`. Call `useConfigRev(() => ctx)` during component init.
 */
export function useConfigRev(
	getCtx: () => ModuleContext<any> | null | undefined
): { readonly value: number } {
	let rev = $state(0);
	$effect(() => {
		const c = getCtx();
		if (!c) return;
		const bump = () => {
			rev += 1;
		};
		const offChanged = c.on('host:setting-changed', (ev: any) => {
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

export interface ConfigRevisionHandle {
	/** Read inside `$derived` / `$effect` so config-derived values re-evaluate on live setting changes. */
	configRevision(): number;
	/** Manually bump the revision (e.g. from `useModuleConfig`'s `onChange`). */
	bumpConfigRevision(): void;
	/** Subscribe to `host:setting-changed` (this module) and `host:config-applied` for `ctx.scope`. */
	watchModuleConfig(ctx: ModuleContext<any>, onChange?: (key: string | null) => void): void;
}

/**
 * Creates a module-scoped reactive config revision counter replacing per-module `config-rev.svelte.ts`.
 */
export function createConfigRevision(): ConfigRevisionHandle {
	let revision = $state(0);
	return {
		configRevision: () => revision,
		bumpConfigRevision: () => {
			revision += 1;
		},
		watchModuleConfig: (ctx, onChange) => {
			ctx.scope.add(
				ctx.on('host:setting-changed', (ev: any) => {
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
	};
}
