import type { PresentationMode } from '#host';
import { getContext, setContext } from 'svelte';
import type { ViewHeader } from './glance.svelte.ts';

const PRESENTATION_CTX = Symbol('sauce:presentation');
const EMBEDDED_CHROME_CTX = Symbol('sauce:embedded-chrome');
const VIEW_HEADER_SINK_CTX = Symbol('sauce:view-header-sink');

/** Provides the active surface presentation mode to descendant UI components. */
export function providePresentation(mode: PresentationMode): void {
	setContext(PRESENTATION_CTX, mode);
}

/** Reads the nearest ancestor presentation mode, falling back to `fallback` (`'popover'`). */
export function usePresentation(fallback: PresentationMode = 'popover'): PresentationMode {
	return getContext<PresentationMode | undefined>(PRESENTATION_CTX) ?? fallback;
}

/** Receives the `ViewHeader` a hosted view publishes (`null` when it unmounts). */
export type ViewHeaderSink = (header: ViewHeader | null) => void;

/** Marks descendant `PanelShell` surfaces as embedded inside a host container that owns outer chrome/header. */
export function provideEmbeddedChrome(chromeless: boolean, headerSink?: ViewHeaderSink): void {
	setContext(EMBEDDED_CHROME_CTX, chromeless);
	if (headerSink) setContext(VIEW_HEADER_SINK_CTX, headerSink);
}

/** Returns `true` when the nearest ancestor host already owns outer card chrome and header. */
export function useEmbeddedChrome(): boolean {
	return getContext<boolean | undefined>(EMBEDDED_CHROME_CTX) ?? false;
}

/** The host's header sink, when the host renders the view header itself. */
export function useViewHeaderSink(): ViewHeaderSink | null {
	return getContext<ViewHeaderSink | undefined>(VIEW_HEADER_SINK_CTX) ?? null;
}
