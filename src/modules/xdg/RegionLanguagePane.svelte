<script lang="ts">
	/**
	 * System Region & Language Settings (`src/modules/xdg/RegionLanguagePane.svelte`).
	 *
	 * Backed by `org.freedesktop.locale1` D-Bus + `localectl list-locales`.
	 */
	import { onDestroy, onMount } from 'svelte';
	import { callDbusMethod, getAllDbusProperties } from '#sys/dbus';
	import { env } from '#sys/desktop';
	import { exec } from '#sys/process';
	import { MatIcon } from '#ui';
	import { scaleDuration } from '#ui/motion';

	interface LocaleOption {
		readonly value: string;
		readonly label: string;
	}

	let locales = $state<LocaleOption[]>([]);
	let activeLang = $state('en_US.UTF-8');
	let activeFormats = $state('en_US.UTF-8');
	let busy = $state(false);
	let statusMsg = $state('');
	let destroyed = false;

	onDestroy(() => {
		destroyed = true;
	});

	function normalizeLocaleKey(code: string): string {
		return code.trim().toLowerCase().replace(/\.utf-?8$/, '.utf8');
	}

	function formatLocaleLabel(code: string): string {
		const clean = code.replace(/\.utf-?8$/i, '');
		const [lang, region] = clean.split('_');
		if (!lang) return code;
		try {
			const dn = new Intl.DisplayNames(['en'], { type: 'language' });
			const name = dn.of(region ? `${lang}-${region}` : lang);
			if (name) return `${name} (${code})`;
		} catch {
			// Intl fallback
		}
		return code;
	}

	async function loadLocaleState(): Promise<void> {
		const envLang = String(env.get('LANG') ?? 'en_US.UTF-8').trim();
		if (envLang) {
			activeLang = envLang;
			activeFormats = envLang;
		}

		try {
			const props = await getAllDbusProperties({
				bus: 'system',
				name: 'org.freedesktop.locale1',
				path: '/org/freedesktop/locale1',
				iface: 'org.freedesktop.locale1'
			});
			const rawList: string[] = Array.isArray(props.Locale) ? props.Locale : [];
			const map = new Map<string, string>();
			for (const entry of rawList) {
				const eq = String(entry).indexOf('=');
				if (eq > 0) map.set(entry.slice(0, eq), entry.slice(eq + 1));
			}
			if (destroyed) return;
			if (map.get('LANG')) activeLang = map.get('LANG')!;
			activeFormats = map.get('LC_TIME') ?? map.get('LC_NUMERIC') ?? activeLang;
		} catch {
			// locale1 optional
		}

		try {
			const res = await exec(['localectl', 'list-locales']);
			if (destroyed) return;
			if (!res.ok) throw new Error(res.stderr || 'localectl failed');
			const out = res.stdout.trim();
			const list = out
				.split('\n')
				.map((l) => l.trim())
				.filter((l) => l.length > 0 && /utf-?8/i.test(l));
			const seen = new Set<string>();
			const opts: LocaleOption[] = [];
			for (const code of list) {
				const key = normalizeLocaleKey(code);
				if (seen.has(key)) continue;
				seen.add(key);
				opts.push({ value: code, label: formatLocaleLabel(code) });
			}
			for (const current of [activeLang, activeFormats]) {
				if (current && !seen.has(normalizeLocaleKey(current))) {
					seen.add(normalizeLocaleKey(current));
					opts.push({ value: current, label: formatLocaleLabel(current) });
				}
			}
			opts.sort((a, b) => a.label.localeCompare(b.label));
			locales = opts;
		} catch {
			if (destroyed) return;
			const fallback: LocaleOption[] = [{ value: activeLang, label: formatLocaleLabel(activeLang) }];
			if (activeFormats && normalizeLocaleKey(activeFormats) !== normalizeLocaleKey(activeLang)) {
				fallback.push({ value: activeFormats, label: formatLocaleLabel(activeFormats) });
			}
			locales = fallback;
		}
	}

	async function applyLocales(nextLang: string, nextFormats: string): Promise<void> {
		if (busy) return;
		busy = true;
		statusMsg = '';
		try {
			const entries = [`LANG=${nextLang}`];
			if (nextFormats && nextFormats !== nextLang) {
				entries.push(
					`LC_TIME=${nextFormats}`,
					`LC_NUMERIC=${nextFormats}`,
					`LC_MONETARY=${nextFormats}`,
					`LC_MEASUREMENT=${nextFormats}`,
					`LC_PAPER=${nextFormats}`
				);
			}
			await callDbusMethod({
				bus: 'system',
				name: 'org.freedesktop.locale1',
				path: '/org/freedesktop/locale1',
				iface: 'org.freedesktop.locale1',
				method: 'SetLocale',
				signature: '(asb)',
				args: [entries, true],
				timeoutMs: 10000
			});
			if (destroyed) return;
			activeLang = nextLang;
			activeFormats = nextFormats;
			statusMsg = 'Saved. New applications and your next login will use the updated locale.';
		} catch (e: any) {
			if (!destroyed) statusMsg = `Could not update locale: ${e?.message ?? e}`;
		} finally {
			if (!destroyed) busy = false;
		}
	}

	onMount(() => {
		void loadLocaleState();
	});

	const localeLabels = $derived(locales.length > 0 ? locales.map((l) => l.label) : [activeLang]);
	const langIdx = $derived(
		Math.max(0, locales.findIndex((l) => normalizeLocaleKey(l.value) === normalizeLocaleKey(activeLang)))
	);
	const formatsIdx = $derived(
		Math.max(0, locales.findIndex((l) => normalizeLocaleKey(l.value) === normalizeLocaleKey(activeFormats)))
	);
</script>

<box orientation="vertical" spacing={16} hexpand={true}>
	<adw-preferencesgroup
		title="Region & Language"
		description="System display language and regional number, date, and currency formats (locale1)"
	>
		<adw-comborow
			title="System Language"
			subtitle="Primary interface language (LANG)"
			enable-search={locales.length > 6}
			sensitive={!busy && locales.length > 0}
			items={localeLabels}
			selected-index={langIdx}
			onchange={(idx: number) => {
				const picked = locales[idx];
				if (picked && picked.value !== activeLang) {
					void applyLocales(picked.value, activeFormats);
				}
			}}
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
				<MatIcon name="translate" size={17} center />
			</box>
		</adw-comborow>

		<adw-comborow
			title="Regional Formats"
			subtitle="Dates, numbers, currency, and measurement units (LC_TIME / LC_NUMERIC)"
			enable-search={locales.length > 6}
			sensitive={!busy && locales.length > 0}
			items={localeLabels}
			selected-index={formatsIdx}
			onchange={(idx: number) => {
				const picked = locales[idx];
				if (picked && picked.value !== activeFormats) {
					void applyLocales(activeLang, picked.value);
				}
			}}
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
				<MatIcon name="public" size={17} center />
			</box>
		</adw-comborow>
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
