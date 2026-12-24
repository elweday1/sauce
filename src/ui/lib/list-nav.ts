/**
 * Unified keyboard cursor / roving selection handler for lists, menus, switchers, and panels.
 */

export interface ListNavKeyEvent {
	readonly key: string;
	readonly ctrlKey?: boolean;
	readonly altKey?: boolean;
	readonly metaKey?: boolean;
	readonly shiftKey?: boolean;
	preventDefault?: () => void;
}

export interface ListNavOptions {
	readonly getCount: () => number;
	readonly getIndex: () => number;
	readonly setIndex: (index: number) => void;
	readonly orientation?: 'vertical' | 'horizontal' | 'both';
	readonly wrap?: boolean;
	readonly pageSize?: number;
	readonly onCommit?: (index: number) => void;
	readonly onCancel?: () => void;
}

export interface ListNavController {
	/** Clamps current index into `[0, count - 1]` (or `-1` when empty). */
	clamp(): number;
	/** Moves active index by `delta` respecting `wrap`. */
	move(delta: number): number;
	/** Handles a keyboard event; returns `true` when consumed. */
	handleKey(ev: ListNavKeyEvent): boolean;
}

export function createListNav(opts: ListNavOptions): ListNavController {
	const orientation = opts.orientation ?? 'vertical';
	const wrap = opts.wrap ?? true;
	const pageSize = opts.pageSize ?? 8;

	const clamp = (): number => {
		const count = Math.max(0, Math.floor(opts.getCount()));
		if (count === 0) {
			opts.setIndex(-1);
			return -1;
		}
		const raw = opts.getIndex();
		const next = raw < 0 ? 0 : raw >= count ? count - 1 : raw;
		if (next !== raw) opts.setIndex(next);
		return next;
	};

	const move = (delta: number): number => {
		const count = Math.max(0, Math.floor(opts.getCount()));
		if (count === 0) {
			opts.setIndex(-1);
			return -1;
		}
		const cur = opts.getIndex();
		let next: number;
		if (cur < 0) {
			next = delta >= 0 ? 0 : count - 1;
		} else if (wrap) {
			next = (cur + delta + count * Math.ceil(Math.abs(delta) / count + 1)) % count;
		} else {
			next = Math.max(0, Math.min(count - 1, cur + delta));
		}
		opts.setIndex(next);
		return next;
	};

	const handleKey = (ev: ListNavKeyEvent): boolean => {
		const k = ev.key;
		const allowV = orientation === 'vertical' || orientation === 'both';
		const allowH = orientation === 'horizontal' || orientation === 'both';

		if (k === 'Escape' && opts.onCancel) {
			ev.preventDefault?.();
			opts.onCancel();
			return true;
		}

		if (k === 'Enter' && opts.onCommit) {
			const idx = clamp();
			if (idx >= 0) {
				ev.preventDefault?.();
				opts.onCommit(idx);
				return true;
			}
			return false;
		}

		if ((allowV && k === 'ArrowDown') || (allowH && k === 'ArrowRight')) {
			ev.preventDefault?.();
			move(1);
			return true;
		}

		if ((allowV && k === 'ArrowUp') || (allowH && k === 'ArrowLeft')) {
			ev.preventDefault?.();
			move(-1);
			return true;
		}

		if (k === 'Home') {
			const count = Math.max(0, Math.floor(opts.getCount()));
			ev.preventDefault?.();
			opts.setIndex(count > 0 ? 0 : -1);
			return true;
		}

		if (k === 'End') {
			const count = Math.max(0, Math.floor(opts.getCount()));
			ev.preventDefault?.();
			opts.setIndex(count > 0 ? count - 1 : -1);
			return true;
		}

		if (allowV && k === 'PageDown') {
			ev.preventDefault?.();
			move(pageSize);
			return true;
		}

		if (allowV && k === 'PageUp') {
			ev.preventDefault?.();
			move(-pageSize);
			return true;
		}

		return false;
	};

	return { clamp, move, handleKey };
}
