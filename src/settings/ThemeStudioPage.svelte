<script module lang="ts">
	import type { SelectBoxOption } from '#ui';
	import type { ThemeManifest } from '#host';

	interface PopupAnimationState {
		backend?: string;
		writable?: boolean;
		preset?: string;
		presets?: ReadonlyArray<{ id: string; label: string; description?: string }>;
	}

	const MONO_FONT_RE =
		/(mono|code|console|terminal|fixed|courier|hack|inconsolata|iosevka|fantasque|terminus|cascadia|victor|menlo|consolas)/i;

	const ACCENT_SWATCHES = [
		'#3584e4',
		'#78aeed',
		'#a8c7fa',
		'#c084fc',
		'#ff4d00',
		'#e06c75',
		'#2ec27e',
		'#33d17a',
		'#f5c211',
		'#e4e4e7'
	] as const;

	const MODE_OPTIONS: readonly (SelectBoxOption & { icon: string })[] = [
		{ value: 'dark', label: 'Dark', icon: 'dark_mode' },
		{ value: 'light', label: 'Light', icon: 'light_mode' }
	];

	const FINISH_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'glass', label: 'Glass' },
		{ value: 'matte', label: 'Matte' },
		{ value: 'tonal', label: 'Tonal' },
		{ value: 'flat', label: 'Flat' }
	];

	const ELEVATION_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'glass-rim', label: 'Glass Rim' },
		{ value: 'shadow', label: 'Shadow' },
		{ value: 'tonal', label: 'Tonal' },
		{ value: 'bordered', label: 'Bordered' },
		{ value: 'hairline', label: 'Hairline' },
		{ value: 'offset', label: 'Hard Offset' }
	];

	const SCHEME_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'tonal-spot', label: 'Tonal Spot' },
		{ value: 'vibrant', label: 'Vibrant' },
		{ value: 'fidelity', label: 'Fidelity' },
		{ value: 'monochrome', label: 'Monochrome' }
	];

	const CORNER_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'sharp', label: 'Sharp' },
		{ value: 'crisp', label: 'Crisp' },
		{ value: 'rounded', label: 'Rounded' },
		{ value: 'stadium', label: 'Stadium' },
		{ value: 'pill', label: 'Pill' }
	];

	const INDICATOR_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'capsule', label: 'Capsule' },
		{ value: 'continuous', label: 'Continuous' },
		{ value: 'segmented', label: 'Segmented' },
		{ value: 'expressive', label: 'Expressive' },
		{ value: 'wavy', label: 'Wavy' },
		{ value: 'hairline', label: 'Hairline' }
	];

	const HANDLE_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'knob', label: 'Knob' },
		{ value: 'bar', label: 'Bar' },
		{ value: 'fader', label: 'Fader' },
		{ value: 'tick', label: 'Tick' },
		{ value: 'none', label: 'None' }
	];

	const EMPHASIS_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'fill', label: 'Fill' },
		{ value: 'tonal', label: 'Tonal' },
		{ value: 'invert', label: 'Inverted' },
		{ value: 'underline', label: 'Underline' },
		{ value: 'left-bar', label: 'Left Bar' },
		{ value: 'border', label: 'Border' }
	];

	const ICON_FAMILY_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'rounded', label: 'Rounded' },
		{ value: 'outlined', label: 'Outlined' },
		{ value: 'sharp', label: 'Sharp' }
	];

	const ICON_WEIGHT_OPTIONS: readonly SelectBoxOption[] = [
		{ value: '300', label: 'Light (300)' },
		{ value: '400', label: 'Regular (400)' },
		{ value: '500', label: 'Medium (500)' },
		{ value: '600', label: 'Bold (600)' }
	];

	const ICON_FILL_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'auto', label: 'Auto' },
		{ value: 'filled', label: 'Always Filled' },
		{ value: 'outlined', label: 'Always Outlined' }
	];

	const CURSOR_SIZE_OPTIONS: readonly SelectBoxOption[] = [
		{ value: '18', label: '18 px (Small)' },
		{ value: '24', label: '24 px (Standard)' },
		{ value: '32', label: '32 px (Medium)' },
		{ value: '44', label: '44 px (Large)' },
		{ value: '48', label: '48 px (Extra Large)' }
	];

	const MOTION_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'instant', label: 'Instant' },
		{ value: 'snappy', label: 'Snappy' },
		{ value: 'smooth', label: 'Smooth' },
		{ value: 'bouncy', label: 'Bouncy' }
	];

	const DENSITY_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'compact', label: 'Compact' },
		{ value: 'comfortable', label: 'Comfortable' },
		{ value: 'spacious', label: 'Spacious' }
	];
</script>

<script lang="ts">
	import Cairo from 'cairo';
	import { onMount, untrack } from 'svelte';
	import {
		live,
		type SettingFieldBase,
		type ShellHost,
		type ThemeMode,
		type ThemeSnapshot,
		type ThemeStyleInfo
	} from '#host';
	import { apps, paths, settings as desktopSettings } from '#sys/desktop';
	import { existsSync, listDirSync, readTextSync } from '#sys/fs';
	import { exec, which } from '#sys/process';
	import { listSystemFontFamilies } from '#ui/canvas-text';
	import { setup } from '#ui/surface';
	import { ConfirmBanner, createRetainedValue, Icon } from '#ui';
	import IconWell from './IconWell.svelte';
	import SettingsFieldRow from './SettingsFieldRow.svelte';

	let { host }: { host: ShellHost } = $props();

	// ---------------------------------------------------------------------------
	// State
	// ---------------------------------------------------------------------------

	let snapshot = $state<ThemeSnapshot | null>(null);
	let busy = $state(false);
	let notice = $state<{ tone: 'ok' | 'error'; text: string } | null>(null);
	let hasUnsavedChanges = $state(false);
	let pendingSwitchId = $state<string | null>(null);
	let confirmDelete = $state(false);
	let showSaveAs = $state(false);
	let newThemeName = $state('');
	/** Accent pinned by `theme { accent }` in config.kdl (overrides every preset accent). */
	let cfgAccent = $state('');
	/** In-flight slider values so labels + handles never snap back while a patch round-trips. */
	let preview = $state<Record<string, number>>({});
	const previewVersion: Record<string, number> = {};

	// System-discovered fonts, XDG icon themes, cursor themes, and shipped preset IDs
	let shippedStyleIds = $state<ReadonlySet<string>>(new Set());
	let systemSansFonts = $state<SelectBoxOption[]>([]);
	let systemMonoFonts = $state<SelectBoxOption[]>([]);
	let systemIconThemes = $state<SelectBoxOption[]>([]);
	let systemCursorThemes = $state<SelectBoxOption[]>([]);
	let gsettingsIconTheme = $state('');
	let gsettingsCursorTheme = $state('');
	let gsettingsCursorSize = $state(24);

	const popupAnimStore = createRetainedValue<PopupAnimationState>(
		untrack(() => host),
		'compositor:popup-animation',
		{}
	);
	const popupAnim = $derived(popupAnimStore.value);
	const popupAnimOptions = $derived<SelectBoxOption[]>(
		(popupAnim?.presets ?? []).map((p) => ({ value: p.id, label: p.label }))
	);
	let popupPending = $state<string | null>(null);
	const popupShown = $derived(popupPending ?? popupAnim?.preset ?? 'theme');
	const popupDescription = $derived(
		popupAnim?.presets?.find((p) => p.id === popupShown)?.description ??
			'Compositor GLSL shader for native xdg_popup open and close transitions'
	);

	$effect(() => {
		// Retained compositor state landed -> drop the optimistic selection.
		void popupAnim?.preset;
		popupPending = null;
	});

	const blurKernelStore = createRetainedValue<PopupAnimationState>(
		untrack(() => host),
		'compositor:blur-kernel',
		{}
	);
	const blurKernel = $derived(blurKernelStore.value);
	const blurKernelOptions = $derived<SelectBoxOption[]>(
		(blurKernel?.presets ?? []).map((p) => ({ value: p.id, label: p.label }))
	);
	let blurKernelPending = $state<string | null>(null);
	const blurKernelShown = $derived(blurKernelPending ?? blurKernel?.preset ?? 'default');
	const blurKernelDescription = $derived(
		blurKernel?.presets?.find((p) => p.id === blurKernelShown)?.description ??
			'Compositor GLSL kernel used for multi-pass backdrop blur'
	);

	$effect(() => {
		void blurKernel?.preset;
		blurKernelPending = null;
	});

	interface CompositorOpticsState {
		borderWidth?: number;
		cornerRadius?: number;
		glossStrength?: number;
		hasSurfaceShader?: boolean;
	}
	const opticsStore = createRetainedValue<CompositorOpticsState>(
		untrack(() => host),
		'compositor:optics',
		{}
	);
	const optics = $derived(opticsStore.value);
	let opticsPreview = $state<Partial<CompositorOpticsState>>({});
	const opticsBorderWidth = $derived(opticsPreview.borderWidth ?? optics?.borderWidth ?? 2);
	const opticsCornerRadius = $derived(opticsPreview.cornerRadius ?? optics?.cornerRadius ?? 16);
	const opticsGlossStrength = $derived(
		opticsPreview.glossStrength ?? optics?.glossStrength ?? 0.24
	);
	function commitOptics(patch: Partial<CompositorOpticsState>): void {
		opticsPreview = { ...opticsPreview, ...patch };
		host.emit('compositor:set-optics', patch);
	}
	$effect(() => {
		void optics?.borderWidth;
		void optics?.cornerRadius;
		void optics?.glossStrength;
		opticsPreview = {};
	});

	// ---------------------------------------------------------------------------
	// IPC plumbing (serialized patches, out-of-order-safe refresh)
	// ---------------------------------------------------------------------------

	let noticeTimer: ReturnType<typeof setTimeout> | null = null;
	let refreshTimer: ReturnType<typeof setTimeout> | null = null;
	let refreshSeq = 0;
	let patchChain: Promise<void> = Promise.resolve();

	function setNotice(tone: 'ok' | 'error', text: string): void {
		if (noticeTimer) clearTimeout(noticeTimer);
		noticeTimer = null;
		notice = { tone, text };
		if (tone === 'ok') {
			noticeTimer = setTimeout(() => {
				notice = null;
				noticeTimer = null;
			}, 4200);
		}
	}

	function clearNotice(): void {
		if (noticeTimer) clearTimeout(noticeTimer);
		noticeTimer = null;
		notice = null;
	}

	function errText(err: unknown): string {
		return err instanceof Error ? err.message : String(err);
	}

	async function themeCall<T = unknown>(method: string, args: unknown[] = []): Promise<T | undefined> {
		const res = await host.ipc.dispatch({ target: 'theme', method, args });
		if (!res.ok) throw new Error(res.error ?? `theme.${method} failed`);
		return res.result as T | undefined;
	}

	function applySnapshot(next: ThemeSnapshot): void {
		const prevStyle = snapshot?.style;
		if (prevStyle && prevStyle !== next.style) {
			// Preset changed underneath us (hotkey, CLI, other window): live edits are gone.
			hasUnsavedChanges = false;
			confirmDelete = false;
			showSaveAs = false;
			preview = {};
			if (pendingSwitchId === next.style) pendingSwitchId = null;
		}
		snapshot = next;
	}

	async function refreshSnapshot(): Promise<void> {
		const seq = ++refreshSeq;
		try {
			const res = await host.ipc.dispatch({ target: 'theme', method: 'status', args: [] });
			if (seq !== refreshSeq) return;
			if (res.ok && res.result && typeof res.result === 'object') {
				applySnapshot(res.result as ThemeSnapshot);
			}
		} catch {
			// Theme IPC not yet registered
		}
		readGsettingsAppearance();
		cfgAccent = String(host.config?.theme?.accent ?? '').trim();
	}

	function scheduleRefresh(): void {
		if (refreshTimer) clearTimeout(refreshTimer);
		refreshTimer = setTimeout(() => {
			refreshTimer = null;
			void refreshSnapshot();
		}, 40);
	}

	// ---------------------------------------------------------------------------
	// Discovery (fonts, icon themes, cursor themes)
	// ---------------------------------------------------------------------------

	function discoverSystemFonts(): void {
		const families = listSystemFontFamilies();
		const sans: SelectBoxOption[] = families.map((name) => ({
			value: name,
			label: name,
			previewFont: name
		}));
		const mono: SelectBoxOption[] = families
			.filter((name) => MONO_FONT_RE.test(name))
			.map((name) => ({ value: name, label: name, previewFont: name }));

		if (sans.length === 0) {
			for (const f of ['Adwaita Sans', 'Inter', 'Space Grotesk', 'IBM Plex Sans', 'Cantarell']) {
				sans.push({ value: f, label: f, previewFont: f });
			}
		}
		if (mono.length === 0) {
			for (const f of ['Adwaita Mono', 'JetBrains Mono', 'IBM Plex Mono', 'Fira Code']) {
				mono.push({ value: f, label: f, previewFont: f });
			}
		}
		systemSansFonts = sans;
		systemMonoFonts = mono;
	}

	async function refineMonoFonts(isActive: () => boolean): Promise<void> {
		const fcList = which('fc-list');
		if (!fcList) return;
		try {
			const res = await exec([fcList, ':mono', '--format=%{family[0]}\n']);
			if (!isActive() || !res.ok || !res.stdout) return;
			const known = new Set(systemSansFonts.map((f) => f.value));
			const seen = new Set<string>();
			const mono: SelectBoxOption[] = [];
			for (const line of res.stdout.split('\n')) {
				const name = line.trim();
				if (!name || seen.has(name)) continue;
				if (known.size > 0 && !known.has(name)) continue;
				seen.add(name);
				mono.push({ value: name, label: name, previewFont: name });
			}
			if (mono.length > 0) {
				mono.sort((a, b) => a.label.localeCompare(b.label));
				systemMonoFonts = mono;
			}
		} catch {
			// keep initial monospace list
		}
	}

	function readGsettingsAppearance(): void {
		try {
			gsettingsIconTheme = String(
				desktopSettings.get<string>('org.gnome.desktop.interface', 'icon-theme') ?? ''
			);
			gsettingsCursorTheme = String(
				desktopSettings.get<string>('org.gnome.desktop.interface', 'cursor-theme') ?? ''
			);
			gsettingsCursorSize =
				Number(desktopSettings.get<number>('org.gnome.desktop.interface', 'cursor-size') ?? 24) || 24;
		} catch {
			// Headless fallback
		}
	}

	function discoverSystemIconsAndCursors(): void {
		try {
			readGsettingsAppearance();
			const home = paths.home();
			const dirs = [
				...new Set([
					paths.data('icons'),
					paths.join(home, '.local/share/icons'),
					paths.join(home, '.icons'),
					'/usr/share/icons'
				])
			];
			const iconSeen = new Map<string, string>();
			const cursorSeen = new Map<string, string>();

			for (const base of dirs) {
				try {
					if (!existsSync(base)) continue;
					for (const entry of listDirSync(base)) {
						const id = entry.name;
						if (!id || id === 'default' || id === 'hicolor' || id === 'locolor') continue;
						const sub = paths.join(base, id);
						const idxPath = paths.join(sub, 'index.theme');
						const curDir = paths.join(sub, 'cursors');
						let label = id;
						let hasIndex = false;
						if (existsSync(idxPath)) {
							hasIndex = true;
							try {
								const text = readTextSync(idxPath);
								const m = text.match(/^Name=(.+)$/m);
								if (m?.[1]?.trim()) label = m[1].trim();
								// Cursor-only packs declare no `Directories=`; keep them out of the icon list.
								const dirsLine = text.match(/^Directories=(.*)$/m)?.[1]?.trim() ?? '';
								if (!dirsLine && existsSync(curDir)) hasIndex = false;
							} catch {
								// ignore
							}
						}
						if (existsSync(curDir) && !cursorSeen.has(id)) {
							cursorSeen.set(id, label);
						}
						if (hasIndex && !iconSeen.has(id)) {
							iconSeen.set(id, label);
						}
					}
				} catch {
					// ignore missing dir
				}
			}
			systemIconThemes = [...iconSeen.entries()]
				.map(([value, label]) => ({ value, label }))
				.sort((a, b) => a.label.localeCompare(b.label));
			systemCursorThemes = [...cursorSeen.entries()]
				.map(([value, label]) => ({ value, label }))
				.sort((a, b) => a.label.localeCompare(b.label));
		} catch {
			// Headless fallback
		}
	}

	function discoverShippedStyleIds(): void {
		const ids = new Set<string>();
		try {
			for (const name of host.css?.getBuiltinThemeNames?.() ?? []) {
				if (name) ids.add(name);
			}
		} catch {
			// ignore
		}
		const shippedRoot = host.css?.getShippedStylesDir?.();
		const dirs = shippedRoot ? [paths.join(shippedRoot, 'themes')] : ['presets/style/themes'];
		for (const dir of dirs) {
			try {
				if (!existsSync(dir)) continue;
				for (const entry of listDirSync(dir)) {
					if (!entry.name || entry.name.startsWith('.')) continue;
					if (entry.kind === 'directory') {
						ids.add(entry.name);
					} else if (entry.name.endsWith('.css')) {
						ids.add(entry.name.slice(0, -4));
					}
				}
			} catch {
				// ignore missing shipped themes dir
			}
		}
		shippedStyleIds = ids;
	}

	onMount(() => {
		let active = true;
		discoverShippedStyleIds();
		void refreshSnapshot();
		discoverSystemFonts();
		void refineMonoFonts(() => active);
		discoverSystemIconsAndCursors();

		const unsubs: Array<() => void> = [
			host.on('host:theme-changed', () => scheduleRefresh()),
			host.on('host:config-applied', () => scheduleRefresh()),
			host.on('host:setting-changed', (ev: { moduleId?: string }) => {
				if (ev?.moduleId === 'theme') scheduleRefresh();
			})
		];
		for (const key of ['icon-theme', 'cursor-theme', 'cursor-size']) {
			try {
				unsubs.push(
					desktopSettings.watch('org.gnome.desktop.interface', key, () => readGsettingsAppearance())
				);
			} catch {
				// no gsettings backend
			}
		}

		return () => {
			active = false;
			for (const u of unsubs) {
				try {
					u();
				} catch {
					// ignore
				}
			}
			if (noticeTimer) clearTimeout(noticeTimer);
			if (refreshTimer) clearTimeout(refreshTimer);
			popupAnimStore.dispose();
			blurKernelStore.dispose();
			opticsStore.dispose();
		};
	});

	// ---------------------------------------------------------------------------
	// Derived theme axes
	// ---------------------------------------------------------------------------

	const availableThemes = $derived.by((): readonly ThemeStyleInfo[] => snapshot?.available ?? []);
	const themesById = $derived(new Map(availableThemes.map((t) => [t.id, t])));
	const activeMode = $derived<ThemeMode>(snapshot?.mode ?? (snapshot?.isLight ? 'light' : 'dark'));
	const activeModes = $derived<readonly ThemeMode[]>(snapshot?.modes ?? ['dark']);
	const supportsBothModes = $derived(activeModes.includes('dark') && activeModes.includes('light'));

	const activeThemeInfo = $derived.by(
		(): ThemeStyleInfo | null => (snapshot?.style ? (themesById.get(snapshot.style) ?? null) : null)
	);

	const activeManifest = $derived<ThemeManifest | null>(
		snapshot?.manifest ?? activeThemeInfo?.manifest ?? null
	);

	const pendingTargetLabel = $derived(
		(pendingSwitchId ? themesById.get(pendingSwitchId)?.label : undefined) ?? pendingSwitchId ?? ''
	);

	const matFinish = $derived(activeManifest?.material?.finish ?? 'glass');
	const isGlass = $derived(matFinish === 'glass');
	const matOpacity = $derived(
		Math.round((activeManifest?.material?.opacity ?? (isGlass ? 0.65 : 1)) * 100)
	);
	const matBlur = $derived(activeManifest?.material?.blur?.enabled ?? isGlass);
	const blurRadius = $derived(Math.round(activeManifest?.material?.blur?.radius ?? (matBlur ? 6 : 0)));
	const blurSaturation = $derived(
		Math.round((activeManifest?.material?.blur?.saturation ?? (matBlur ? 1.5 : 1)) * 100)
	);
	const blurNoise = $derived(
		Math.round((activeManifest?.material?.blur?.noise ?? (matBlur ? 0.015 : 0)) * 1000) / 10
	);
	const matSheen = $derived(Math.round((activeManifest?.material?.sheen ?? (isGlass ? 0.65 : 0)) * 100));
	const matGlow = $derived(Math.round((activeManifest?.material?.glow ?? (isGlass ? 0.55 : 0)) * 100));
	const shapeCorner = $derived(activeManifest?.shape?.corner ?? 'rounded');
	const shapeRadius = $derived(activeManifest?.shape?.radius ?? 12);
	const strokeWidth = $derived(activeManifest?.stroke?.width ?? 1);
	const indForm = $derived(activeManifest?.indicator?.form ?? 'continuous');
	const indHandle = $derived(activeManifest?.indicator?.handle ?? 'knob');
	const empActive = $derived(activeManifest?.emphasis?.active ?? 'fill');
	const empContentTint = $derived(activeManifest?.emphasis?.contentTint ?? true);
	const empChromaticBadges = $derived(activeManifest?.emphasis?.chromaticBadges ?? false);
	const denScale = $derived(activeManifest?.density?.scale ?? 'comfortable');
	const motFeel = $derived(activeManifest?.motion?.feel ?? 'smooth');
	const motScale = $derived(Math.round((activeManifest?.motion?.scale ?? 1.0) * 100));
	const motReduce = $derived(activeManifest?.motion?.reduceMotion ?? false);
	const typSans = $derived(activeManifest?.typography?.sans ?? 'Adwaita Sans');
	const typMono = $derived(activeManifest?.typography?.mono ?? 'Adwaita Mono');
	const typSize = $derived(activeManifest?.typography?.size ?? 13);
	const typUpper = $derived((activeManifest?.typography?.headers ?? 'normal') === 'upper');
	const iconFamily = $derived(activeManifest?.icons?.family ?? 'rounded');
	const iconWeight = $derived(String(activeManifest?.icons?.weight ?? 400));
	const iconFill = $derived(activeManifest?.icons?.fill ?? 'auto');
	const activeGtkIconTheme = $derived(activeManifest?.icons?.gtkTheme ?? '');
	const activeCursorTheme = $derived(activeManifest?.icons?.cursorTheme ?? '');
	const activeCursorSize = $derived(String(activeManifest?.icons?.cursorSize ?? gsettingsCursorSize));
	const chromeElevation = $derived(activeManifest?.chrome?.elevation ?? 'glass-rim');
	const wpDynamic = $derived(
		activeManifest?.wallpaper?.dynamic ?? activeThemeInfo?.dynamicPalette ?? false
	);
	const wpScheme = $derived(activeManifest?.wallpaper?.scheme ?? 'tonal-spot');
	const activePrimary = $derived(snapshot?.primary ?? '#3584e4');
	const isBuiltinOverride = $derived(
		Boolean(activeThemeInfo?.custom && snapshot?.style && shippedStyleIds.has(snapshot.style))
	);

	function ensureOptionPresent(
		list: readonly SelectBoxOption[],
		val: string,
		previewFont?: boolean,
		emptyLabel?: string
	): SelectBoxOption[] {
		const out = [...list];
		if (emptyLabel && !out.some((o) => o.value === '')) {
			out.unshift({ value: '', label: emptyLabel });
		}
		if (!val || out.some((o) => o.value === val)) return out;
		return [{ value: val, label: val, ...(previewFont ? { previewFont: val } : {}) }, ...out];
	}

	const sansFontOptions = $derived(ensureOptionPresent(systemSansFonts, typSans, true));
	const monoFontOptions = $derived(ensureOptionPresent(systemMonoFonts, typMono, true));
	const iconThemeOptions = $derived(
		ensureOptionPresent(systemIconThemes, activeGtkIconTheme, false, 'Follow System Default')
	);
	const cursorThemeOptions = $derived(
		ensureOptionPresent(systemCursorThemes, activeCursorTheme, false, 'Follow System Default')
	);
	const cursorSizeOptions = $derived(ensureOptionPresent(CURSOR_SIZE_OPTIONS, activeCursorSize));

	// ---------------------------------------------------------------------------
	// Colour helpers (custom accent + miniature desktop preview derivation)
	// ---------------------------------------------------------------------------

	function normalizeHex(raw: string): string | null {
		const s = raw.trim().replace(/^#/, '');
		if (/^[0-9a-fA-F]{3}$/.test(s)) {
			return `#${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`.toLowerCase();
		}
		if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s}`.toLowerCase();
		if (/^[0-9a-fA-F]{8}$/.test(s)) return `#${s.slice(0, 6)}`.toLowerCase();
		return null;
	}

	function hexToRgb(hex: string): [number, number, number] {
		const h = normalizeHex(hex) ?? '#000000';
		return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
	}

	function hexToRgb01(hex: string): [number, number, number] {
		const [r, g, b] = hexToRgb(hex);
		return [r / 255, g / 255, b / 255];
	}

	function relLuminance(hex: string): number {
		const lin = (c: number) => {
			const v = c / 255;
			return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
		};
		const [r, g, b] = hexToRgb(hex);
		return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
	}

	function contrastRatio(a: string, b: string): number {
		const la = relLuminance(a);
		const lb = relLuminance(b);
		return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
	}

	function readableOn(hex: string): string {
		const dark = '#0b1018';
		const light = '#ffffff';
		return contrastRatio(hex, dark) >= contrastRatio(hex, light) ? dark : light;
	}

	/** Mixes `a` (weight `t`) over `b`. */
	function mixHex(a: string, b: string, t: number): string {
		const [ar, ag, ab] = hexToRgb(a);
		const [br, bg, bb] = hexToRgb(b);
		const mix = (x: number, y: number) =>
			Math.round(x * t + y * (1 - t))
				.toString(16)
				.padStart(2, '0');
		return `#${mix(ar, br)}${mix(ag, bg)}${mix(ab, bb)}`;
	}

	function accentPatch(hex: string): Partial<ThemeManifest> {
		const sw =
			activeMode === 'light' && activeThemeInfo?.lightSwatches
				? activeThemeInfo.lightSwatches
				: activeThemeInfo?.swatches;
		const surface =
			activeManifest?.palette?.[activeMode]?.surface ??
			sw?.surface ??
			(activeMode === 'light' ? '#ffffff' : '#111318');
		return {
			palette: {
				[activeMode]: {
					primary: hex,
					secondary: hex,
					onPrimary: readableOn(hex),
					primaryContainer: mixHex(hex, normalizeHex(surface) ?? '#111318', activeMode === 'light' ? 0.2 : 0.3)
				}
			}
		};
	}

	function applyAccent(hex: string): void {
		const norm = normalizeHex(hex);
		if (!norm) {
			setNotice('error', `"${hex}" is not a valid hex colour (use #rrggbb).`);
			return;
		}
		void applyPatch(accentPatch(norm));
	}

	// ---------------------------------------------------------------------------
	// Actions
	// ---------------------------------------------------------------------------

	function requestThemeSwitch(id: string): void {
		if (busy || !id || id === snapshot?.style) return;
		if (hasUnsavedChanges) {
			pendingSwitchId = id;
			return;
		}
		void executeThemeSwitch(id);
	}

	async function executeThemeSwitch(id: string): Promise<void> {
		if (busy) return;
		busy = true;
		clearNotice();
		pendingSwitchId = null;
		confirmDelete = false;
		try {
			await patchChain;
			await themeCall('style', [id]);
			hasUnsavedChanges = false;
			showSaveAs = false;
			preview = {};
			await refreshSnapshot();
		} catch (err) {
			setNotice('error', errText(err));
		} finally {
			busy = false;
		}
	}

	async function saveAndSwitch(): Promise<void> {
		const target = pendingSwitchId;
		if (!target) return;
		const ok = await saveActiveTheme();
		if (ok) await executeThemeSwitch(target);
	}

	async function setPolarity(mode: string): Promise<void> {
		if (busy || (mode !== 'dark' && mode !== 'light') || mode === activeMode) return;
		busy = true;
		clearNotice();
		try {
			await patchChain;
			await themeCall(mode === 'light' ? 'light' : 'dark');
			await refreshSnapshot();
		} catch (err) {
			setNotice('error', errText(err));
		} finally {
			busy = false;
		}
	}

	/** Patches are serialized so rapid drags/clicks never land out of order. */
	function applyPatch(patch: Partial<ThemeManifest>): Promise<void> {
		const run = async (): Promise<void> => {
			try {
				await themeCall('patch', [JSON.stringify(patch)]);
				hasUnsavedChanges = true;
				await refreshSnapshot();
			} catch (err) {
				setNotice('error', errText(err));
				await refreshSnapshot();
			}
		};
		patchChain = patchChain.then(run, run);
		return patchChain;
	}

	function sv(key: string, committed: number): number {
		return preview[key] ?? committed;
	}

	function commitSlider(key: string, value: number, patch: Partial<ThemeManifest>): void {
		preview = { ...preview, [key]: value };
		const ver = (previewVersion[key] = (previewVersion[key] ?? 0) + 1);
		void applyPatch(patch).finally(() => {
			if (previewVersion[key] !== ver) return;
			const next = { ...preview };
			delete next[key];
			preview = next;
		});
	}

	function changeFinish(finish: string): void {
		if (finish === matFinish) return;
		const nextGlass = finish === 'glass';
		const material: NonNullable<ThemeManifest['material']> = {
			finish: finish as NonNullable<ThemeManifest['material']>['finish'],
			blur: { enabled: nextGlass }
		};
		if (nextGlass && matOpacity >= 95) material.opacity = 0.65;
		if (!nextGlass) material.opacity = 1;
		void applyPatch({ material });
	}

	function changeCorner(corner: string): void {
		const radius =
			corner === 'sharp' ? 0 : corner === 'crisp' ? 4 : corner === 'rounded' ? 12 : corner === 'stadium' ? 18 : 24;
		void applyPatch({ shape: { corner: corner as NonNullable<ThemeManifest['shape']>['corner'], radius } });
	}

	async function saveActiveTheme(): Promise<boolean> {
		if (busy || !snapshot?.style) return false;
		busy = true;
		clearNotice();
		const label = snapshot.label;
		try {
			await patchChain;
			await themeCall('save', [snapshot.style]);
			hasUnsavedChanges = false;
			showSaveAs = false;
			await refreshSnapshot();
			setNotice('ok', `Saved "${label}"`);
			return true;
		} catch (err) {
			setNotice('error', errText(err));
			return false;
		} finally {
			busy = false;
		}
	}

	const newThemeSlug = $derived(
		newThemeName
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/g, '-')
			.replace(/^-+|-+$/g, '')
	);
	const slugExists = $derived(
		Boolean(newThemeSlug) && availableThemes.some((t) => t.id === newThemeSlug)
	);

	async function createNewTheme(): Promise<void> {
		const name = newThemeName.trim();
		if (busy || !name || !newThemeSlug) return;
		busy = true;
		clearNotice();
		try {
			await patchChain;
			const res = await themeCall<{ id?: string }>('create', [name]);
			hasUnsavedChanges = false;
			showSaveAs = false;
			newThemeName = '';
			await refreshSnapshot();
			setNotice('ok', `Saved preset "${res?.id ?? newThemeSlug}" and made it active`);
		} catch (err) {
			setNotice('error', errText(err));
		} finally {
			busy = false;
		}
	}

	async function revertChanges(): Promise<void> {
		if (busy) return;
		busy = true;
		clearNotice();
		pendingSwitchId = null;
		try {
			await patchChain;
			await themeCall('reload');
			hasUnsavedChanges = false;
			showSaveAs = false;
			preview = {};
			await refreshSnapshot();
			setNotice('ok', 'Reverted to the saved preset');
		} catch (err) {
			setNotice('error', errText(err));
		} finally {
			busy = false;
		}
	}

	async function reloadPresets(): Promise<void> {
		if (busy) return;
		busy = true;
		try {
			await patchChain;
			discoverShippedStyleIds();
			await themeCall('list');
			await refreshSnapshot();
			setNotice('ok', 'Preset list refreshed');
		} catch (err) {
			setNotice('error', errText(err));
		} finally {
			busy = false;
		}
	}

	async function executeDeleteTheme(): Promise<void> {
		if (busy || !snapshot?.style || availableThemes.length <= 1) return;
		const target = snapshot.style;
		busy = true;
		confirmDelete = false;
		clearNotice();
		try {
			await patchChain;
			const res = await themeCall<{ deleted?: boolean; active?: string }>('delete', [target]);
			hasUnsavedChanges = false;
			preview = {};
			await refreshSnapshot();
			setNotice(
				res?.deleted === false ? 'error' : 'ok',
				res?.deleted === false
					? `"${target}" is a built-in preset — nothing to delete`
					: `Deleted preset "${target}"`
			);
		} catch (err) {
			setNotice('error', errText(err));
		} finally {
			busy = false;
		}
	}

	async function openThemesFolder(): Promise<void> {
		const dir = snapshot?.themesDir;
		if (!dir) return;
		try {
			// Route through the app-scope launcher so the file manager survives a shell restart.
			const uri = `file://${encodeURI(dir)}`;
			if (!(await apps.openUri(uri))) await exec(['xdg-open', dir]);
		} catch (err) {
			setNotice('error', `Could not open ${dir}: ${errText(err)}`);
		}
	}

	function changePopupAnimation(val: string): void {
		popupPending = val;
		host.emit('compositor:set-popup-animation', { preset: val });
	}

	function changeBlurKernel(val: string): void {
		blurKernelPending = val;
		host.emit('compositor:set-blur-kernel', { preset: val });
	}

	// ---------------------------------------------------------------------------
	// Preset gallery helpers (100% manifest-driven minimal Cairo previews)
	// ---------------------------------------------------------------------------

	const presetRows = $derived.by(() => {
		const rows: ThemeStyleInfo[][] = [];
		for (let i = 0; i < availableThemes.length; i += 2) rows.push(availableThemes.slice(i, i + 2));
		return rows;
	});

	function presetModeMeta(t: ThemeStyleInfo): { label: string; icon: string } {
		const supportsDark = t.modes.includes('dark');
		const supportsLight = t.modes.includes('light');
		if (supportsDark && supportsLight) return { label: 'Dark & Light', icon: 'contrast' };
		if (supportsLight) return { label: 'Light', icon: 'light_mode' };
		return { label: 'Dark', icon: 'dark_mode' };
	}

	function roundedBox(cr: any, x: number, y: number, w: number, h: number, r: number): void {
		const rad = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
		if (rad <= 0.1) {
			cr.rectangle(x, y, w, h);
			return;
		}
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI * 0.5, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI * 0.5);
		cr.arc(x + rad, y + h - rad, rad, Math.PI * 0.5, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, Math.PI * 1.5);
		cr.closePath();
	}

	function drawChromeSurface(
		cr: any,
		x: number,
		y: number,
		w: number,
		h: number,
		rad: number,
		fillRgb: [number, number, number],
		fillAlpha: number,
		borderRgb: [number, number, number],
		fgRgb: [number, number, number],
		strokeW: number,
		elevation: string,
		sheen: number,
		showLight: boolean
	): void {
		if (elevation === 'offset') {
			roundedBox(cr, x + 2.5, y + 2.5, w, h, rad);
			cr.setSourceRGBA(fgRgb[0], fgRgb[1], fgRgb[2], showLight ? 0.34 : 0.42);
			cr.fill();
		} else if (elevation === 'shadow') {
			roundedBox(cr, x, y + 2, w, h, rad);
			cr.setSourceRGBA(0, 0, 0, showLight ? 0.11 : 0.34);
			cr.fill();
		}

		roundedBox(cr, x, y, w, h, rad);
		cr.setSourceRGBA(fillRgb[0], fillRgb[1], fillRgb[2], fillAlpha);
		cr.fillPreserve();
		cr.setSourceRGBA(borderRgb[0], borderRgb[1], borderRgb[2], elevation === 'hairline' ? 0.92 : 0.85);
		cr.setLineWidth(strokeW);
		cr.stroke();

		if (sheen > 0.08 && h > 6) {
			cr.save();
			roundedBox(cr, x + 0.5, y + 0.5, w - 1, h - 1, Math.max(0, rad - 0.5));
			cr.clip();
			cr.moveTo(x + Math.max(2, rad * 0.5), y + 1);
			cr.lineTo(x + w - Math.max(2, rad * 0.5), y + 1);
			cr.setSourceRGBA(1, 1, 1, Math.min(0.7, sheen * (showLight ? 0.95 : 0.38)));
			cr.setLineWidth(1);
			cr.stroke();
			cr.restore();
		}
	}

	function drawManifestPreview(
		cr: any,
		width: number,
		height: number,
		t: ThemeStyleInfo,
		isActive: boolean
	): void {
		if (width < 40 || height < 40) return;

		const m = (isActive && activeManifest ? activeManifest : t.manifest) ?? {};
		const supportsDark = t.modes.includes('dark');
		const supportsLight = t.modes.includes('light');
		const showLight =
			(activeMode === 'light' && Boolean(t.lightSwatches || m.palette?.light)) ||
			(!supportsDark && supportsLight);
		const modeKey: ThemeMode = showLight ? 'light' : 'dark';
		const sw = (showLight && t.lightSwatches ? t.lightSwatches : t.swatches) ?? {
			bg: showLight ? '#f4f6fa' : '#0f131b',
			surface: showLight ? '#ffffff' : '#181e2a',
			card: showLight ? '#eef2f7' : '#202838',
			primary: '#3584e4',
			secondary: '#78aeed',
			fg: showLight ? '#161b22' : '#e6edf6'
		};
		const mp = m.palette?.[modeKey];

		const bgHex = mp?.bg ?? sw.bg;
		const surfHex = mp?.surface ?? sw.surface;
		const cardHex = mp?.card ?? sw.card;
		const fgHex = mp?.fg ?? sw.fg;
		const mutedHex = mp?.muted ?? mixHex(fgHex, bgHex, 0.55);
		const primHex = isActive ? activePrimary : (mp?.primary ?? sw.primary);
		const secHex = mp?.secondary ?? sw.secondary ?? primHex;
		const onPrimHex = mp?.onPrimary ?? readableOn(primHex);
		const primContHex = mp?.primaryContainer ?? mixHex(primHex, surfHex, 0.28);
		const borderHex = mp?.border ?? mixHex(fgHex, bgHex, 0.26);

		const bg = hexToRgb01(bgHex);
		const surf = hexToRgb01(surfHex);
		const card = hexToRgb01(cardHex);
		const fg = hexToRgb01(fgHex);
		const muted = hexToRgb01(mutedHex);
		const prim = hexToRgb01(primHex);
		const sec = hexToRgb01(secHex);
		const onPrim = hexToRgb01(onPrimHex);
		const primCont = hexToRgb01(primContHex);
		const border = hexToRgb01(borderHex);

		const finish = m.material?.finish ?? (t.opaque ? 'flat' : 'glass');
		const isGlass = finish === 'glass';
		const sheen = m.material?.sheen ?? (isGlass ? 0.5 : 0);
		const tex = m.material?.texture;
		const rawRadius = m.shape?.radius ?? t.radius ?? 12;
		const rStage = rawRadius <= 0 ? 0 : Math.min(10, Math.max(3, rawRadius * 0.42));
		const rCard = rawRadius <= 0 ? 0 : Math.min(9, Math.max(2, rawRadius * 0.38));
		const rPill = rawRadius <= 0 ? 0 : Math.min(99, Math.max(2, rawRadius * 0.45));
		const strokeW = Math.max(1, Math.min(2, m.stroke?.width ?? 1));
		const elevation =
			m.chrome?.elevation ??
			(isGlass ? 'glass-rim' : finish === 'flat' ? 'hairline' : 'shadow');
		const topology = m.chrome?.topology ?? (isGlass ? 'floating' : 'attached');
		const indForm = m.indicator?.form ?? 'continuous';
		const indHandle = m.indicator?.handle ?? 'knob';
		const indSegments = Math.max(
			6,
			Math.min(12, Math.round((m.indicator?.segments ?? 16) * 0.6))
		);
		const empActive = m.emphasis?.active ?? 'fill';

		cr.save();
		roundedBox(cr, 0.5, 0.5, width - 1, height - 1, rStage);
		cr.clip();

		// 1. Backdrop driven by material.finish + palette
		if (isGlass) {
			try {
				const grad = new Cairo.LinearGradient(0, 0, width, height);
				const c1 = hexToRgb01(mixHex(primHex, bgHex, showLight ? 0.28 : 0.36));
				const c2 = hexToRgb01(mixHex(secHex, bgHex, showLight ? 0.22 : 0.28));
				grad.addColorStopRGBA(0, c1[0], c1[1], c1[2], 1);
				grad.addColorStopRGBA(0.55, bg[0], bg[1], bg[2], 1);
				grad.addColorStopRGBA(1, c2[0], c2[1], c2[2], 1);
				cr.setSource(grad);
			} catch {
				cr.setSourceRGB(bg[0], bg[1], bg[2]);
			}
		} else if (finish === 'matte' || finish === 'tonal') {
			try {
				const grad = new Cairo.LinearGradient(0, 0, 0, height);
				const low = hexToRgb01(mixHex(surfHex, bgHex, 0.28));
				grad.addColorStopRGBA(0, bg[0], bg[1], bg[2], 1);
				grad.addColorStopRGBA(1, low[0], low[1], low[2], 1);
				cr.setSource(grad);
			} catch {
				cr.setSourceRGB(bg[0], bg[1], bg[2]);
			}
		} else {
			cr.setSourceRGB(bg[0], bg[1], bg[2]);
		}
		cr.rectangle(0, 0, width, height);
		cr.fill();

		// Soft ambient glow orb under translucent glass layer
		if (isGlass) {
			try {
				const orb = new Cairo.RadialGradient(width * 0.8, height * 0.28, 4, width * 0.8, height * 0.28, width * 0.45);
				orb.addColorStopRGBA(0, prim[0], prim[1], prim[2], showLight ? 0.22 : 0.28);
				orb.addColorStopRGBA(1, prim[0], prim[1], prim[2], 0);
				cr.setSource(orb);
				cr.rectangle(0, 0, width, height);
				cr.fill();
			} catch {
				// solid fallback already painted
			}
		}

		// 2. Backdrop texture driven by material.texture
		const texKind: string | undefined = tex?.kind;
		if (texKind === 'micro-grid') {
			const pitch = Math.max(8, Math.min(14, Math.round((tex?.size ?? 14) * 0.78)));
			const texAlpha = Math.max(0.06, Math.min(0.16, (tex?.opacity ?? 0.04) * 2.2));
			cr.setSourceRGBA(fg[0], fg[1], fg[2], texAlpha);
			cr.setLineWidth(1);
			for (let gx = pitch; gx < width; gx += pitch) {
				cr.moveTo(gx + 0.5, 0);
				cr.lineTo(gx + 0.5, height);
			}
			for (let gy = pitch; gy < height; gy += pitch) {
				cr.moveTo(0, gy + 0.5);
				cr.lineTo(width, gy + 0.5);
			}
			cr.stroke();
		} else if (texKind === 'dots') {
			const pitch = Math.max(7, Math.min(12, Math.round((tex?.size ?? 12) * 0.75)));
			const texAlpha = Math.max(0.08, Math.min(0.2, (tex?.opacity ?? 0.05) * 2.5));
			cr.setSourceRGBA(fg[0], fg[1], fg[2], texAlpha);
			for (let dx = pitch; dx < width; dx += pitch) {
				for (let dy = pitch; dy < height; dy += pitch) {
					cr.rectangle(dx, dy, 1.5, 1.5);
				}
			}
			cr.fill();
		}

		// 3. Top bar driven by chrome.topology, chrome.elevation, stroke.width, emphasis.active
		const isAttached = topology === 'attached';
		const bx = isAttached ? 1 : 8;
		const by = isAttached ? 1 : 7;
		const bw = isAttached ? width - 2 : width - 16;
		const bh = 18;
		const bRad = isAttached ? (rawRadius <= 0 ? 0 : Math.min(rStage, 4)) : Math.min(rPill, bh * 0.5);
		const surfAlpha = isGlass ? (showLight ? 0.74 : 0.68) : 1;
		const cardAlpha = isGlass ? (showLight ? 0.76 : 0.66) : 1;

		drawChromeSurface(
			cr,
			bx,
			by,
			bw,
			bh,
			bRad,
			surf,
			surfAlpha,
			border,
			fg,
			strokeW,
			elevation,
			sheen,
			showLight
		);

		// Workspace pills + clock + tray dots inside bar
		const px = bx + 6;
		const py = by + (bh - 7) * 0.5;
		const actRad = Math.min(rPill, 3.5);
		if (empActive === 'invert') {
			roundedBox(cr, px, py, 14, 7, actRad);
			cr.setSourceRGB(fg[0], fg[1], fg[2]);
			cr.fill();
		} else if (empActive === 'underline') {
			roundedBox(cr, px, py, 14, 6, actRad);
			cr.setSourceRGBA(fg[0], fg[1], fg[2], 0.18);
			cr.fill();
			cr.rectangle(px, py + 5.5, 14, 2);
			cr.setSourceRGB(prim[0], prim[1], prim[2]);
			cr.fill();
		} else if (empActive === 'tonal') {
			roundedBox(cr, px, py, 14, 7, actRad);
			cr.setSourceRGB(primCont[0], primCont[1], primCont[2]);
			cr.fillPreserve();
			cr.setSourceRGBA(prim[0], prim[1], prim[2], 0.8);
			cr.setLineWidth(1);
			cr.stroke();
		} else if (empActive === 'border') {
			roundedBox(cr, px, py, 14, 7, actRad);
			cr.setSourceRGB(prim[0], prim[1], prim[2]);
			cr.setLineWidth(1.2);
			cr.stroke();
		} else if (empActive === 'left-bar') {
			roundedBox(cr, px, py, 14, 7, actRad);
			cr.setSourceRGB(primCont[0], primCont[1], primCont[2]);
			cr.fill();
			cr.rectangle(px, py, 2.5, 7);
			cr.setSourceRGB(prim[0], prim[1], prim[2]);
			cr.fill();
		} else {
			roundedBox(cr, px, py, 14, 7, actRad);
			cr.setSourceRGB(prim[0], prim[1], prim[2]);
			cr.fill();
		}

		// Inactive workspace pills
		for (let i = 0; i < 2; i++) {
			roundedBox(cr, px + 18 + i * 12, py + 1, 9, 5, Math.min(rPill, 2.5));
			cr.setSourceRGBA(muted[0], muted[1], muted[2], 0.45);
			cr.fill();
		}
		// Center clock pill
		const clockW = Math.min(26, bw * 0.16);
		roundedBox(cr, bx + (bw - clockW) * 0.5, by + (bh - 4.5) * 0.5, clockW, 4.5, Math.min(rPill, 2.2));
		cr.setSourceRGBA(fg[0], fg[1], fg[2], 0.62);
		cr.fill();
		// Right status indicators
		roundedBox(cr, bx + bw - 21, py + 1, 8, 5, Math.min(rPill, 2.5));
		cr.setSourceRGBA(sec[0], sec[1], sec[2], 0.85);
		cr.fill();
		roundedBox(cr, bx + bw - 10, py + 1, 5, 5, Math.min(rPill, 2.5));
		cr.setSourceRGBA(muted[0], muted[1], muted[2], 0.55);
		cr.fill();

		// 4. Minimal desktop control surfaces below bar
		const gap = 8;
		const cy = by + bh + 7;
		const ch = Math.max(36, height - cy - 8);
		const lw = Math.round((width - gap * 3) * 0.47);
		const rx = gap * 2 + lw;
		const rw = width - rx - gap;

		// Left card: Sauce icon + text + active switch
		drawChromeSurface(cr, gap, cy, lw, ch, rCard, card, cardAlpha, border, fg, strokeW, elevation, sheen, showLight);
		const lPadX = gap + 8;
		const lPadY = cy + 8;
		roundedBox(cr, lPadX, lPadY, 13, 13, Math.min(rPill, 4));
		cr.setSourceRGB(primCont[0], primCont[1], primCont[2]);
		cr.fill();
		roundedBox(cr, lPadX + 3.5, lPadY + 3.5, 6, 6, Math.min(rPill, 2));
		cr.setSourceRGB(prim[0], prim[1], prim[2]);
		cr.fill();

		roundedBox(cr, lPadX + 18, lPadY + 2, Math.max(14, lw - 38), 4, Math.min(rPill, 2));
		cr.setSourceRGBA(fg[0], fg[1], fg[2], 0.82);
		cr.fill();
		roundedBox(cr, lPadX + 18, lPadY + 8.5, Math.max(10, (lw - 38) * 0.68), 3, Math.min(rPill, 1.5));
		cr.setSourceRGBA(muted[0], muted[1], muted[2], 0.55);
		cr.fill();

		// Bottom row of left card: native Sauce switch + chip
		const swY = cy + ch - 19;
		const swRad = Math.min(rPill, 6);
		roundedBox(cr, lPadX, swY, 24, 12, swRad);
		cr.setSourceRGB(prim[0], prim[1], prim[2]);
		cr.fill();
		roundedBox(cr, lPadX + 13, swY + 2, 8, 8, Math.min(rPill, 4));
		cr.setSourceRGB(onPrim[0], onPrim[1], onPrim[2]);
		cr.fill();

		roundedBox(cr, lPadX + 29, swY, 20, 12, swRad);
		cr.setSourceRGBA(surf[0], surf[1], surf[2], 0.8);
		cr.fillPreserve();
		cr.setSourceRGBA(border[0], border[1], border[2], 0.85);
		cr.setLineWidth(1);
		cr.stroke();

		// Right card: Header + live indicator.form + CTA button
		drawChromeSurface(cr, rx, cy, rw, ch, rCard, card, cardAlpha, border, fg, strokeW, elevation, sheen, showLight);
		const rPadX = rx + 8;
		const rPadY = cy + 8;
		roundedBox(cr, rPadX, rPadY, Math.max(20, rw * 0.52), 4, Math.min(rPill, 2));
		cr.setSourceRGBA(fg[0], fg[1], fg[2], 0.82);
		cr.fill();

		const trackX = rPadX;
		const trackW = Math.max(24, rw - 16);
		const trackY = cy + Math.round(ch * 0.45);
		const frac = 0.62;
		const splitX = trackX + trackW * frac;

		if (indForm === 'segmented') {
			const sgGap = 2;
			const sgW = Math.max(2, (trackW - sgGap * (indSegments - 1)) / indSegments);
			const litSegs = Math.round(frac * indSegments);
			const sgH = 6;
			const sgRad = rawRadius <= 0 ? 0 : Math.min(rPill, 2);
			for (let si = 0; si < indSegments; si++) {
				roundedBox(cr, trackX + si * (sgW + sgGap), trackY - sgH * 0.5, sgW, sgH, sgRad);
				if (si < litSegs) cr.setSourceRGB(prim[0], prim[1], prim[2]);
				else cr.setSourceRGBA(fg[0], fg[1], fg[2], 0.16);
				cr.fill();
			}
			if (indHandle === 'fader' || indHandle === 'bar') {
				roundedBox(cr, splitX - 2, trackY - 5.5, 4, 11, sgRad);
				cr.setSourceRGB(fg[0], fg[1], fg[2]);
				cr.fill();
			}
		} else if (indForm === 'wavy') {
			cr.moveTo(splitX, trackY);
			cr.lineTo(trackX + trackW, trackY);
			cr.setSourceRGBA(fg[0], fg[1], fg[2], 0.22);
			cr.setLineWidth(2.4);
			cr.setLineCap(1);
			cr.stroke();

			const waveSteps = 22;
			cr.newPath();
			for (let wi = 0; wi <= waveSteps; wi++) {
				const u = wi / waveSteps;
				const wx = trackX + (splitX - trackX) * u;
				const wy = trackY + Math.sin(u * Math.PI * 3.5) * 2.4;
				if (wi === 0) cr.moveTo(wx, wy);
				else cr.lineTo(wx, wy);
			}
			cr.setSourceRGB(prim[0], prim[1], prim[2]);
			cr.setLineWidth(2.6);
			cr.setLineCap(1);
			cr.stroke();

			if (indHandle === 'bar') {
				roundedBox(cr, splitX - 2, trackY - 5, 4, 10, Math.min(rPill, 2));
				cr.setSourceRGB(fg[0], fg[1], fg[2]);
				cr.fill();
			} else if (indHandle !== 'none') {
				cr.arc(splitX, trackY, 4.2, 0, Math.PI * 2);
				cr.setSourceRGB(1, 1, 1);
				cr.fillPreserve();
				cr.setSourceRGB(prim[0], prim[1], prim[2]);
				cr.setLineWidth(1.5);
				cr.stroke();
			}
		} else if (indForm === 'hairline') {
			cr.moveTo(trackX, trackY);
			cr.lineTo(trackX + trackW, trackY);
			cr.setSourceRGBA(fg[0], fg[1], fg[2], 0.26);
			cr.setLineWidth(1.5);
			cr.stroke();
			cr.moveTo(trackX, trackY);
			cr.lineTo(splitX, trackY);
			cr.setSourceRGB(prim[0], prim[1], prim[2]);
			cr.setLineWidth(1.8);
			cr.stroke();
			if (indHandle !== 'none') {
				cr.moveTo(splitX, trackY - 4.5);
				cr.lineTo(splitX, trackY + 4.5);
				cr.setSourceRGB(prim[0], prim[1], prim[2]);
				cr.setLineWidth(2);
				cr.stroke();
			}
		} else {
			const trRad = Math.min(rPill, 2.5);
			roundedBox(cr, trackX, trackY - 2.5, trackW, 5, trRad);
			cr.setSourceRGBA(fg[0], fg[1], fg[2], 0.2);
			cr.fill();
			roundedBox(cr, trackX, trackY - 2.5, Math.max(4, splitX - trackX), 5, trRad);
			cr.setSourceRGB(prim[0], prim[1], prim[2]);
			cr.fill();
			if (indHandle === 'bar' || indHandle === 'fader') {
				roundedBox(cr, splitX - 2, trackY - 5, 4, 10, trRad);
				cr.setSourceRGB(fg[0], fg[1], fg[2]);
				cr.fill();
			} else if (indHandle !== 'none') {
				cr.arc(splitX, trackY, 4.2, 0, Math.PI * 2);
				cr.setSourceRGB(1, 1, 1);
				cr.fillPreserve();
				cr.setSourceRGB(prim[0], prim[1], prim[2]);
				cr.setLineWidth(1.5);
				cr.stroke();
			}
		}

		// Bottom CTA pill inside right card
		const ctaY = cy + ch - 19;
		const ctaRad = Math.min(rPill, 5.5);
		roundedBox(cr, rPadX, ctaY, 26, 11, ctaRad);
		cr.setSourceRGB(prim[0], prim[1], prim[2]);
		cr.fill();
		roundedBox(cr, rPadX + 6, ctaY + 4, 14, 3, Math.min(rPill, 1.5));
		cr.setSourceRGB(onPrim[0], onPrim[1], onPrim[2]);
		cr.fill();

		roundedBox(cr, rPadX + 31, ctaY, 18, 11, ctaRad);
		cr.setSourceRGBA(surf[0], surf[1], surf[2], 0.82);
		cr.fillPreserve();
		cr.setSourceRGBA(border[0], border[1], border[2], 0.85);
		cr.setLineWidth(1);
		cr.stroke();

		cr.restore();

		// Outer frame stroke cleanly visible on every surface finish
		roundedBox(cr, 0.5, 0.5, width - 1, height - 1, rStage);
		cr.setSourceRGBA(border[0], border[1], border[2], 0.85);
		cr.setLineWidth(strokeW);
		cr.stroke();
	}

	const previewCanvases: Record<string, any> = {};
	const presetCanvasAttachments = new Map<string, ReturnType<typeof setup>>();
	const lastCardSigs = new Map<string, string>();

	function attachPresetCanvas(styleId: string) {
		let fn = presetCanvasAttachments.get(styleId);
		if (!fn) {
			fn = setup((widget: any) => {
				previewCanvases[styleId] = widget;
				widget.set_draw_func?.((_w: any, cr: any, width: number, height: number) => {
					const entry = themesById.get(styleId);
					if (entry) {
						drawManifestPreview(cr, width, height, entry, entry.id === snapshot?.style);
					}
				});
				return () => {
					widget.set_draw_func?.(null);
					if (previewCanvases[styleId] === widget) {
						delete previewCanvases[styleId];
					}
					lastCardSigs.delete(styleId);
					presetCanvasAttachments.delete(styleId);
				};
			});
			presetCanvasAttachments.set(styleId, fn);
		}
		return fn;
	}

	$effect(() => {
		const curStyle = snapshot?.style ?? null;
		const curMode = activeMode;
		const curPrimary = activePrimary;
		const curManifest = activeManifest;
		const themes = availableThemes;
		const seen = new Set<string>();

		for (const t of themes) {
			seen.add(t.id);
			const isActive = t.id === curStyle;
			const sig = isActive
				? `1|${curMode}|${curPrimary}|${JSON.stringify(curManifest ?? t.manifest ?? null)}`
				: `0|${curMode}|${JSON.stringify(t.manifest ?? null)}|${JSON.stringify(t.swatches ?? null)}|${JSON.stringify(t.lightSwatches ?? null)}`;
			if (lastCardSigs.get(t.id) !== sig) {
				lastCardSigs.set(t.id, sig);
				previewCanvases[t.id]?.queue_draw?.();
			}
		}
		for (const id of [...lastCardSigs.keys()]) {
			if (!seen.has(id)) lastCardSigs.delete(id);
		}
	});

	async function toggleWallpaperDynamic(next: boolean): Promise<void> {
		await applyPatch({ wallpaper: { dynamic: next } });
		try {
			if (next) {
				if (!snapshot?.autoWallpaperTheme) {
					await themeCall('auto', ['on']);
				}
				if (!snapshot?.extracted) {
					await themeCall('extract');
				}
			} else if (snapshot?.extracted) {
				await themeCall('reset');
			}
			await refreshSnapshot();
		} catch {
			// Best effort: static palette / existing extracted palette remains active
		}
	}

	async function changeWallpaperScheme(val: string): Promise<void> {
		await applyPatch({ wallpaper: { scheme: val } });
		if (wpDynamic && !snapshot?.extracted) {
			try {
				await themeCall('extract');
				await refreshSnapshot();
			} catch {
				// Best effort when no active wallpaper image exists
			}
		}
	}

	// ---------------------------------------------------------------------------
	// Declarative live.* schema driving all Theme Studio preference groups
	// ---------------------------------------------------------------------------

	const descMeta = (desc: string | (() => string)) =>
		typeof desc === 'function' ? { subtitle: desc } : { description: desc };

	const combo = (
		key: string,
		label: string,
		desc: string | (() => string),
		icon: string,
		options: readonly SelectBoxOption[] | (() => readonly SelectBoxOption[]),
		get: () => string,
		set: (val: string) => void,
		extra?: { visible?: () => boolean; disabled?: () => boolean }
	) => live.select(key, options, { label, icon, presentation: 'combo', ...descMeta(desc), get, set, ...extra });

	const toggle = (
		key: string,
		label: string,
		desc: string | (() => string),
		icon: string,
		get: () => boolean,
		set: (next: boolean) => void,
		disabled?: () => boolean
	) => live.toggle(key, { label, icon, ...descMeta(desc), get, set, ...(disabled ? { disabled } : {}) });

	const patchSlider = (
		key: string,
		label: string,
		desc: string | (() => string),
		icon: string,
		committed: () => number,
		min: number,
		max: number,
		step: number,
		formatValue: (v: number) => string,
		patch: (v: number) => Partial<ThemeManifest>,
		extra?: { disabled?: () => boolean; hint?: string }
	) =>
		live.slider(key, {
			label,
			icon,
			min,
			max,
			step,
			formatValue,
			...descMeta(desc),
			get: () => sv(key, committed()),
			set: (v) => commitSlider(key, v, patch(v)),
			...extra
		});

	const glassBlurDesc = (ok: string, needBlur: string) => () =>
		!isGlass ? 'Requires the Glass finish' : !matBlur ? needBlur : ok;

	const colorModeField = $derived(
		live.select(
			'colorMode',
			() => MODE_OPTIONS.map((o) => ({ ...o, disabled: busy || (!supportsBothModes && activeMode !== o.value) })),
			{
				label: 'Color Mode',
				subtitle: () =>
					supportsBothModes ? 'Switch between the Dark and Light palette' : `This preset supports ${activeMode} mode only`,
				icon: activeMode === 'light' ? 'light_mode' : 'dark_mode',
				presentation: 'segmented',
				get: () => activeMode,
				set: (val) => void setPolarity(val)
			}
		)
	);

	const appearanceFields: readonly SettingFieldBase<any>[] = [
		combo('finish', 'Surface Finish', 'Material treatment for panels, bars, and popovers', 'layers', FINISH_OPTIONS, () => matFinish, changeFinish),
		toggle(
			'blur',
			'Background Blur',
			() => (isGlass ? 'Frosted compositor backdrop blur behind translucent surfaces' : 'Blur is only available with the Glass finish'),
			'blur_on',
			() => isGlass && matBlur,
			(next) => void applyPatch({ material: { blur: { enabled: next } } }),
			() => !isGlass
		),
		combo(
			'blurKernel',
			'Blur Kernel',
			() => (isGlass && matBlur ? blurKernelDescription : 'Enable Glass finish and Background Blur to switch kernels'),
			'auto_fix_high',
			() => blurKernelOptions,
			() => blurKernelShown,
			changeBlurKernel,
			{ visible: () => blurKernelOptions.length > 0, disabled: () => !isGlass || !matBlur }
		),
		live.slider('opticsCornerRadius', {
			label: 'Window Corner Radius',
			description: 'Live compositor SDF window corner radius',
			icon: 'rounded_corner',
			min: 0,
			max: 32,
			step: 1,
			formatValue: (v) => `${Math.round(v)} px`,
			get: () => opticsCornerRadius,
			set: (v) => commitOptics({ cornerRadius: Math.round(v) })
		}),
		live.slider('opticsBorderWidth', {
			label: 'Border Width',
			description: 'Single-pass compositor SDF border ring',
			icon: 'border_outer',
			min: 0,
			max: 6,
			step: 0.5,
			formatValue: (v) => `${v.toFixed(1)} px`,
			get: () => opticsBorderWidth,
			set: (v) => commitOptics({ borderWidth: v })
		}),
		live.slider('opticsGlossStrength', {
			label: 'Surface Gloss',
			description: 'Live shader gloss specular intensity',
			icon: 'flare',
			min: 0,
			max: 0.6,
			step: 0.02,
			formatValue: (v) => `${Math.round(v * 100)}%`,
			visible: () => Boolean(optics?.hasSurfaceShader),
			get: () => opticsGlossStrength,
			set: (v) => commitOptics({ glossStrength: v })
		}),
		patchSlider(
			'opacity',
			'Surface Opacity',
			'Glass translucency level across panels and overlays',
			'opacity',
			() => matOpacity,
			5,
			100,
			5,
			(v) => `${Math.round(v)}%`,
			(v) => ({ material: { opacity: Math.round(v) / 100 } }),
			{ disabled: () => !isGlass, hint: 'Opaque finishes always render solid surfaces' }
		),
		toggle(
			'wpDynamic',
			'Dynamic Wallpaper Colors',
			'Extract OKLCH accents and tonal tints automatically from your wallpaper',
			'auto_awesome',
			() => wpDynamic,
			(next) => void toggleWallpaperDynamic(next)
		)
	];

	const paletteSchemeField = combo(
		'wpScheme',
		'Palette Scheme',
		'Color harmony algorithm for the wallpaper palette',
		'color_lens',
		SCHEME_OPTIONS,
		() => wpScheme,
		(val) => void changeWallpaperScheme(val)
	);

	const staticAccentField = live.color('accent', {
		label: 'Accent Color',
		subtitle: () =>
			cfgAccent
				? `Overridden by config.kdl (${cfgAccent})`
				: `Static primary accent (${activePrimary}) — text colour and container tint derive automatically`,
		icon: 'colorize',
		swatches: ACCENT_SWATCHES,
		disabled: () => Boolean(cfgAccent),
		get: () => activePrimary,
		set: (hex) => applyAccent(hex)
	});

	const typographyFields: readonly SettingFieldBase<any>[] = [
		live.font('typSans', {
			label: 'Interface Font',
			description: 'Primary proportional UI typeface across all shell surfaces',
			icon: 'font_download',
			options: () => sansFontOptions,
			get: () => typSans,
			set: (val) => void applyPatch({ typography: { sans: val } })
		}),
		live.font('typMono', {
			label: 'Monospace Font',
			description: 'Fixed-width typeface for code, logs, and numeric readouts',
			icon: 'code',
			options: () => monoFontOptions,
			get: () => typMono,
			set: (val) => void applyPatch({ typography: { mono: val } })
		}),
		patchSlider(
			'fontSize',
			'Base Font Size',
			'Default interface font size in pixels',
			'format_size',
			() => typSize,
			10,
			18,
			1,
			(v) => `${Math.round(v)}px`,
			(v) => ({ typography: { size: Math.round(v) } })
		),
		toggle(
			'typUpper',
			'Uppercase Section Headers',
			'Render group and section titles in capitals',
			'match_case',
			() => typUpper,
			(next) => void applyPatch({ typography: { headers: next ? 'upper' : 'normal' } })
		)
	];

	const iconCursorFields: readonly SettingFieldBase<any>[] = [
		combo(
			'gtkIconTheme',
			'Icon Theme',
			() => (activeGtkIconTheme ? 'System XDG icon pack for apps, panels, and folders' : `Following desktop setting (${gsettingsIconTheme || 'system default'})`),
			'apps',
			() => iconThemeOptions,
			() => activeGtkIconTheme,
			(val) => void applyPatch({ icons: { gtkTheme: val } }),
			{ visible: () => iconThemeOptions.length > 0 }
		),
		combo(
			'cursorTheme',
			'Cursor Theme',
			() => (activeCursorTheme ? 'Pointer theme across compositor, GTK, and Wayland apps' : `Following desktop setting (${gsettingsCursorTheme || 'system default'})`),
			'arrow_selector_tool',
			() => cursorThemeOptions,
			() => activeCursorTheme,
			(val) => void applyPatch({ icons: { cursorTheme: val } }),
			{ visible: () => cursorThemeOptions.length > 0 }
		),
		combo(
			'cursorSize',
			'Cursor Size',
			'Pointer size in logical pixels',
			'open_in_full',
			() => cursorSizeOptions,
			() => activeCursorSize,
			(val) => void applyPatch({ icons: { cursorSize: Number(val) } })
		)
	];

	interface DetailSectionSpec {
		readonly id: string;
		readonly title: string;
		readonly subtitle: () => string;
		readonly icon: string;
		readonly fields: readonly SettingFieldBase<any>[];
	}

	const detailSections: readonly DetailSectionSpec[] = [
		{
			id: 'geometry',
			title: 'Geometry & Controls',
			subtitle: () => 'Corners, borders, elevation, sliders, meters, tabs, and density',
			icon: 'rounded_corner',
			fields: [
				combo('shapeCorner', 'Corner Style', 'Global corner geometry for windows, cards, and media art', 'rounded_corner', CORNER_OPTIONS, () => shapeCorner, changeCorner),
				patchSlider('radius', 'Corner Radius', 'Base rounding radius for cards and surfaces', 'crop_square', () => shapeRadius, 0, 28, 2, (v) => `${Math.round(v)}px`, (v) => ({ shape: { radius: Math.round(v) } })),
				patchSlider('stroke', 'Border Width', 'Stroke thickness on panels and controls', 'border_outer', () => strokeWidth, 0, 4, 0.5, (v) => `${v}px`, (v) => ({ stroke: { width: v } })),
				combo('chromeElevation', 'Elevation Style', 'How floating surfaces separate from the background', 'view_agenda', ELEVATION_OPTIONS, () => chromeElevation, (val) => void applyPatch({ chrome: { elevation: val as any } })),
				combo('indForm', 'Control & Meter Style', 'Visual form for sliders, meters, seekbars, and visualizers', 'tune', INDICATOR_OPTIONS, () => indForm, (val) => void applyPatch({ indicator: { form: val as any } })),
				combo('indHandle', 'Slider Handle', 'Thumb geometry on sliders and seekbars', 'linear_scale', HANDLE_OPTIONS, () => indHandle, (val) => void applyPatch({ indicator: { handle: val as any } })),
				combo('empActive', 'Active Tab Emphasis', 'How active tabs and workspace pills are highlighted', 'tab', EMPHASIS_OPTIONS, () => empActive, (val) => void applyPatch({ emphasis: { active: val as any } })),
				combo('denScale', 'Layout Density', 'Spacing and padding rhythm across panels', 'density_medium', DENSITY_OPTIONS, () => denScale, (val) => void applyPatch({ density: { scale: val as any } }))
			]
		},
		{
			id: 'glass',
			title: 'Glass Material',
			subtitle: () => (isGlass ? 'Backdrop blur strength, saturation, grain, rim sheen, and glow' : 'Available when Surface Finish is set to Glass'),
			icon: 'blur_circular',
			fields: [
				patchSlider('blurRadius', 'Blur Radius', glassBlurDesc('Compositor backdrop blur spread', 'Enable Background Blur to tune the radius'), 'blur_on', () => blurRadius, 0, 40, 1, (v) => `${Math.round(v)}px`, (v) => ({ material: { blur: { radius: Math.round(v) } } }), { disabled: () => !isGlass || !matBlur }),
				patchSlider('blurSat', 'Backdrop Saturation', glassBlurDesc('Color vibrancy behind blurred glass panels', 'Enable Background Blur to tune saturation'), 'invert_colors', () => blurSaturation, 50, 250, 10, (v) => `${(v / 100).toFixed(1)}×`, (v) => ({ material: { blur: { saturation: Math.round(v) / 100 } } }), { disabled: () => !isGlass || !matBlur }),
				patchSlider('blurNoise', 'Frost Grain', glassBlurDesc('Subtle frosted noise texture over glass blur', 'Enable Background Blur to tune grain'), 'grain', () => blurNoise, 0, 8, 0.5, (v) => `${v.toFixed(1)}%`, (v) => ({ material: { blur: { noise: Math.round(v * 10) / 1000 } } }), { disabled: () => !isGlass || !matBlur }),
				patchSlider('sheen', 'Rim Sheen', 'Top-edge specular glass highlight', 'flare', () => matSheen, 0, 100, 5, (v) => `${Math.round(v)}%`, (v) => ({ material: { sheen: Math.round(v) / 100 } }), { disabled: () => !isGlass, hint: 'Requires the Glass finish' }),
				patchSlider('glow', 'Accent Glow', 'Ambient accent halo behind glass surfaces', 'light_mode', () => matGlow, 0, 100, 5, (v) => `${Math.round(v)}%`, (v) => ({ material: { glow: Math.round(v) / 100 } }), { disabled: () => !isGlass, hint: 'Requires the Glass finish' })
			]
		},
		{
			id: 'icons-motion',
			title: 'Icon Style, Color & Motion',
			subtitle: () => 'Shell glyph weight/fill, spring feel, and animation speed',
			icon: 'animation',
			fields: [
				combo('iconFamily', 'Shell Icon Family', 'Glyph geometry used across the desktop shell', 'interests', ICON_FAMILY_OPTIONS, () => iconFamily, (val) => void applyPatch({ icons: { family: val as any } })),
				combo('iconWeight', 'Icon Weight', 'Stroke thickness of shell interface icons', 'line_weight', ICON_WEIGHT_OPTIONS, () => iconWeight, (val) => void applyPatch({ icons: { weight: Number(val) as any } })),
				combo('iconFill', 'Icon Fill', 'Filled vs outlined glyph style', 'format_color_fill', ICON_FILL_OPTIONS, () => iconFill, (val) => void applyPatch({ icons: { fill: val as any } })),
				toggle('empChromaticBadges', 'Colored Category Icons', 'Multi-color category badges in Settings', 'category', () => empChromaticBadges, (next) => void applyPatch({ emphasis: { chromaticBadges: next } })),
				toggle('empContentTint', 'Media Art Tinting', 'Tint media controls and visualizer from album artwork', 'music_note', () => empContentTint, (next) => void applyPatch({ emphasis: { contentTint: next } })),
				combo('motFeel', 'Motion Feel', 'Spring and transition physics across tabs and popovers', 'animation', MOTION_OPTIONS, () => motFeel, (val) => void applyPatch({ motion: { feel: val as any } })),
				patchSlider('motionScale', 'Animation Speed', 'Global transition duration multiplier', 'speed', () => motScale, 0, 200, 10, (v) => (v <= 0 ? 'Off (0×)' : `${(v / 100).toFixed(2)}×`), (v) => ({ motion: { scale: Math.round(v) / 100 } })),
				toggle('motReduce', 'Reduce Motion', 'Disable shell transitions for this preset', 'motion_photos_off', () => motReduce, (next) => void applyPatch({ motion: { reduceMotion: next } })),
				combo('popupAnim', 'Popup Shader Animation', () => popupDescription, 'auto_awesome', () => popupAnimOptions, () => popupShown, changePopupAnimation, { visible: () => Boolean(popupAnim?.writable && popupAnimOptions.length > 0) })
			]
		}
	];
</script>

{#snippet liveFieldRow(field: SettingFieldBase<any>)}
	{#if !field.visible || field.visible({})}
		<SettingsFieldRow
			{field}
			value={field.get?.(undefined as any)}
			onChange={(next) => void field.set?.(next, undefined as any)}
		/>
	{/if}
{/snippet}

<box class="theme-studio" orientation="vertical" spacing={16} hexpand>
	<!-- Confirmation: Switching away from unsaved customizations -->
	{#if pendingSwitchId && snapshot}
		<ConfirmBanner
			tone="warn"
			title={`Unsaved changes to "${snapshot.label}"`}
			message={`Switching to "${pendingTargetLabel}" will replace your current customizations.`}
			confirmLabel="Save & Switch"
			secondaryLabel="Discard & Switch"
			cancelLabel="Cancel"
			{busy}
			onconfirm={() => void saveAndSwitch()}
			onsecondary={() => void executeThemeSwitch(pendingSwitchId!)}
			oncancel={() => (pendingSwitchId = null)}
		/>
	{/if}

	<!-- Confirmation: Deleting active theme preset / override -->
	{#if confirmDelete && snapshot}
		<ConfirmBanner
			tone="danger"
			title={isBuiltinOverride
				? `Restore built-in defaults for "${snapshot.label}"?`
				: `Delete preset "${snapshot.label}"?`}
			message={isBuiltinOverride
				? `This removes your custom override from ${snapshot.themesDir || '~/.config/sauce/style/themes'} and restores the built-in preset.`
				: `This permanently removes its theme folder from ${snapshot.themesDir || '~/.config/sauce/style/themes'}.`}
			confirmLabel={isBuiltinOverride ? 'Restore Default' : 'Delete'}
			cancelLabel="Cancel"
			{busy}
			onconfirm={() => void executeDeleteTheme()}
			oncancel={() => (confirmDelete = false)}
		/>
	{/if}

	<!-- Unsaved Divergence Bar -->
	{#if hasUnsavedChanges && snapshot && !pendingSwitchId}
		<box class="shell-confirm-banner tone-info" spacing={8} valign="center" hexpand>
			<Icon name="edit" size={15} />
			<label
				class="shell-confirm-title"
				label={`Live preview — modified from "${snapshot.label}"`}
				xalign={0}
				hexpand
			/>
			<button
				class="shell-confirm-btn"
				focusable
				disabled={busy}
				aria-label="Revert theme changes"
				onclick={() => void revertChanges()}
			>
				<label label="Revert" />
			</button>
			<button
				class="shell-confirm-btn"
				focusable
				disabled={busy}
				aria-label="Save theme as new preset"
				onclick={() => (showSaveAs = !showSaveAs)}
			>
				<label label="Save As…" />
			</button>
			<button
				class="shell-confirm-btn primary"
				focusable
				disabled={busy}
				aria-label="Save active theme"
				onclick={() => void saveActiveTheme()}
			>
				<label label="Save" />
			</button>
		</box>
	{/if}

	<!-- Inline Save As New Preset row -->
	{#if showSaveAs}
		<box class="shell-confirm-banner" orientation="vertical" spacing={6} hexpand>
			<box spacing={8} valign="center" hexpand>
				<entry
					class="m3-entry"
					hexpand
					placeholder-text="New preset name (e.g. obsidian)…"
					text={newThemeName}
					aria-label="New preset name"
					onchanged={(w: any) => {
						newThemeName = String(w?.get_text?.() ?? '');
					}}
					onactivate={() => void createNewTheme()}
				/>
				<button
					class="shell-confirm-btn primary"
					focusable
					disabled={busy || !newThemeSlug}
					aria-label={slugExists ? `Overwrite preset ${newThemeSlug}` : `Create preset ${newThemeSlug}`}
					onclick={() => void createNewTheme()}
				>
					<label label={slugExists ? 'Overwrite' : 'Create'} />
				</button>
				<button
					class="shell-confirm-btn"
					focusable
					aria-label="Cancel save as preset"
					onclick={() => (showSaveAs = false)}
				>
					<label label="Cancel" />
				</button>
			</box>
			{#if newThemeSlug}
				<label
					class="shell-confirm-msg"
					xalign={0}
					label={slugExists
						? `A preset named "${newThemeSlug}" already exists and will be replaced.`
						: `Will be saved as ${snapshot?.themesDir || '~/.config/sauce/style/themes'}/${newThemeSlug}`}
				/>
			{:else if newThemeName.trim()}
				<label
					class="shell-confirm-msg"
					xalign={0}
					label="Use letters, numbers, dots, or hyphens for the preset folder name."
				/>
			{/if}
		</box>
	{/if}

	{#if notice}
		<box
			class={`shell-confirm-banner tone-${notice.tone === 'error' ? 'danger' : 'info'}`}
			spacing={8}
			valign="center"
			hexpand
		>
			<Icon name={notice.tone === 'error' ? 'error' : 'check_circle'} size={15} />
			<label class="shell-confirm-title" label={notice.text} xalign={0} hexpand wrap />
			<button class="shell-confirm-btn" focusable aria-label="Dismiss" onclick={clearNotice}>
				<Icon name="close" size={13} />
			</button>
		</box>
	{/if}

	<!-- 1. Theme Preset gallery -->
	<adw-preferencesgroup
		title="Theme Preset"
		description="Presets configure surface, geometry, typography, icons, cursors, and motion together."
	>
		<box type="header-suffix" valign="center" spacing={6}>
			<button
				class="theme-action-btn"
				focusable
				aria-label="Save as new preset"
				tooltip="Save current settings as a new preset"
				onclick={() => (showSaveAs = !showSaveAs)}
			>
				<Icon name="add" size={14} />
			</button>
			<button
				class="theme-action-btn"
				focusable
				disabled={busy}
				aria-label="Refresh presets"
				tooltip="Rescan the presets folder"
				onclick={() => void reloadPresets()}
			>
				<Icon name="refresh" size={14} />
			</button>
			<button
				class="theme-action-btn"
				focusable
				aria-label="Open presets folder"
				tooltip={`Open ${snapshot?.themesDir || '~/.config/sauce/style/themes'}`}
				onclick={() => void openThemesFolder()}
			>
				<Icon name="folder_open" size={14} />
			</button>
			{#if activeThemeInfo?.custom}
				<button
					class="theme-action-btn"
					focusable
					disabled={busy || availableThemes.length <= 1}
					aria-label={isBuiltinOverride ? 'Restore built-in preset defaults' : 'Delete active preset'}
					tooltip={isBuiltinOverride ? 'Remove custom override and restore built-in defaults' : 'Delete the active custom preset'}
					onclick={() => (confirmDelete = true)}
				>
					<Icon name={isBuiltinOverride ? 'restart_alt' : 'delete'} size={14} />
				</button>
			{/if}
		</box>

		{#if availableThemes.length === 0}
			<box class="theme-empty-card" orientation="vertical" spacing={4} hexpand>
				<label class="theme-empty-title" label="No presets found" xalign={0} />
				<label
					class="theme-empty-desc"
					label={`Presets load from shipped styles and ${snapshot?.themesDir || '~/.config/sauce/style/themes'}.`}
					xalign={0}
					wrap
				/>
			</box>
		{:else}
			<box class="theme-card-grid" orientation="vertical" spacing={12} hexpand>
				{#each presetRows as pair, rowIdx (rowIdx)}
					<box spacing={12} homogeneous hexpand>
						{#each pair as t (t.id)}
							{@const isActive = t.id === snapshot?.style}
							{@const modeMeta = presetModeMeta(t)}
							{@const isUserCustom = t.custom && !shippedStyleIds.has(t.id)}
							<button
								class={`theme-card${isActive ? ' active' : ''}`}
								focusable
								hexpand
								disabled={busy}
								aria-label={`${t.label} preset${isActive ? ' (active)' : ''}`}
								aria-pressed={isActive}
								tooltip={t.description}
								onclick={() => requestThemeSwitch(t.id)}
							>
								<box orientation="vertical" spacing={10} hexpand>
									<drawingarea
										class="theme-preview-canvas"
										{@attach attachPresetCanvas(t.id)}
										height-request={108}
										hexpand
										accessible-role="img"
										aria-label={`${t.label} minimal theme preview`}
									/>

									<box orientation="vertical" spacing={4} hexpand>
										<box spacing={6} valign="center" hexpand>
											<label
												class="theme-card-title"
												label={t.label}
												xalign={0}
												hexpand
												ellipsize="end"
											/>
											{#if isActive}
												<box class="theme-active-badge" spacing={4} valign="center">
													<Icon name="check_circle" size={12} filled />
													<label label="Active" />
												</box>
											{:else if isUserCustom}
												<label class="theme-tag accent" label="Custom" />
											{:else}
												<box class="theme-mode-pill" spacing={4} valign="center">
													<Icon name={modeMeta.icon} size={11} />
													<label label={modeMeta.label} />
												</box>
											{/if}
										</box>

										<label
											class="theme-card-desc"
											label={t.description}
											xalign={0}
											hexpand
											width-chars={1}
											wrap
											lines={2}
											ellipsize="end"
										/>
									</box>
								</box>
							</button>
						{/each}
						{#if pair.length === 1}
							<box hexpand />
						{/if}
					</box>
				{/each}
			</box>
		{/if}
	</adw-preferencesgroup>

	{#if snapshot}
		<!-- 2. Appearance (Everyday surface controls) -->
		<adw-preferencesgroup title="Appearance">
			{@render liveFieldRow(colorModeField)}
			{#each appearanceFields as field (field.key)}
				{@render liveFieldRow(field)}
			{/each}

			{#if cfgAccent}
				<adw-actionrow
					title="Accent pinned by config.kdl"
					subtitle={`theme { accent "${cfgAccent}" } overrides every preset accent. Remove it from config.kdl to use dynamic or custom accents.`}
				>
					<IconWell name="push_pin" />
					<box type="suffix" spacing={8} valign="center">
						<box
							class="m3-swatch-preview"
							width-request={22}
							height-request={22}
							hexpand={false}
							vexpand={false}
							valign="center"
							style={`background-color: ${cfgAccent};`}
						/>
					</box>
				</adw-actionrow>
			{/if}

			{@render liveFieldRow(wpDynamic ? paletteSchemeField : staticAccentField)}
		</adw-preferencesgroup>

		<!-- 3. Typography -->
		<adw-preferencesgroup title="Typography">
			{#each typographyFields as field (field.key)}
				{@render liveFieldRow(field)}
			{/each}
		</adw-preferencesgroup>

		<!-- 4. Icons & Cursors -->
		<adw-preferencesgroup
			title="Icons & Cursors"
			description="Applied system-wide through GSettings and the compositor when the preset is active."
		>
			{#each iconCursorFields as field (field.key)}
				{@render liveFieldRow(field)}
			{/each}
		</adw-preferencesgroup>

		<!-- 5. Fine-Grained Preset Customization (Collapsed by Default) -->
		<adw-preferencesgroup
			title="Customize Preset Details"
			description="Expand to fine-tune geometry, glass material, icon glyph style, and motion physics."
		>
			{#each detailSections as section (section.id)}
				<adw-expanderrow title={section.title} subtitle={section.subtitle()} expanded={false}>
					<IconWell name={section.icon} />
					{#each section.fields as field (field.key)}
						{@render liveFieldRow(field)}
					{/each}
				</adw-expanderrow>
			{/each}
		</adw-preferencesgroup>
	{/if}
</box>
