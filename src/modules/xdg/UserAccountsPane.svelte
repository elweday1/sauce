<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { callDbusMethod, getAllDbusProperties, hasDbusBus } from '#sys/dbus';
	import { env } from '#sys/desktop';
	import { openFile } from '#sys/dialog';
	import { existsSync } from '#sys/fs';
	import { CoverImage, MatIcon } from '#ui';
	import StatusBanner, { type PaneStatus } from './StatusBanner.svelte';

	const ACCOUNTS_NAME = 'org.freedesktop.Accounts';
	const USER_IFACE = 'org.freedesktop.Accounts.User';

	let userObjPath = $state<string | null>(null);
	let username = $state('');
	let realName = $state('');
	let iconFile = $state('');
	let avatarRev = $state(0);
	let accountType = $state<'Standard' | 'Administrator'>('Standard');
	let autoLogin = $state(false);
	let editingName = $state(false);
	let nameDraft = $state('');
	let loading = $state(true);
	let accountsAvailable = $state(true);
	let busy = $state(false);
	let status = $state<PaneStatus | null>(null);
	let destroyed = false;

	onDestroy(() => {
		destroyed = true;
	});

	const hasValidAvatar = $derived(Boolean(iconFile && existsSync(iconFile)));
	const canEditAccount = $derived(!busy && !loading && Boolean(userObjPath));

	function callUserMethod(method: string, signature: string, args: unknown[], path = userObjPath!): Promise<unknown> {
		return callDbusMethod({
			bus: 'system',
			name: ACCOUNTS_NAME,
			path,
			iface: USER_IFACE,
			method,
			signature,
			args,
			timeoutMs: 10000
		});
	}

	async function loadAccount(keepStatus = false): Promise<void> {
		username = env.user || 'user';
		if (!realName) realName = username;
		loading = true;
		if (!keepStatus) status = null;

		if (!hasDbusBus('system')) {
			if (!destroyed) {
				accountsAvailable = false;
				userObjPath = null;
				loading = false;
				status = {
					tone: 'warn',
					text: 'System D-Bus is unavailable',
					detail: 'Account photo, display name, and automatic login require org.freedesktop.Accounts.'
				};
			}
			return;
		}

		try {
			const path = await callDbusMethod<string>({
				bus: 'system',
				name: ACCOUNTS_NAME,
				path: '/org/freedesktop/Accounts',
				iface: ACCOUNTS_NAME,
				method: 'FindUserByName',
				signature: '(s)',
				args: [username],
				timeoutMs: 10000
			});
			if (destroyed) return;
			if (!path) {
				accountsAvailable = false;
				userObjPath = null;
				status = { tone: 'warn', text: `Account "${username}" was not found in AccountsService` };
				return;
			}
			userObjPath = String(path);
			accountsAvailable = true;

			const props = await getAllDbusProperties({
				bus: 'system',
				name: ACCOUNTS_NAME,
				path: userObjPath,
				iface: USER_IFACE
			});
			if (destroyed) return;
			realName = props.RealName ? String(props.RealName) || username : username;
			iconFile = props.IconFile ? String(props.IconFile) : '';
			avatarRev++;
			if (props.AccountType !== undefined) {
				accountType = Number(props.AccountType) === 1 ? 'Administrator' : 'Standard';
			}
			if (props.AutomaticLogin !== undefined) autoLogin = Boolean(props.AutomaticLogin);
		} catch (e) {
			if (destroyed) return;
			accountsAvailable = false;
			userObjPath = null;
			status = {
				tone: 'warn',
				text: 'AccountsService (org.freedesktop.Accounts) is unavailable',
				detail: e instanceof Error ? e.message : String(e)
			};
		} finally {
			if (!destroyed) loading = false;
		}
	}

	async function saveRealName(): Promise<void> {
		if (!userObjPath || busy) return;
		const next = nameDraft.trim();
		if (!next) return;
		if (next === realName) {
			editingName = false;
			return;
		}
		busy = true;
		status = null;
		try {
			await callUserMethod('SetRealName', '(s)', [next]);
			if (destroyed) return;
			realName = next;
			editingName = false;
			status = { tone: 'success', text: `Display name updated to "${next}"` };
		} catch (e) {
			if (!destroyed) {
				status = { tone: 'danger', text: 'Could not update display name', detail: e instanceof Error ? e.message : String(e) };
			}
		} finally {
			if (!destroyed) busy = false;
		}
	}

	async function setAutoLogin(next: boolean, switchWidget?: { set_active?: (v: boolean) => void }): Promise<void> {
		if (!userObjPath || busy) {
			switchWidget?.set_active?.(autoLogin);
			return;
		}
		busy = true;
		status = null;
		try {
			await callUserMethod('SetAutomaticLogin', '(b)', [next]);
			if (destroyed) return;
			autoLogin = next;
			status = { tone: 'success', text: next ? 'Automatic login enabled' : 'Automatic login disabled' };
		} catch (e) {
			if (!destroyed) {
				switchWidget?.set_active?.(autoLogin);
				status = {
					tone: 'danger',
					text: `Could not ${next ? 'enable' : 'disable'} automatic login`,
					detail: e instanceof Error ? e.message : String(e)
				};
			}
		} finally {
			if (!destroyed) busy = false;
		}
	}

	async function pickAvatar(): Promise<void> {
		if (!userObjPath || busy) return;
		const objPath = userObjPath;
		busy = true;
		status = null;
		try {
			const picked = await openFile({
				title: 'Choose Profile Photo',
				filters: [{ name: 'Images', mimeTypes: ['image/png', 'image/jpeg', 'image/webp'] }]
			});
			if (destroyed) return;
			const path = String(picked?.[0] ?? '').trim();
			if (!path) return;
			await callUserMethod('SetIconFile', '(s)', [path], objPath);
			if (destroyed) return;
			await loadAccount(true);
			if (!iconFile || !existsSync(iconFile)) {
				iconFile = path;
				avatarRev++;
			}
			status = { tone: 'success', text: 'Profile photo updated' };
		} catch (e) {
			if (!destroyed) {
				status = { tone: 'danger', text: 'Could not update profile photo', detail: e instanceof Error ? e.message : String(e) };
			}
		} finally {
			if (!destroyed) busy = false;
		}
	}

	onMount(() => {
		void loadAccount();
	});
</script>

{#snippet iconWell(name: string, size = 34, iconSize = 17, slot: 'prefix' | undefined = 'prefix')}
	<box
		type={slot}
		class="m3-pref-icon-well"
		hexpand={false}
		vexpand={false}
		width-request={size}
		height-request={size}
		halign="center"
		valign="center"
	>
		<MatIcon {name} size={iconSize} center />
	</box>
{/snippet}

{#snippet iconBtn(
	slot: 'header-suffix' | 'suffix',
	icon: string,
	label: string,
	ariaLabel: string,
	sensitive: boolean,
	onclick: () => void
)}
	<button type={slot} class="shell-btn" valign="center" focusable aria-label={ariaLabel} {sensitive} {onclick}>
		<box spacing={5} valign="center">
			<MatIcon name={icon} size={14} />
			<label {label} />
		</box>
	</button>
{/snippet}

<box orientation="vertical" spacing={16} hexpand>
	<StatusBanner
		{status}
		actionLabel={!accountsAvailable ? 'Retry' : ''}
		onaction={!accountsAvailable ? () => void loadAccount() : undefined}
		ondismiss={() => (status = null)}
	/>

	<adw-preferencesgroup title="Current User Account" description="Managed via AccountsService">
		{@render iconBtn('header-suffix', 'refresh', 'Refresh', 'Refresh user account details', !busy && !loading, () => void loadAccount())}

		<adw-actionrow
			title={realName || username}
			subtitle={loading ? 'Loading account details…' : `${username} · ${accountType}`}
		>
			<box type="prefix" hexpand={false} vexpand={false} width-request={44} height-request={44} valign="center" halign="center">
				{#if hasValidAvatar}
					{#key `${iconFile}:${avatarRev}`}
						<CoverImage file={iconFile} width={42} height={42} radius={999} />
					{/key}
				{:else}
					{@render iconWell('person', 42, 20, undefined)}
				{/if}
			</box>
			{@render iconBtn('suffix', 'photo_camera', 'Change Photo…', 'Change profile photo', canEditAccount, () => void pickAvatar())}
		</adw-actionrow>

		<adw-actionrow title="Display Name" subtitle={realName || username}>
			{@render iconWell('badge')}
			{#if editingName}
				<box type="suffix" spacing={6} valign="center">
					<entry
						class="m3-entry"
						text={nameDraft}
						width-chars={18}
						aria-label="Display Name"
						sensitive={!busy}
						oninput={(v: unknown) => (nameDraft = String(v ?? ''))}
						onactivate={() => void saveRealName()}
						onkeydown={(e: any) => {
							if (e?.key === 'Escape') editingName = false;
						}}
					/>
					<button class="shell-btn" focusable aria-label="Cancel display name edit" sensitive={!busy} onclick={() => (editingName = false)}>
						<label label="Cancel" />
					</button>
					<button
						class="shell-btn primary"
						focusable
						aria-label="Save display name"
						sensitive={!busy && Boolean(nameDraft.trim())}
						onclick={() => void saveRealName()}
					>
						<label label={busy ? 'Saving…' : 'Save'} />
					</button>
				</box>
			{:else}
				{@render iconBtn('suffix', 'edit', 'Edit', 'Edit display name', canEditAccount, () => {
					nameDraft = realName || username;
					editingName = true;
				})}
			{/if}
		</adw-actionrow>

		<adw-actionrow
			title="Automatic Login"
			subtitle="Sign in without entering a password on boot (if supported by display manager)"
		>
			{@render iconWell('login')}
			<switch
				type="suffix"
				active={autoLogin}
				sensitive={canEditAccount}
				valign="center"
				aria-label="Automatic Login"
				onstate-set={(w: any, next: boolean) => {
					if (next !== autoLogin) void setAutoLogin(next, w);
					return false;
				}}
			/>
		</adw-actionrow>
	</adw-preferencesgroup>
</box>
