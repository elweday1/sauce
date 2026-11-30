/**
 * Native event-driven Unix Domain Socket IPC Server for `shell`, powered by `svelte-gjs/ipc`.
 *
 * Supports both `shell-ipc` CLI requests (`{ target, fn, args }`, `{ target: "__list__" }`)
 * AND live pub/sub topic streaming (`server.broadcast(topic, payload)`).
 */

import { getGI } from 'svelte-gjs';
import {
	createIpcServer,
	defaultRuntimeSocketPath,
	type IpcDispatcher as CoreIpcDispatcher,
	type IpcRequest as CoreIpcRequest
} from 'svelte-gjs/ipc';
import type { IpcDispatcher } from './dispatcher.js';

export interface IpcServerHandle {
	readonly socketPath: string;
	readonly active: boolean;
	broadcast<T = unknown>(topic: string, data: T): number;
	stop(): void;
}

export function resolveIpcSocketPath(): string {
	const GLib = getGI('GLib', '2.0');
	const explicit = GLib?.getenv?.('SHELL_IPC_SOCK');
	if (explicit) return String(explicit);
	return defaultRuntimeSocketPath('shell');
}

export function startIpcServer(dispatcher: IpcDispatcher, customPath?: string): IpcServerHandle {
	const socketPath = customPath || resolveIpcSocketPath();

	// Adapt shell's `{ target: '__list__' }` & `{ target, fn, args }` onto `svelte-gjs/ipc`
	const adaptedDispatcher: CoreIpcDispatcher = {
		register: (...args) => dispatcher.core.register(...args),
		unregister: (t) => dispatcher.core.unregister(t),
		hasTarget: (t) => dispatcher.core.hasTarget(t),
		listTargets: () => dispatcher.core.listTargets(),
		dispatch: async (raw: CoreIpcRequest | string) => {
			const parsed: CoreIpcRequest = typeof raw === 'string' ? JSON.parse(raw) : raw;
			if (parsed?.target === '__list__') {
				return { id: parsed.id, ok: true, result: dispatcher.list() };
			}
			if (parsed?.target && (parsed.fn || parsed.method)) {
				return dispatcher.dispatch({
					target: parsed.target,
					fn: String(parsed.fn ?? parsed.method),
					args: Array.isArray(parsed.args) ? parsed.args.map((a) => String(a)) : []
				});
			}
			return dispatcher.core.dispatch(parsed);
		}
	};

	const server = createIpcServer({ socketPath, dispatcher: adaptedDispatcher });
	server.start();

	return {
		socketPath,
		get active() {
			return server.running;
		},
		broadcast: (topic, data) => server.broadcast(topic, data),
		stop: () => server.stop()
	};
}
