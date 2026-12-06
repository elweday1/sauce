<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { callDbusMethod, getAllDbusProperties } from '#sys/dbus';
	import { env } from '#sys/desktop';
	import { openFile } from '#sys/dialog';
	import { CoverImage, MatIcon } from '#ui';
	import { scaleDuration } from '#ui/motion';

	let userObjPath = $state<string | null>(null);
	let username = $state('');
	let realName = $state('');
	let iconFile = $state('');
	let accountType = $state<'Standard' | 'Administrator'>('Standard');
	let autoLogin = $state(false);
	let editingName = $state(false);
	let nameDraft = $state('');
	let busy = $state(false);
	let statusMsg = $state('');
	let destroyed = false;

	onDestroy(() => {
		destroyed = true;
	});

	async function loadAccount(): Promise<void> {
		username = env.user || 'user';
		realName = username;
		try {
			const path = await callDbusMethod<string>({
				bus: 'system',
				name: 'org.freedesktop.Accounts',
				path: '/org/freedesktop/Accounts',
				iface: 'org.freedesktop.Accounts',
				method: 'FindUserByName',
				signature: '(s)',
				args: [username],
				timeoutMs: 10000
			});
			if (destroyed || !path) return;
			userObjPath = String(path);

			const props = await getAllDbusProperties({
				bus: 'system',
				name: 'org.freedesktop.Accounts',
				path: userObjPath,
				iface: 'org.freedesktop.Accounts.User'
			});
			if (destroyed) return;
			if (props.RealName) realName = String(props.RealName) || username;
			if (props.IconFile) iconFile = String(props.IconFile);
			if (props.AccountType !== undefined) {
				accountType = Number(props.AccountType) === 1 ? 'Administrator' : 'Standard';
			}
			if (props.AutomaticLogin !== undefined) {
				autoLogin = Boolean(props.AutomaticLogin);
			}
		} catch {
			// AccountsService optional
		}
	}

	async function saveRealName(): Promise<void> {
		if (!userObjPath || busy) return;
		const next = nameDraft.trim();
		if (!next) return;
		busy = true;
		statusMsg = '';
		try {
			await callDbusMethod({
				bus: 'system',
				name: 'org.freedesktop.Accounts',
				path: userObjPath,
				iface: 'org.freedesktop.Accounts.User',
				method: 'SetRealName',
				signature: '(s)',
				args: [next],
				timeoutMs: 10000
			});
			if (destroyed) return;
			realName = next;
			editingName = false;
		} catch (e) {
			if (!destroyed) statusMsg = e instanceof Error ? e.message : String(e);
		} finally {
			if (!destroyed) busy = false;
		}
	}

	async function setAutoLogin(next: boolean): Promise<void> {
		if (!userObjPath || busy) return;
		busy = true;
		statusMsg = '';
		try {
			await callDbusMethod({
				bus: 'system',
				name: 'org.freedesktop.Accounts',
				path: userObjPath,
				iface: 'org.freedesktop.Accounts.User',
				method: 'SetAutomaticLogin',
				signature: '(b)',
				args: [next],
				timeoutMs: 10000
			});
			if (destroyed) return;
			autoLogin = next;
		} catch (e) {
			if (!destroyed) statusMsg = e instanceof Error ? e.message : String(e);
		} finally {
			if (!destroyed) busy = false;
		}
	}

	async function pickAvatar(): Promise<void> {
		if (!userObjPath || busy) return;
		const objPath = userObjPath;
		try {
			const picked = await openFile({
				title: 'Choose Profile Photo',
				filters: [
					{
						name: 'Images',
						mimeTypes: ['image/png', 'image/jpeg', 'image/webp']
					}
				]
			});
			if (destroyed) return;
			const path = String(picked?.[0] ?? '');
			if (!path) return;
			await callDbusMethod({
				bus: 'system',
				name: 'org.freedesktop.Accounts',
				path: objPath,
				iface: 'org.freedesktop.Accounts.User',
				method: 'SetIconFile',
				signature: '(s)',
				args: [path],
				timeoutMs: 10000
			});
			if (!destroyed) iconFile = path;
		} catch (e) {
			if (!destroyed) statusMsg = e instanceof Error ? e.message : String(e);
		}
	}

	onMount(() => {
		void loadAccount();
	});
</script>

<box orientation="vertical" spacing={16} hexpand>
	<adw-preferencesgroup title="Current User Account" description="Managed via AccountsService">
		<adw-actionrow title={realName || username} subtitle={`${username} · ${accountType}`}>
			<box type="prefix" hexpand={false} vexpand={false} width-request={44} height-request={44} valign="center" halign="center">
				{#if iconFile}
					<CoverImage file={iconFile} width={42} height={42} radius={999} />
				{:else}
					<box class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={42} height-request={42} halign="center" valign="center">
						<MatIcon name="person" size={20} center />
					</box>
				{/if}
			</box>
			<button
				type="suffix"
				class="m3-seg-btn m3-seg-chip"
				valign="center"
				focusable
				sensitive={!busy && Boolean(userObjPath)}
				onclick={() => void pickAvatar()}
			>
				<box spacing={5} valign="center">
					<MatIcon name="photo_camera" size={14} />
					<label label="Change Photo…" />
				</box>
			</button>
		</adw-actionrow>

		<adw-actionrow title="Display Name" subtitle={realName || username}>
			<box type="prefix" class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={34} height-request={34} halign="center" valign="center">
				<MatIcon name="badge" size={17} center />
			</box>
			{#if editingName}
				<box type="suffix" spacing={6} valign="center">
					<entry
						class="m3-entry"
						text={nameDraft}
						width-chars={18}
						aria-label="Display Name"
						sensitive={!busy}
						oninput={(v: string) => (nameDraft = v)}
						onactivate={() => void saveRealName()}
					/>
					<button
						class="m3-seg-btn"
						focusable
						sensitive={!busy}
						onclick={() => {
							editingName = false;
						}}
					>
						<label label="Cancel" />
					</button>
					<button
						class="m3-recover-btn"
						focusable
						sensitive={!busy && Boolean(nameDraft.trim())}
						onclick={() => void saveRealName()}
					>
						<label label="Save" />
					</button>
				</box>
			{:else}
				<button
					type="suffix"
					class="m3-seg-btn m3-seg-chip"
					valign="center"
					focusable
					sensitive={!busy && Boolean(userObjPath)}
					onclick={() => {
						nameDraft = realName || username;
						editingName = true;
					}}
				>
					<box spacing={5} valign="center">
						<MatIcon name="edit" size={14} />
						<label label="Edit" />
					</box>
				</button>
			{/if}
		</adw-actionrow>

		<adw-actionrow
			title="Automatic Login"
			subtitle="Sign in without entering a password on boot (if supported by display manager)"
		>
			<box type="prefix" class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={34} height-request={34} halign="center" valign="center">
				<MatIcon name="login" size={17} center />
			</box>
			<switch
				type="suffix"
				active={autoLogin}
				sensitive={!busy && Boolean(userObjPath)}
				valign="center"
				aria-label="Automatic Login"
				onstate-set={(_w: any, next: boolean) => {
					if (next !== autoLogin) void setAutoLogin(next);
					return false;
				}}
			/>
		</adw-actionrow>
	</adw-preferencesgroup>

	<revealer
		reveal-child={Boolean(statusMsg)}
		transition-type="slide-down"
		transition-duration={scaleDuration(160)}
	>
		{#if statusMsg}
			<label label={statusMsg} xalign={0} class="m3-pref-desc" wrap />
		{/if}
	</revealer>
</box>
