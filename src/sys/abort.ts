import { getGI } from '#gtk';
import { FsError } from './types.ts';

export function throwIfAborted(signal?: AbortSignal, target = ''): void {
	if (signal?.aborted) {
		throw new FsError('EABORTED', target, 'Operation aborted', signal.reason);
	}
}

export function isAbortError(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false;
	const name = (err as { name?: unknown }).name;
	const code = (err as { code?: unknown }).code;
	const msg = String((err as { message?: unknown }).message ?? err).toLowerCase();
	return (
		name === 'AbortError' ||
		code === 'ABORT_ERR' ||
		code === 'EABORTED' ||
		msg.includes('cancelled') ||
		msg.includes('aborted')
	);
}

/**
 * Bridges a standard Web `AbortSignal` to a `Gio.Cancellable` in GJS runtimes.
 */
export function bindAbortToCancellable(signal?: AbortSignal): {
	cancellable: any;
	dispose: () => void;
} {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.Cancellable) {
		return { cancellable: null, dispose: () => {} };
	}

	const cancellable = new Gio.Cancellable();
	if (!signal) {
		return { cancellable, dispose: () => {} };
	}

	const onAbort = () => {
		try {
			cancellable.cancel();
		} catch {
			// ignore
		}
	};

	if (signal.aborted) {
		onAbort();
		return { cancellable, dispose: () => {} };
	}

	signal.addEventListener('abort', onAbort, { once: true });
	return {
		cancellable,
		dispose: () => signal.removeEventListener('abort', onAbort)
	};
}

/**
 * Retrieves a Node.js built-in module via `process.getBuiltinModule` without introducing
 * a static `node:*` bundler import.
 */
export function getNodeBuiltin<T = any>(specifier: string): T | null {
	const proc = (globalThis as Record<string, any>).process;
	if (typeof proc?.getBuiltinModule === 'function') {
		try {
			return (proc.getBuiltinModule(specifier) as T) ?? null;
		} catch {
			return null;
		}
	}
	return null;
}
