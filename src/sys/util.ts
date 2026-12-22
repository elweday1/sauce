/**
 * Shared low-level runtime utilities (`#sys/util`).
 *
 * Pure TypeScript, zero GTK/Svelte/host dependencies — safe for any module or worker.
 */

/** Collects cleanup callbacks and disposes them safely (idempotent, error-tolerant). */
export class DisposerBag {
	readonly #items = new Set<() => void>();

	add(fn: (() => void) | null | undefined): () => void {
		if (!fn) return () => {};
		this.#items.add(fn);
		return () => {
			this.#items.delete(fn);
			try {
				fn();
			} catch {
				// ignore
			}
		};
	}

	timeout(ms: number, fn: () => void): () => void {
		let fired = false;
		const timer = setTimeout(() => {
			fired = true;
			this.#items.delete(cancel);
			fn();
		}, ms);
		const cancel = () => {
			this.#items.delete(cancel);
			if (!fired) {
				fired = true;
				clearTimeout(timer);
			}
		};
		this.#items.add(cancel);
		return cancel;
	}

	timeoutSeconds(seconds: number, fn: () => void): () => void {
		return this.timeout(seconds * 1000, fn);
	}

	dispose(): void {
		for (const fn of [...this.#items]) {
			this.#items.delete(fn);
			try {
				fn();
			} catch {
				// ignore
			}
		}
	}
}

/** Combines an optional parent `AbortSignal` with a millisecond timeout signal. */
export function withTimeoutSignal(
	parent: AbortSignal | null | undefined,
	timeoutMs: number
): AbortSignal {
	const timeoutSig = AbortSignal.timeout(timeoutMs);
	if (!parent || typeof AbortSignal.any !== 'function') {
		return parent ?? timeoutSig;
	}
	return AbortSignal.any([parent, timeoutSig]);
}

/** Computes a fast, deterministic 32-bit FNV-1a hash as an 8-character lowercase hex string. */
export function fnv1aHex(input: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Shallow equality check for `Record<string, boolean>` maps. */
export function boolMapsEqual(
	a: Record<string, boolean>,
	b: Record<string, boolean>
): boolean {
	if (a === b) return true;
	const keysA = Object.keys(a);
	const keysB = Object.keys(b);
	if (keysA.length !== keysB.length) return false;
	for (const k of keysA) {
		if (a[k] !== b[k]) return false;
	}
	return true;
}

/** Converts an `[r, g, b]` tuple (normalized `0..1` or byte `0..255`) to `#rrggbb`. */
export function rgbFloatsToHex(rgb: readonly number[]): string | null {
	if (!Array.isArray(rgb) || rgb.length < 3) return null;
	const clampByte = (v: number): number => {
		if (!Number.isFinite(v)) return 0;
		const scaled =
			v <= 1.0 && rgb.every((c) => c >= 0 && c <= 1.0) ? Math.round(v * 255) : Math.round(v);
		return Math.max(0, Math.min(255, scaled));
	};
	const r = clampByte(Number(rgb[0]));
	const g = clampByte(Number(rgb[1]));
	const b = clampByte(Number(rgb[2]));
	return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}
