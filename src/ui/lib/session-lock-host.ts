/**
 * Shared Session-Lock Widget & Provider Host Contract (`src/ui/lib/session-lock-host.ts`).
 *
 * Lives in `#ui` so `lock` (the UI & widget host) and headless plugin modules
 * like `greeter` communicate exclusively through the `'session-lock'` capability
 * with zero direct cross-module imports.
 */

import type { Component } from 'svelte';
import type { A11ySettingsState, AuthScreenMonitor } from './types.ts';

export type LockWidgetSlot =
	| 'top-start'
	| 'top-start-popover'
	| 'below-clock'
	| 'identity'
	| 'before-capsule'
	| 'below-capsule'
	| 'after-auth';

export interface LockWidgetSpec {
	readonly id: string;
	readonly slot: LockWidgetSlot;
	readonly order?: number;
	readonly component: Component<any>;
	readonly getProps?: () => Record<string, any>;
}

export interface LockSessionProvider {
	readonly id: string;
	readonly active: boolean;
	readonly namespace: string;
	readonly ariaLabel: string;
	readonly inactivePrompt: string;
	readonly monitors: readonly AuthScreenMonitor[];
	readonly activeMonitorKey: string;
	readonly isPreview: boolean;
	readonly previewLabel: string;
	readonly displayName: string;
	readonly avatarPath: string | null;
	readonly identityAriaLabel?: string;
	readonly identityTooltip?: string;
	readonly kbdShortCode: string;
	readonly kbdFullName: string;
	readonly netIcon: string;
	readonly netTooltip: string;
	readonly batIcon: string;
	readonly batPercent: number | null;
	readonly batTooltip?: string;
	readonly a11yOpen: boolean;
	readonly sleeping?: boolean;
	readonly promptStyle: 'secret' | 'visible';
	readonly promptLabel: string;
	readonly awaitingSecondFactor: boolean;
	readonly passwordValue: string;
	readonly showPassword: boolean;
	readonly submitLabel: string;
	readonly authenticating: boolean;
	readonly errorMessage: string;
	readonly errorSeq: number;
	readonly statusLine: string;
	readonly showPowerActions: boolean;
	readonly confirmPower: 'suspend' | 'reboot' | 'poweroff' | null;
	readonly powerNotice: string;
	setApp?(app: any): void;
	onSelectMonitor(mon: AuthScreenMonitor, idx: number): void;
	onClosePreview(): void;
	onIdentityClick?(): void;
	onSwitchKbd(): void;
	onToggleA11y(): void;
	onCloseA11y(): void;
	onA11yChange(state: A11ySettingsState): void;
	onPasswordInput(val: string): void;
	onToggleShowPassword(): void;
	onSubmit(liveText?: string): void | Promise<void>;
	onPowerAction(action: 'suspend' | 'reboot' | 'poweroff'): void;
	onScrimClick?(): void;
	onEscape(): void;
	onWindowAttach(win: any, mon: AuthScreenMonitor, isFocused: boolean): void | (() => void);
	onEntryAttach(wgt: any): void | (() => void);
	getTargetWindows(): any[];
}

export interface LockWidgetHostContract {
	readonly provider: LockSessionProvider | null;
	widgetsFor(slot: LockWidgetSlot): readonly LockWidgetSpec[];
	registerWidget(spec: LockWidgetSpec): () => void;
	registerProvider(provider: LockSessionProvider): () => void;
}
