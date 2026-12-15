<script lang="ts">
	/**
	 * System Region & Language Settings (`src/modules/xdg/RegionLanguagePane.svelte`).
	 *
	 * Backed by `org.freedesktop.locale1` D-Bus + `localectl list-locales`.
	 */
	import { onDestroy, onMount } from 'svelte';
	import { callDbusMethod, getAllDbusProperties, hasDbusBus } from '#sys/dbus';
	import { env } from '#sys/desktop';
	import { exec } from '#sys/process';
	import { MatIcon } from '#ui';
	import StatusBanner, { type PaneStatus } from './StatusBanner.svelte';

	interface LocaleOption {
		readonly value: string;
		readonly label: string;
	}

	let locales = $state<LocaleOption[]>([]);
	let activeLang = $state('en_US.UTF-8');
	let activeFormats = $state('en_US.UTF-8');
	let loading = $state(true);
	let locale1Available = $state(true);
	let busy = $state(false);
	let status = $state<PaneStatus | null>(null);
	let destroyed = false;

	onDestroy(() => {
		destroyed = true;
	});

	function normalizeLocaleKey(code: string): string {
		return code.trim().toLowerCase().replace(/\.utf-?8(@|$)/, '.utf8$1');
	}

	function toBcp47Tag(code: string): string | null {
		const clean = code.replace(/\.utf-?8/i, '').split('@')[0]?.trim() ?? '';
		if (!clean || clean === 'C' || clean === 'POSIX') return null;
		return clean.replace(/_/g, '-');
	}

	function formatLocaleLabel(code: string): string {
		const [withoutMod, mod] = code.replace(/\.utf-?8/i, '').split('@');
		const clean = (withoutMod ?? '').trim();
		if (!clean) return code;
		if (clean === 'C' || clean === 'POSIX') {
			return `POSIX / C (${code})`;
		}
		const [lang, region] = clean.split('_');
		if (!lang) return code;
		try {
			const dn = new Intl.DisplayNames(['en'], { type: 'language' });
			const tag = region ? `${lang}-${region}` : lang;
			const name = dn.of(tag);
			if (name) {
				const modSuffix = mod ? ` [${mod}]` : '';
				return `${name}${modSuffix} (${code})`;
			}
		} catch {
			// Intl fallback
		}
		return code;
	}

	function formatPreview(code: string): string {
		const tag = toBcp47Tag(code);
		if (!tag) return '';
		try {
			const now = new Date();
			const dateStr = new Intl.DateTimeFormat(tag, { dateStyle: 'medium' }).format(now);
			const numStr = new Intl.NumberFormat(tag).format(1234.56);
			return `${dateStr} · ${numStr}`;
		} catch {
			return '';
		}
	}

	async function loadLocaleState(keepStatus = false): Promise<void> {
		loading = true;
		if (!keepStatus) status = null;

		const envLang = String(env.get('LANG') ?? 'en_US.UTF-8').trim();
		if (envLang) {
			activeLang = envLang;
			activeFormats = envLang;
		}

		if (!hasDbusBus('system')) {
			locale1Available = false;
			status = {
				tone: 'warn',
				text: 'System D-Bus is unavailable',
				detail: 'Changing system language and regional formats requires org.freedesktop.locale1.'
			};
		} else {
			try {
				const props = await getAllDbusProperties({
					bus: 'system',
					name: 'org.freedesktop.locale1',
					path: '/org/freedesktop/locale1',
					iface: 'org.freedesktop.locale1'
				});
				if (destroyed) return;
				const rawList: string[] = Array.isArray(props.Locale) ? props.Locale : [];
				const map = new Map<string, string>();
				for (const entry of rawList) {
					const eq = String(entry).indexOf('=');
					if (eq > 0) map.set(entry.slice(0, eq), entry.slice(eq + 1));
				}
				if (map.get('LANG')) activeLang = map.get('LANG')!;
				activeFormats = map.get('LC_TIME') ?? map.get('LC_NUMERIC') ?? activeLang;
				locale1Available = true;
			} catch (e) {
				if (destroyed) return;
				locale1Available = false;
				status = {
					tone: 'warn',
					text: 'System locale service (org.freedesktop.locale1) is unavailable',
					detail: e instanceof Error ? e.message : String(e)
				};
			}
		}

		try {
			const res = await exec(['localectl', 'list-locales'], { env: { LC_ALL: 'C', LANG: 'C' } });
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
		} finally {
			if (!destroyed) loading = false;
		}
	}

	async function applyLocales(
		nextLang: string,
		nextFormats: string,
		comboWidget?: { set_selected?: (i: number) => void },
		prevIdx = 0
	): Promise<void> {
		if (!locale1Available || busy) {
			comboWidget?.set_selected?.(prevIdx);
			return;
		}
		const prevLang = activeLang;
		const prevFormats = activeFormats;
		busy = true;
		status = null;
		activeLang = nextLang;
		activeFormats = nextFormats;

		try {
			const entries = [`LANG=${nextLang}`];
			if (nextFormats && normalizeLocaleKey(nextFormats) !== normalizeLocaleKey(nextLang)) {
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
			status = {
				tone: 'success',
				text: 'Saved language and regional settings',
				detail: 'New applications and your next login will use the updated locale.'
			};
		} catch (e: any) {
			if (!destroyed) {
				activeLang = prevLang;
				activeFormats = prevFormats;
				comboWidget?.set_selected?.(prevIdx);
				status = {
					tone: 'danger',
					text: 'Could not update locale',
					detail: String(e?.message ?? e)
				};
			}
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
	const formatsPreview = $derived(formatPreview(activeFormats));
</script>

<box orientation="vertical" spacing={16} hexpand={true}>
	<StatusBanner
		{status}
		actionLabel={!locale1Available ? 'Retry' : ''}
		onaction={!locale1Available ? () => void loadLocaleState() : undefined}
		ondismiss={() => (status = null)}
	/>

	<adw-preferencesgroup
		title="Region & Language"
		description="System display language and regional number, date, and currency formats (locale1)"
	>
		<button
			type="header-suffix"
			class="shell-btn"
			valign="center"
			focusable
			aria-label="Refresh system locales"
			sensitive={!busy && !loading}
			onclick={() => void loadLocaleState()}
		>
			<box spacing={5} valign="center">
				<MatIcon name="refresh" size={14} />
				<label label="Refresh" />
			</box>
		</button>

		<adw-comborow
			title="System Language"
			subtitle="Primary interface language (LANG)"
			enable-search={locales.length > 6}
			sensitive={!busy && !loading && locale1Available && locales.length > 0}
			items={localeLabels}
			selected-index={langIdx}
			onchange={(idx: number, w: any) => {
				const picked = locales[idx];
				if (picked && normalizeLocaleKey(picked.value) !== normalizeLocaleKey(activeLang)) {
					void applyLocales(picked.value, activeFormats, w, langIdx);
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
			subtitle={formatsPreview
				? `Dates, numbers, currency · Preview: ${formatsPreview}`
				: 'Dates, numbers, currency, and measurement units (LC_TIME / LC_NUMERIC)'}
			enable-search={locales.length > 6}
			sensitive={!busy && !loading && locale1Available && locales.length > 0}
			items={localeLabels}
			selected-index={formatsIdx}
			onchange={(idx: number, w: any) => {
				const picked = locales[idx];
				if (picked && normalizeLocaleKey(picked.value) !== normalizeLocaleKey(activeFormats)) {
					void applyLocales(activeLang, picked.value, w, formatsIdx);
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
</box>
