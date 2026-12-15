import type { PresentationMode } from '#host';
import { getContext, setContext } from 'svelte';

const PRESENTATION_CTX = Symbol('sauce:presentation');

/** Provides the active surface presentation mode to descendant UI components. */
export function providePresentation(mode: PresentationMode): void {
	setContext(PRESENTATION_CTX, mode);
}

/** Reads the nearest ancestor presentation mode, falling back to `fallback` (`'popover'`). */
export function usePresentation(fallback: PresentationMode = 'popover'): PresentationMode {
	return getContext<PresentationMode | undefined>(PRESENTATION_CTX) ?? fallback;
}
