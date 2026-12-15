/**
 * Standalone Pure-JS Svelte 5 Compiler Entrypoint (`dist/svelte-compiler.js`).
 *
 * Lazily imported by the host ONLY when a userspace drop-in module contains
 * raw `.svelte` / `.ts` / `.svelte.ts` sources without a cached compiled bundle.
 */

export { compile, compileModule } from 'svelte/compiler';
