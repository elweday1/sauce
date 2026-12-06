/**
 * Hardened PAM, Native `fprintd` D-Bus & AccountsService Auth Backend (`src/modules/lock/pam-fprint.svelte.ts`).
 *
 * Security & architecture:
 * - Password verification calls ONLY our hardened `dist/native/shell-pam` helper (`mlock`,
 *   `explicit_bzero`, `PR_SET_DUMPABLE=0`, `PAM_PROMPT_ECHO_OFF`-only conversation) via
 *   `execWithStdin` (`STDIN_PIPE` with NUL terminator) and parses JSON `{ ok, code, message }`.
 * - NEVER falls back to insecure PAM bypass helpers!
 * - Native `net.reactivated.Fprint` D-Bus (`Manager.GetDefaultDevice()`, `Device.Claim()`,
 *   `Device.VerifyStart("any")`, `VerifyStatus` signal mapping, guaranteed `VerifyStop()` +
 *   `Release()` teardown on `cancelFingerprint()` and `stop()`).
 * - Async `org.freedesktop.Accounts` D-Bus lookup of `RealName`, `IconFile`, and `listUsers()`
 *   for lockscreen/greeter user switching (with async `/etc/passwd` fallback).
 * - ZERO import-time or constructor side effects.
 */

import type {
	AuthService,
	AuthUserInfo,
	FingerprintStatus,
	FingerprintStatusEvent,
	PamConversationCallbacks,
	PamConversationStep,
	PamPromptStyle
} from './auth-types.ts';
import { call, createDbusClient, getAllProps, t, type DbusClient } from '#sys/dbus';
import { env, paths } from '#sys/desktop';
import { existsSync, readText } from '#sys/fs';
import { spawn, type ChildProcess } from '#sys/process';
import { findNativeBinary } from '#host/native';
import { HOST_API_VERSION, type DoctorCheck, type ModuleContext } from '#host';

const FPRINT_BUS = 'net.reactivated.Fprint';
const FPRINT_MANAGER_PATH = '/net/reactivated/Fprint/Manager';
const FPRINT_MANAGER_IFACE = 'net.reactivated.Fprint.Manager';
const FPRINT_DEVICE_IFACE = 'net.reactivated.Fprint.Device';

const FPRINT_DEVICE_SCHEMA = {
	methods: {
		Claim: { args: [t.str] },
		VerifyStart: { args: [t.str] },
		VerifyStop: {},
		Release: {}
	},
	signals: {
		VerifyStatus: [t.str, t.bool]
	}
} as const;

const ACCOUNTS_BUS = 'org.freedesktop.Accounts';
const ACCOUNTS_PATH = '/org/freedesktop/Accounts';
const ACCOUNTS_IFACE = 'org.freedesktop.Accounts';
const ACCOUNTS_USER_IFACE = 'org.freedesktop.Accounts.User';

const PAM_CONVERSATION_TIMEOUT_MS = 30_000;

interface ActivePamSession {
	user: string;
	service: string;
	proc: ChildProcess;
	writeQueue: Promise<boolean>;
	escalationTimer: ReturnType<typeof setTimeout> | null;
	timer: ReturnType<typeof setTimeout> | null;
	waitingForInput: boolean;
	exited: boolean;
	disposed: boolean;
	lastInfoMessage: string;
	lastErrorMessage: string;
	callbacks?: PamConversationCallbacks;
	resolvePending: ((step: PamConversationStep) => void) | null;
}

function withTimeoutSignal(parent: AbortSignal | null | undefined, timeoutMs: number): AbortSignal {
	const timeoutSig = AbortSignal.timeout(timeoutMs);
	if (!parent || typeof AbortSignal.any !== 'function') {
		return parent ?? timeoutSig;
	}
	return AbortSignal.any([parent, timeoutSig]);
}

function raceTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			timer = null;
			reject(new Error(message));
		}, timeoutMs);
	});
	return Promise.race([promise, timeout]).finally(() => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	});
}

async function readOptionalText(filePath: string, signal?: AbortSignal | null): Promise<string | null> {
	try {
		return await readText(filePath, signal ? { signal } : undefined);
	} catch {
		return null;
	}
}

function writeHelperLineAsync(session: ActivePamSession, line: string): Promise<boolean> {
	const encoded = new TextEncoder().encode(`${line}\n`);
	const run = session.writeQueue.catch(() => true).then(async () => {
		if (session.disposed) {
			encoded.fill(0);
			return false;
		}
		try {
			await session.proc.writeStdin(encoded);
			return true;
		} catch {
			return false;
		} finally {
			encoded.fill(0);
		}
	});
	session.writeQueue = run;
	return run;
}

function normalizePromptLabel(raw: unknown, style: PamPromptStyle): string {
	const cleaned = typeof raw === 'string' ? raw.replace(/:\s*$/, '').trim() : '';
	if (cleaned) return cleaned;
	return style === 'visible' ? 'Verification code' : 'Password';
}

function mapFprintVerifyResult(result: string): FingerprintStatusEvent {
	switch (result) {
		case 'verify-match':
			return { status: 'matched', message: 'Fingerprint matched' };
		case 'verify-no-match':
			return { status: 'no-match', message: 'Fingerprint not recognized' };
		case 'verify-retry-scan':
			return { status: 'retry', message: 'Try again' };
		case 'verify-swipe-too-short':
			return { status: 'retry', message: 'Swipe too fast' };
		case 'verify-finger-not-centered':
			return { status: 'retry', message: 'Center your finger' };
		case 'verify-remove-and-retry':
			return { status: 'retry', message: 'Lift finger and try again' };
		case 'verify-disconnected':
			return { status: 'unavailable', message: 'Fingerprint sensor disconnected' };
		case 'verify-unknown-error':
			return { status: 'error', message: 'Fingerprint sensor error' };
		default: {
			const low = result.toLowerCase();
			if (low.includes('match') && !low.includes('no-match')) {
				return { status: 'matched', message: 'Fingerprint matched' };
			}
			if (low.includes('retry') || low.includes('swipe') || low.includes('center')) {
				return { status: 'retry', message: 'Try again' };
			}
			if (low.includes('lock')) {
				return { status: 'locked-out', message: 'Too many fingerprint attempts — use password' };
			}
			return { status: 'error', message: result || 'Fingerprint verification error' };
		}
	}
}

function classifyFprintDbusError(err: unknown): FingerprintStatusEvent {
	const msg = err instanceof Error ? err.message : String(err ?? '');
	const low = msg.toLowerCase();
	if (low.includes('noenrolledprints') || low.includes('no such device') || low.includes('serviceunknown')) {
		return { status: 'unavailable', message: 'No fingerprints enrolled' };
	}
	if (low.includes('alreadyinuse')) {
		return { status: 'error', message: 'Fingerprint sensor busy' };
	}
	if (low.includes('lock') || low.includes('too many')) {
		return { status: 'locked-out', message: 'Fingerprint locked out — use password' };
	}
	return { status: 'error', message: 'Fingerprint authentication failed' };
}

function resolveExistingAvatar(iconFile: unknown, homeDir?: string): string | null {
	if (typeof iconFile === 'string') {
		const trimmed = iconFile.trim();
		if (trimmed && trimmed.startsWith('/') && existsSync(trimmed)) {
			return trimmed;
		}
	}
	if (homeDir) {
		const face = `${homeDir.replace(/\/+$/, '')}/.face`;
		if (existsSync(face)) return face;
	}
	return null;
}

function isSafeUsername(user: string): boolean {
	return user.length > 0 && user.length <= 256 && !/[\0\r\n/:]/.test(user);
}

function isSafePamService(service: string): boolean {
	return /^[a-zA-Z0-9._-]{1,64}$/.test(service);
}

export interface PamPasswordVerifyResult {
	readonly ok: boolean;
	readonly code?: number;
	readonly message?: string;
}

class PamFprintAuth implements AuthService {
	readonly id = 'pam-fprint';
	readonly apiVersion = HOST_API_VERSION;

	username = $state<string>('user');
	displayName = $state<string>('user');
	avatarPath = $state<string | null>(null);
	fprintAvailable = $state<boolean>(false);
	fprintStatus = $state<FingerprintStatus>('idle');
	lastAuthError = $state<string | null>(null);

	#ctx: ModuleContext;
	#started = false;
	#abortController: AbortController | null = null;
	#warnedMissingPam = false;
	#pamSession: ActivePamSession | null = null;

	// Native fprintd D-Bus verification session state
	#defaultFprintDevicePath: string | null = null;
	#activeDeviceClient: DbusClient<typeof FPRINT_DEVICE_SCHEMA> | null = null;
	#verifySignalUnsub: (() => void) | null = null;
	#claimed = false;
	#verifying = false;
	#sessionSeq = 0;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#ctx.scope.add(() => {
			void this.stop();
		});

		this.#abortController = new AbortController();

		const user = env.user || 'user';
		this.username = user;
		this.displayName = user;
		this.avatarPath = resolveExistingAvatar(null, paths.home());

		await Promise.all([
			this.#hydrateAccountsUser(user),
			this.#probeFingerprintAvailability(user)
		]);
	}

	async stop(): Promise<void> {
		if (!this.#started) return;
		this.#started = false;
		this.#sessionSeq += 1;

		try {
			this.#abortController?.abort();
		} catch {
			// ignore
		}
		this.#abortController = null;

		this.cancelPamConversation();

		// Ensure fprintd device is stopped and released cleanly without leaking a claimed sensor
		await this.#releaseFprintDevice(true);
	}

	/* ---------- AccountsService Hydration & Multi-User Listing ---------- */

	async #hydrateAccountsUser(username: string): Promise<void> {
		try {
			const objPath = await call<string>(
				{
					bus: 'system',
					name: ACCOUNTS_BUS,
					path: ACCOUNTS_PATH,
					iface: ACCOUNTS_IFACE
				},
				'FindUserByName',
				[username],
				[t.str],
				withTimeoutSignal(this.#abortController?.signal, 3000)
			);
			if (!this.#started || typeof objPath !== 'string' || !objPath) return;

			const props = await getAllProps(
				{
					bus: 'system',
					name: ACCOUNTS_BUS,
					path: objPath,
					iface: ACCOUNTS_USER_IFACE
				},
				this.#abortController?.signal
			);
			if (!this.#started) return;

			const realName = typeof props.RealName === 'string' ? props.RealName.trim() : '';
			if (realName) {
				this.displayName = realName;
			}
			const homeDir = typeof props.HomeDirectory === 'string' ? props.HomeDirectory : paths.home();
			const avatar = resolveExistingAvatar(props.IconFile, homeDir);
			if (avatar) {
				this.avatarPath = avatar;
			}
			return;
		} catch {
			// Fall back to async /etc/passwd GECOS lookup
		}

		const raw = await readOptionalText('/etc/passwd', this.#abortController?.signal);
		if (!this.#started || !raw) return;
		for (const line of raw.split('\n')) {
			const parts = line.split(':');
			if (parts.length < 7) continue;
			if (parts[0] === username) {
				const real = (parts[4].split(',')[0] ?? '').trim();
				if (real && real !== 'Unknown') this.displayName = real;
				const avatar = resolveExistingAvatar(null, parts[5] || paths.home());
				if (avatar) this.avatarPath = avatar;
				break;
			}
		}
	}

	async listUsers(): Promise<AuthUserInfo[]> {
		// 1. Prefer AccountsService D-Bus
		try {
			const objPaths = await call<string[]>(
				{
					bus: 'system',
					name: ACCOUNTS_BUS,
					path: ACCOUNTS_PATH,
					iface: ACCOUNTS_IFACE
				},
				'ListCachedUsers',
				undefined,
				undefined,
				withTimeoutSignal(this.#abortController?.signal, 3000)
			);
			if (Array.isArray(objPaths) && objPaths.length > 0) {
				const loaded = await Promise.all(
					objPaths.map(async (objPath): Promise<AuthUserInfo | null> => {
						try {
							const props = await getAllProps(
								{
									bus: 'system',
									name: ACCOUNTS_BUS,
									path: objPath,
									iface: ACCOUNTS_USER_IFACE
								},
								this.#abortController?.signal
							);
							if (props.SystemAccount === true) return null;
							const uname = String(props.UserName ?? '').trim();
							if (!uname) return null;
							const rname = String(props.RealName ?? '').trim() || uname;
							const uidNum = Number(props.Uid);
							const homeDir = typeof props.HomeDirectory === 'string' ? props.HomeDirectory : undefined;
							return {
								username: uname,
								displayName: rname,
								uid: Number.isFinite(uidNum) ? uidNum : undefined,
								avatarPath: resolveExistingAvatar(props.IconFile, homeDir)
							};
						} catch {
							return null;
						}
					})
				);
				const users = loaded.filter((u): u is AuthUserInfo => u !== null);
				if (users.length > 0) {
					users.sort((a, b) => (a.uid ?? 0) - (b.uid ?? 0) || a.username.localeCompare(b.username));
					return users;
				}
			}
		} catch {
			// Fall back to async /etc/passwd parsing
		}

		// 2. Async `/etc/passwd` fallback
		const raw = await readOptionalText('/etc/passwd', this.#abortController?.signal);
		const out: AuthUserInfo[] = [];
		if (raw) {
			for (const line of raw.split('\n')) {
				const parts = line.split(':');
				if (parts.length < 7) continue;
				const [uname, , uidStr, , gecos, homeDir, shell] = parts;
				const uid = Number(uidStr);
				if (!Number.isFinite(uid) || uid < 1000 || uid >= 60000) continue;
				if (!shell || /(nologin|false)$/.test(shell)) continue;
				const displayName = (gecos.split(',')[0] ?? '').trim() || uname;
				out.push({
					username: uname,
					displayName,
					uid,
					avatarPath: resolveExistingAvatar(null, homeDir)
				});
			}
		}
		if (out.length === 0) {
			out.push({
				username: this.username,
				displayName: this.displayName,
				avatarPath: this.avatarPath
			});
		}
		return out;
	}

	/* ---------- Hardened Interactive Multi-Step PAM Conversation ---------- */

	#disposePamSession(): void {
		const session = this.#pamSession;
		if (!session) return;
		this.#pamSession = null;
		session.disposed = true;
		if (session.timer !== null) {
			clearTimeout(session.timer);
			session.timer = null;
		}
		if (session.resolvePending) {
			const cb = session.resolvePending;
			session.resolvePending = null;
			cb({ done: true, ok: false, message: 'Authentication cancelled' });
		}
		void session.proc.closeStdin().catch(() => {});
		if (!session.exited) {
			session.proc.kill('SIGTERM');
			if (session.escalationTimer !== null) {
				clearTimeout(session.escalationTimer);
			}
			session.escalationTimer = setTimeout(() => {
				session.escalationTimer = null;
				if (!session.exited) {
					session.proc.kill('SIGKILL');
				}
			}, 250);
		}
	}

	cancelPamConversation(): void {
		this.#disposePamSession();
	}

	#armPamTimeout(session: ActivePamSession): void {
		if (session.timer !== null) clearTimeout(session.timer);
		session.timer = setTimeout(() => {
			if (session.disposed) return;
			const resolvePending = session.resolvePending;
			session.resolvePending = null;
			this.#disposePamSession();
			const msg = 'Authentication timed out after 30 seconds';
			this.lastAuthError = msg;
			resolvePending?.({ done: true, ok: false, message: msg });
		}, PAM_CONVERSATION_TIMEOUT_MS);
	}

	#startPamSession(
		targetUser: string,
		pamBin: string,
		service: string,
		initialResponse: string,
		callbacks?: PamConversationCallbacks
	): Promise<PamConversationStep> {
		return new Promise<PamConversationStep>((resolve) => {
			const argv: string[] = [pamBin, targetUser];
			if (service) argv.push(service);

			let proc: ChildProcess;
			try {
				proc = spawn(argv, { stdout: 'pipe', stderr: 'ignore' });
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				this.lastAuthError = message;
				resolve({ done: true, ok: false, message });
				return;
			}

			const session: ActivePamSession = {
				user: targetUser,
				service,
				proc,
				writeQueue: Promise.resolve(true),
				escalationTimer: null,
				timer: null,
				waitingForInput: false,
				exited: false,
				disposed: false,
				lastInfoMessage: '',
				lastErrorMessage: '',
				callbacks,
				resolvePending: resolve
			};
			void proc.exited.then(() => {
				session.exited = true;
				if (session.escalationTimer !== null) {
					clearTimeout(session.escalationTimer);
					session.escalationTimer = null;
				}
			});
			this.#pamSession = session;
			this.#armPamTimeout(session);

			let firstPromptConsumed = false;

			const settlePending = (step: PamConversationStep) => {
				const cb = session.resolvePending;
				session.resolvePending = null;
				cb?.(step);
			};

			const finishConversation = (ok: boolean, code?: number, message?: string) => {
				if (session.disposed) return;
				const cb = session.resolvePending;
				session.resolvePending = null;
				const finalMsg =
					message?.trim() ||
					(!ok ? session.lastErrorMessage || session.lastInfoMessage || undefined : undefined);
				this.lastAuthError = ok ? null : (finalMsg ?? 'Authentication failed');
				const step: PamConversationStep = {
					done: true,
					ok,
					...(typeof code === 'number' ? { code } : {}),
					...(finalMsg ? { message: finalMsg } : {}),
					...(session.lastInfoMessage ? { infoMessage: session.lastInfoMessage } : {}),
					...(session.lastErrorMessage ? { errorMessage: session.lastErrorMessage } : {})
				};
				this.#disposePamSession();
				cb?.(step);
			};

			void (async () => {
				try {
					for await (const rawLine of proc.stdoutLines) {
						if (session.disposed) return;
						const trimmed = rawLine.trim();
						if (!trimmed) continue;

						let parsed: {
							type?: string;
							style?: string;
							text?: string;
							ok?: boolean;
							code?: number;
							message?: string;
						} | null = null;
						try {
							parsed = JSON.parse(trimmed);
						} catch {
							parsed = null;
						}

						if (!parsed || typeof parsed !== 'object') {
							continue;
						}

						if (parsed.type === 'info') {
							const text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
							if (text) {
								session.lastInfoMessage = text;
								try {
									session.callbacks?.onInfo?.(text);
								} catch {
									// ignore callback errors
								}
							}
							continue;
						}

						if (parsed.type === 'error') {
							const text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
							if (text) {
								session.lastErrorMessage = text;
								try {
									session.callbacks?.onError?.(text);
								} catch {
									// ignore callback errors
								}
							}
							continue;
						}

						if (parsed.type === 'prompt') {
							const style: PamPromptStyle = parsed.style === 'visible' ? 'visible' : 'secret';
							const label = normalizePromptLabel(parsed.text, style);

							if (!firstPromptConsumed) {
								firstPromptConsumed = true;
								this.#armPamTimeout(session);
								void writeHelperLineAsync(session, initialResponse).then((okWrite) => {
									if (!okWrite && !session.disposed) {
										finishConversation(false, 5, 'PAM helper connection closed');
									}
								});
								continue;
							}

							// Second or subsequent PAM challenge (2FA OTP, FIDO2 PIN / security key):
							// pause and surface the prompt to the lockscreen UI!
							session.waitingForInput = true;
							this.#armPamTimeout(session);
							settlePending({
								done: false,
								ok: false,
								promptStyle: style,
								promptText: label,
								...(session.lastInfoMessage ? { infoMessage: session.lastInfoMessage } : {}),
								...(session.lastErrorMessage ? { errorMessage: session.lastErrorMessage } : {})
							});
							continue;
						}

						if (parsed.type === 'result' || typeof parsed.ok === 'boolean') {
							const ok = parsed.ok === true && (parsed.code === undefined || parsed.code === 0);
							finishConversation(
								ok,
								typeof parsed.code === 'number' ? parsed.code : undefined,
								typeof parsed.message === 'string' ? parsed.message : undefined
							);
							return;
						}
					}
					if (!session.disposed) {
						finishConversation(false, undefined, 'Authentication failed');
					}
				} catch {
					if (!session.disposed) {
						finishConversation(false, undefined, 'PAM authentication helper error');
					}
				}
			})();
		});
	}

	async submitPamResponse(
		user: string,
		response: string,
		service?: string,
		callbacks?: PamConversationCallbacks
	): Promise<PamConversationStep> {
		const targetUser = (user || '').trim();
		if (!isSafeUsername(targetUser)) {
			this.lastAuthError = 'Invalid username';
			return { done: true, ok: false, message: 'Invalid username' };
		}

		const cleanService = service && isSafePamService(service.trim()) ? service.trim() : '';

		// Continue an active multi-step PAM conversation if waiting for second-factor input
		if (
			this.#pamSession &&
			!this.#pamSession.disposed &&
			this.#pamSession.waitingForInput &&
			this.#pamSession.user === targetUser &&
			this.#pamSession.service === cleanService
		) {
			const active = this.#pamSession;
			active.waitingForInput = false;
			active.lastInfoMessage = '';
			active.lastErrorMessage = '';
			if (callbacks) active.callbacks = callbacks;
			this.#armPamTimeout(active);
			return await new Promise<PamConversationStep>((resolve) => {
				active.resolvePending = resolve;
				void writeHelperLineAsync(active, response ?? '').then((okWrite) => {
					if (!okWrite && !active.disposed) {
						active.resolvePending = null;
						this.#disposePamSession();
						const message = 'PAM helper connection closed';
						this.lastAuthError = message;
						resolve({ done: true, ok: false, message });
					}
				});
			});
		}

		if (typeof response !== 'string' || response.length === 0) {
			this.lastAuthError = 'Enter your password to unlock';
			return { done: true, ok: false, message: 'Enter your password to unlock' };
		}

		const pamBin = findNativeBinary('pam');
		if (!pamBin) {
			if (!this.#warnedMissingPam) {
				this.#warnedMissingPam = true;
				console.error(
					'[lock] Hardened PAM helper "dist/native/pam" not found; refusing insecure fallback.'
				);
			}
			const message = 'PAM authentication helper unavailable';
			this.lastAuthError = message;
			return { done: true, ok: false, message };
		}

		this.#disposePamSession();
		return await this.#startPamSession(targetUser, pamBin, cleanService, response, callbacks);
	}

	async verifyPasswordDetailed(
		user: string,
		password: string,
		service?: string
	): Promise<PamPasswordVerifyResult> {
		const step = await this.submitPamResponse(user, password, service);
		if (!step.done) {
			this.cancelPamConversation();
			return {
				ok: false,
				message: step.promptText || 'Additional authentication factor required'
			};
		}
		return {
			ok: step.ok,
			...(typeof step.code === 'number' ? { code: step.code } : {}),
			...(step.message ? { message: step.message } : {})
		};
	}

	async verifyPassword(user: string, password: string, service?: string): Promise<boolean> {
		const res = await this.verifyPasswordDetailed(user, password, service);
		return res.ok;
	}

	/* ---------- Native `net.reactivated.Fprint` D-Bus Lifecycle ---------- */

	async #getDefaultFprintDevicePath(): Promise<string | null> {
		if (this.#defaultFprintDevicePath) return this.#defaultFprintDevicePath;
		try {
			const devPath = await call<string>(
				{
					bus: 'system',
					name: FPRINT_BUS,
					path: FPRINT_MANAGER_PATH,
					iface: FPRINT_MANAGER_IFACE
				},
				'GetDefaultDevice',
				undefined,
				undefined,
				withTimeoutSignal(this.#abortController?.signal, 3000)
			);
			if (typeof devPath === 'string' && devPath.startsWith('/')) {
				this.#defaultFprintDevicePath = devPath;
				return devPath;
			}
		} catch {
			// No fingerprint reader or fprintd unavailable
		}
		return null;
	}

	async #listEnrolledFingers(devPath: string, user: string): Promise<string[]> {
		try {
			const fingers = await call<string[]>(
				{
					bus: 'system',
					name: FPRINT_BUS,
					path: devPath,
					iface: FPRINT_DEVICE_IFACE
				},
				'ListEnrolledFingers',
				[user],
				[t.str],
				withTimeoutSignal(this.#abortController?.signal, 3000)
			);
			return Array.isArray(fingers) ? fingers.map(String).filter(Boolean) : [];
		} catch {
			return [];
		}
	}

	async #probeFingerprintAvailability(user: string): Promise<void> {
		const devPath = await this.#getDefaultFprintDevicePath();
		if (!this.#started) return;
		if (!devPath) {
			this.fprintAvailable = false;
			this.fprintStatus = 'unavailable';
			return;
		}
		const enrolled = await this.#listEnrolledFingers(devPath, user);
		if (!this.#started) return;
		this.fprintAvailable = enrolled.length > 0;
		this.fprintStatus = this.fprintAvailable ? 'idle' : 'unavailable';
	}

	async #releaseFprintDevice(resetToIdle: boolean): Promise<void> {
		if (this.#verifySignalUnsub) {
			this.#verifySignalUnsub();
			this.#verifySignalUnsub = null;
		}

		const client = this.#activeDeviceClient;
		const wasVerifying = this.#verifying;
		const wasClaimed = this.#claimed;

		this.#activeDeviceClient = null;
		this.#verifying = false;
		this.#claimed = false;

		if (resetToIdle) {
			this.fprintStatus = this.fprintAvailable ? 'idle' : 'unavailable';
		}

		if (client) {
			try {
				if (wasVerifying) {
					await raceTimeout(client.call('VerifyStop'), 2500, 'VerifyStop timed out').catch(() => {});
				}
				if (wasClaimed) {
					await raceTimeout(client.call('Release'), 2500, 'Release timed out').catch(() => {});
				}
			} finally {
				client.dispose();
			}
		}
	}

	async startFingerprint(user: string, onStatus: (event: FingerprintStatusEvent) => void): Promise<void> {
		const targetUser = (user || this.username || '').trim();
		const emit = (ev: FingerprintStatusEvent) => {
			this.fprintStatus = ev.status;
			try {
				onStatus(ev);
			} catch {
				// isolate callback errors
			}
		};

		if (!this.#started || !isSafeUsername(targetUser)) {
			emit({ status: 'unavailable', message: 'Invalid user' });
			return;
		}

		// Cleanly cancel any prior verification attempt first
		await this.cancelFingerprint();
		if (!this.#started) return;

		const seq = ++this.#sessionSeq;
		const devPath = await this.#getDefaultFprintDevicePath();
		if (!this.#started || seq !== this.#sessionSeq) return;

		if (!devPath) {
			this.fprintAvailable = false;
			emit({ status: 'unavailable', message: 'No fingerprint reader found' });
			return;
		}

		const enrolled = await this.#listEnrolledFingers(devPath, targetUser);
		if (!this.#started || seq !== this.#sessionSeq) return;

		if (enrolled.length === 0) {
			this.fprintAvailable = false;
			emit({ status: 'unavailable', message: 'No fingerprints enrolled' });
			return;
		}
		this.fprintAvailable = true;

		const client = createDbusClient(
			{
				bus: 'system',
				name: FPRINT_BUS,
				path: devPath,
				iface: FPRINT_DEVICE_IFACE
			},
			FPRINT_DEVICE_SCHEMA
		);
		this.#activeDeviceClient = client;

		try {
			await raceTimeout(client.call('Claim', targetUser), 4000, 'fprintd Claim timed out');
			if (!this.#started || seq !== this.#sessionSeq) {
				await raceTimeout(client.call('Release'), 2500, 'Release timed out').catch(() => {});
				client.dispose();
				if (this.#activeDeviceClient === client) this.#activeDeviceClient = null;
				return;
			}
			this.#claimed = true;

			// Subscribe to `VerifyStatus(s result, b done)` BEFORE calling `VerifyStart` so zero signals race
			this.#verifySignalUnsub = client.watchSignal('VerifyStatus', (result: string, done: boolean) => {
				if (!this.#started || seq !== this.#sessionSeq) return;
				const ev = mapFprintVerifyResult(String(result ?? ''));
				if (done || ev.status === 'matched' || ev.status === 'unavailable') {
					this.#verifying = false;
					void this.#releaseFprintDevice(false);
				}
				emit(ev);
			});

			await raceTimeout(client.call('VerifyStart', 'any'), 4000, 'fprintd VerifyStart timed out');
			if (!this.#started || seq !== this.#sessionSeq || this.#activeDeviceClient !== client) {
				if (this.#activeDeviceClient === client) {
					await this.#releaseFprintDevice(false);
				}
				return;
			}
			this.#verifying = true;
			emit({ status: 'scanning', message: 'Touch fingerprint sensor' });
		} catch (err) {
			await this.#releaseFprintDevice(false);
			if (this.#started && seq === this.#sessionSeq) {
				emit(classifyFprintDbusError(err));
			}
		}
	}

	async cancelFingerprint(): Promise<void> {
		this.#sessionSeq += 1;
		await this.#releaseFprintDevice(true);
	}
}

const PAM_SERVICE_PATHS = [
	'/etc/pam.d/sauce',
	'/etc/pam.d/shell',
	'/etc/pam.d/system-auth',
	'/etc/pam.d/common-auth',
	'/etc/pam.d/login'
] as const;

/** Health check for PAM service configuration, wired onto `lockModule.check`. */
export function checkPamService(): readonly DoctorCheck[] {
	const pamService = PAM_SERVICE_PATHS.find((p) => existsSync(p));
	return [
		{
			id: 'security.pam-service',
			category: 'security',
			name: 'PAM Service',
			status: pamService ? 'ok' : 'warn',
			message: pamService
				? `PAM service configuration found (${pamService})`
				: 'No standard PAM service file found under /etc/pam.d/',
			hint: pamService
				? undefined
				: 'Install /etc/pam.d/sauce (or ensure /etc/pam.d/system-auth exists) for password auth.'
		}
	];
}

/** Creates a hardened PAM + native fprintd + AccountsService auth backend bound to `ctx`. */
export function createPamFprintAuth(ctx: ModuleContext): AuthService {
	return new PamFprintAuth(ctx);
}
