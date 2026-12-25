/**
 * Structured logging helpers for the `src/gtk` core layer.
 *
 * Routes errors through GJS `globalThis.logError` when available (preserving GError
 * stack traces in journald) and falls back cleanly to `console.error` / `console.warn`
 * in headless Node.js / test environments.
 */

export function logGtkError(tag: string, message: string, err?: unknown): void {
	const prefix = `[${tag}] ${message}`;
	const g = globalThis as Record<string, unknown>;
	if (err !== undefined && typeof g.logError === 'function') {
		try {
			(g.logError as (error: unknown, msg: string) => void)(err, prefix);
			return;
		} catch {
			// Fall back to console.error if logError rejects the payload
		}
	}
	if (err !== undefined) {
		console.error(prefix, err);
	} else {
		console.error(prefix);
	}
}

export function logGtkWarn(tag: string, message: string, detail?: unknown): void {
	const prefix = `[${tag}] ${message}`;
	if (detail !== undefined) {
		console.warn(prefix, detail);
	} else {
		console.warn(prefix);
	}
}

export function logGtkInfo(tag: string, message: string, detail?: unknown): void {
	const prefix = `[${tag}] ${message}`;
	if (detail !== undefined) {
		console.log(prefix, detail);
	} else {
		console.log(prefix);
	}
}
