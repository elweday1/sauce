/**
 * Hardened Polkit Authentication Agent (`src/modules/polkit/polkit-agent.svelte.ts`).
 *
 * Implements `org.freedesktop.PolicyKit1.AuthenticationAgent` on the system bus with:
 * - Boot race immunity: watches `org.freedesktop.PolicyKit1` via `watchDbusName` AND resolves
 *   the active logind `sessionId` asynchronously (retrying cleanly on boot / polkitd restart).
 * - 30-second hard timeout on `polkit-agent-helper-1` (no permanent `authenticating=true` wedge!).
 * - Full `details` (`a{ss}`) parsing to display the exact program/command requesting privilege.
 * - Multi-identity admin user picker across all authorized `unix-user` identities.
 * - Full multi-prompt PAM conversations (`PAM_PROMPT_ECHO_OFF`, `PAM_PROMPT_ECHO_ON`,
 *   `PAM_TEXT_INFO`, `PAM_ERROR_MSG`) for passwords, 2FA OTPs, and hardware security keys.
 * - Clean deferral while `session?.locked` is true (never presents behind lockscreen!).
 */

import { untrack } from 'svelte';
import type { InputModeContract, SessionContract } from './deps.types.ts';
import {
	callDbusMethod,
	exportDbusService,
	getDbusProperty,
	packVariant,
	unpackVariant,
	watchDbusName,
	type DbusInterfaceSpec,
	type ExportedDbusService
} from '#sys/dbus';
import { env } from '#sys/desktop';
import { readLink, readText } from '#sys/fs';
import { spawn, which, type ChildProcess } from '#sys/process';
import { isExecutableSync } from '#host/env';
import type { EventHandle, ModuleContext } from '#host';

const AGENT_OBJECT_PATH = '/org/shell/PolicyKit1/AuthenticationAgent';
const POLKIT_BUS_NAME = 'org.freedesktop.PolicyKit1';
const POLKIT_AUTH_PATH = '/org/freedesktop/PolicyKit1/Authority';
const POLKIT_AUTH_IFACE = 'org.freedesktop.PolicyKit1.Authority';
const HELPER_TIMEOUT_MS = 30_000;

const AGENT_IFACE_SPEC: DbusInterfaceSpec = {
	name: 'org.freedesktop.PolicyKit1.AuthenticationAgent',
	methods: [
		{
			name: 'BeginAuthentication',
			args: [
				{ name: 'action_id', type: 's', direction: 'in' },
				{ name: 'message', type: 's', direction: 'in' },
				{ name: 'icon_name', type: 's', direction: 'in' },
				{ name: 'details', type: 'a{ss}', direction: 'in' },
				{ name: 'cookie', type: 's', direction: 'in' },
				{ name: 'identities', type: 'a(sa{sv})', direction: 'in' }
			]
		},
		{
			name: 'CancelAuthentication',
			args: [{ name: 'cookie', type: 's', direction: 'in' }]
		}
	]
};

export interface PolkitIdentity {
	readonly uid: number;
	readonly username: string;
	readonly displayName: string;
	readonly groupName?: string;
}

export interface PolkitDetailEntry {
	readonly key: string;
	readonly label: string;
	readonly value: string;
}

export interface PolkitPrompt {
	readonly actionId: string;
	readonly message: string;
	readonly iconName: string;
	readonly cookie: string;
	readonly identities: PolkitIdentity[];
	readonly commandDisplay: string;
	readonly callerAttribution: string;
	readonly details: PolkitDetailEntry[];
	readonly isDemo: boolean;
}

interface ActiveHelperSession {
	proc: ChildProcess;
	abortController: AbortController;
	writeChain: Promise<boolean>;
	timer: ReturnType<typeof setTimeout> | null;
	waitingForInput: boolean;
	disposed: boolean;
	lastPamError: string;
	resolvePendingSubmit: ((result: { done: boolean; ok: boolean; error: string }) => void) | null;
}

async function readTextSafe(filePath: string): Promise<string | null> {
	try {
		return await readText(filePath);
	} catch {
		return null;
	}
}

interface PasswdEntry {
	uid: number;
	gid: number;
	username: string;
	displayName: string;
}

interface PasswdCacheData {
	loadedAtMs: number;
	byUid: Map<number, PasswdEntry>;
	byName: Map<string, PasswdEntry>;
	byPrimaryGid: Map<number, PasswdEntry[]>;
}

interface GroupEntry {
	gid: number;
	name: string;
	members: string[];
}

interface GroupCacheData {
	loadedAtMs: number;
	byGid: Map<number, GroupEntry>;
}

const IDENTITY_CACHE_TTL_MS = 60_000;
let passwdCache: PasswdCacheData | null = null;
let groupCache: GroupCacheData | null = null;

async function loadPasswdCache(forceRefresh = false): Promise<PasswdCacheData> {
	const now = Date.now();
	if (!forceRefresh && passwdCache && now - passwdCache.loadedAtMs < IDENTITY_CACHE_TTL_MS) {
		return passwdCache;
	}
	const byUid = new Map<number, PasswdEntry>();
	const byName = new Map<string, PasswdEntry>();
	const byPrimaryGid = new Map<number, PasswdEntry[]>();
	const raw = (await readTextSafe('/etc/passwd')) ?? '';
	for (const line of raw.split('\n')) {
		const parts = line.split(':');
		if (parts.length < 5) continue;
		const uid = Number(parts[2]);
		const gid = Number(parts[3]);
		if (!Number.isFinite(uid)) continue;
		const username = parts[0].trim();
		if (!username) continue;
		const displayName = (parts[4].split(',')[0] ?? '').trim() || username;
		const entry: PasswdEntry = {
			uid,
			gid: Number.isFinite(gid) ? gid : -1,
			username,
			displayName
		};
		byUid.set(uid, entry);
		byName.set(username, entry);
		if (entry.gid >= 0) {
			const list = byPrimaryGid.get(entry.gid);
			if (list) list.push(entry);
			else byPrimaryGid.set(entry.gid, [entry]);
		}
	}
	passwdCache = { loadedAtMs: now, byUid, byName, byPrimaryGid };
	return passwdCache;
}

async function loadGroupCache(forceRefresh = false): Promise<GroupCacheData> {
	const now = Date.now();
	if (!forceRefresh && groupCache && now - groupCache.loadedAtMs < IDENTITY_CACHE_TTL_MS) {
		return groupCache;
	}
	const byGid = new Map<number, GroupEntry>();
	const raw = (await readTextSafe('/etc/group')) ?? '';
	for (const line of raw.split('\n')) {
		const parts = line.split(':');
		if (parts.length < 4) continue;
		const name = parts[0].trim();
		const gid = Number(parts[2]);
		if (!name || !Number.isFinite(gid)) continue;
		const members = parts[3]
			.split(',')
			.map((m) => m.trim())
			.filter(Boolean);
		byGid.set(gid, { gid, name, members });
	}
	groupCache = { loadedAtMs: now, byGid };
	return groupCache;
}

async function resolveIdentities(rawIdentities: unknown[]): Promise<PolkitIdentity[]> {
	const me = String(env.user || 'root');
	let passwd = await loadPasswdCache();
	const myRealName = passwd.byName.get(me)?.displayName || me;
	let groups: GroupCacheData | null = null;
	let refreshedPasswd = false;
	let refreshedGroups = false;

	const out: PolkitIdentity[] = [];
	const seenUids = new Set<number>();
	const seenUsernames = new Set<string>();

	const pushUserIdentity = (entry: PasswdEntry, groupName?: string) => {
		if (seenUids.has(entry.uid) || seenUsernames.has(entry.username)) return;
		seenUids.add(entry.uid);
		seenUsernames.add(entry.username);
		out.push({
			uid: entry.uid,
			username: entry.username,
			displayName: groupName ? `${entry.displayName} (${groupName})` : entry.displayName,
			...(groupName ? { groupName } : {})
		});
	};

	if (Array.isArray(rawIdentities)) {
		for (const ident of rawIdentities) {
			if (!Array.isArray(ident) || ident.length < 2) continue;
			const [kind, rawDetails] = ident;
			const unpackedDetails = unpackVariant(rawDetails);
			if (!unpackedDetails || typeof unpackedDetails !== 'object' || Array.isArray(unpackedDetails)) continue;
			const detailsObj = unpackedDetails as Record<string, unknown>;

			if (kind === 'unix-user') {
				const uidVal = unpackVariant(detailsObj.uid);
				const uid = Number(uidVal);
				if (!Number.isFinite(uid) || seenUids.has(uid)) continue;
				let found = passwd.byUid.get(uid);
				if (!found && !refreshedPasswd) {
					refreshedPasswd = true;
					passwd = await loadPasswdCache(true);
					found = passwd.byUid.get(uid);
				}
				if (found) {
					pushUserIdentity(found);
				} else {
					seenUids.add(uid);
					const fallbackName = uid === 0 ? 'root' : `uid:${uid}`;
					seenUsernames.add(fallbackName);
					out.push({
						uid,
						username: fallbackName,
						displayName: uid === 0 ? 'Administrator (root)' : `UID ${uid}`
					});
				}
			} else if (kind === 'unix-group') {
				const gidVal = unpackVariant(detailsObj.gid);
				const gid = Number(gidVal);
				if (!Number.isFinite(gid)) continue;
				if (!groups) groups = await loadGroupCache();
				let grp = groups.byGid.get(gid);
				if (!grp && !refreshedGroups) {
					refreshedGroups = true;
					groups = await loadGroupCache(true);
					grp = groups.byGid.get(gid);
				}
				const groupName = grp?.name ?? `gid:${gid}`;
				const memberNames = new Set<string>(grp?.members ?? []);
				const primaryMembers = passwd.byPrimaryGid.get(gid) ?? [];
				for (const pm of primaryMembers) {
					memberNames.add(pm.username);
				}

				let addedFromGroup = 0;
				for (const memberName of memberNames) {
					let entry = passwd.byName.get(memberName);
					if (!entry && !refreshedPasswd) {
						refreshedPasswd = true;
						passwd = await loadPasswdCache(true);
						entry = passwd.byName.get(memberName);
					}
					if (entry) {
						pushUserIdentity(entry, groupName);
						addedFromGroup += 1;
					} else if (!seenUsernames.has(memberName)) {
						seenUsernames.add(memberName);
						out.push({
							uid: -1,
							username: memberName,
							displayName: `${memberName} (${groupName})`,
							groupName
						});
						addedFromGroup += 1;
					}
				}

				// External/NSS group (e.g. LDAP/SSSD) not enumerated in local /etc/group:
				// surface the group identity cleanly bound to the active user so auth remains usable.
				if (addedFromGroup === 0 && !seenUsernames.has(me)) {
					const meEntry = passwd.byName.get(me);
					seenUsernames.add(me);
					if (meEntry) seenUids.add(meEntry.uid);
					out.push({
						uid: meEntry?.uid ?? -1,
						username: me,
						displayName: `${meEntry?.displayName ?? myRealName} (group: ${groupName})`,
						groupName
					});
				}
			}
		}
	}

	if (out.length === 0) {
		out.push({
			uid: -1,
			username: me,
			displayName: myRealName
		});
	}

	// Put current user first if authorized; sort unresolved uid (-1) after known uids
	out.sort((a, b) => {
		if (a.username === me && b.username !== me) return -1;
		if (b.username === me && a.username !== me) return 1;
		const aUid = a.uid >= 0 ? a.uid : Number.MAX_SAFE_INTEGER;
		const bUid = b.uid >= 0 ? b.uid : Number.MAX_SAFE_INTEGER;
		return aUid - bUid;
	});

	return out;
}

function parsePolkitDetails(rawDetails: unknown): {
	commandDisplay: string;
	callerPid: number | null;
	details: PolkitDetailEntry[];
} {
	const unpacked = unpackVariant(rawDetails);
	const dict =
		unpacked && typeof unpacked === 'object' && !Array.isArray(unpacked)
			? (unpacked as Record<string, unknown>)
			: {};

	let commandDisplay = '';
	const preferredCmdKeys = [
		'command_line',
		'polkit.command_line',
		'program',
		'polkit.program',
		'unit',
		'target'
	];
	for (const k of preferredCmdKeys) {
		const v = unpackVariant(dict[k]);
		if (typeof v === 'string' && v.trim()) {
			commandDisplay = v.trim();
			break;
		}
	}

	let callerPid: number | null = null;
	for (const k of ['polkit.caller-pid', 'polkit.subject-pid', 'caller-pid', 'subject-pid']) {
		const rawPid = unpackVariant(dict[k]);
		if (rawPid !== undefined && rawPid !== null) {
			const parsed = Number(String(rawPid).trim());
			if (Number.isInteger(parsed) && parsed > 0) {
				callerPid = parsed;
				break;
			}
		}
	}

	const labelMap: Record<string, string> = {
		command_line: 'Command',
		'polkit.command_line': 'Command',
		program: 'Program',
		'polkit.program': 'Program',
		'polkit.caller-pid': 'Caller PID',
		'polkit.subject-pid': 'Subject PID',
		user: 'Target User',
		unit: 'Systemd Unit',
		verb: 'Operation',
		'polkit.gettext_domain': 'Domain'
	};

	const details: PolkitDetailEntry[] = [];
	for (const [k, rawV] of Object.entries(dict)) {
		if (k === 'polkit.message' || k === 'polkit.gettext_domain') continue;
		const v = String(unpackVariant(rawV) ?? '').trim();
		if (!v) continue;
		details.push({
			key: k,
			label: labelMap[k] ?? k.replace(/^polkit\./, '').replace(/[_-]+/g, ' '),
			value: v
		});
	}

	return { commandDisplay, callerPid, details };
}

async function readSymlinkTargetAsync(linkPath: string): Promise<string> {
	return (await readLink(linkPath)) ?? '';
}

async function resolveCallerAttributionAsync(pid: number | null): Promise<string> {
	if (!pid || !Number.isInteger(pid) || pid <= 0) return '';
	const [commRaw, exeTarget] = await Promise.all([
		readTextSafe(`/proc/${pid}/comm`),
		readSymlinkTargetAsync(`/proc/${pid}/exe`)
	]);
	const comm = (commRaw ?? '').trim();
	const exeClean = exeTarget.replace(/\s*\(deleted\)\s*$/, '').trim();
	const exeBase = exeClean ? (exeClean.split('/').filter(Boolean).pop() ?? '') : '';
	const appName =
		exeBase && comm && exeBase.toLowerCase() !== comm.toLowerCase()
			? `${exeBase} / ${comm}`
			: exeBase || comm || 'process';
	return `Requested by ${appName} (PID ${pid})`;
}

function findPolkitHelperBinary(): string | null {
	const candidates = [
		'/usr/lib/polkit-1/polkit-agent-helper-1',
		'/usr/libexec/polkit-agent-helper-1',
		'/usr/libexec/polkit-1/polkit-agent-helper-1',
		'/usr/lib64/polkit-1/polkit-agent-helper-1',
		'/usr/lib/x86_64-linux-gnu/polkit-1/polkit-agent-helper-1',
		'/usr/lib/aarch64-linux-gnu/polkit-1/polkit-agent-helper-1'
	];
	for (const p of candidates) {
		if (isExecutableSync(p)) return p;
	}
	return which('polkit-agent-helper-1');
}

function writeHelperLineAsync(session: ActiveHelperSession, line: string): Promise<boolean> {
	const encoded = new TextEncoder().encode(`${line}\n`);
	const run = session.writeChain
		.catch(() => true)
		.then(async () => {
			try {
				if (session.disposed || session.abortController.signal.aborted) {
					return false;
				}
				await session.proc.writeStdin(encoded);
				return true;
			} catch {
				return false;
			} finally {
				encoded.fill(0);
			}
		});
	session.writeChain = run;
	return run;
}

function formatIdentityLabel(identity: PolkitIdentity | null): string | undefined {
	if (!identity) return undefined;
	if (identity.displayName && identity.displayName !== identity.username) {
		return `${identity.displayName} (${identity.username})`;
	}
	return identity.username;
}

function formatPromptDetail(req: PolkitPrompt, expanded: boolean): string | undefined {
	if (!expanded) {
		return (
			[req.commandDisplay, req.callerAttribution].filter(Boolean).join(' · ') ||
			(req.actionId ? `Action: ${req.actionId}` : undefined)
		);
	}
	const lines: string[] = [];
	if (req.actionId) lines.push(`Action: ${req.actionId}`);
	if (req.callerAttribution) lines.push(req.callerAttribution);
	for (const entry of req.details) {
		lines.push(`${entry.label}: ${entry.value}`);
	}
	return lines.join('\n') || undefined;
}

class PolkitAgentController {
	ctx = $state.raw<ModuleContext | null>(null);
	registered = $state(false);
	prompt = $state<PolkitPrompt | null>(null);
	selectedIdentityIdx = $state(0);
	detailsExpanded = $state(false);
	authenticating = $state(false);
	echoMode = $state<'off' | 'on'>('off');
	pamPromptLabel = $state('Password');
	infoMessage = $state('');
	errorMessage = $state('');
	lockOverlayEngaged = $state(false);
	announcementSeq = $state(0);
	lastAnnouncement = $state<{ text: string; priority: 'low' | 'medium' | 'high' }>({
		text: '',
		priority: 'medium'
	});

	#exportedObj: ExportedDbusService | null = null;
	#unwatchPolkit: (() => void) | null = null;
	#activeInvocation: any = null;
	#pendingCookie = '';
	#registeredSessionId = '';
	#started = false;
	#polkitPresent = false;
	#registerInFlight = false;
	#retrySessionTimer: ReturnType<typeof setTimeout> | null = null;
	#sessionRetryAttempt = 0;
	#helper: ActiveHelperSession | null = null;

	getSession(explicitCtx?: ModuleContext): SessionContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<SessionContract>('session');
	}

	getInputMode(explicitCtx?: ModuleContext): InputModeContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<InputModeContract>('input-mode');
	}

	get isDeferredByLock(): boolean {
		const session = this.getSession();
		return Boolean(session?.locked || this.lockOverlayEngaged);
	}

	get visiblePrompt(): PolkitPrompt | null {
		if (!this.prompt) return null;
		if (this.isDeferredByLock) return null;
		return this.prompt;
	}

	get activeIdentity(): PolkitIdentity | null {
		if (!this.prompt || this.prompt.identities.length === 0) return null;
		return this.prompt.identities[this.selectedIdentityIdx] ?? this.prompt.identities[0];
	}

	#announce(text: string, priority: 'low' | 'medium' | 'high' = 'medium'): void {
		if (!text.trim()) return;
		this.lastAnnouncement = { text: text.trim(), priority };
		this.announcementSeq += 1;
	}

	#disposeHelper(): void {
		const h = this.#helper;
		if (!h) return;
		this.#helper = null;
		h.disposed = true;
		if (h.timer !== null) {
			clearTimeout(h.timer);
			h.timer = null;
		}
		if (h.resolvePendingSubmit) {
			const res = h.resolvePendingSubmit;
			h.resolvePendingSubmit = null;
			res({ done: true, ok: false, error: 'Authentication cancelled' });
		}
		try {
			h.abortController.abort();
		} catch {
			// ignore
		}
		void h.proc.closeStdin().catch(() => {});
		h.proc.kill('SIGKILL');
	}

	#clearPrompt(): void {
		this.#disposeHelper();
		this.prompt = null;
		this.#activeInvocation = null;
		this.#pendingCookie = '';
		this.selectedIdentityIdx = 0;
		this.detailsExpanded = false;
		this.authenticating = false;
		this.echoMode = 'off';
		this.pamPromptLabel = 'Password';
		this.infoMessage = '';
		this.errorMessage = '';
	}

	#completeInvocationSuccess(): void {
		const inv = this.#activeInvocation;
		this.#announce('Authentication succeeded', 'medium');
		this.#clearPrompt();
		if (inv) {
			try {
				inv.return_value(null);
			} catch {
				// ignore
			}
		}
	}

	#cancelActive(reason = 'Authentication cancelled by user'): void {
		const inv = this.#activeInvocation;
		this.#clearPrompt();
		if (inv) {
			try {
				inv.return_dbus_error('org.freedesktop.PolicyKit1.Error.Cancelled', reason);
			} catch {
				// ignore
			}
		}
	}

	toggleDetails(): void {
		if (!this.prompt) return;
		this.detailsExpanded = !this.detailsExpanded;
	}

	selectIdentity(idx: number): void {
		if (!this.prompt || idx < 0 || idx >= this.prompt.identities.length) return;
		if (idx === this.selectedIdentityIdx) return;
		this.#disposeHelper();
		this.selectedIdentityIdx = idx;
		this.authenticating = false;
		this.echoMode = 'off';
		this.pamPromptLabel = 'Password';
		this.infoMessage = '';
		this.errorMessage = '';
		const chosen = this.prompt.identities[idx];
		this.#announce(`Switched administrator identity to ${chosen.displayName}`, 'medium');
	}

	cancel(): void {
		this.#cancelActive('Authentication cancelled by user');
	}

	#armHelperTimeout(session: ActiveHelperSession): void {
		if (session.timer !== null) clearTimeout(session.timer);
		session.timer = setTimeout(() => {
			if (session.disposed) return;
			const resolvePending = session.resolvePendingSubmit;
			session.resolvePendingSubmit = null;
			this.#disposeHelper();
			this.authenticating = false;
			this.echoMode = 'off';
			this.pamPromptLabel = 'Password';
			this.errorMessage = 'Authentication timed out after 30 seconds';
			this.#announce(this.errorMessage, 'high');
			resolvePending?.({ done: true, ok: false, error: this.errorMessage });
		}, HELPER_TIMEOUT_MS);
	}

	#startHelperConversation(
		username: string,
		cookie: string,
		initialResponse: string
	): Promise<{ done: boolean; ok: boolean; error: string }> {
		return new Promise((resolve) => {
			const helperPath = findPolkitHelperBinary();
			if (!helperPath) {
				resolve({ done: true, ok: false, error: 'polkit-agent-helper-1 not found' });
				return;
			}

			try {
				const abortController = new AbortController();
				const proc = spawn([helperPath, username], {
					stdout: 'pipe',
					stderr: 'pipe',
					signal: abortController.signal
				});

				const session: ActiveHelperSession = {
					proc,
					abortController,
					writeChain: Promise.resolve(true),
					timer: null,
					waitingForInput: false,
					disposed: false,
					lastPamError: '',
					resolvePendingSubmit: resolve
				};
				this.#helper = session;
				this.#armHelperTimeout(session);

				const settleOnce = (result: { done: boolean; ok: boolean; error: string }) => {
					const cb = session.resolvePendingSubmit;
					session.resolvePendingSubmit = null;
					cb?.(result);
				};

				const finishSession = (ok: boolean, fallbackErr: string) => {
					if (session.disposed) return;
					const cb = session.resolvePendingSubmit;
					session.resolvePendingSubmit = null;
					const errMsg = ok ? '' : session.lastPamError || fallbackErr;
					this.#disposeHelper();
					if (cb) {
						cb({ done: true, ok, error: errMsg });
					} else if (this.prompt && this.prompt.cookie === cookie) {
						// Helper finished asynchronously between multi-step PAM submits
						this.authenticating = false;
						if (ok) {
							this.#completeInvocationSuccess();
						} else {
							this.echoMode = 'off';
							this.pamPromptLabel = 'Password';
							this.errorMessage = errMsg;
							this.#announce(errMsg, 'high');
						}
					}
				};

				// First line to polkit-agent-helper-1 is always the cookie
				void writeHelperLineAsync(session, cookie).then((okCookie) => {
					if (!okCookie && !session.disposed) {
						finishSession(false, 'Helper connection closed');
					}
				});
				let firstResponseConsumed = false;

				const handleLine = (rawLine: string) => {
					if (session.disposed) return;
					const line = rawLine.trim();
					if (!line) return;

					if (line.startsWith('PAM_PROMPT_ECHO_OFF') || line.startsWith('PAM_PROMPT_ECHO_ON')) {
						const isEchoOn = line.startsWith('PAM_PROMPT_ECHO_ON');
						const promptLabel =
							line.replace(/^PAM_PROMPT_ECHO_(?:OFF|ON)\s*/, '').replace(/:$/, '').trim() ||
							(isEchoOn ? 'Verification code' : 'Password');

						if (!firstResponseConsumed) {
							firstResponseConsumed = true;
							this.#armHelperTimeout(session);
							void writeHelperLineAsync(session, initialResponse).then((okWrite) => {
								if (!okWrite && !session.disposed) {
									finishSession(false, 'Helper connection closed');
								}
							});
						} else {
							// Multi-step PAM challenge (e.g., 2FA OTP / second factor)!
							session.waitingForInput = true;
							this.authenticating = false;
							this.echoMode = isEchoOn ? 'on' : 'off';
							this.pamPromptLabel = promptLabel;
							this.#armHelperTimeout(session);
							this.#announce(promptLabel, 'high');
							settleOnce({ done: false, ok: false, error: '' });
						}
					} else if (line.startsWith('PAM_ERROR_MSG')) {
						const msg = line.slice('PAM_ERROR_MSG'.length).trim();
						if (msg) {
							session.lastPamError = msg;
							this.errorMessage = msg;
							this.#announce(msg, 'high');
						}
					} else if (line.startsWith('PAM_TEXT_INFO')) {
						const msg = line.slice('PAM_TEXT_INFO'.length).trim();
						if (msg) {
							this.infoMessage = msg;
							this.#announce(msg, 'medium');
						}
					} else if (line === 'SUCCESS') {
						finishSession(true, '');
					} else if (line === 'FAILURE') {
						finishSession(false, 'Incorrect password');
					}
				};

				const drainStream = async (lines: AsyncIterable<string>) => {
					try {
						for await (const rawLine of lines) {
							if (session.disposed) break;
							handleLine(rawLine);
						}
					} catch {
						// ignore stream close
					}
				};

				void Promise.allSettled([
					drainStream(proc.stdoutLines),
					drainStream(proc.stderrLines),
					proc.exited
				]).then(() => {
					if (!session.disposed) {
						finishSession(false, 'Authentication failed');
					}
				});
			} catch {
				if (this.#helper) {
					this.#helper.resolvePendingSubmit = null;
				}
				this.#disposeHelper();
				resolve({ done: true, ok: false, error: 'Failed to launch polkit-agent-helper-1' });
			}
		});
	}

	async submit(response: string): Promise<{ done: boolean; ok: boolean }> {
		if (!this.prompt || this.authenticating) return { done: false, ok: false };

		if (this.prompt.isDemo) {
			if (!response) {
				this.errorMessage = 'Enter a password or press Esc to close demo';
				this.#announce(this.errorMessage, 'high');
				return { done: false, ok: false };
			}
			this.#announce('Demo authentication succeeded', 'medium');
			this.#clearPrompt();
			return { done: true, ok: true };
		}

		const identity = this.activeIdentity;
		if (!identity) {
			this.errorMessage = 'No authorized user identity available';
			this.#announce(this.errorMessage, 'high');
			return { done: true, ok: false };
		}

		if (!response && this.echoMode === 'off') {
			this.errorMessage = `Enter ${this.pamPromptLabel.toLowerCase()} to authenticate`;
			this.#announce(this.errorMessage, 'high');
			return { done: false, ok: false };
		}

		const currentCookie = this.prompt.cookie;
		const continuingHelper = Boolean(this.#helper && !this.#helper.disposed && this.#helper.waitingForInput);
		this.authenticating = true;
		this.errorMessage = '';
		if (!continuingHelper) {
			this.infoMessage = '';
		}

		let outcome: { done: boolean; ok: boolean; error: string };
		if (continuingHelper && this.#helper) {
			// Continue live multi-step PAM conversation
			const active = this.#helper;
			active.waitingForInput = false;
			this.#armHelperTimeout(active);
			outcome = await new Promise((resolve) => {
				active.resolvePendingSubmit = resolve;
				void writeHelperLineAsync(active, response).then((okWrite) => {
					if (!okWrite && !active.disposed) {
						active.resolvePendingSubmit = null;
						this.#disposeHelper();
						resolve({ done: true, ok: false, error: 'Helper connection closed' });
					}
				});
			});
		} else {
			this.#disposeHelper();
			outcome = await this.#startHelperConversation(identity.username, currentCookie, response);
		}

		if (!this.prompt || this.prompt.cookie !== currentCookie) {
			return { done: true, ok: false };
		}

		this.authenticating = false;

		if (!outcome.done) {
			// Helper asked for another PAM step (e.g. OTP)
			return { done: false, ok: false };
		}

		if (outcome.ok) {
			this.#completeInvocationSuccess();
			return { done: true, ok: true };
		}

		this.echoMode = 'off';
		this.pamPromptLabel = 'Password';
		this.errorMessage = outcome.error || 'Incorrect password';
		this.#announce(this.errorMessage, 'high');
		return { done: true, ok: false };
	}

	async #resolveSessionIdAsync(): Promise<string | null> {
		const fromContract = this.getSession()?.sessionId?.trim();
		if (fromContract) return fromContract;

		const fromEnv = String(env.get('XDG_SESSION_ID') ?? '').trim();
		if (fromEnv) return fromEnv;

		// Async logind lookup: GetSessionByPID(0) -> Session.Id
		try {
			const sessionObjPath = await callDbusMethod<string>({
				bus: 'system',
				name: 'org.freedesktop.login1',
				path: '/org/freedesktop/login1',
				iface: 'org.freedesktop.login1.Manager',
				method: 'GetSessionByPID',
				signature: '(u)',
				args: [0],
				timeoutMs: 3000
			});
			if (typeof sessionObjPath === 'string' && sessionObjPath.startsWith('/')) {
				const sid = await getDbusProperty<string>({
					bus: 'system',
					name: 'org.freedesktop.login1',
					path: sessionObjPath,
					iface: 'org.freedesktop.login1.Session'
				}, 'Id');
				if (typeof sid === 'string' && sid.trim()) return sid.trim();
			}
		} catch {
			// Try GetSession("auto")
			try {
				const sessionObjPath = await callDbusMethod<string>({
					bus: 'system',
					name: 'org.freedesktop.login1',
					path: '/org/freedesktop/login1',
					iface: 'org.freedesktop.login1.Manager',
					method: 'GetSession',
					signature: '(s)',
					args: ['auto'],
					timeoutMs: 3000
				});
				if (typeof sessionObjPath === 'string' && sessionObjPath.startsWith('/')) {
					const sid = await getDbusProperty<string>({
						bus: 'system',
						name: 'org.freedesktop.login1',
						path: sessionObjPath,
						iface: 'org.freedesktop.login1.Session'
					}, 'Id');
					if (typeof sid === 'string' && sid.trim()) return sid.trim();
				}
			} catch {
				// session not yet ready at early boot
			}
		}
		return null;
	}

	#scheduleRegistrationRetry(): void {
		if (!this.#started || !this.#polkitPresent) return;
		if (this.#sessionRetryAttempt >= 6) return;
		const delayMs = Math.min(4000, 400 * Math.pow(2, this.#sessionRetryAttempt));
		this.#sessionRetryAttempt += 1;
		if (this.#retrySessionTimer !== null) clearTimeout(this.#retrySessionTimer);
		this.#retrySessionTimer = setTimeout(() => {
			this.#retrySessionTimer = null;
			void this.#registerWithAuthority();
		}, delayMs);
	}

	async #registerWithAuthority(): Promise<void> {
		if (!this.#started || !this.#polkitPresent || this.#registerInFlight) return;
		this.#registerInFlight = true;

		try {
			const sid = await this.#resolveSessionIdAsync();
			if (!this.#started || !this.#polkitPresent) return;

			if (!sid) {
				// Boot race guard: retry with bounded exponential backoff up to ~15s
				this.#scheduleRegistrationRetry();
				return;
			}

			const locale = String(env.get('LANG') || 'en_US.UTF-8');

			try {
				await callDbusMethod({
					bus: 'system',
					name: POLKIT_BUS_NAME,
					path: POLKIT_AUTH_PATH,
					iface: POLKIT_AUTH_IFACE,
					method: 'RegisterAuthenticationAgent',
					signature: '((sa{sv})ss)',
					args: [
						['unix-session', { 'session-id': packVariant('s', sid) }],
						locale,
						AGENT_OBJECT_PATH
					],
					timeoutMs: 4000
				});
				if (!this.#started) {
					void callDbusMethod({
						bus: 'system',
						name: POLKIT_BUS_NAME,
						path: POLKIT_AUTH_PATH,
						iface: POLKIT_AUTH_IFACE,
						method: 'UnregisterAuthenticationAgent',
						signature: '((sa{sv})s)',
						args: [
							['unix-session', { 'session-id': packVariant('s', sid) }],
							AGENT_OBJECT_PATH
						],
						timeoutMs: 1200
					}).catch(() => {});
					return;
				}
				this.#sessionRetryAttempt = 0;
				this.#registeredSessionId = sid;
				this.registered = true;
			} catch {
				this.registered = false;
				this.#scheduleRegistrationRetry();
			}
		} finally {
			this.#registerInFlight = false;
		}
	}

	start(ctx: ModuleContext): () => void {
		if (this.#started) return () => {};
		this.#started = true;
		this.ctx = ctx;

		const emitPrompt = ctx.register?.('prompt', {
			source: 'polkit',
			label: 'Authentication Prompt',
			retain: true,
			singleton: true,
			sensitive: true
		});

		let activeHandle: EventHandle | null = null;
		let activeCookie = '';
		const stopPromptBridge = $effect.root(() => {
			$effect(() => {
				const req = this.visiblePrompt;
				const identity = this.activeIdentity;
				const showDetails = this.detailsExpanded;
				const busy = this.authenticating;
				const err = this.errorMessage;
				const info = this.infoMessage;
				const echo = this.echoMode;
				const promptLabel = this.pamPromptLabel;

				if (!req) {
					if (activeHandle && !activeHandle.disposed) {
						const h = activeHandle;
						activeHandle = null;
						activeCookie = '';
						h.dispose('completed');
					}
					return;
				}

				const actions: Array<{ id: string; label: string; onActivate: () => void }> = [];
				if (req.identities.length > 1) {
					const nextIdx = (this.selectedIdentityIdx + 1) % req.identities.length;
					const nextIdent = req.identities[nextIdx];
					actions.push({
						id: 'switch-identity',
						label:
							req.identities.length === 2
								? `Use ${nextIdent.username}`
								: `Switch user (${nextIdent.username}, ${nextIdx + 1}/${req.identities.length})`,
						onActivate: () => this.selectIdentity(nextIdx)
					});
				}
				if (req.details.length > 0 || req.actionId) {
					actions.push({
						id: 'toggle-details',
						label: showDetails ? 'Hide details' : 'Details',
						onActivate: () => this.toggleDetails()
					});
				}

				const payload = {
					id: req.cookie || 'polkit',
					title: 'Authentication Required',
					message: req.message,
					detail: formatPromptDetail(req, showDetails),
					icon: 'shield_lock',
					identityLabel: formatIdentityLabel(identity),
					status: err || info || undefined,
					statusTone: (err ? 'error' : 'info') as 'error' | 'info',
					busy,
					input: {
						kind: (echo === 'on' ? 'text' : 'password') as 'text' | 'password',
						label: promptLabel || 'Password',
						placeholder: promptLabel || 'Password'
					},
					...(actions.length > 0 ? { actions } : {}),
					submitLabel: 'Authenticate',
					cancelLabel: 'Cancel',
					onSubmit: (val: string) => {
						void this.submit(val);
					},
					onCancel: () => {
						this.cancel();
					}
				};

				if (activeHandle && !activeHandle.disposed && activeCookie === req.cookie) {
					activeHandle.emit(payload);
				} else if (emitPrompt) {
					activeCookie = req.cookie;
					const h = emitPrompt(payload);
					activeHandle = h;
					h.onDispose((reason) => {
						if (activeHandle === h) {
							activeHandle = null;
							activeCookie = '';
							if (reason === 'dismissed' && this.visiblePrompt?.cookie === req.cookie) {
								this.cancel();
							}
						}
					});
					untrack(() => {
						const im = this.getInputMode();
						if (im?.tabletMode && im?.oskAvailable && !im.oskVisible) {
							void Promise.resolve(im.showOsk?.()).catch(() => {});
						}
					});
				}
			});
		});

		const unsubLock = ctx.on('session:locked', (payload) => {
			if (
				payload &&
				typeof payload === 'object' &&
				(payload as { locked?: unknown }).locked === false
			) {
				return;
			}
			this.lockOverlayEngaged = true;
		});
		const unsubUnlock = ctx.on('session:unlocked', () => {
			this.lockOverlayEngaged = false;
		});
		ctx.scope.add(() => {
			stopPromptBridge();
			if (activeHandle && !activeHandle.disposed) {
				activeHandle.dispose('module-stopped');
			}
			activeHandle = null;
		});

		const self = this;
		const impl = {
			BeginAuthenticationAsync(
				[actionId, message, iconName, details, cookie, identities]: [
					string,
					string,
					string,
					Record<string, string>,
					string,
					unknown[]
				],
				invocation: any
			) {
				if (self.#activeInvocation) {
					self.#cancelActive('Superseded by newer authentication request');
				} else if (self.prompt) {
					self.#clearPrompt();
				}
				const cookieStr = String(cookie || '');
				self.#activeInvocation = invocation;
				self.#pendingCookie = cookieStr;
				self.detailsExpanded = false;
				self.errorMessage = '';
				self.infoMessage = '';
				self.authenticating = false;
				self.echoMode = 'off';
				self.pamPromptLabel = 'Password';
				self.selectedIdentityIdx = 0;

				const parsedDetails = parsePolkitDetails(details);

				void Promise.all([
					resolveIdentities(identities),
					resolveCallerAttributionAsync(parsedDetails.callerPid)
				])
					.then(([resolvedIds, callerAttribution]) => {
						if (self.#activeInvocation !== invocation) return;
						self.prompt = {
							actionId: String(actionId || ''),
							message: String(message || 'Authentication is required to perform this action.'),
							iconName: String(iconName || 'dialog-password'),
							cookie: cookieStr,
							identities: resolvedIds,
							commandDisplay: parsedDetails.commandDisplay,
							callerAttribution,
							details: parsedDetails.details,
							isDemo: false
						};
						if (!self.isDeferredByLock) {
							self.#announce(
								`Authentication required. ${self.prompt.message}`,
								'high'
							);
						}
					})
					.catch(() => {
						if (self.#activeInvocation === invocation) {
							self.#cancelActive('Failed to prepare authentication prompt');
						}
					});
			},
			CancelAuthentication(cookie: string) {
				const activeCookie = self.prompt?.cookie ?? self.#pendingCookie;
				if ((self.prompt || self.#activeInvocation) && activeCookie === String(cookie)) {
					self.#cancelActive('Authentication cancelled');
				}
			}
		};

		try {
			this.#exportedObj = exportDbusService({
				bus: 'system',
				path: AGENT_OBJECT_PATH,
				interfaceSpec: AGENT_IFACE_SPEC,
				implementation: impl
			});

			// Watch `org.freedesktop.PolicyKit1` NameOwnerChanged so late boot or polkitd restarts re-register!
			this.#unwatchPolkit = watchDbusName(
				POLKIT_BUS_NAME,
				{
					onAppeared: () => {
						this.#polkitPresent = true;
						this.#sessionRetryAttempt = 0;
						void this.#registerWithAuthority();
					},
					onVanished: () => {
						this.#polkitPresent = false;
						this.registered = false;
						this.#registeredSessionId = '';
						if (this.#retrySessionTimer !== null) {
							clearTimeout(this.#retrySessionTimer);
							this.#retrySessionTimer = null;
						}
					}
				},
				'system'
			);
		} catch {
			try {
				this.#exportedObj?.unexport?.();
			} catch {
				// ignore
			}
			this.#exportedObj = null;
			this.registered = false;
		}

		return () => {
			unsubLock();
			unsubUnlock();
			this.stop();
		};
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;

		if (this.#retrySessionTimer !== null) {
			clearTimeout(this.#retrySessionTimer);
			this.#retrySessionTimer = null;
		}
		this.#sessionRetryAttempt = 0;
		this.#registerInFlight = false;
		if (this.#unwatchPolkit) {
			this.#unwatchPolkit();
			this.#unwatchPolkit = null;
		}
		this.#cancelActive('Shell shutting down');

		if (this.registered && this.#registeredSessionId) {
			const sid = this.#registeredSessionId;
			void callDbusMethod({
				bus: 'system',
				name: POLKIT_BUS_NAME,
				path: POLKIT_AUTH_PATH,
				iface: POLKIT_AUTH_IFACE,
				method: 'UnregisterAuthenticationAgent',
				signature: '((sa{sv})s)',
				args: [
					['unix-session', { 'session-id': packVariant('s', sid) }],
					AGENT_OBJECT_PATH
				],
				timeoutMs: 1200
			}).catch(() => {});
		}

		try {
			this.#exportedObj?.unexport?.();
		} catch {
			// ignore
		}
		this.#exportedObj = null;
		this.#registeredSessionId = '';
		this.#polkitPresent = false;
		this.registered = false;
		this.lockOverlayEngaged = false;
		this.ctx = null;
	}

	openDemo(): void {
		const me = String(env.user || 'user');
		const real = passwdCache?.byName.get(me)?.displayName || me;
		if (this.#activeInvocation) {
			this.#cancelActive('Superseded by demo prompt');
		} else {
			this.#disposeHelper();
		}
		this.selectedIdentityIdx = 0;
		this.detailsExpanded = false;
		this.echoMode = 'off';
		this.pamPromptLabel = 'Password';
		this.infoMessage = '';
		this.errorMessage = '';
		this.authenticating = false;
		this.prompt = {
			actionId: 'org.freedesktop.policykit.exec',
			message: 'Authentication is required to run `/usr/bin/dnf5 upgrade` as administrator.',
			iconName: 'shield_lock',
			cookie: 'demo',
			identities: [
				{ uid: 1000, username: me, displayName: real },
				{ uid: 0, username: 'root', displayName: 'Administrator (root)' }
			],
			commandDisplay: '/usr/bin/dnf5 upgrade --refresh',
			callerAttribution: 'Requested by dnf5 (PID 4210)',
			details: [
				{ key: 'program', label: 'Program', value: '/usr/bin/dnf5' },
				{ key: 'command_line', label: 'Command', value: '/usr/bin/dnf5 upgrade --refresh' },
				{ key: 'user', label: 'Target User', value: 'root' }
			],
			isDemo: true
		};
		if (!this.isDeferredByLock) {
			this.#announce('Polkit demo authentication dialog opened', 'medium');
		}
	}
}

export const polkitAgent = new PolkitAgentController();
