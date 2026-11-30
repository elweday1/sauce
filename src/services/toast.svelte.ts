/**
 * Floating Shell Toast Service — transient info / warning / error feedback pills (Svelte 5 reactive class).
 */

import { shouldAutoOpen } from '../lib/theme.js';

export type ToastLevel = 'info' | 'warn' | 'error';

export interface ToastItem {
	id: number;
	level: ToastLevel;
	title: string;
	body: string;
	icon: string;
}

export class ToastService {
	current = $state<ToastItem | null>(null);
	#nextId = 1;
	#timer: ReturnType<typeof setTimeout> | null = null;

	constructor() {
		if (shouldAutoOpen('toast')) {
			setTimeout(() => this.show('info', 'Screenshot saved', 'Copied region to clipboard', 0), 450);
		}
	}

	show(level: ToastLevel, title: string, body = '', durationMs = 2800) {
		const icon = level === 'error' ? 'error' : level === 'warn' ? 'warning' : 'info';
		this.current = { id: this.#nextId++, level, title, body, icon };
		if (this.#timer) clearTimeout(this.#timer);
		if (durationMs > 0) {
			this.#timer = setTimeout(() => {
				this.current = null;
				this.#timer = null;
			}, durationMs);
		}
	}

	info(title: string, body = '', durationMs = 2600) {
		this.show('info', title, body, durationMs);
	}

	warn(title: string, body = '', durationMs = 3200) {
		this.show('warn', title, body, durationMs);
	}

	error(title: string, body = '', durationMs = 4000) {
		this.show('error', title, body, durationMs);
	}

	dismiss() {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = null;
		}
		this.current = null;
	}
}

export const toast = new ToastService();
