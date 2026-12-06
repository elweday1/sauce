/**
 * Standalone Boot Greeter Module (`src/modules/greeter/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 */

import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';

export const greeterState: { ctx: ModuleContext | null } = {
	ctx: null
};

export const greeterModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./GreeterView.svelte')
	},

	style: () => import('#ui').then((m) => m.authScreenCss),

	settings: defineSettings({
		moduleId: 'greeter',
		page: 'security-privacy/screen-security',
		groups: [
			{
				id: 'greeter-login',
				page: 'security-privacy/screen-security',
				title: 'Boot Greeter (greetd)',
				order: 30,
				fields: [
					owned.text('defaultSession', '', {
						label: 'Default Session Command',
						description: 'Preferred Wayland session pre-selected on boot (leave blank for last used)',
						icon: 'login',
						placeholder: 'niri-session',
						keywords: ['greeter', 'greetd', 'session', 'login', 'boot', 'niri']
					}),
					owned.toggle('showHostname', true, {
						label: 'Show Hostname Pill',
						description: 'Display the machine hostname in the greeter top bar',
						icon: 'computer',
						keywords: ['greeter', 'hostname', 'login']
					}),
					owned.toggle('showPowerActions', true, {
						label: 'Allow Power Actions on Login Screen',
						description: 'Show suspend, reboot, and shut down buttons before login',
						icon: 'power_settings_new',
						keywords: ['greeter', 'power', 'reboot', 'shutdown', 'login']
					})
				]
			}
		]
	}),

	start(ctx: ModuleContext) {
		greeterState.ctx = ctx;
		return () => {
			if (greeterState.ctx === ctx) greeterState.ctx = null;
		};
	}
};

export default greeterModule;
