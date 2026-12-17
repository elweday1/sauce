import type {
	IpcActionMetaMap,
	IpcHandlerMap,
	ModuleBehavior,
	ModuleContext
} from '#host';
import { DevHudProfiler } from './profiler.svelte.ts';

let activeCtx: ModuleContext<Record<string, unknown>> | null = null;
let activeProfiler: DevHudProfiler | null = null;

export function getDevHudContext(): ModuleContext<Record<string, unknown>> | null {
	return activeCtx;
}

export function getDevHudProfiler(): DevHudProfiler | null {
	return activeProfiler;
}

const DEV_HUD_IPC_META: IpcActionMetaMap = {
	toggle: {
		label: 'Toggle Dev Profiler HUD',
		description: 'Show or hide the live GTK4 frame-budget and 0 Hz idle profiler overlay',
		bindable: true,
		phrases: ['toggle dev hud', 'toggle profiler hud', 'show fps hud']
	},
	open: {
		label: 'Open Dev Profiler HUD',
		description: 'Open the live Dev Profiler HUD and start frame/bus/proc sampling',
		bindable: true
	},
	close: {
		label: 'Close Dev Profiler HUD',
		description: 'Hide the Dev Profiler HUD and return sampling to 0 Hz idle',
		bindable: true
	},
	status: {
		label: 'Dev Profiler Status',
		description: 'Return current FPS, P95/max frame time, RSS MB, CPU %, and event-bus rates',
		bindable: false
	},
	reset: {
		label: 'Reset Dev Profiler Counters',
		description: 'Clear recorded frame history and event rate counters',
		bindable: false
	}
};

function requireProfiler(): DevHudProfiler {
	if (!activeProfiler) {
		throw new Error('Dev Profiler HUD is not active');
	}
	return activeProfiler;
}

function buildStatusPayload(p: DevHudProfiler): Record<string, unknown> {
	return {
		open: p.open,
		paused: p.paused,
		idleHealthy: p.idleHealthy,
		frameStats: p.frameStats,
		rssMb: p.rssMb,
		cpuPct: p.cpuPct,
		eventsPerSec: p.eventsPerSec,
		topTopics: p.topTopics
	};
}

function buildDevHudIpcHandlers(): IpcHandlerMap {
	return {
		toggle() {
			const p = requireProfiler();
			p.toggle();
			return buildStatusPayload(p);
		},
		open() {
			const p = requireProfiler();
			p.show();
			return buildStatusPayload(p);
		},
		close() {
			const p = requireProfiler();
			p.hide();
			return buildStatusPayload(p);
		},
		status() {
			const p = requireProfiler();
			return buildStatusPayload(p);
		},
		reset() {
			const p = requireProfiler();
			p.reset();
			return buildStatusPayload(p);
		}
	};
}

export const devHudModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./DevHudOverlay.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	probe: () => true,

	start(ctx: ModuleContext<Record<string, unknown>>) {
		activeCtx = ctx;
		const profiler = new DevHudProfiler(ctx);
		activeProfiler = profiler;

		const handlers = buildDevHudIpcHandlers();
		ctx.registerIpc?.(handlers, 'dev-hud', DEV_HUD_IPC_META);

		const offToggle = ctx.on('dev-hud:toggle', () => {
			profiler.toggle();
		});

		return () => {
			offToggle();
			profiler.stop();
			if (activeProfiler === profiler) activeProfiler = null;
			if (activeCtx === ctx) activeCtx = null;
		};
	},

	ipc() {
		return buildDevHudIpcHandlers();
	}
};

export default devHudModule;
