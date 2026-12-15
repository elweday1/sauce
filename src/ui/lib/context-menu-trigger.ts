/**
 * Trigger attachment helper for `ContextMenu` and `DBusMenuPopover` (`src/ui/lib/context-menu-trigger.ts`).
 *
 * Binds touch `longPress` (`Gtk.GestureLongPress`), mouse secondary right-click
 * (`Gtk.GestureClick` button 3), AND keyboard `Menu` / `Shift+F10` (`Gtk.EventControllerKey`)
 * onto any GTK4 trigger widget with clean `SignalScope` teardown.
 */

import { getGI, longPress, safeRemoveController, setup, SignalScope, type GtkAttachment } from '#gtk';
import type { ContextMenuApi } from './types.ts';

export interface ContextMenuTriggerOptions {
	/** Enable touch/pointer long-press to open the context menu (default `true`). */
	enableLongPress?: boolean;
	/** Enable secondary mouse button (right-click) to open the context menu (default `true`). */
	enableRightClick?: boolean;
	/** Enable keyboard `Menu` and `Shift+F10` shortcuts to open the context menu (default `true`). */
	enableKeyboard?: boolean;
	/** Optional `Gtk.GestureLongPress` delay factor (e.g. `0.8` = 20% faster). */
	delayFactor?: number;
}

/**
 * Composable `{@attach contextMenuTrigger(() => ctxMenu)}` attachment binding
 * touch `longPress`, right-click (`button === 3`), and keyboard `Menu` / `Shift+F10`
 * onto any trigger widget.
 */
export function contextMenuTrigger(
	getApi: () => ContextMenuApi | null | undefined,
	options: ContextMenuTriggerOptions = {}
): GtkAttachment {
	const enableLongPress = options.enableLongPress ?? true;
	const enableRightClick = options.enableRightClick ?? true;
	const enableKeyboard = options.enableKeyboard ?? true;

	return setup((widget: any, node: any) => {
		const scope = new SignalScope();

		if (enableLongPress) {
			const lpAttach = longPress({
				touchOnly: true,
				delayFactor: options.delayFactor,
				onPressed: () => {
					getApi()?.open();
				}
			});
			const cleanupLp = lpAttach(node);
			if (typeof cleanupLp === 'function') scope.add(cleanupLp);
		}

		if (enableRightClick) {
			const Gtk = getGI('Gtk', '4.0');
			if (Gtk?.GestureClick && typeof widget.add_controller === 'function') {
				const click = new Gtk.GestureClick({ button: 3 });
				scope.connect(click, 'released', (g: any) => {
					g.set_state?.(Gtk.EventSequenceState?.CLAIMED ?? 1);
					getApi()?.open();
				});
				widget.add_controller(click);
				scope.add(() => safeRemoveController(widget, click));
			}
		}

		if (enableKeyboard) {
			const Gtk = getGI('Gtk', '4.0');
			const Gdk = getGI('Gdk', '4.0');
			if (Gtk?.EventControllerKey && Gdk && typeof widget.add_controller === 'function') {
				const keyCtrl = new Gtk.EventControllerKey();
				const shiftMask = Gdk.ModifierType?.SHIFT_MASK ?? 1;
				const keyMenu = Gdk.KEY_Menu ?? 0xff67;
				const keyF10 = Gdk.KEY_F10 ?? 0xffc7;
				scope.connect(
					keyCtrl,
					'key-pressed',
					(_c: any, keyval: number, _keycode: number, state: number) => {
						const isMenuKey = keyval === keyMenu;
						const isShiftF10 = (state & shiftMask) !== 0 && keyval === keyF10;
						if (!isMenuKey && !isShiftF10) return false;
						const api = getApi();
						if (!api) return false;
						api.open();
						return true;
					}
				);
				widget.add_controller(keyCtrl);
				scope.add(() => safeRemoveController(widget, keyCtrl));
			}
		}

		return () => scope.dispose();
	});
}
