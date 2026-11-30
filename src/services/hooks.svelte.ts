/**
 * Typed Shell Event & Hook Bus (`src/services/hooks.svelte.ts`).
 *
 * Keeps automation & cross-service reactions cleanly decoupled instead of scattering
 * hardcoded toggles across services:
 * - Code hooks: `shellHooks.on('fullscreen', ({ active }) => ..., 'fullscreen-auto-dnd')`
 * - Config hooks: `on "theme-changed" { run "z13ctl" "apply" "solid" ... }` in `~/.config/shell/config.kdl`
 */

import { getGI } from 'svelte-gjs';
import { shellConfig } from './config.svelte.ts';

export interface ShellHookEvents {
	fullscreen: { active: boolean; appId: string; title: string };
	resume: { timestamp: number };
	suspend: { timestamp: number };
	'theme-changed': { style: string; primary: string; secondary: string; isLight: boolean };
	'monitor-hotplug': { connectors: string[]; count: number };
	lock: { timestamp: number };
	unlock: { timestamp: number };
	'battery-low': { percentage: number; level: 'low' | 'urgent' | 'critical' };
	'power-source': { pluggedIn: boolean; percentage: number };
	'tablet-mode': { active: boolean; orientation: string };
	'timer-done': { label: string; kind: 'timer' | 'pomodoro' };
	'drive-event': { action: 'added' | 'removed' | 'mounted' | 'ejected'; label: string; mountPoint: string };
}

export type ShellHookEventName = keyof ShellHookEvents;

export const SHELL_HOOK_EVENT_NAMES: readonly ShellHookEventName[] = [
	'fullscreen',
	'resume',
	'suspend',
	'theme-changed',
	'monitor-hotplug',
	'lock',
	'unlock',
	'battery-low',
	'power-source',
	'tablet-mode',
	'timer-done',
	'drive-event'
];

interface RegisteredHook<K extends ShellHookEventName = ShellHookEventName> {
	id: string;
	handler: (payload: ShellHookEvents[K]) => void;
}

function buildHookEnv(event: ShellHookEventName, payload: Record<string, unknown>): Record<string, string> {
	const env: Record<string, string> = { SHELL_EVENT: event };
	for (const [k, v] of Object.entries(payload)) {
		if (v === null || v === undefined) continue;
		const key = `SHELL_${k.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()}`;
		env[key] = Array.isArray(v) ? v.join(',') : String(v);
	}
	return env;
}

function spawnUserHookCommand(argv: string[], envPatch: Record<string, string>): void {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.SubprocessLauncher || argv.length === 0) return;
	try {
		const expanded = argv.map((arg) =>
			arg.replace(/\$(SHELL_[A-Z0-9_]+)/g, (_, name) => envPatch[name] ?? '')
		);
		const launcher = new Gio.SubprocessLauncher({
			flags: Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
		});
		if (GLib?.get_environ) {
			for (const entry of GLib.get_environ()) {
				const eq = entry.indexOf('=');
				if (eq > 0) launcher.setenv(entry.slice(0, eq), entry.slice(eq + 1), true);
			}
		}
		for (const [k, v] of Object.entries(envPatch)) {
			launcher.setenv(k, v, true);
		}
		launcher.spawnv(expanded);
	} catch (err) {
		console.warn(`[shell/hooks] Failed to run user hook (${argv[0]}):`, err);
	}
}

export class ShellHookService {
	#listeners = new Map<ShellHookEventName, RegisteredHook<any>[]>();
	#seq = 0;

	on<K extends ShellHookEventName>(
		event: K,
		handler: (payload: ShellHookEvents[K]) => void,
		id?: string
	): () => void {
		const list = this.#listeners.get(event) ?? [];
		const hookId = id || `hook-${++this.#seq}`;
		const entry: RegisteredHook<K> = { id: hookId, handler };
		this.#listeners.set(event, [...list.filter((h) => h.id !== hookId), entry]);
		return () => {
			const cur = this.#listeners.get(event);
			if (!cur) return;
			this.#listeners.set(
				event,
				cur.filter((h) => h !== entry)
			);
		};
	}

	emit<K extends ShellHookEventName>(event: K, payload: ShellHookEvents[K]): void {
		const list = this.#listeners.get(event);
		if (list) {
			for (const entry of [...list]) {
				try {
					entry.handler(payload);
				} catch (err) {
					console.error(`[shell/hooks] Hook "${entry.id}" on "${event}" failed:`, err);
				}
			}
		}

		// Execute any user-configured `on "<event>" { run ... }` hooks from config.kdl
		const userHooks = shellConfig.current.hooks?.[event];
		if (userHooks && userHooks.length > 0) {
			const envPatch = buildHookEnv(event, payload as Record<string, unknown>);
			for (const cmd of userHooks) {
				spawnUserHookCommand(cmd, envPatch);
			}
		}
	}

	list(): Record<string, { builtin: string[]; configCommands: number }> {
		const out: Record<string, { builtin: string[]; configCommands: number }> = {};
		for (const ev of SHELL_HOOK_EVENT_NAMES) {
			out[ev] = {
				builtin: (this.#listeners.get(ev) ?? []).map((h) => h.id),
				configCommands: shellConfig.current.hooks?.[ev]?.length ?? 0
			};
		}
		return out;
	}
}

export const shellHooks = new ShellHookService();
