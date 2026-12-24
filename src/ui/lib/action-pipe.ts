/**
 * Single-source WM action table (`ActionPipe`).
 *
 * Declares every dot-separated WM command name once so emitters, bridges,
 * and `shell.doctor` parity checks cannot silently drift out of sync
 * (the exact failure mode that previously broke `minimizeWindow`).
 */

export const WM_ACTION_EVENTS = {
	focusWorkspace: 'wm:focus-workspace',
	focusWindow: 'wm:focus-window',
	closeWindow: 'wm:close-window',
	moveWindowToWorkspace: 'wm:move-window-to-workspace',
	toggleWindowFloating: 'wm:toggle-floating',
	toggleWindowFullscreen: 'wm:toggle-fullscreen',
	setWindowSticky: 'wm:set-window-sticky',
	toggleWindowAboveFullscreen: 'wm:toggle-window-above-fullscreen',
	minimizeWindow: 'wm:minimize-window',
	unminimizeWindow: 'wm:unminimize-window',
	startTabDrag: 'wm:start-tab-drag',
	setOutputsPower: 'wm:outputs-power'
} as const;

export type WmActionKey = keyof typeof WM_ACTION_EVENTS;
export type WmActionEventName = (typeof WM_ACTION_EVENTS)[WmActionKey];

/** Returns action keys that are missing or non-function on `target`. */
export function findMissingWmActions(
	target: Record<string, unknown> | null | undefined,
	requiredKeys: readonly WmActionKey[] = Object.keys(WM_ACTION_EVENTS) as WmActionKey[]
): WmActionKey[] {
	if (!target) return [...requiredKeys];
	const missing: WmActionKey[] = [];
	for (const key of requiredKeys) {
		if (typeof target[key] !== 'function') missing.push(key);
	}
	return missing;
}
