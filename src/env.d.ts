/// <reference types="svelte" />
/// <reference path="../node_modules/svelte-gjs/types/gtk-elements.d.ts" />
/// <reference path="../node_modules/svelte-gjs/types/css.d.ts" />

declare module 'cairo' {
	export class LinearGradient {
		constructor(x0: number, y0: number, x1: number, y1: number);
		addColorStopRGBA(offset: number, r: number, g: number, b: number, a: number): void;
	}
	const Cairo: {
		LinearGradient: typeof LinearGradient;
		[key: string]: unknown;
	};
	export default Cairo;
}

declare module 'gi://*' {
	const mod: any;
	export default mod;
}
