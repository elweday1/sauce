/**
 * Native Shell Power Menu modal state service (Svelte 5 reactive class).
 */

import { shouldAutoOpen } from '../lib/theme.js';

export class PowerMenuService {
	isOpen = $state(false);

	constructor() {
		if (shouldAutoOpen('powermenu')) {
			setTimeout(() => {
				this.isOpen = true;
			}, 450);
		}
	}

	open() {
		this.isOpen = true;
	}

	close() {
		this.isOpen = false;
	}

	toggle() {
		this.isOpen = !this.isOpen;
	}
}

export const powerMenu = new PowerMenuService();
