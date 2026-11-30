/**
 * Shell IPC Dispatcher — built on `svelte-gjs/ipc` (`createIpcDispatcher`).
 *
 * Compatible with `shell-ipc call <target> <fn> [args...]` and `shell-ipc list`.
 */

import {
	createIpcDispatcher as createCoreIpcDispatcher,
	type IpcDispatcher as CoreIpcDispatcher,
	type IpcRequest as CoreIpcRequest,
	type IpcResponse
} from 'svelte-gjs/ipc';

export type IpcHandler = (...args: string[]) => unknown | Promise<unknown>;
export type IpcTargetMap = Record<string, Record<string, IpcHandler>>;

export interface IpcRequest {
	target: string;
	fn: string;
	args?: string[];
}

export type { IpcResponse };

export interface IpcDispatcher {
	readonly core: CoreIpcDispatcher;
	list(): Record<string, string[]>;
	dispatch(req: IpcRequest): Promise<IpcResponse>;
}

export function createIpcDispatcher(targets: IpcTargetMap): IpcDispatcher {
	const core = createCoreIpcDispatcher();
	for (const [name, handlers] of Object.entries(targets)) {
		const wrapped: Record<string, (...args: unknown[]) => unknown> = {};
		for (const [fnName, handler] of Object.entries(handlers)) {
			wrapped[fnName] = async (...args: unknown[]) => {
				const res = await handler(...args.map((a) => String(a)));
				return res === undefined ? 'ok' : res;
			};
		}
		core.register(name, wrapped);
	}

	function list(): Record<string, string[]> {
		const out: Record<string, string[]> = {};
		for (const info of core.listTargets()) {
			out[info.target] = info.methods;
		}
		return out;
	}

	async function dispatch(req: IpcRequest): Promise<IpcResponse> {
		const targetName = String(req?.target ?? '').trim();
		const fnName = String(req?.fn ?? '').trim();
		if (targetName === '__list__') {
			return { ok: true, result: list() };
		}
		if (!targetName) {
			return { ok: false, error: 'Missing IPC target' };
		}
		if (!core.hasTarget(targetName)) {
			const avail = core
				.listTargets()
				.map((t) => t.target)
				.join(', ');
			return { ok: false, error: `Unknown target "${targetName}". Available: ${avail}` };
		}
		if (!fnName) {
			const methods = list()[targetName]?.join(', ') ?? '';
			return {
				ok: false,
				error: `Missing function for target "${targetName}". Available: ${methods}`
			};
		}

		const coreReq: CoreIpcRequest = {
			target: targetName,
			method: fnName,
			args: Array.isArray(req?.args) ? req.args.map((a) => String(a)) : []
		};
		const resp = await core.dispatch(coreReq);
		if (!resp.ok && resp.code === 'UNKNOWN_METHOD') {
			const methods = list()[targetName]?.join(', ') ?? '';
			return {
				ok: false,
				error: `Unknown function "${targetName}.${fnName}". Available: ${methods}`
			};
		}
		return resp;
	}

	return { core, list, dispatch };
}
