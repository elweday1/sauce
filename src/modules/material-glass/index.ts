/**
 * Standalone MaterialGlass GTK4/GSK Showcase Module
 * (`src/modules/material-glass/index.ts`).
 *
 * Exposes IPC:
 *   sauce call material-glass toggle
 *   sauce call material-glass show
 *   sauce call material-glass hide
 *   sauce call material-glass scene <toolbar|media>
 *   sauce call material-glass backdrop <scene|dots>
 *   sauce call material-glass status
 */

import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import { createModuleSlot, type ModuleBehavior, type ModuleContext } from '#host';
import {
	createMaterialGlassStageWidget,
	type MaterialGlassBackdrop,
	type MaterialGlassScene,
	type MaterialGlassStageController
} from './glass-renderer.js';

const slot = createModuleSlot<Record<string, unknown>>();
let win: any = null;
let stage: MaterialGlassStageController | null = null;
let open = false;

function ensureWindow(): any {
	if (win) return win;
	if (!Gtk?.Window) return null;

	stage = createMaterialGlassStageWidget();
	win = new Gtk.Window({
		title: 'MaterialGlass Stage',
		default_width: 480,
		default_height: 180,
		resizable: false,
		decorated: true
	});
	win.set_child(stage.widget);
	win.connect('close-request', () => {
		open = false;
		win.set_visible(false);
		return true;
	});

	if (Gtk.EventControllerKey) {
		const key = new Gtk.EventControllerKey();
		key.connect('key-pressed', (_c: any, keyval: number) => {
			if (keyval === (Gdk?.KEY_Escape ?? 65307)) {
				open = false;
				win?.set_visible(false);
				return true;
			}
			return false;
		});
		win.add_controller(key);
	}
	return win;
}

function setOpen(next: boolean): void {
	open = next;
	const w = ensureWindow();
	if (!w) return;
	w.set_visible(next);
	if (next) w.present?.();
}

export const materialGlassModule: ModuleBehavior = {
	start(ctx: ModuleContext) {
		slot.set(ctx);
		return () => {
			stage?.dispose();
			stage = null;
			try {
				win?.destroy?.();
			} catch {
				// ignore
			}
			win = null;
			open = false;
			slot.set(null);
		};
	},
	ipc: () => ({
		toggle() {
			setOpen(!open);
			return { ok: true, open, ...(stage?.getState() ?? {}) };
		},
		show() {
			setOpen(true);
			return { ok: true, open, ...(stage?.getState() ?? {}) };
		},
		hide() {
			setOpen(false);
			return { ok: true, open, ...(stage?.getState() ?? {}) };
		},
		scene(args?: any) {
			const name = typeof args === 'string' ? args : args?.[0];
			const next: MaterialGlassScene = name === 'media' ? 'media' : 'toolbar';
			if (!stage) ensureWindow();
			stage?.setScene(next);
			return { ok: true, open, ...(stage?.getState() ?? {}) };
		},
		backdrop(args?: any) {
			const mode = typeof args === 'string' ? args : args?.[0];
			const next: MaterialGlassBackdrop = mode === 'dots' ? 'dots' : 'scene';
			if (!stage) ensureWindow();
			stage?.setBackdrop(next);
			return { ok: true, open, ...(stage?.getState() ?? {}) };
		},
		tab(args?: any) {
			const idx = typeof args === 'string' || typeof args === 'number' ? args : args?.[0];
			if (!stage) ensureWindow();
			stage?.selectTab(Number(idx ?? 0) || 0);
			return { ok: true, open, ...(stage?.getState() ?? {}) };
		},
		play() {
			if (!stage) ensureWindow();
			stage?.togglePlay();
			return { ok: true, open, ...(stage?.getState() ?? {}) };
		},
		status() {
			return { ok: true, open, ...(stage?.getState() ?? {}) };
		}
	})
};

export default materialGlassModule;
