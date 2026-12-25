/**
 * Structured logging helpers for the `src/ui` core layer.
 *
 * Routes errors through GJS `globalThis.logError` when available (preserving GError
 * stack traces in journald) and falls back cleanly to `console.error` / `console.warn`
 * in headless Node.js / test environments.
 */

export function logUiError(tag: string, message: string, err?: unknown): void {
	const prefix = tag ? `[${tag}] ${message}` : message;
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
		// sauce-lint-allow core/no-console-or-print: Layer-2 structured UI logger sink
		console.error(prefix, err);
	} else {
		// sauce-lint-allow core/no-console-or-print: Layer-2 structured UI logger sink
		console.error(prefix);
	}
}

export function logUiWarn(tag: string, message: string, detail?: unknown): void {
	const prefix = tag ? `[${tag}] ${message}` : message;
	if (detail !== undefined) {
		// sauce-lint-allow core/no-console-or-print: Layer-2 structured UI logger sink
		console.warn(prefix, detail);
	} else {
		// sauce-lint-allow core/no-console-or-print: Layer-2 structured UI logger sink
		console.warn(prefix);
	}
}
