<script module lang="ts">
	import type { SelectBoxOption } from '#ui';
	import type { ThemeManifest } from '#host';

	interface PopupAnimationState {
		backend?: string;
		writable?: boolean;
		preset?: string;
		presets?: ReadonlyArray<{ id: string; label: string; description?: string }>;
	}

	interface SliderSpec {
		key: string;
		title: string;
		icon: string;
		committed: number;
		min: number;
		max: number;
		step: number;
		fmt: (v: number) => string;
		patch: (v: number) => Partial<ThemeManifest>;
		disabled?: boolean;
		hint?: string;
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
	import type { ShellHost, ThemeMode, ThemeSnapshot, ThemeStyleInfo } from '#host';
	import { paths, settings as desktopSettings } from '#sys/desktop';
	import { existsSync, listDirSync, readTextSync } from '#sys/fs';
	import { exec, which } from '#sys/process';
	import { listSystemFontFamilies } from '#ui/canvas-text';
	import { setup } from '#ui/surface';
	import {
		ConfirmBanner,
		createRetainedValue,
		Icon,
		SettingExpanderRow,
		SettingGroup,
		SettingRow,
		SettingSelectRow,
		SettingSwitchRow,
		Slider
	} from '#ui';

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
	let accentDraft = $state('');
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
			accentDraft = '';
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
		accentDraft = '';
		void applyPatch(accentPatch(norm));
	}

	const accentDraftHex = $derived(normalizeHex(accentDraft));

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
			accentDraft = '';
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
		accentDraft = '';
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
			await exec(['xdg-open', dir]);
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
</script>

{#snippet sliderRow(s: SliderSpec)}
	{@const shown = sv(s.key, s.committed)}
	<SettingRow
		title={s.title}
		description={s.disabled && s.hint ? s.hint : s.fmt(shown)}
		icon={s.icon}
		disabled={s.disabled}
	>
		<box width-request={190}>
			<Slider
				value={shown}
				min={s.min}
				max={s.max}
				step={s.step}
				size="sm"
				label={s.title}
				valueText={s.fmt(shown)}
				disabled={s.disabled}
				oninput={(v) => (preview = { ...preview, [s.key]: v })}
				onchange={(v) => commitSlider(s.key, v, s.patch(v))}
			/>
		</box>
	</SettingRow>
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
	<SettingGroup
		title="Theme Preset"
		description="Presets configure surface, geometry, typography, icons, cursors, and motion together."
	>
		{#snippet headerAction()}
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
		{/snippet}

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
	</SettingGroup>

	{#if snapshot}
		<!-- 2. Appearance (Everyday surface controls) -->
		<SettingGroup title="Appearance">
			<SettingRow
				title="Color Mode"
				description={supportsBothModes
					? 'Switch between the Dark and Light palette'
					: `This preset supports ${activeMode} mode only`}
				icon={activeMode === 'light' ? 'light_mode' : 'dark_mode'}
			>
				<box class="m3-segmented" spacing={2} valign="center">
					{#each MODE_OPTIONS as opt (opt.value)}
						<button
							class={`m3-seg-btn${activeMode === opt.value ? ' active' : ''}`}
							focusable
							disabled={busy || (!supportsBothModes && activeMode !== opt.value)}
							aria-label={`${opt.label} mode`}
							aria-pressed={activeMode === opt.value}
							onclick={() => void setPolarity(opt.value)}
						>
							<box spacing={5} valign="center">
								<Icon name={opt.icon} size={14} />
								<label label={opt.label} />
							</box>
						</button>
					{/each}
				</box>
			</SettingRow>

			<SettingSelectRow
				title="Surface Finish"
				description="Material treatment for panels, bars, and popovers"
				icon="layers"
				options={FINISH_OPTIONS}
				value={matFinish}
				onchange={changeFinish}
			/>

			<SettingSwitchRow
				title="Background Blur"
				description={isGlass
					? 'Frosted compositor backdrop blur behind translucent surfaces'
					: 'Blur is only available with the Glass finish'}
				icon="blur_on"
				active={isGlass && matBlur}
				disabled={!isGlass}
				onchange={(next) => void applyPatch({ material: { blur: { enabled: next } } })}
			/>

			{#if blurKernelOptions.length > 0}
				<SettingSelectRow
					title="Blur Kernel"
					description={isGlass && matBlur
						? blurKernelDescription
						: 'Enable Glass finish and Background Blur to switch kernels'}
					icon="auto_fix_high"
					options={blurKernelOptions}
					value={blurKernelShown}
					disabled={!isGlass || !matBlur}
					onchange={changeBlurKernel}
				/>
			{/if}

			<SettingRow
				title="Window Corner Radius"
				description={`${Math.round(opticsCornerRadius)} px (live compositor SDF)`}
				icon="rounded_corner"
			>
				<box width-request={190}>
					<Slider
						value={opticsCornerRadius}
						min={0}
						max={32}
						step={1}
						size="sm"
						label="Window Corner Radius"
						valueText={`${Math.round(opticsCornerRadius)} px`}
						oninput={(v) => (opticsPreview = { ...opticsPreview, cornerRadius: v })}
						onchange={(v) => commitOptics({ cornerRadius: Math.round(v) })}
					/>
				</box>
			</SettingRow>

			<SettingRow
				title="Border Width"
				description={`${opticsBorderWidth.toFixed(1)} px (single-pass SDF ring)`}
				icon="border_outer"
			>
				<box width-request={190}>
					<Slider
						value={opticsBorderWidth}
						min={0}
						max={6}
						step={0.5}
						size="sm"
						label="Border Width"
						valueText={`${opticsBorderWidth.toFixed(1)} px`}
						oninput={(v) => (opticsPreview = { ...opticsPreview, borderWidth: v })}
						onchange={(v) => commitOptics({ borderWidth: v })}
					/>
				</box>
			</SettingRow>

			{#if optics?.hasSurfaceShader}
				<SettingRow
					title="Surface Gloss"
					description={`${Math.round(opticsGlossStrength * 100)}% (live shader uniform)`}
					icon="flare"
				>
					<box width-request={190}>
						<Slider
							value={opticsGlossStrength}
							min={0}
							max={0.6}
							step={0.02}
							size="sm"
							label="Surface Gloss"
							valueText={`${Math.round(opticsGlossStrength * 100)}%`}
							oninput={(v) => (opticsPreview = { ...opticsPreview, glossStrength: v })}
							onchange={(v) => commitOptics({ glossStrength: v })}
						/>
					</box>
				</SettingRow>
			{/if}

			{@render sliderRow({
				key: 'opacity',
				title: 'Surface Opacity',
				icon: 'opacity',
				committed: matOpacity,
				min: 5,
				max: 100,
				step: 5,
				fmt: (v) => `${Math.round(v)}%`,
				disabled: !isGlass,
				hint: 'Opaque finishes always render solid surfaces',
				patch: (v) => ({ material: { opacity: Math.round(v) / 100 } })
			})}

			<SettingSwitchRow
				title="Dynamic Wallpaper Colors"
				description="Extract OKLCH accents and tonal tints automatically from your wallpaper"
				icon="auto_awesome"
				active={wpDynamic}
				onchange={(next) => void toggleWallpaperDynamic(next)}
			/>

			{#if cfgAccent}
				<SettingRow
					title="Accent pinned by config.kdl"
					description={`theme { accent "${cfgAccent}" } overrides every preset accent. Remove it from config.kdl to use dynamic or custom accents.`}
					icon="push_pin"
				>
					<box
						class="m3-swatch-preview"
						width-request={22}
						height-request={22}
						hexpand={false}
						vexpand={false}
						valign="center"
						style={`background-color: ${cfgAccent};`}
					/>
				</SettingRow>
			{/if}

			{#if wpDynamic}
				<SettingSelectRow
					title="Palette Scheme"
					description="Color harmony algorithm for the wallpaper palette"
					icon="color_lens"
					options={SCHEME_OPTIONS}
					value={wpScheme}
					onchange={(val) => void changeWallpaperScheme(val)}
				/>
			{:else}
				<SettingRow
					title="Accent Color"
					description={cfgAccent ? `Overridden by config.kdl (${cfgAccent})` : `Static primary accent (${activePrimary})`}
					icon="colorize"
					disabled={Boolean(cfgAccent)}
				>
					<box spacing={5} valign="center">
						{#each ACCENT_SWATCHES as hex (hex)}
							{@const isPicked = activePrimary.toLowerCase() === hex}
							<button
								class={`m3-swatch-btn ${isPicked ? 'active' : ''}`}
								focusable
								disabled={Boolean(cfgAccent)}
								hexpand={false}
								vexpand={false}
								width-request={26}
								height-request={26}
								valign="center"
								aria-label={`Accent ${hex}`}
								aria-pressed={isPicked}
								tooltip={hex}
								style={`background-color: ${hex};`}
								onclick={() => applyAccent(hex)}
							/>
						{/each}
					</box>
				</SettingRow>
				<SettingRow
					title="Custom Accent"
					description={cfgAccent
						? `Overridden by config.kdl (${cfgAccent})`
						: accentDraft && !accentDraftHex
							? 'Enter a 3 or 6 digit hex colour, e.g. #ff4d00'
							: 'Any hex colour — text colour and container tint are derived automatically'}
					icon="palette"
					disabled={Boolean(cfgAccent)}
				>
					<box
						class="m3-swatch-preview"
						width-request={22}
						height-request={22}
						hexpand={false}
						vexpand={false}
						valign="center"
						style={`background-color: ${accentDraftHex ?? activePrimary};`}
					/>
					<entry
						class="m3-entry"
						width-chars={9}
						max-length={7}
						sensitive={!cfgAccent}
						placeholder-text={activePrimary}
						text={accentDraft}
						aria-label="Custom accent hex colour"
						onchanged={(w: any) => {
							accentDraft = String(w?.get_text?.() ?? '');
						}}
						onactivate={() => applyAccent(accentDraft)}
					/>
					<button
						class="shell-confirm-btn primary"
						focusable
						disabled={Boolean(cfgAccent) || !accentDraftHex}
						aria-label="Apply custom accent color"
						onclick={() => applyAccent(accentDraft)}
					>
						<label label="Apply" />
					</button>
				</SettingRow>
			{/if}
		</SettingGroup>

		<!-- 3. Typography -->
		<SettingGroup title="Typography">
			<SettingSelectRow
				title="Interface Font"
				description="Primary proportional UI typeface across all shell surfaces"
				icon="font_download"
				options={sansFontOptions}
				value={typSans}
				onchange={(val) => void applyPatch({ typography: { sans: val } })}
			/>

			<SettingSelectRow
				title="Monospace Font"
				description="Fixed-width typeface for code, logs, and numeric readouts"
				icon="code"
				options={monoFontOptions}
				value={typMono}
				onchange={(val) => void applyPatch({ typography: { mono: val } })}
			/>

			{@render sliderRow({
				key: 'fontSize',
				title: 'Base Font Size',
				icon: 'format_size',
				committed: typSize,
				min: 10,
				max: 18,
				step: 1,
				fmt: (v) => `${Math.round(v)}px`,
				patch: (v) => ({ typography: { size: Math.round(v) } })
			})}

			<SettingSwitchRow
				title="Uppercase Section Headers"
				description="Render group and section titles in capitals"
				icon="match_case"
				active={typUpper}
				onchange={(next) => void applyPatch({ typography: { headers: next ? 'upper' : 'normal' } })}
			/>
		</SettingGroup>

		<!-- 4. Icons & Cursors -->
		<SettingGroup
			title="Icons & Cursors"
			description="Applied system-wide through GSettings and the compositor when the preset is active."
		>
			{#if iconThemeOptions.length > 0}
				<SettingSelectRow
					title="Icon Theme"
					description={activeGtkIconTheme
						? 'System XDG icon pack for apps, panels, and folders'
						: `Following desktop setting (${gsettingsIconTheme || 'system default'})`}
					icon="apps"
					options={iconThemeOptions}
					value={activeGtkIconTheme}
					onchange={(val) => void applyPatch({ icons: { gtkTheme: val } })}
				/>
			{/if}

			{#if cursorThemeOptions.length > 0}
				<SettingSelectRow
					title="Cursor Theme"
					description={activeCursorTheme
						? 'Pointer theme across compositor, GTK, and Wayland apps'
						: `Following desktop setting (${gsettingsCursorTheme || 'system default'})`}
					icon="arrow_selector_tool"
					options={cursorThemeOptions}
					value={activeCursorTheme}
					onchange={(val) => void applyPatch({ icons: { cursorTheme: val } })}
				/>
			{/if}

			<SettingSelectRow
				title="Cursor Size"
				description="Pointer size in logical pixels"
				icon="open_in_full"
				options={cursorSizeOptions}
				value={activeCursorSize}
				onchange={(val) => void applyPatch({ icons: { cursorSize: Number(val) } })}
			/>
		</SettingGroup>

		<!-- 5. Fine-Grained Preset Customization (Collapsed by Default) -->
		<SettingGroup
			title="Customize Preset Details"
			description="Expand to fine-tune geometry, glass material, icon glyph style, and motion physics."
		>
			<SettingExpanderRow
				title="Geometry & Controls"
				description="Corners, borders, elevation, sliders, meters, tabs, and density"
				icon="rounded_corner"
			>
				<SettingSelectRow
					title="Corner Style"
					description="Global corner geometry for windows, cards, and media art"
					icon="rounded_corner"
					options={CORNER_OPTIONS}
					value={shapeCorner}
					onchange={changeCorner}
				/>

				{@render sliderRow({
					key: 'radius',
					title: 'Corner Radius',
					icon: 'crop_square',
					committed: shapeRadius,
					min: 0,
					max: 28,
					step: 2,
					fmt: (v) => `${Math.round(v)}px`,
					patch: (v) => ({ shape: { radius: Math.round(v) } })
				})}

				{@render sliderRow({
					key: 'stroke',
					title: 'Border Width',
					icon: 'border_outer',
					committed: strokeWidth,
					min: 0,
					max: 4,
					step: 0.5,
					fmt: (v) => `${v}px`,
					patch: (v) => ({ stroke: { width: v } })
				})}

				<SettingSelectRow
					title="Elevation Style"
					description="How floating surfaces separate from the background"
					icon="view_agenda"
					options={ELEVATION_OPTIONS}
					value={chromeElevation}
					onchange={(val) => void applyPatch({ chrome: { elevation: val as any } })}
				/>

				<SettingSelectRow
					title="Control & Meter Style"
					description="Visual form for sliders, meters, seekbars, and visualizers"
					icon="tune"
					options={INDICATOR_OPTIONS}
					value={indForm}
					onchange={(val) => void applyPatch({ indicator: { form: val as any } })}
				/>

				<SettingSelectRow
					title="Slider Handle"
					description="Thumb geometry on sliders and seekbars"
					icon="linear_scale"
					options={HANDLE_OPTIONS}
					value={indHandle}
					onchange={(val) => void applyPatch({ indicator: { handle: val as any } })}
				/>

				<SettingSelectRow
					title="Active Tab Emphasis"
					description="How active tabs and workspace pills are highlighted"
					icon="tab"
					options={EMPHASIS_OPTIONS}
					value={empActive}
					onchange={(val) => void applyPatch({ emphasis: { active: val as any } })}
				/>

				<SettingSelectRow
					title="Layout Density"
					description="Spacing and padding rhythm across panels"
					icon="density_medium"
					options={DENSITY_OPTIONS}
					value={denScale}
					onchange={(val) => void applyPatch({ density: { scale: val as any } })}
				/>
			</SettingExpanderRow>

			<SettingExpanderRow
				title="Glass Material"
				description={isGlass
					? 'Backdrop blur strength, saturation, grain, rim sheen, and glow'
					: 'Available when Surface Finish is set to Glass'}
				icon="blur_circular"
			>
				{@render sliderRow({
					key: 'blurRadius',
					title: 'Blur Radius',
					icon: 'blur_on',
					committed: blurRadius,
					min: 0,
					max: 40,
					step: 1,
					fmt: (v) => `${Math.round(v)}px`,
					disabled: !isGlass || !matBlur,
					hint: isGlass ? 'Enable Background Blur to tune the radius' : 'Requires the Glass finish',
					patch: (v) => ({ material: { blur: { radius: Math.round(v) } } })
				})}

				{@render sliderRow({
					key: 'blurSat',
					title: 'Backdrop Saturation',
					icon: 'invert_colors',
					committed: blurSaturation,
					min: 50,
					max: 250,
					step: 10,
					fmt: (v) => `${(v / 100).toFixed(1)}×`,
					disabled: !isGlass || !matBlur,
					hint: isGlass ? 'Enable Background Blur to tune saturation' : 'Requires the Glass finish',
					patch: (v) => ({ material: { blur: { saturation: Math.round(v) / 100 } } })
				})}

				{@render sliderRow({
					key: 'blurNoise',
					title: 'Frost Grain',
					icon: 'grain',
					committed: blurNoise,
					min: 0,
					max: 8,
					step: 0.5,
					fmt: (v) => `${v.toFixed(1)}%`,
					disabled: !isGlass || !matBlur,
					hint: isGlass ? 'Enable Background Blur to tune grain' : 'Requires the Glass finish',
					patch: (v) => ({ material: { blur: { noise: Math.round(v * 10) / 1000 } } })
				})}

				{@render sliderRow({
					key: 'sheen',
					title: 'Rim Sheen',
					icon: 'flare',
					committed: matSheen,
					min: 0,
					max: 100,
					step: 5,
					fmt: (v) => `${Math.round(v)}%`,
					disabled: !isGlass,
					hint: 'Requires the Glass finish',
					patch: (v) => ({ material: { sheen: Math.round(v) / 100 } })
				})}

				{@render sliderRow({
					key: 'glow',
					title: 'Accent Glow',
					icon: 'light_mode',
					committed: matGlow,
					min: 0,
					max: 100,
					step: 5,
					fmt: (v) => `${Math.round(v)}%`,
					disabled: !isGlass,
					hint: 'Requires the Glass finish',
					patch: (v) => ({ material: { glow: Math.round(v) / 100 } })
				})}
			</SettingExpanderRow>

			<SettingExpanderRow
				title="Icon Style, Color & Motion"
				description="Shell glyph weight/fill, spring feel, and animation speed"
				icon="animation"
			>
				<SettingSelectRow
					title="Shell Icon Family"
					description="Glyph geometry used across the desktop shell"
					icon="interests"
					options={ICON_FAMILY_OPTIONS}
					value={iconFamily}
					onchange={(val) => void applyPatch({ icons: { family: val as any } })}
				/>

				<SettingSelectRow
					title="Icon Weight"
					description="Stroke thickness of shell interface icons"
					icon="line_weight"
					options={ICON_WEIGHT_OPTIONS}
					value={iconWeight}
					onchange={(val) => void applyPatch({ icons: { weight: Number(val) as any } })}
				/>

				<SettingSelectRow
					title="Icon Fill"
					description="Filled vs outlined glyph style"
					icon="format_color_fill"
					options={ICON_FILL_OPTIONS}
					value={iconFill}
					onchange={(val) => void applyPatch({ icons: { fill: val as any } })}
				/>

				<SettingSwitchRow
					title="Colored Category Icons"
					description="Multi-color category badges in Settings"
					icon="category"
					active={empChromaticBadges}
					onchange={(next) => void applyPatch({ emphasis: { chromaticBadges: next } })}
				/>

				<SettingSwitchRow
					title="Media Art Tinting"
					description="Tint media controls and visualizer from album artwork"
					icon="music_note"
					active={empContentTint}
					onchange={(next) => void applyPatch({ emphasis: { contentTint: next } })}
				/>

				<SettingSelectRow
					title="Motion Feel"
					description="Spring and transition physics across tabs and popovers"
					icon="animation"
					options={MOTION_OPTIONS}
					value={motFeel}
					onchange={(val) => void applyPatch({ motion: { feel: val as any } })}
				/>

				{@render sliderRow({
					key: 'motionScale',
					title: 'Animation Speed',
					icon: 'speed',
					committed: motScale,
					min: 0,
					max: 200,
					step: 10,
					fmt: (v) => (v <= 0 ? 'Off (0×)' : `${(v / 100).toFixed(2)}×`),
					patch: (v) => ({ motion: { scale: Math.round(v) / 100 } })
				})}

				<SettingSwitchRow
					title="Reduce Motion"
					description="Disable shell transitions for this preset"
					icon="motion_photos_off"
					active={motReduce}
					onchange={(next) => void applyPatch({ motion: { reduceMotion: next } })}
				/>

				{#if popupAnim?.writable && popupAnimOptions.length > 0}
					<SettingSelectRow
						title="Popup Shader Animation"
						description={popupDescription}
						icon="auto_awesome"
						options={popupAnimOptions}
						value={popupShown}
						onchange={changePopupAnimation}
					/>
				{/if}
			</SettingExpanderRow>
		</SettingGroup>
	{/if}
</box>
