/**
 * Standalone MaterialGlass Showcase Module
 * (`src/modules/material-glass/index.ts`).
 *
 * Exposes IPC:
 *   sauce call material-glass toggle
 *   sauce call material-glass show
 *   sauce call material-glass hide
 *   sauce call material-glass scene <toolbar|media>
 *   sauce call material-glass backdrop <scene|dots>
 *   sauce call material-glass tab <0..3>
 *   sauce call material-glass play
 *   sauce call material-glass status
 */

import { createModuleSlot, type ModuleBehavior, type ModuleContext } from '#host';
import {
	createMaterialGlassStageController,
	type MaterialGlassBackdrop,
	type MaterialGlassScene,
	type MaterialGlassStageController
} from './glass-renderer.ts';

const slot = createModuleSlot<Record<string, unknown>>();
let stage: MaterialGlassStageController | null = null;
let open = false;
const listeners = new Set<(open: boolean) => void>();

export function getMaterialGlassController(): MaterialGlassStageController {
	if (!stage) stage = createMaterialGlassStageController();
	return stage;
}

export function isMaterialGlassOpen(): boolean {
	return open;
}

export function setMaterialGlassOpen(next: boolean): void {
	open = next;
	for (const fn of listeners) fn(open);
}

export function subscribeMaterialGlassOpen(fn: (open: boolean) => void): () => void {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
}

export const materialGlassModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./MaterialGlassOverlay.svelte').then((m) => m.default)
	},
	start(ctx: ModuleContext) {
		slot.set(ctx);
		return () => {
			stage?.dispose();
			stage = null;
			setMaterialGlassOpen(false);
			listeners.clear();
			slot.set(null);
		};
	},
	ipc: () => ({
		toggle() {
			setMaterialGlassOpen(!open);
			return { ok: true, open, ...getMaterialGlassController().getState() };
		},
		show() {
			setMaterialGlassOpen(true);
			return { ok: true, open, ...getMaterialGlassController().getState() };
		},
		hide() {
			setMaterialGlassOpen(false);
			return { ok: true, open, ...getMaterialGlassController().getState() };
		},
		scene(args?: any) {
			const name = typeof args === 'string' ? args : args?.[0];
			const next: MaterialGlassScene = name === 'media' ? 'media' : 'toolbar';
			const ctrl = getMaterialGlassController();
			ctrl.setScene(next);
			return { ok: true, open, ...ctrl.getState() };
		},
		backdrop(args?: any) {
			const mode = typeof args === 'string' ? args : args?.[0];
			const next: MaterialGlassBackdrop = mode === 'dots' ? 'dots' : 'scene';
			const ctrl = getMaterialGlassController();
			ctrl.setBackdrop(next);
			return { ok: true, open, ...ctrl.getState() };
		},
		tab(args?: any) {
			const idx = typeof args === 'string' || typeof args === 'number' ? args : args?.[0];
			const ctrl = getMaterialGlassController();
			ctrl.selectTab(Number(idx ?? 0) || 0);
			return { ok: true, open, ...ctrl.getState() };
		},
		play() {
			const ctrl = getMaterialGlassController();
			ctrl.togglePlay();
			return { ok: true, open, ...ctrl.getState() };
		},
		status() {
			return { ok: true, open, ...getMaterialGlassController().getState() };
		}
	})
};

export default materialGlassModule;
