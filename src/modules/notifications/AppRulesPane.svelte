<script lang="ts">
	import { MatIcon, VirtualList } from '#ui';
	import { normAppKey, notifStore } from './state.svelte.ts';

	const notifs = $derived(notifStore.getNotifications());
	let newAppName = $state('');

	interface AppRuleRow {
		key: string;
		appName: string;
		muted: boolean;
		bypassDnd: boolean;
		count: number;
	}

	const appRows = $derived.by<AppRuleRow[]>(() => {
		if (!notifs) return [];
		const mutedSet = new Set((notifs.mutedApps ?? []).map((a) => normAppKey(a)).filter(Boolean));
		const bypassSet = new Set((notifs.bypassApps ?? []).map((a) => normAppKey(a)).filter(Boolean));
		const rows = new Map<string, { label: string; count: number }>();

		for (const item of notifs.items ?? []) {
			const name = item.appName?.trim();
			const key = normAppKey(name ?? '');
			if (!key) continue;
			const cur = rows.get(key);
			if (cur) {
				cur.count += 1;
			} else {
				rows.set(key, { label: name, count: 1 });
			}
		}
		for (const key of mutedSet) {
			if (!rows.has(key)) rows.set(key, { label: key, count: 0 });
		}
		for (const key of bypassSet) {
			if (!rows.has(key)) rows.set(key, { label: key, count: 0 });
		}

		return [...rows.entries()]
			.map(([key, info]) => ({
				key,
				appName: info.label,
				muted: mutedSet.has(key),
				bypassDnd: bypassSet.has(key),
				count: info.count
			}))
			.sort((a, b) => a.appName.localeCompare(b.appName));
	});

	async function setMuted(appName: string, muted: boolean, bypassDnd: boolean): Promise<void> {
		await notifs?.setAppRule?.(appName, {
			muted,
			bypassDnd: muted ? false : bypassDnd
		});
	}

	async function setBypass(appName: string, bypassDnd: boolean, muted: boolean): Promise<void> {
		await notifs?.setAppRule?.(appName, {
			muted: bypassDnd ? false : muted,
			bypassDnd
		});
	}

	async function addMutedApp(): Promise<void> {
		const trimmed = newAppName.trim();
		if (!trimmed || !notifs?.setAppRule) return;
		await notifs.setAppRule(trimmed, { muted: true, bypassDnd: false });
		newAppName = '';
	}

	async function addBypassApp(): Promise<void> {
		const trimmed = newAppName.trim();
		if (!trimmed || !notifs?.setAppRule) return;
		await notifs.setAppRule(trimmed, { muted: false, bypassDnd: true });
		newAppName = '';
	}
</script>

<adw-preferencesgroup
	title="Per-App Notification Rules"
	description="Mute noisy apps or allow priority apps to break through Do Not Disturb"
>
	<adw-actionrow title="Add App Rule" subtitle="Enter an application name as shown on its notifications">
		<box
			type="prefix"
			class="m3-pref-icon-well"
			hexpand={false}
			vexpand={false}
			width-request={34}
			height-request={34}
			valign="center"
			halign="center"
		>
			<MatIcon name="app_registration" size={17} center />
		</box>
		<box type="suffix" spacing={6} valign="center">
			<entry
				class="m3-entry"
				text={newAppName}
				placeholder-text="e.g. Discord, Slack"
				aria-label="Application name"
				width-chars={16}
				onchanged={(w: any) => {
					const next = String(w?.get_text?.() ?? w?.text ?? '');
					if (next !== newAppName) newAppName = next;
				}}
				onactivate={() => void addMutedApp()}
			/>
			<button
				class="m3-seg-btn"
				focusable
				sensitive={Boolean(newAppName.trim())}
				aria-label={newAppName.trim() ? `Mute ${newAppName.trim()}` : 'Mute application'}
				onclick={() => void addMutedApp()}
			>
				<label label="Mute" />
			</button>
			<button
				class="m3-seg-btn"
				focusable
				sensitive={Boolean(newAppName.trim())}
				aria-label={newAppName.trim() ? `Bypass Do Not Disturb for ${newAppName.trim()}` : 'Bypass Do Not Disturb for application'}
				onclick={() => void addBypassApp()}
			>
				<label label="Bypass DND" />
			</button>
		</box>
	</adw-actionrow>

	{#if appRows.length === 0}
		<adw-statuspage
			class="compact"
			icon-name="preferences-system-notifications-symbolic"
			title="No Applications Yet"
			description="Apps appear automatically when they send a notification, or add one above."
		/>
	{:else}
		<VirtualList
			items={appRows}
			boxed
			showSeparators
			hexpand
			maxContentHeight={360}
			propagateNaturalHeight={true}
			ariaLabel="Per-app notification rules"
		>
			{#snippet row(appRow)}
				<adw-actionrow
					title={appRow.appName}
					subtitle={appRow.muted
						? 'Muted — popups and sounds suppressed'
						: appRow.bypassDnd
							? 'Priority — breaks through Do Not Disturb'
							: appRow.count > 0
								? `${appRow.count} recent notification${appRow.count === 1 ? '' : 's'}`
								: 'Normal delivery'}
				>
					<box
						type="prefix"
						class="m3-pref-icon-well"
						hexpand={false}
						vexpand={false}
						width-request={34}
						height-request={34}
						valign="center"
						halign="center"
					>
						<MatIcon
							name={appRow.muted
								? 'notifications_off'
								: appRow.bypassDnd
									? 'notifications_active'
									: 'notifications'}
							size={17}
							center
						/>
					</box>
					<box type="suffix" spacing={10} valign="center">
						<box spacing={6} valign="center">
							<label label="Bypass DND" class="m3-pref-desc" />
							<switch
								valign="center"
								active={appRow.bypassDnd}
								aria-label={`Bypass Do Not Disturb for ${appRow.appName}`}
								onstate-set={(_w: any, next: boolean) => {
									if (next !== appRow.bypassDnd) void setBypass(appRow.key, next, appRow.muted);
									return false;
								}}
							/>
						</box>
						<box spacing={6} valign="center">
							<label label="Mute" class="m3-pref-desc" />
							<switch
								valign="center"
								active={appRow.muted}
								aria-label={`Mute ${appRow.appName}`}
								onstate-set={(_w: any, next: boolean) => {
									if (next !== appRow.muted) void setMuted(appRow.key, next, appRow.bypassDnd);
									return false;
								}}
							/>
						</box>
					</box>
				</adw-actionrow>
			{/snippet}
		</VirtualList>
	{/if}
</adw-preferencesgroup>
