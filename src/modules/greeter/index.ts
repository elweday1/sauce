/**
 * Headless Boot Greeter Module (`src/modules/greeter/index.ts`).
 *
 * Owns zero standalone surface/stylesheet: all auth UI lives in `lock`, and
 * `greeter` plugs into `lock`'s `session-lock` widget host as the active
 * `LockSessionProvider` + registers its hosted Compositor/Session Chooser &
 * Account widgets.
 */

import { readTextFileSync } from '#host/env';
import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { env } from '#sys/desktop';
import type { LockWidgetHostContract, LockWidgetSlot } from '#ui';
import { greeterController } from './greeter-controller.svelte.ts';

/** Root-owned snapshot of the user's greeter settings written by `setup.sh` (greetd user cannot read `~/.config`). */
export const GREETER_SETTINGS_CACHE = '/var/cache/shell-greeter/greeter.json';

function seedFromSyncedSettings(ctx: ModuleContext): void {
	try {
		if (env.get('SHELL_GREETER') !== '1') return;
		const raw = readTextFileSync(GREETER_SETTINGS_CACHE);
		if (!raw) return;
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		const cfg = ctx.config as Record<string, unknown>;
		if (typeof parsed.defaultSession === 'string' && cfg.defaultSession === undefined) {
			cfg.defaultSession = parsed.defaultSession.trim().slice(0, 128);
		}
		for (const key of ['showHostname', 'showPowerActions'] as const) {
			if (typeof parsed[key] === 'boolean' && cfg[key] === undefined) cfg[key] = parsed[key];
		}
	} catch {
		// optional synced cache
	}
}

export const greeterState: { ctx: ModuleContext | null } = {
	ctx: null
};

const HOSTED_SLOTS: readonly LockWidgetSlot[] = [
	'identity',
	'before-capsule',
	'below-capsule',
	'after-auth'
];

export const greeterModule: ModuleBehavior = {
	style: () => import('./style.css').then((m) => m.default),

	settings: defineSettings({
		moduleId: 'greeter',
		page: 'security-privacy/screen-security',
		groups: [
			{
				id: 'greeter-login',
				page: 'security-privacy/screen-security',
				title: 'Boot Login Screen (greetd)',
				description:
					'Applies to the login screen shown at boot. It runs as a separate system user, so changes are copied to it when you run `sauce module setup greeter install`',
				order: 30,
				fields: [
					owned.text('defaultSession', '', {
						label: 'Default Session Command',
						description:
							'Wayland session pre-selected on the login screen, by name or command (leave blank to use the last session)',
						icon: 'login',
						placeholder: 'sauce-compositor',
						keywords: [
							'greeter',
							'greetd',
							'session',
							'login',
							'boot',
							'niri',
							'sway',
							'hyprland',
							'default session',
							'login screen'
						]
					}),
					owned.toggle('showHostname', true, {
						label: 'Show Hostname Pill',
						description: 'Display the machine hostname in the greeter top bar',
						icon: 'computer',
						keywords: ['greeter', 'hostname', 'login', 'login screen', 'computer name', 'machine name']
					}),
					owned.toggle('showPowerActions', true, {
						label: 'Allow Power Actions on Login Screen',
						description: 'Show suspend, reboot, and shut down buttons before login',
						icon: 'power_settings_new',
						keywords: ['greeter', 'power', 'reboot', 'shutdown', 'suspend', 'login', 'login screen']
					})
				]
			}
		]
	}),

	async start(ctx: ModuleContext) {
		greeterState.ctx = ctx;
		seedFromSyncedSettings(ctx);

		const isGreeterProcess =
			env.get('SHELL_GREETER') === '1' ||
			env.get('SHELL_GREETER_DEMO') === '1' ||
			Boolean(String(env.get('GREETD_SOCK') ?? '').trim());

		if (!isGreeterProcess) {
			// Loaded inside desktop settings only — stay completely headless & idle.
			return () => {
				if (greeterState.ctx === ctx) greeterState.ctx = null;
			};
		}

		const host = ctx.useOptional<LockWidgetHostContract>('session-lock');
		const widgetMod = await import('./GreeterWidgets.svelte');
		const GreeterWidgets = widgetMod.default;

		greeterController.start(ctx);
		const disposers: Array<() => void> = [];
		if (host) {
			disposers.push(host.registerProvider(greeterController));
			for (const slot of HOSTED_SLOTS) {
				disposers.push(
					host.registerWidget({
						id: `greeter:${slot}`,
						slot,
						order: 10,
						component: GreeterWidgets,
						getProps: () => ({ slot, controller: greeterController })
					})
				);
			}
		}

		return () => {
			for (const dispose of disposers) dispose();
			greeterController.stop();
			if (greeterState.ctx === ctx) greeterState.ctx = null;
		};
	}
};

export default greeterModule;
