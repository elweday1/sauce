export type FingerprintStatus =
	| 'idle'
	| 'scanning'
	| 'matched'
	| 'no-match'
	| 'retry'
	| 'locked-out'
	| 'unavailable'
	| 'error';

export interface FingerprintStatusEvent {
	readonly status: FingerprintStatus;
	readonly message?: string;
}

export interface AuthUserInfo {
	readonly username: string;
	readonly displayName: string;
	readonly uid?: number;
	readonly avatarPath: string | null;
}

export type PamPromptStyle = 'secret' | 'visible';

export interface PamConversationStep {
	readonly done: boolean;
	readonly ok: boolean;
	readonly code?: number;
	readonly message?: string;
	readonly promptStyle?: PamPromptStyle;
	readonly promptText?: string;
	readonly infoMessage?: string;
	readonly errorMessage?: string;
}

export interface PamConversationCallbacks {
	onInfo?(text: string): void;
	onError?(text: string): void;
}

export interface AuthContract {
	readonly id?: string;
	readonly username: string;
	readonly displayName: string;
	readonly avatarPath: string | null;
	readonly fprintAvailable: boolean;
	readonly fprintStatus: FingerprintStatus;
	start?(): void | Promise<void>;
	stop?(): void | Promise<void>;
	listUsers?(): Promise<AuthUserInfo[]>;
	verifyPassword(user: string, password: string, service?: string): Promise<boolean>;
	submitPamResponse?(
		user: string,
		response: string,
		service?: string,
		callbacks?: PamConversationCallbacks
	): Promise<PamConversationStep>;
	cancelPamConversation?(): void;
	startFingerprint?(
		user: string,
		onStatus: (event: FingerprintStatusEvent) => void
	): Promise<void>;
	cancelFingerprint?(): Promise<void>;
}

export interface AuthService extends AuthContract {
	readonly id: string;
	start(): Promise<void>;
	stop(): Promise<void>;
}
