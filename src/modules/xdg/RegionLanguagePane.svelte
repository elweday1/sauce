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

	const LOCALE1 = {
		bus: 'system',
		name: 'org.freedesktop.locale1',
		path: '/org/freedesktop/locale1',
		iface: 'org.freedesktop.locale1'
	} as const;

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

	const normalizeLocaleKey = (code: string): string =>
		code.trim().toLowerCase().replace(/\.utf-?8(@|$)/, '.utf8$1');

	function toBcp47Tag(code: string): string | null {
		const clean = code.replace(/\.utf-?8/i, '').split('@')[0]?.trim() ?? '';
		return !clean || clean === 'C' || clean === 'POSIX' ? null : clean.replace(/_/g, '-');
	}

	function formatLocaleLabel(code: string): string {
		const [withoutMod, mod] = code.replace(/\.utf-?8/i, '').split('@');
		const clean = (withoutMod ?? '').trim();
		if (!clean) return code;
		if (clean === 'C' || clean === 'POSIX') return `POSIX / C (${code})`;
		const [lang, region] = clean.split('_');
		if (!lang) return code;
		try {
			const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(region ? `${lang}-${region}` : lang);
			if (name) return `${name}${mod ? ` [${mod}]` : ''} (${code})`;
		} catch {
			// Intl fallback
		}
		return code;
	}

	function formatPreview(code: string): string {
		const tag = toBcp47Tag(code);
		if (!tag) return '';
		try {
			const dateStr = new Intl.DateTimeFormat(tag, { dateStyle: 'medium' }).format(new Date());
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
				const props = await getAllDbusProperties(LOCALE1);
				if (destroyed) return;
				const map = new Map<string, string>();
				for (const entry of Array.isArray(props.Locale) ? props.Locale : []) {
					const s = String(entry);
					const eq = s.indexOf('=');
					if (eq > 0) map.set(s.slice(0, eq), s.slice(eq + 1));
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
			const seen = new Set<string>();
			const opts: LocaleOption[] = [];
			const pushUnique = (code: string) => {
				if (!code) return;
				const key = normalizeLocaleKey(code);
				if (seen.has(key)) return;
				seen.add(key);
				opts.push({ value: code, label: formatLocaleLabel(code) });
			};
			for (const line of res.stdout.trim().split('\n')) {
				const code = line.trim();
				if (code && /utf-?8/i.test(code)) pushUnique(code);
			}
			pushUnique(activeLang);
			pushUnique(activeFormats);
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
				...LOCALE1,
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
				status = { tone: 'danger', text: 'Could not update locale', detail: String(e?.message ?? e) };
			}
		} finally {
			if (!destroyed) busy = false;
		}
	}

	onMount(() => {
		void loadLocaleState();
	});

	const findLocaleIdx = (code: string): number =>
		Math.max(0, locales.findIndex((l) => normalizeLocaleKey(l.value) === normalizeLocaleKey(code)));

	const localeLabels = $derived(locales.length > 0 ? locales.map((l) => l.label) : [activeLang]);
	const langIdx = $derived(findLocaleIdx(activeLang));
	const formatsIdx = $derived(findLocaleIdx(activeFormats));
	const formatsPreview = $derived(formatPreview(activeFormats));
	const localeRows = $derived([
		{
			id: 'lang',
			title: 'System Language',
			subtitle: 'Primary interface language (LANG)',
			icon: 'translate',
			selectedIdx: langIdx,
			current: activeLang,
			apply: (val: string, w: any, prev: number) => applyLocales(val, activeFormats, w, prev)
		},
		{
			id: 'formats',
			title: 'Regional Formats',
			subtitle: formatsPreview
				? `Dates, numbers, currency · Preview: ${formatsPreview}`
				: 'Dates, numbers, currency, and measurement units (LC_TIME / LC_NUMERIC)',
			icon: 'public',
			selectedIdx: formatsIdx,
			current: activeFormats,
			apply: (val: string, w: any, prev: number) => applyLocales(activeLang, val, w, prev)
		}
	]);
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

		{#each localeRows as row (row.id)}
			<adw-comborow
				title={row.title}
				subtitle={row.subtitle}
				enable-search={locales.length > 6}
				sensitive={!busy && !loading && locale1Available && locales.length > 0}
				items={localeLabels}
				selected-index={row.selectedIdx}
				onchange={(idx: number, w: any) => {
					const picked = locales[idx];
					if (picked && normalizeLocaleKey(picked.value) !== normalizeLocaleKey(row.current)) {
						void row.apply(picked.value, w, row.selectedIdx);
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
					<MatIcon name={row.icon} size={17} center />
				</box>
			</adw-comborow>
		{/each}
	</adw-preferencesgroup>
</box>
