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

export interface LocalNotificationAction {
	readonly id: string;
	readonly label: string;
	readonly iconName?: string;
}

export interface LocalNotificationOptions {
	readonly appName: string;
	readonly summary: string;
	readonly body?: string;
	readonly appIcon?: string;
	readonly imagePath?: string | null;
	readonly urgency?: NotificationUrgency;
	readonly category?: string;
	readonly desktopEntry?: string;
	readonly replacesKey?: string;
	readonly silent?: boolean;
	readonly resident?: boolean;
	readonly transient?: boolean;
	readonly expireTimeoutMs?: number;
	readonly actions?: ReadonlyArray<LocalNotificationAction>;
	readonly onAction?: (actionId: string) => void;
	readonly onDismiss?: () => void;
}

export interface NotificationEnricherInput {
	readonly appName: string;
	readonly summary: string;
	readonly body: string;
	readonly appIcon: string;
	readonly imagePath: string | null;
	readonly desktopEntry: string;
	readonly category: string;
	readonly hints: Readonly<Record<string, unknown>>;
}

export interface NotificationEnricherPatch {
	readonly appName?: string;
	readonly appIcon?: string;
	readonly imagePath?: string | null;
}

export type NotificationEnricher = (
	input: NotificationEnricherInput
) => NotificationEnricherPatch | null | undefined;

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
	readonly bodyMarkup?: string;
	readonly urgency: NotificationUrgency;
	readonly timestampMs: number;
	readonly read: boolean;
	readonly imagePath: string | null;
	readonly actions: NotificationAction[];
	readonly hasDefaultAction?: boolean;
	readonly supportsReply?: boolean;
	readonly replyPlaceholder?: string;
	readonly repliedText?: string | null;
	readonly snoozedUntilMs?: number | null;
	readonly otpCode?: string;
	readonly otpDisplay?: string;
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
	notify?(options: LocalNotificationOptions): number;
	registerEnricher?(enricher: NotificationEnricher): () => void;
}
