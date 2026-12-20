<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { callDbusMethod, hasDbusBus } from '#sys/dbus';
	import { readText } from '#sys/fs';
	import { exec } from '#sys/process';
	import { scaleDuration } from '#ui/motion';
	import { MatIcon } from '#ui';
	import { getSharedClock } from './clock-store.svelte.ts';

	let timezone = $state('UTC');
	let ntpEnabled = $state(true);
	let ntpSynced = $state(false);
	let canNtp = $state(false);
	let tzPickerOpen = $state(false);
	let tzSearch = $state('');
	let allTimezones = $state<string[]>([]);
	let loadingTimezones = $state(false);
	let busy = $state(false);
	let statusMsg = $state('');
	let statusIsError = $state(false);
	let destroyed = false;

	onDestroy(() => {
		destroyed = true;
	});

	const filteredTimezones = $derived.by(() => {
		if (!tzPickerOpen) return [];
		const q = tzSearch.trim().toLowerCase();
		const list = q ? allTimezones.filter((tz) => tz.toLowerCase().includes(q)) : allTimezones;
		return list.slice(0, 60);
	});

	function fallbackIntlTimezone(): string {
		try {
			return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
		} catch {
			return 'UTC';
		}
	}

	function fallbackTimezoneList(): string[] {
		const base = [
			timezone,
			'UTC',
			'America/New_York',
			'America/Los_Angeles',
			'Europe/London',
			'Europe/Berlin',
			'Asia/Tokyo'
		];
		return [...new Set(base.filter(Boolean))];
	}

	async function refreshTimedate(): Promise<void> {
		if (!hasDbusBus('system')) {
			if (!destroyed) timezone = fallbackIntlTimezone();
			return;
		}
		try {
			const dict = await callDbusMethod<Record<string, any>>({
				bus: 'system',
				name: 'org.freedesktop.timedate1',
				path: '/org/freedesktop/timedate1',
				iface: 'org.freedesktop.DBus.Properties',
				method: 'GetAll',
				signature: '(s)',
				args: ['org.freedesktop.timedate1'],
				timeoutMs: 3000
			});
			if (destroyed) return;
			if (dict?.Timezone !== undefined) timezone = String(dict.Timezone);
			if (dict?.NTP !== undefined) ntpEnabled = Boolean(dict.NTP);
			if (dict?.NTPSynchronized !== undefined) ntpSynced = Boolean(dict.NTPSynchronized);
			if (dict?.CanNTP !== undefined) canNtp = Boolean(dict.CanNTP);
		} catch {
			if (!destroyed) timezone = fallbackIntlTimezone();
		}
	}

	function parseZone1970Tab(raw: string): string[] {
		const zones = new Set<string>();
		for (const line of raw.split('\n')) {
			if (!line || line.startsWith('#')) continue;
			const cols = line.split('\t');
			const tz = cols[2]?.trim();
			if (tz) zones.add(tz);
		}
		return [...zones].sort((a, b) => a.localeCompare(b));
	}

	async function loadTimezones(): Promise<void> {
		if (allTimezones.length > 0 || loadingTimezones) return;
		loadingTimezones = true;
		try {
			let list: string[] = [];
			try {
				const raw = await readText('/usr/share/zoneinfo/zone1970.tab');
				if (destroyed) return;
				list = parseZone1970Tab(raw);
			} catch {
				// Fall back to timedatectl if zone1970.tab is missing or unreadable
			}
			if (list.length === 0) {
				const res = await exec(['timedatectl', 'list-timezones']);
				if (destroyed) return;
				list = res.ok
					? res.stdout
							.split('\n')
							.map((s) => s.trim())
							.filter(Boolean)
					: [];
			}
			allTimezones = list.length > 0 ? list : fallbackTimezoneList();
		} catch {
			if (!destroyed) allTimezones = fallbackTimezoneList();
		} finally {
			if (!destroyed) loadingTimezones = false;
		}
	}

	async function setNtp(next: boolean, switchWidget?: { set_active?: (v: boolean) => void }): Promise<void> {
		if (!hasDbusBus('system') || busy) {
			switchWidget?.set_active?.(ntpEnabled);
			return;
		}
		busy = true;
		statusMsg = '';
		statusIsError = false;
		try {
			await callDbusMethod({
				bus: 'system',
				name: 'org.freedesktop.timedate1',
				path: '/org/freedesktop/timedate1',
				iface: 'org.freedesktop.timedate1',
				method: 'SetNTP',
				signature: '(bb)',
				args: [next, true],
				timeoutMs: 10000
			});
			if (destroyed) return;
			ntpEnabled = next;
			await refreshTimedate();
		} catch (e) {
			if (!destroyed) {
				statusIsError = true;
				statusMsg = e instanceof Error ? e.message : String(e);
				switchWidget?.set_active?.(ntpEnabled);
			}
		} finally {
			if (!destroyed) busy = false;
		}
	}

	async function selectTimezone(tz: string): Promise<void> {
		if (!hasDbusBus('system') || busy) return;
		busy = true;
		statusMsg = '';
		statusIsError = false;
		try {
			await callDbusMethod({
				bus: 'system',
				name: 'org.freedesktop.timedate1',
				path: '/org/freedesktop/timedate1',
				iface: 'org.freedesktop.timedate1',
				method: 'SetTimezone',
				signature: '(sb)',
				args: [tz, true],
				timeoutMs: 10000
			});
			if (destroyed) return;
			timezone = tz;
			tzPickerOpen = false;
			tzSearch = '';
			getSharedClock().syncNow();
		} catch (e) {
			if (!destroyed) {
				statusIsError = true;
				statusMsg = e instanceof Error ? e.message : String(e);
			}
		} finally {
			if (!destroyed) busy = false;
		}
	}

	onMount(() => {
		void refreshTimedate();
	});
</script>

<box orientation="vertical" spacing={12} hexpand>
	<adw-preferencesgroup title="System Clock & Timezone" description="Synchronized via systemd-timedated">
		<adw-actionrow
			title="Automatic Network Time (NTP)"
			subtitle={ntpSynced ? 'Clock synchronized with network time servers' : 'Keep system clock accurate automatically'}
		>
			<box type="prefix" class="m3-pref-icon-well" width-request={34} height-request={34} halign="center" valign="center">
				<MatIcon name="sync" size={17} center />
			</box>
			<switch
				type="suffix"
				active={ntpEnabled}
				sensitive={!busy && canNtp}
				valign="center"
				focusable
				aria-label="Automatic Network Time"
				tooltip={!canNtp ? 'NTP control unavailable on this system' : ntpSynced ? 'Network time synchronized' : 'Toggle automatic network time'}
				onstate-set={(w: any, next: boolean) => {
					if (next !== ntpEnabled) void setNtp(next, w);
					return false;
				}}
			/>
		</adw-actionrow>

		<adw-actionrow title="Timezone" subtitle={timezone}>
			<box type="prefix" class="m3-pref-icon-well" width-request={34} height-request={34} halign="center" valign="center">
				<MatIcon name="public" size={17} center />
			</box>
			<button
				type="suffix"
				class="m3-seg-btn m3-seg-chip"
				valign="center"
				focusable
				sensitive={!busy}
				aria-label={tzPickerOpen ? 'Close timezone picker' : 'Change timezone'}
				aria-expanded={tzPickerOpen}
				tooltip={tzPickerOpen ? 'Close timezone list' : 'Select system timezone'}
				onclick={() => {
					tzPickerOpen = !tzPickerOpen;
					if (tzPickerOpen) void loadTimezones();
					else tzSearch = '';
				}}
			>
				<label label={tzPickerOpen ? 'Close' : 'Change…'} />
			</button>
		</adw-actionrow>
	</adw-preferencesgroup>

	<revealer
		transition-type="slide-down"
		transition-duration={scaleDuration(180)}
		reveal-child={tzPickerOpen}
	>
		{#if tzPickerOpen}
			<box class="m3-pane-card" orientation="vertical" spacing={8}>
				<searchentry
					class="m3-entry"
					placeholder="Search timezone (e.g. Europe/London, America/New_York)…"
					text={tzSearch}
					aria-label="Search timezone"
					onsearch-changed={(w: any) => {
						tzSearch = String(w.get_text?.() ?? '');
					}}
				/>
				{#if loadingTimezones}
					<label label="Loading timezones…" xalign={0} class="clock-empty-note" />
				{:else if filteredTimezones.length === 0}
					<label label="No matching timezones" xalign={0} class="clock-empty-note" />
				{:else}
					<scrolledwindow hscrollbar-policy="never" min-content-height={180} max-content-height={240} propagate-natural-height>
						<box orientation="vertical" spacing={2}>
							{#each filteredTimezones as tz (tz)}
								<button
									class={`m3-nav-item${tz === timezone ? ' active' : ''}`}
									focusable
									sensitive={!busy}
									aria-label={`Select timezone ${tz}`}
									onclick={() => void selectTimezone(tz)}
								>
									<box spacing={8} valign="center">
										<label label={tz} xalign={0} hexpand ellipsize="end" />
										{#if tz === timezone}
											<MatIcon name="check" size={15} />
										{/if}
									</box>
								</button>
							{/each}
						</box>
					</scrolledwindow>
				{/if}
			</box>
		{/if}
	</revealer>

	{#if statusMsg}
		<label
			label={statusMsg}
			xalign={0}
			class={`m3-pref-desc${statusIsError ? ' clock-status-error' : ''}`}
			wrap
		/>
	{/if}
</box>
