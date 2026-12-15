/**
 * Module-local reactive state & async D-Bus power execution for `powermenu`
 * (`src/modules/powermenu/state.svelte.ts`).
 *
 * ZERO `systemctl` forks — uses `SessionContract` / `CompositorContract` with direct
 * async `org.freedesktop.login1` D-Bus fallbacks when optional providers are absent.
 */

import type { CompositorContract } from './deps.types.ts';
import type { InputModeContract } from './deps.types.ts';
import type { SessionContract } from './deps.types.ts';
import { callDbusMethod } from '#sys/dbus';
import type { ModuleContext } from '#host';
import { getSharedWmBusClient } from '#ui';

export type PowerActionId = 'lock' | 'suspend' | 'hibernate' | 'logout' | 'reboot' | 'poweroff';

export interface PowerInhibitorInfo {
	readonly what: string;
	readonly who: string;
	readonly why: string;
	readonly mode: string;
	readonly uid: number;
	readonly pid: number;
}

type Login1CanMethod = 'CanSuspend' | 'CanHibernate' | 'CanReboot' | 'CanPowerOff';

async function callLogin1Manager(method: 'Suspend' | 'Hibernate' | 'Reboot' | 'PowerOff'): Promise<void> {
	await callDbusMethod({
		bus: 'system',
		name: 'org.freedesktop.login1',
		path: '/org/freedesktop/login1',
		iface: 'org.freedesktop.login1.Manager',
		method,
		signature: '(b)',
		args: [true],
		timeoutMs: 4000
	});
}

async function probeLogin1Can(method: Login1CanMethod): Promise<boolean | null> {
	try {
		const res = await callDbusMethod<string>({
			bus: 'system',
			name: 'org.freedesktop.login1',
			path: '/org/freedesktop/login1',
			iface: 'org.freedesktop.login1.Manager',
			method,
			timeoutMs: 2000
		});
		if (typeof res !== 'string') return null;
		const norm = res.trim().toLowerCase();
		if (norm === 'no' || norm === 'na') return false;
		if (norm === 'yes' || norm === 'challenge') return true;
		return null;
	} catch {
		return null;
	}
}

async function listLogin1BlockInhibitors(): Promise<PowerInhibitorInfo[]> {
	try {
		const raw = await callDbusMethod<unknown>({
			bus: 'system',
			name: 'org.freedesktop.login1',
			path: '/org/freedesktop/login1',
			iface: 'org.freedesktop.login1.Manager',
			method: 'ListInhibitors',
			timeoutMs: 2000
		});
		const list = Array.isArray(raw) ? raw : [];
		const out: PowerInhibitorInfo[] = [];
		for (const item of list) {
			if (!Array.isArray(item) || item.length < 4) continue;
			const what = String(item[0] ?? '').trim();
			const who = String(item[1] ?? '').trim();
			const why = String(item[2] ?? '').trim();
			const mode = String(item[3] ?? '').trim().toLowerCase();
			if (mode !== 'block' || !who) continue;
			out.push({
				what,
				who,
				why: why || 'Active operation in progress',
				mode,
				uid: Number(item[4] ?? 0) || 0,
				pid: Number(item[5] ?? 0) || 0
			});
		}
		return out;
	} catch {
		return [];
	}
}

async function callLogin1SessionMethod(method: 'Lock' | 'Terminate'): Promise<void> {
	const sessionPath = await callDbusMethod<string>({
		bus: 'system',
		name: 'org.freedesktop.login1',
		path: '/org/freedesktop/login1',
		iface: 'org.freedesktop.login1.Manager',
		method: 'GetSessionByPID',
		signature: '(u)',
		args: [0],
		timeoutMs: 3000
	});
	if (typeof sessionPath === 'string' && sessionPath.startsWith('/')) {
		await callDbusMethod({
			bus: 'system',
			name: 'org.freedesktop.login1',
			path: sessionPath,
			iface: 'org.freedesktop.login1.Session',
			method,
			timeoutMs: 3000
		});
		return;
	}
	throw new Error(`Could not resolve active login1 session for ${method}`);
}

class PowerMenuStore {
	ctx = $state.raw<ModuleContext | null>(null);
	isOpen = $state(false);
	errorMessage = $state('');
	busyAction = $state<PowerActionId | null>(null);
	availability = $state<Record<PowerActionId, boolean>>({
		lock: true,
		suspend: true,
		hibernate: true,
		logout: true,
		reboot: true,
		poweroff: true
	});
	inhibitors = $state.raw<PowerInhibitorInfo[]>([]);
	#probeSeq = 0;
	#capabilitiesProbed = false;
	#capabilitiesProbing = false;
	#warmupTimer: ReturnType<typeof setTimeout> | null = null;

	bindContext(ctx: ModuleContext): () => void {
		this.ctx = ctx;
		const unsubLock = ctx.on('session:locked', (payload) => {
			if (
				payload &&
				typeof payload === 'object' &&
				(payload as { locked?: unknown }).locked === false
			) {
				return;
			}
			this.isOpen = false;
			this.busyAction = null;
			this.errorMessage = '';
		});
		// Warm up static login1 capability flags once in the background after boot
		// so opening the power menu NEVER blocks or fires 5 D-Bus/polkit calls.
		if (!this.#capabilitiesProbed && this.#warmupTimer === null) {
			this.#warmupTimer = setTimeout(() => {
				this.#warmupTimer = null;
				void this.#probeStaticCapabilitiesOnce();
			}, 2500);
		}
		return () => {
			if (this.#warmupTimer !== null) {
				clearTimeout(this.#warmupTimer);
				this.#warmupTimer = null;
			}
			unsubLock();
			this.isOpen = false;
			this.busyAction = null;
			this.errorMessage = '';
			if (this.ctx === ctx) this.ctx = null;
		};
	}

	getSession(explicitCtx?: ModuleContext): SessionContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<SessionContract>('session');
	}

	getCompositor(explicitCtx?: ModuleContext): CompositorContract | undefined {
		return getSharedWmBusClient(explicitCtx ?? this.ctx) as unknown as CompositorContract | undefined;
	}

	getInputMode(explicitCtx?: ModuleContext): InputModeContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<InputModeContract>('input-mode');
	}

	async #probeStaticCapabilitiesOnce(): Promise<void> {
		if (this.#capabilitiesProbed || this.#capabilitiesProbing) return;
		this.#capabilitiesProbing = true;
		try {
			const [canSuspend, canHibernate, canReboot, canPowerOff] = await Promise.all([
				probeLogin1Can('CanSuspend'),
				probeLogin1Can('CanHibernate'),
				probeLogin1Can('CanReboot'),
				probeLogin1Can('CanPowerOff')
			]);
			if (
				canSuspend !== null ||
				canHibernate !== null ||
				canReboot !== null ||
				canPowerOff !== null
			) {
				this.#capabilitiesProbed = true;
			}
			const next = {
				...this.availability,
				...(canSuspend !== null ? { suspend: canSuspend } : {}),
				...(canHibernate !== null ? { hibernate: canHibernate } : {}),
				...(canReboot !== null ? { reboot: canReboot } : {}),
				...(canPowerOff !== null ? { poweroff: canPowerOff } : {})
			};
			const changed = (Object.keys(next) as PowerActionId[]).some(
				(k) => next[k] !== this.availability[k]
			);
			if (changed) {
				this.availability = next;
			}
		} finally {
			this.#capabilitiesProbing = false;
		}
	}

	getInhibitorsForAction(id: PowerActionId): PowerInhibitorInfo[] {
		const relevantTokens =
			id === 'poweroff' || id === 'reboot' || id === 'logout'
				? ['shutdown']
				: id === 'suspend' || id === 'hibernate'
					? ['sleep']
					: [];
		if (relevantTokens.length === 0) return [];
		return this.inhibitors.filter((inh) => {
			const parts = inh.what
				.toLowerCase()
				.split(':')
				.map((s) => s.trim());
			return relevantTokens.some((tok) => parts.includes(tok));
		});
	}

	async refreshInhibitors(): Promise<void> {
		const seq = this.#probeSeq;
		const list = await listLogin1BlockInhibitors();
		if (seq === this.#probeSeq && this.isOpen) {
			this.inhibitors = list;
		}
	}

	open(): void {
		this.#probeSeq++;
		this.errorMessage = '';
		this.busyAction = null;
		this.inhibitors = [];
		this.isOpen = true;
		if (!this.#capabilitiesProbed && !this.#capabilitiesProbing) {
			// Defer past enter animation so opening is 100% instant
			if (this.#warmupTimer !== null) {
				clearTimeout(this.#warmupTimer);
			}
			this.#warmupTimer = setTimeout(() => {
				this.#warmupTimer = null;
				void this.#probeStaticCapabilitiesOnce();
			}, 250);
		}
	}

	close(): void {
		this.#probeSeq++;
		this.isOpen = false;
		this.busyAction = null;
		this.errorMessage = '';
	}

	clearError(): void {
		this.errorMessage = '';
	}

	toggle(): boolean {
		if (this.isOpen) this.close();
		else this.open();
		return this.isOpen;
	}

	async executeAction(id: PowerActionId, explicitCtx?: ModuleContext): Promise<void> {
		if (this.busyAction !== null) return;
		if (this.availability[id] === false) {
			this.errorMessage = `${id} is not supported on this system`;
			return;
		}
		const activeCtx = explicitCtx ?? this.ctx;
		const session = this.getSession(explicitCtx);
		const compositor = this.getCompositor(explicitCtx);
		const seq = this.#probeSeq;
		this.errorMessage = '';
		this.busyAction = id;

		try {
			switch (id) {
				case 'lock':
					activeCtx?.emit('lock:request', { source: 'powermenu' });
					if (!activeCtx?.hasCapability?.('session-lock')) {
						await callLogin1SessionMethod('Lock');
					}
					break;

				case 'suspend':
					if (session) await session.suspend();
					else await callLogin1Manager('Suspend');
					break;

				case 'hibernate':
					if (session) await session.hibernate();
					else await callLogin1Manager('Hibernate');
					break;

				case 'logout':
					if (compositor?.session) {
						await compositor.session.quit();
					} else if (session) {
						await session.logout();
					} else {
						await callLogin1SessionMethod('Terminate');
					}
					break;

				case 'reboot':
					if (session) await session.reboot();
					else await callLogin1Manager('Reboot');
					break;

				case 'poweroff':
					if (session) await session.powerOff();
					else await callLogin1Manager('PowerOff');
					break;
			}
			if (this.busyAction === id) this.busyAction = null;
			if (seq === this.#probeSeq) this.close();
		} catch (err) {
			if (this.busyAction === id) this.busyAction = null;
			if (seq === this.#probeSeq && this.isOpen) {
				this.errorMessage = err instanceof Error ? err.message : `Failed to execute ${id}`;
			}
		}
	}
}

export const powerMenuStore = new PowerMenuStore();
