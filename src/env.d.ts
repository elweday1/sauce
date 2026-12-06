/// <reference types="svelte" />
/// <reference path="./gtk/types/gtk-elements.d.ts" />

declare module '*.css' {
	const css: string;
	export default css;
}

declare module 'cairo' {
	export class LinearGradient {
		constructor(x0: number, y0: number, x1: number, y1: number);
		addColorStopRGBA(offset: number, r: number, g: number, b: number, a: number): void;
	}
	export class RadialGradient {
		constructor(cx0: number, cy0: number, radius0: number, cx1: number, cy1: number, radius1: number);
		addColorStopRGBA(offset: number, r: number, g: number, b: number, a: number): void;
	}
	const Cairo: {
		LinearGradient: typeof LinearGradient;
		RadialGradient: typeof RadialGradient;
		Operator: Record<string, any>;
		[key: string]: unknown;
	};
	export default Cairo;
}

declare module 'system' {
	export function gc(): void;
	export function exit(code: number): never;
	export const programInvocationName: string;
	export const programPath: string | null;
	export const version: number;
	const System: {
		gc(): void;
		exit(code: number): never;
		programInvocationName: string;
		programPath: string | null;
		version: number;
	};
	export default System;
}

declare module 'gi://*' {
	const mod: any;
	export default mod;
}

declare module 'svelte/internal/client';

declare module '#modules/catalog' {
	import type { ModuleLoader } from '#host';
	export function registerModules(
		loader: Pick<ModuleLoader, 'registerModule' | 'registerModules'>
	): void;
	export function registerBuiltinModules(
		loader: Pick<ModuleLoader, 'registerBuiltinModule' | 'registerBuiltinModules'>
	): void;
	export const BUILTIN_MODULE_IDS: readonly string[];
}
