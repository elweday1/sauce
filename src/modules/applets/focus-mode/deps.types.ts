/** Local self-contained capability interfaces consumed by `applets/focus-mode` (zero cross-module or host domain coupling). */



// Capability: notifications

export type NotificationUrgency = 0 | 1 | 2;

export type FocusModeId =
	| 'none'
	| 'dnd'
	| 'work'
	| 'gaming'
	| 'presentation'
	| 'sleep'
	| (string & {});

export interface NotificationAction {
	readonly key: string;
	readonly label: string;
	readonly iconName?: string;
}

export interface NotificationAppRule {
	readonly muted?: boolean;
	readonly mutedUntilMs?: number | null;
	readonly bypassDnd?: boolean;
}

export interface NotificationEntry {
	readonly id: string;
	readonly appName: string;
	readonly appIcon?: string;
	readonly desktopEntry?: string;
	readonly summary: string;
	readonly body: string;
	readonly urgency: NotificationUrgency;
	readonly timestampMs: number;
	readonly read: boolean;
	readonly imagePath: string | null;
	readonly actions: NotificationAction[];
	readonly supportsReply?: boolean;
	readonly replyPlaceholder?: string;
	readonly repliedText?: string | null;
	readonly snoozedUntilMs?: number | null;
}

export interface NotificationsContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly items: NotificationEntry[];
	readonly popups: NotificationEntry[];
	readonly unreadCount: number;
	readonly dnd: boolean;
	readonly dndUntilMs: number | null;
	readonly focusMode: FocusModeId;
	readonly privacyMask: boolean;
	readonly mutedApps: string[];
	readonly bypassApps: string[];
	dismiss(id: string): Promise<void>;
	dismissPopup(id: string): Promise<void>;
	invokeAction(id: string, key: string): Promise<void>;
	sendReply?(id: string, text: string): Promise<void>;
	snooze?(id: string, durationMs: number): Promise<void>;
	clearAll(): Promise<void>;
	undoClearAll?(): Promise<void>;
	setDnd(on: boolean, durationMs?: number): Promise<void>;
	setFocusMode?(mode: FocusModeId): Promise<void>;
	setAppRule?(appName: string, rule: NotificationAppRule): Promise<void>;
	setPrivacyMask?(enabled: boolean): Promise<void>;
	pausePopup?(id: string): void;
	resumePopup?(id: string): void;
	getProgressValue?(id: string): number | null;
	markRead?(id?: string): void;
}
