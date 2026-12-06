import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gsk from 'gi://Gsk?version=4.0';
import GObject from 'gi://GObject?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import Pango from 'gi://Pango?version=1.0';
import PangoCairo from 'gi://PangoCairo?version=1.0';
import Graphene from 'gi://Graphene?version=1.0';
import Gtk4LayerShell from 'gi://Gtk4LayerShell?version=1.0';
import System from 'system';
import { getLayerShell, registerGINamespace, runApp } from '#gtk';
import { computeAnchoredPosition } from '../anchoring.ts';
import LabApp from './LabApp.svelte';
import { labState } from './lab-state.svelte.ts';

function registerLabGI(): void {
	registerGINamespace('Gtk', Gtk);
	registerGINamespace('Adw', Adw);
	registerGINamespace('Gdk', Gdk);
	registerGINamespace('Gsk', Gsk);
	registerGINamespace('GObject', GObject);
	registerGINamespace('GLib', GLib);
	registerGINamespace('Gio', Gio);
	registerGINamespace('Pango', Pango);
	registerGINamespace('PangoCairo', PangoCairo);
	registerGINamespace('Graphene', Graphene);
	registerGINamespace('Gtk4LayerShell', Gtk4LayerShell);
}

function resolveFontsDirs(): string[] {
	const candidates: string[] = [];
	try {
		const prog = System.programPath;
		if (prog) {
			const dir = GLib.path_get_dirname(prog);
			candidates.push(`${GLib.path_get_dirname(dir)}/assets/fonts`, `${dir}/assets/fonts`);
		}
		const cwd = GLib.get_current_dir();
		if (cwd) {
			candidates.push(`${cwd}/assets/fonts`);
		}
	} catch {
		// ignore
	}
	return candidates.filter((d) => GLib.file_test(d, GLib.FileTest.IS_DIR));
}

registerLabGI();

const argv = Array.isArray((globalThis as any).ARGV) ? ((globalThis as any).ARGV as string[]) : [];
const smoke = argv.includes('--smoke');
const windowOnly = argv.includes('--window-only');
const openPanel = argv.find((a) => a.startsWith('--open='))?.slice('--open='.length) ?? '';
const modeArg = argv.find((a) => a.startsWith('--mode='))?.slice('--mode='.length) ?? '';

labState.smokeMode = smoke;
labState.syncPopupAnimFromDisk();

if (modeArg === 'xdg' || modeArg === 'corner') {
	labState.setPanelMode(modeArg);
}

runApp(LabApp, {
	applicationId: 'dev.sauce.KitLab',
	adwaita: false,
	flags: Gio.ApplicationFlags.NON_UNIQUE,
	argv: [],
	layerShell: true,
	blur: true,
	blurRadius: 14,
	popoverBlurRadius: 18,
	fontDirs: resolveFontsDirs(),
	hold: true,
	props: {
		windowOnly,
		smoke
	},
	onMounted: async (_mounted, app) => {
		if (!smoke) {
			if (openPanel === 'left' || openPanel === 'center' || openPanel === 'right') {
				setTimeout(() => {
					if (openPanel === 'left') labState.leftPopoverOpen = true;
					else if (openPanel === 'center') labState.centerPopoverOpen = true;
					else if (openPanel === 'right') labState.rightPopoverOpen = true;
				}, 400);
			}
			return;
		}
		try {
			const ls = getLayerShell();
			// Exercise theme compilation + Floating UI math under GJS before reporting smoke telemetry
			labState.setTheme('brutalist');
			labState.setMotion('instant');
			const brutalCssBytes = labState.appliedTheme.cssBytes;
			labState.setTheme('glass');
			labState.setMotion('smooth');

			const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

			if (windowOnly) {
				const tabs = ['palette', 'displays', 'telemetry', 'controls', 'studio'] as const;
				for (const tab of tabs) {
					labState.activeTab = tab;
					await sleep(80);
				}
				labState.showToast('Smoke ok');
				await sleep(80);
				labState.dismissToast();
				await sleep(80);

				console.log(
					JSON.stringify({
						poc: 'sauce-kit-lab-window',
						ok: true,
						tabsTested: tabs.length,
						glassCssBytes: labState.appliedTheme.cssBytes,
						brutalCssBytes
					})
				);

				setTimeout(() => {
					app?.quit?.();
				}, 40);
				return;
			}

			const anchorCheck = await computeAnchoredPosition({
				reference: { x: 1800, y: 6, width: 96, height: 42 },
				floatingSize: { width: 320, height: 240 },
				workarea: { x: 0, y: 0, width: 1920, height: 1080 },
				placement: 'bottom-end',
				offsetPx: 8,
				padding: 14
			});

			await sleep(150);

			// Exercise immediate sibling handoff across all 3 complex bar KitPopovers
			labState.centerPopoverOpen = true;
			await sleep(200);
			labState.leftPopoverOpen = true;
			await sleep(180);
			labState.wifiExpanded = true;
			await sleep(140);
			labState.rightPopoverOpen = true;
			await sleep(180);
			labState.rightPopoverOpen = false;
			await sleep(220);

			console.log(
				JSON.stringify({
					poc: 'sauce-kit-lab',
					ok: true,
					layerShellActive: Boolean(ls),
					glassCssBytes: labState.appliedTheme.cssBytes,
					brutalCssBytes,
					anchorCheck
				})
			);

			setTimeout(() => {
				app?.quit?.();
			}, 40);
		} catch (err) {
			console.error('[kit-lab smoke FAILED]', err);
			try {
				app?.quit?.();
			} catch {
				// ignore
			}
			System.exit(1);
		}
	}
});
