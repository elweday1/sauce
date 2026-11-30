/**
 * Native Polkit Authentication Agent (`org.freedesktop.PolicyKit1.AuthenticationAgent`).
 *
 * Registers with `org.freedesktop.PolicyKit1.Authority` for the active logind session
 * and verifies user credentials securely via setuid `/usr/lib/polkit-1/polkit-agent-helper-1`
 * (so `pkexec`, Disks, GParted, DNF App Center, NetworkManager, etc. all show our native
 * frosted-glass GTK4 authentication modal!).
 */

import { getGI } from 'svelte-gjs';
import {
	callDbusMethod,
	exportDbusService,
	packVariant,
	unpackVariant,
	type DbusInterfaceSpec,
	type ExportedDbusService
} from 'svelte-gjs/dbus';
import { logind } from './logind.svelte.ts';

const AGENT_OBJECT_PATH = '/org/shell/PolicyKit1/AuthenticationAgent';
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

export interface PolkitPrompt {
	actionId: string;
	message: string;
	iconName: string;
	cookie: string;
	username: string;
	isDemo: boolean;
}

function resolveUsernameFromUid(uid: number): string {
	const GLib = getGI('GLib', '2.0');
	try {
		const content = GLib?.file_get_contents?.('/etc/passwd');
		if (content?.[0] && content?.[1]) {
			const text = new TextDecoder().decode(content[1]);
			for (const line of text.split('\n')) {
				const parts = line.split(':');
				if (parts.length >= 3 && Number(parts[2]) === uid) return parts[0];
			}
		}
	} catch {
		// fallback
	}
	return GLib?.get_user_name?.() ?? 'root';
}

function extractPreferredUser(identities: any[]): string {
	const GLib = getGI('GLib', '2.0');
	const me = GLib?.get_user_name?.() ?? 'root';
	if (!Array.isArray(identities) || identities.length === 0) return me;

	const users: string[] = [];
	for (const ident of identities) {
		if (!Array.isArray(ident) || ident.length < 2) continue;
		const [kind, details] = ident;
		if (kind === 'unix-user' && details?.uid !== undefined) {
			const rawUid = unpackVariant(details.uid);
			users.push(resolveUsernameFromUid(Number(rawUid)));
		}
	}
	if (users.includes(me)) return me;
	return users[0] || me;
}

function runPolkitHelper(username: string, cookie: string, password: string): Promise<{ ok: boolean; error: string }> {
	return new Promise((resolve) => {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio?.Subprocess || !GLib?.Bytes) {
			resolve({ ok: false, error: 'Gio.Subprocess unavailable' });
			return;
		}

		const helper = ['/usr/lib/polkit-1/polkit-agent-helper-1', '/usr/libexec/polkit-agent-helper-1'].find(
			(p) => GLib.file_test?.(p, GLib.FileTest.IS_EXECUTABLE)
		);
		if (!helper) {
			resolve({ ok: false, error: 'polkit-agent-helper-1 not found' });
			return;
		}

		try {
			const proc = new Gio.Subprocess({
				argv: [helper, username],
				flags:
					Gio.SubprocessFlags.STDIN_PIPE |
					Gio.SubprocessFlags.STDOUT_PIPE |
					Gio.SubprocessFlags.STDERR_MERGE
			});
			proc.init(null);

			const stdin = proc.get_stdin_pipe();
			const stdout = new Gio.DataInputStream({ base_stream: proc.get_stdout_pipe() });
			const encoder = new TextEncoder();
			const decoder = new TextDecoder();

			const writeLine = (line: string) => {
				try {
					stdin.write_bytes(new GLib.Bytes(encoder.encode(line + '\n')), null);
					stdin.flush(null);
				} catch {
					// ignore broken pipe
				}
			};

			// Polkit protocol: first line is always the opaque cookie
			writeLine(cookie);

			let settled = false;
			let passwordSent = false;
			const finish = (ok: boolean, error: string) => {
				if (settled) return;
				settled = true;
				try {
					stdin.close(null);
				} catch {
					// ignore
				}
				try {
					proc.force_exit?.();
				} catch {
					// ignore
				}
				resolve({ ok, error });
			};

			const readNext = () => {
				if (settled) return;
				stdout.read_line_async(GLib.PRIORITY_DEFAULT ?? 0, null, (_s: any, res: any) => {
					if (settled) return;
					try {
						const [lineBytes] = stdout.read_line_finish(res);
						if (!lineBytes) {
							finish(false, 'Authentication failed');
							return;
						}
						const line = decoder.decode(lineBytes).trim();
						if (line.startsWith('PAM_PROMPT_ECHO_OFF') || line.startsWith('PAM_PROMPT_ECHO_ON')) {
							if (!passwordSent) {
								passwordSent = true;
								writeLine(password);
							} else {
								writeLine('');
							}
						} else if (line === 'SUCCESS') {
							finish(true, '');
							return;
						} else if (line === 'FAILURE') {
							finish(false, 'Incorrect password');
							return;
						}
						readNext();
					} catch {
						finish(false, 'Authentication error');
					}
				});
			};
			readNext();
		} catch {
			resolve({ ok: false, error: 'Failed to launch polkit helper' });
		}
	});
}

export class PolkitService {
	registered = $state(false);
	prompt = $state<PolkitPrompt | null>(null);
	authenticating = $state(false);
	errorMessage = $state('');

	#exportedObj: any = null;
	#activeInvocation: any = null;
	#activeSessionId = '';
	#started = false;

	#clearPrompt() {
		this.prompt = null;
		this.#activeInvocation = null;
		this.authenticating = false;
		this.errorMessage = '';
	}

	#cancelActive(reason = 'Authentication cancelled by user') {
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

	cancel() {
		this.#cancelActive('Authentication cancelled by user');
	}

	async submit(password: string): Promise<boolean> {
		if (!this.prompt || this.authenticating) return false;
		if (this.prompt.isDemo) {
			if (!password) {
				this.errorMessage = 'Enter a password or press Esc to close demo';
				return false;
			}
			this.#clearPrompt();
			return true;
		}

		if (!password) {
			this.errorMessage = 'Enter your password to authenticate';
			return false;
		}

		this.authenticating = true;
		this.errorMessage = '';
		const currentPrompt = this.prompt;
		const { ok, error } = await runPolkitHelper(currentPrompt.username, currentPrompt.cookie, password);
		this.authenticating = false;

		if (!this.prompt || this.prompt.cookie !== currentPrompt.cookie) return false;

		if (ok) {
			const inv = this.#activeInvocation;
			this.#clearPrompt();
			if (inv) {
				try {
					inv.return_value(null);
				} catch {
					// ignore
				}
			}
			return true;
		}

		this.errorMessage = error || 'Incorrect password';
		return false;
	}

	start() {
		if (this.#started) return;
		this.#started = true;

		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio?.DBus?.system || !Gio?.DBusExportedObject?.wrapJSObject || !GLib?.Variant) return;

		const self = this;
		const impl = {
			BeginAuthenticationAsync(
				[actionId, message, iconName, _details, cookie, identities]: [
					string,
					string,
					string,
					Record<string, string>,
					string,
					any[]
				],
				invocation: any
			) {
				if (self.#activeInvocation) {
					self.#cancelActive('Superseded by newer authentication request');
				}
				self.#activeInvocation = invocation;
				self.errorMessage = '';
				self.authenticating = false;
				self.prompt = {
					actionId: String(actionId || ''),
					message: String(message || 'Authentication is required to perform this action.'),
					iconName: String(iconName || 'dialog-password'),
					cookie: String(cookie || ''),
					username: extractPreferredUser(identities),
					isDemo: false
				};
			},
			CancelAuthentication(cookie: string) {
				if (self.prompt && self.prompt.cookie === String(cookie)) {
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

			const sid = logind.sessionId;
			if (!sid) return;
			this.#activeSessionId = sid;

			const subjectDetails = { 'session-id': packVariant('s', sid) };
			void callDbusMethod({
				bus: 'system',
				name: 'org.freedesktop.PolicyKit1',
				path: '/org/freedesktop/PolicyKit1/Authority',
				iface: 'org.freedesktop.PolicyKit1.Authority',
				method: 'RegisterAuthenticationAgent',
				signature: '((sa{sv})ss)',
				args: [
					['unix-session', subjectDetails],
					GLib.getenv?.('LANG') || 'en_US.UTF-8',
					AGENT_OBJECT_PATH
				],
				timeoutMs: 2500
			})
				.then(() => {
					this.registered = true;
				})
				.catch(() => {
					this.registered = false;
				});
		} catch {
			this.registered = false;
		}
	}

	stop() {
		this.#cancelActive('Shell shutting down');
		if (this.registered && this.#activeSessionId) {
			void callDbusMethod({
				bus: 'system',
				name: 'org.freedesktop.PolicyKit1',
				path: '/org/freedesktop/PolicyKit1/Authority',
				iface: 'org.freedesktop.PolicyKit1.Authority',
				method: 'UnregisterAuthenticationAgent',
				signature: '((sa{sv})s)',
				args: [
					['unix-session', { 'session-id': packVariant('s', this.#activeSessionId) }],
					AGENT_OBJECT_PATH
				],
				timeoutMs: 1000
			}).catch(() => {});
		}
		try {
			(this.#exportedObj as ExportedDbusService | null)?.unexport?.();
		} catch {
			// ignore
		}
		this.#exportedObj = null;
		this.registered = false;
		this.#started = false;
	}

	openDemo() {
		const GLib = getGI('GLib', '2.0');
		this.prompt = {
			actionId: 'org.freedesktop.policykit.exec',
			message: 'Authentication is required to run `/usr/bin/dnf5 upgrade` as administrator.',
			iconName: 'shield_lock',
			cookie: 'demo',
			username: GLib?.get_user_name?.() ?? 'user',
			isDemo: true
		};
		this.errorMessage = '';
		this.authenticating = false;
	}
}

export const polkit = new PolkitService();
