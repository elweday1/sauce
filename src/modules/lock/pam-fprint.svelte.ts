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
import {
	callDbusMethod,
	createDbusProxy,
	getAllDbusProperties,
	type DbusProxy
} from '#gtk/dbus';
import { getGI, readFileTextAsync } from '#gtk';
import {
	fileExistsSync,
	getEnv,
	getHomeDir,
	isExecutableSync,
	normalizePosixPath
} from '../../host/env.ts';
import { HOST_API_VERSION, type DoctorCheck, type ModuleContext } from '#host';

const FPRINT_BUS = 'net.reactivated.Fprint';
const FPRINT_MANAGER_PATH = '/net/reactivated/Fprint/Manager';
const FPRINT_MANAGER_IFACE = 'net.reactivated.Fprint.Manager';
const FPRINT_DEVICE_IFACE = 'net.reactivated.Fprint.Device';

const ACCOUNTS_BUS = 'org.freedesktop.Accounts';
const ACCOUNTS_PATH = '/org/freedesktop/Accounts';
const ACCOUNTS_IFACE = 'org.freedesktop.Accounts';
const ACCOUNTS_USER_IFACE = 'org.freedesktop.Accounts.User';

const PAM_CONVERSATION_TIMEOUT_MS = 30_000;

interface ActivePamSession {
	user: string;
	service: string;
	proc: any;
	stdin: any;
	stdout: any;
	timer: ReturnType<typeof setTimeout> | null;
	waitingForInput: boolean;
	disposed: boolean;
	lastInfoMessage: string;
	lastErrorMessage: string;
	callbacks?: PamConversationCallbacks;
	resolvePending: ((step: PamConversationStep) => void) | null;
}

function writeHelperLineAsync(stdin: any, line: string): Promise<boolean> {
	const GLib = getGI('GLib', '2.0');
	if (!stdin || !GLib?.Bytes) return Promise.resolve(false);
	const encoded = new TextEncoder().encode(`${line}\n`);
	return new Promise<boolean>((resolve) => {
		let offset = 0;
		const finish = (ok: boolean) => {
			encoded.fill(0);
			resolve(ok);
		};
		const step = () => {
			const slice = offset === 0 ? encoded : encoded.subarray(offset);
			const gbytes = GLib.Bytes.new ? GLib.Bytes.new(slice) : new GLib.Bytes(slice);
			try {
				if (typeof stdin.write_bytes_async === 'function') {
					stdin.write_bytes_async(
						gbytes,
						GLib.PRIORITY_DEFAULT ?? 0,
						null,
						(stream: any, res: any) => {
							try {
								const written = Number(stream.write_bytes_finish(res));
								if (!Number.isFinite(written) || written <= 0) {
									finish(false);
									return;
								}
								offset += written;
								if (offset >= encoded.byteLength) {
									if (typeof stream.flush_async === 'function') {
										stream.flush_async(
											GLib.PRIORITY_DEFAULT ?? 0,
											null,
											(s: any, fres: any) => {
												try {
													s.flush_finish(fres);
												} catch {
													// ignore
												}
												finish(true);
											}
										);
									} else {
										finish(true);
									}
								} else {
									step();
								}
							} catch {
								finish(false);
							}
						}
					);
				} else if (typeof stdin.write_all_async === 'function') {
					stdin.write_all_async(
						slice,
						GLib.PRIORITY_DEFAULT ?? 0,
						null,
						(stream: any, res: any) => {
							try {
								stream.write_all_finish(res);
								finish(true);
							} catch {
								finish(false);
							}
						}
					);
				} else {
					finish(false);
				}
			} catch {
				finish(false);
			}
		};
		step();
	});
}

function gbytesToUint8Array(bytes: any): Uint8Array {
	if (!bytes) return new Uint8Array(0);
	if (bytes instanceof Uint8Array) return bytes;
	if (typeof bytes.toArray === 'function') {
		const arr = bytes.toArray();
		return arr instanceof Uint8Array ? arr : new Uint8Array(arr);
	}
	if (typeof bytes.get_data === 'function') {
		const arr = bytes.get_data();
		return arr instanceof Uint8Array ? arr : new Uint8Array(arr ?? []);
	}
	return new Uint8Array(0);
}

function decodeBytesUtf8(bytes: any): string {
	const arr = gbytesToUint8Array(bytes);
	if (arr.byteLength === 0) return '';
	return new TextDecoder('utf-8').decode(arr);
}

function createCleanSubprocessLauncher(flags: number): any | null {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.SubprocessLauncher) return null;

	const launcher = new Gio.SubprocessLauncher({ flags });
	const curPreload = GLib?.getenv?.('LD_PRELOAD');
	if (
		typeof curPreload === 'string' &&
		(curPreload.includes('libwayland_blur') || curPreload.includes('libgtk4-layer-shell'))
	) {
		const filtered = curPreload
			.split(/[:\s]+/)
			.filter(
				(entry) =>
					entry.length > 0 &&
					!entry.includes('libwayland_blur') &&
					!entry.includes('libgtk4-layer-shell')
			);
		if (filtered.length === 0) {
			launcher.unsetenv('LD_PRELOAD');
		} else {
			launcher.setenv('LD_PRELOAD', filtered.join(':'), true);
		}
	}
	return launcher;
}

function findNativeBinary(name: string): string | null {
	if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
		return null;
	}

	const GLib = getGI('GLib', '2.0');
	const candidates: string[] = [];
	const pushCandidate = (p: string) => {
		const norm = normalizePosixPath(p);
		if (norm && !candidates.includes(norm)) candidates.push(norm);
	};

	const envDir = getEnv('SHELL_NATIVE_DIR');
	if (envDir) {
		pushCandidate(`${envDir.replace(/\/+$/, '')}/${name}`);
	}

	const programPath = (globalThis as Record<string, any>).imports?.system?.programPath;
	if (typeof programPath === 'string' && programPath.trim()) {
		const dir =
			typeof GLib?.path_get_dirname === 'function'
				? String(GLib.path_get_dirname(programPath))
				: programPath.replace(/\/[^/]*$/, '') || '.';
		pushCandidate(`${dir}/native/${name}`);
		pushCandidate(`${dir}/dist/native/${name}`);
		pushCandidate(`${dir}/../dist/native/${name}`);
		pushCandidate(`${dir}/../native/${name}`);
	}

	const cwd =
		typeof GLib?.get_current_dir === 'function'
			? String(GLib.get_current_dir())
			: typeof process !== 'undefined' && typeof process.cwd === 'function'
				? process.cwd()
				: '';
	if (cwd) {
		pushCandidate(`${cwd}/dist/native/${name}`);
	}

	const userConfigDir =
		typeof GLib?.get_user_config_dir === 'function'
			? String(GLib.get_user_config_dir())
			: getEnv('XDG_CONFIG_HOME') || `${getHomeDir()}/.config`;
	pushCandidate(`${userConfigDir}/shell/native/${name}`);

	const userDataDir =
		typeof GLib?.get_user_data_dir === 'function'
			? String(GLib.get_user_data_dir())
			: getEnv('XDG_DATA_HOME') || `${getHomeDir()}/.local/share`;
	pushCandidate(`${userDataDir}/shell/native/${name}`);
	pushCandidate(`${getHomeDir()}/.local/share/shell/native/${name}`);
	pushCandidate(`/usr/local/lib/shell/dist/native/${name}`);
	pushCandidate(`/usr/local/lib/shell/native/${name}`);
	pushCandidate(`/usr/lib/shell/dist/native/${name}`);
	pushCandidate(`/usr/lib/shell/native/${name}`);

	for (const candidate of candidates) {
		if (isExecutableSync(candidate)) {
			return candidate;
		}
	}
	return null;
}

function terminateSubprocessGracefully(
	proc: any,
	alreadyExited: () => boolean,
	graceMs = 500
): () => void {
	const GLib = getGI('GLib', '2.0');
	if (!proc || alreadyExited()) return () => {};

	let timerId: number | null = null;
	let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

	const cancelEscalation = () => {
		if (timerId !== null) {
			try {
				GLib?.Source?.remove?.(timerId);
			} catch {
				// ignore
			}
			timerId = null;
		}
		if (fallbackTimer !== null) {
			clearTimeout(fallbackTimer);
			fallbackTimer = null;
		}
	};

	let sentSigterm = false;
	if (typeof proc.send_signal === 'function') {
		try {
			proc.send_signal(15);
			sentSigterm = true;
		} catch {
			sentSigterm = false;
		}
	}

	if (!sentSigterm) {
		try {
			proc.force_exit?.();
		} catch {
			// ignore
		}
		return cancelEscalation;
	}

	const escalate = () => {
		timerId = null;
		fallbackTimer = null;
		if (alreadyExited()) return;
		try {
			if (!proc.get_if_exited?.() && !proc.get_if_signaled?.()) {
				proc.force_exit?.();
			}
		} catch {
			// ignore
		}
	};

	if (typeof GLib?.timeout_add === 'function') {
		timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, graceMs, () => {
			escalate();
			return GLib.SOURCE_REMOVE ?? false;
		});
	} else {
		fallbackTimer = setTimeout(escalate, graceMs);
	}

	return cancelEscalation;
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
		if (trimmed && trimmed.startsWith('/') && fileExistsSync(trimmed)) {
			return trimmed;
		}
	}
	if (homeDir) {
		const face = `${homeDir.replace(/\/+$/, '')}/.face`;
		if (fileExistsSync(face)) return face;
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
	#cancellable: any = null;
	#warnedMissingPam = false;
	#pamSession: ActivePamSession | null = null;

	// Native fprintd D-Bus verification session state
	#defaultFprintDevicePath: string | null = null;
	#activeDeviceProxy: DbusProxy | null = null;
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

		const GLib = getGI('GLib', '2.0');
		const Gio = getGI('Gio', '2.0');
		this.#cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;

		const user = String(GLib?.get_user_name?.() || 'user');
		const real = String(GLib?.get_real_name?.() || '').trim();
		this.username = user;
		this.displayName = real && real !== 'Unknown' ? real : user;
		this.avatarPath = resolveExistingAvatar(null, getHomeDir());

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
			this.#cancellable?.cancel?.();
		} catch {
			// ignore
		}
		this.#cancellable = null;

		this.cancelPamConversation();

		// Ensure fprintd device is stopped and released cleanly without leaking a claimed sensor
		await this.#releaseFprintDevice(true);
	}

	/* ---------- AccountsService Hydration & Multi-User Listing ---------- */

	async #hydrateAccountsUser(username: string): Promise<void> {
		try {
			const objPath = await callDbusMethod<string>({
				bus: 'system',
				name: ACCOUNTS_BUS,
				path: ACCOUNTS_PATH,
				iface: ACCOUNTS_IFACE,
				method: 'FindUserByName',
				signature: '(s)',
				args: [username],
				timeoutMs: 3000,
				cancellable: this.#cancellable
			});
			if (!this.#started || typeof objPath !== 'string' || !objPath) return;

			const props = await getAllDbusProperties(
				{
					bus: 'system',
					name: ACCOUNTS_BUS,
					path: objPath,
					iface: ACCOUNTS_USER_IFACE
				},
				this.#cancellable
			);
			if (!this.#started) return;

			const realName = typeof props.RealName === 'string' ? props.RealName.trim() : '';
			if (realName) {
				this.displayName = realName;
			}
			const homeDir = typeof props.HomeDirectory === 'string' ? props.HomeDirectory : getHomeDir();
			const avatar = resolveExistingAvatar(props.IconFile, homeDir);
			if (avatar) {
				this.avatarPath = avatar;
			}
		} catch {
			// AccountsService unavailable — keep GLib / ~/.face defaults
		}
	}

	async listUsers(): Promise<AuthUserInfo[]> {
		// 1. Prefer AccountsService D-Bus
		try {
			const paths = await callDbusMethod<string[]>({
				bus: 'system',
				name: ACCOUNTS_BUS,
				path: ACCOUNTS_PATH,
				iface: ACCOUNTS_IFACE,
				method: 'ListCachedUsers',
				timeoutMs: 3000,
				cancellable: this.#cancellable
			});
			if (Array.isArray(paths) && paths.length > 0) {
				const loaded = await Promise.all(
					paths.map(async (objPath): Promise<AuthUserInfo | null> => {
						try {
							const props = await getAllDbusProperties(
								{
									bus: 'system',
									name: ACCOUNTS_BUS,
									path: objPath,
									iface: ACCOUNTS_USER_IFACE
								},
								this.#cancellable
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
		const raw = await readFileTextAsync('/etc/passwd', this.#cancellable);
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
		try {
			session.stdin?.close?.(null);
		} catch {
			// ignore
		}
		terminateSubprocessGracefully(
			session.proc,
			() => Boolean(session.proc?.get_if_exited?.() || session.proc?.get_if_signaled?.()),
			250
		);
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
			const Gio = getGI('Gio', '2.0');
			const GLib = getGI('GLib', '2.0');
			if (!Gio?.SubprocessLauncher || !Gio?.DataInputStream || !GLib?.Bytes) {
				const message = 'Gio.SubprocessLauncher unavailable';
				this.lastAuthError = message;
				resolve({ done: true, ok: false, message });
				return;
			}

			const flags =
				Gio.SubprocessFlags.STDIN_PIPE |
				Gio.SubprocessFlags.STDOUT_PIPE |
				Gio.SubprocessFlags.STDERR_SILENCE;
			const launcher = createCleanSubprocessLauncher(flags);
			if (!launcher) {
				const message = 'Failed to create SubprocessLauncher';
				this.lastAuthError = message;
				resolve({ done: true, ok: false, message });
				return;
			}

			const argv: string[] = [pamBin, targetUser];
			if (service) argv.push(service);

			let proc: any;
			try {
				proc = launcher.spawnv(argv);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				this.lastAuthError = message;
				resolve({ done: true, ok: false, message });
				return;
			}

			const stdin = proc.get_stdin_pipe?.();
			const stdout = new Gio.DataInputStream({
				base_stream: proc.get_stdout_pipe(),
				close_base_stream: true
			});

			const session: ActivePamSession = {
				user: targetUser,
				service,
				proc,
				stdin,
				stdout,
				timer: null,
				waitingForInput: false,
				disposed: false,
				lastInfoMessage: '',
				lastErrorMessage: '',
				callbacks,
				resolvePending: resolve
			};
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
				settlePending(step);
			};

			const readNextLine = () => {
				if (session.disposed) return;
				stdout.read_line_async(GLib.PRIORITY_DEFAULT ?? 0, null, (_s: any, res: any) => {
					if (session.disposed) return;
					try {
						let rawLine: string | null = null;
						if (typeof stdout.read_line_finish_utf8 === 'function') {
							const [str] = stdout.read_line_finish_utf8(res);
							rawLine = str;
						} else {
							const [bytes] = stdout.read_line_finish(res);
							rawLine = bytes ? decodeBytesUtf8(bytes) : null;
						}
						if (rawLine === null || rawLine === undefined) {
							finishConversation(false, undefined, 'Authentication failed');
							return;
						}
						const trimmed = rawLine.trim();
						if (!trimmed) {
							readNextLine();
							return;
						}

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
							readNextLine();
							return;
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
							readNextLine();
							return;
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
							readNextLine();
							return;
						}

						if (parsed.type === 'prompt') {
							const style: PamPromptStyle = parsed.style === 'visible' ? 'visible' : 'secret';
							const label = normalizePromptLabel(parsed.text, style);

							if (!firstPromptConsumed) {
								firstPromptConsumed = true;
								this.#armPamTimeout(session);
								void writeHelperLineAsync(stdin, initialResponse).then((okWrite) => {
									if (!okWrite && !session.disposed) {
										finishConversation(false, 5, 'PAM helper connection closed');
									}
								});
								readNextLine();
								return;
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
							readNextLine();
							return;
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

						readNextLine();
					} catch {
						finishConversation(false, undefined, 'PAM authentication helper error');
					}
				});
			};

			readNextLine();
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
			if (callbacks) active.callbacks = callbacks;
			this.#armPamTimeout(active);
			return await new Promise<PamConversationStep>((resolve) => {
				active.resolvePending = resolve;
				void writeHelperLineAsync(active.stdin, response ?? '').then((okWrite) => {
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

		const pamBin = findNativeBinary('shell-pam');
		if (!pamBin) {
			if (!this.#warnedMissingPam) {
				this.#warnedMissingPam = true;
				console.error(
					'[shell:lock] Hardened PAM helper "dist/native/shell-pam" not found; refusing insecure fallback.'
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
			const devPath = await callDbusMethod<string>({
				bus: 'system',
				name: FPRINT_BUS,
				path: FPRINT_MANAGER_PATH,
				iface: FPRINT_MANAGER_IFACE,
				method: 'GetDefaultDevice',
				timeoutMs: 3000,
				cancellable: this.#cancellable
			});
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
			const fingers = await callDbusMethod<string[]>({
				bus: 'system',
				name: FPRINT_BUS,
				path: devPath,
				iface: FPRINT_DEVICE_IFACE,
				method: 'ListEnrolledFingers',
				signature: '(s)',
				args: [user],
				timeoutMs: 3000,
				cancellable: this.#cancellable
			});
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

		const proxy = this.#activeDeviceProxy;
		const wasVerifying = this.#verifying;
		const wasClaimed = this.#claimed;

		this.#activeDeviceProxy = null;
		this.#verifying = false;
		this.#claimed = false;

		if (resetToIdle) {
			this.fprintStatus = this.fprintAvailable ? 'idle' : 'unavailable';
		}

		if (proxy) {
			try {
				if (wasVerifying) {
					await proxy.call('VerifyStop', undefined, undefined, 2500).catch(() => {});
				}
				if (wasClaimed) {
					await proxy.call('Release', undefined, undefined, 2500).catch(() => {});
				}
			} finally {
				proxy.destroy();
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

		const proxy = createDbusProxy({
			bus: 'system',
			name: FPRINT_BUS,
			path: devPath,
			iface: FPRINT_DEVICE_IFACE
		});
		this.#activeDeviceProxy = proxy;

		try {
			await proxy.call('Claim', '(s)', [targetUser], 4000, this.#cancellable);
			if (!this.#started || seq !== this.#sessionSeq) {
				await proxy.call('Release', undefined, undefined, 2500).catch(() => {});
				proxy.destroy();
				if (this.#activeDeviceProxy === proxy) this.#activeDeviceProxy = null;
				return;
			}
			this.#claimed = true;

			// Subscribe to `VerifyStatus(s result, b done)` BEFORE calling `VerifyStart` so zero signals race
			this.#verifySignalUnsub = proxy.onSignal('VerifyStatus', (result: string, done: boolean) => {
				if (!this.#started || seq !== this.#sessionSeq) return;
				const ev = mapFprintVerifyResult(String(result ?? ''));
				if (done || ev.status === 'matched' || ev.status === 'unavailable') {
					this.#verifying = false;
					void this.#releaseFprintDevice(false);
				}
				emit(ev);
			});

			await proxy.call('VerifyStart', '(s)', ['any'], 4000, this.#cancellable);
			if (!this.#started || seq !== this.#sessionSeq) {
				await this.#releaseFprintDevice(false);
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
	'/etc/pam.d/shell',
	'/etc/pam.d/login',
	'/etc/pam.d/system-auth',
	'/etc/pam.d/common-auth'
] as const;

/** Health check for PAM service configuration, wired onto `lockModule.check`. */
export function checkPamService(): readonly DoctorCheck[] {
	const pamService = PAM_SERVICE_PATHS.find((p) => fileExistsSync(p));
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
				: 'Install /etc/pam.d/shell (or ensure /etc/pam.d/login exists) for password auth.'
		}
	];
}

/** Creates a hardened PAM + native fprintd + AccountsService auth backend bound to `ctx`. */
export function createPamFprintAuth(ctx: ModuleContext): AuthService {
	return new PamFprintAuth(ctx);
}
