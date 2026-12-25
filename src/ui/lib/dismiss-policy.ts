/**
 * Unified transient-surface `DismissPolicy`.
 *
 * Centralizes:
 * - Topmost-only `Escape` stack (never dismisses a parent underneath)
 * - Mutual exclusion across sibling popovers sharing a `groupId`
 * - Cancellable `hoverGraceMs` pointer-leave timer (never strands a tooltip/preview open)
 */

import { SignalScope } from '#gtk';

export interface DismissPolicyOptions {
	readonly id: string;
	readonly groupId?: string;
	readonly hoverGraceMs?: number;
	readonly onDismiss: (reason: 'escape' | 'outside' | 'hover-leave' | 'focus-loss' | 'group') => void;
}

export interface DismissPolicyHandle {
	activate(): void;
	deactivate(): void;
	pointerEnter(): void;
	pointerLeave(): void;
	outsidePress(): void;
	focusLost(): void;
	dispose(): void;
	readonly active: boolean;
}

const escapeStack: Array<{ id: string; dismiss: () => void }> = [];
const activeGroups = new Map<string, { id: string; dismiss: () => void }>();

/** Dismisses only the topmost active transient surface. Returns `true` if one handled it. */
export function dismissTopmostSurface(): boolean {
	const top = escapeStack[escapeStack.length - 1];
	if (!top) return false;
	top.dismiss();
	return true;
}

export function getDismissStackDepth(): number {
	return escapeStack.length;
}

export function createDismissPolicy(opts: DismissPolicyOptions): DismissPolicyHandle {
	const { id, groupId, onDismiss } = opts;
	const hoverGraceMs = Math.max(0, opts.hoverGraceMs ?? 180);

	let active = false;
	const scope = new SignalScope();
	let cancelHoverTimer: (() => void) | null = null;

	const clearHoverTimer = (): void => {
		cancelHoverTimer?.();
		cancelHoverTimer = null;
	};

	const removeFromStack = (): void => {
		const idx = escapeStack.findIndex((e) => e.id === id);
		if (idx >= 0) escapeStack.splice(idx, 1);
	};

	const deactivate = (): void => {
		clearHoverTimer();
		if (!active) return;
		active = false;
		removeFromStack();
		if (groupId && activeGroups.get(groupId)?.id === id) {
			activeGroups.delete(groupId);
		}
	};

	const fire = (reason: 'escape' | 'outside' | 'hover-leave' | 'focus-loss' | 'group'): void => {
		if (!active) return;
		deactivate();
		onDismiss(reason);
	};

	const activate = (): void => {
		clearHoverTimer();
		if (groupId) {
			const prev = activeGroups.get(groupId);
			if (prev && prev.id !== id) prev.dismiss();
			activeGroups.set(groupId, { id, dismiss: () => fire('group') });
		}
		if (active) {
			// Move to top of Escape stack.
			removeFromStack();
		}
		active = true;
		escapeStack.push({ id, dismiss: () => fire('escape') });
	};

	return {
		activate,
		deactivate,
		pointerEnter: clearHoverTimer,
		pointerLeave(): void {
			if (!active) return;
			clearHoverTimer();
			if (hoverGraceMs === 0) {
				fire('hover-leave');
				return;
			}
			cancelHoverTimer = scope.timeout(hoverGraceMs, () => {
				cancelHoverTimer = null;
				fire('hover-leave');
			});
		},
		outsidePress(): void {
			fire('outside');
		},
		focusLost(): void {
			fire('focus-loss');
		},
		dispose(): void {
			deactivate();
			scope.dispose();
		},
		get active(): boolean {
			return active;
		}
	};
}
