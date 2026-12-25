<script lang="ts">
	/**
	 * Built-in Settings → Layers Page (`src/settings/LayersPage.svelte`).
	 *
	 * Full-width, single-column layout matching the rest of Settings (no second sidebar):
	 * - Interactive 16:10 mini-screen preview plotting every registered layer live
	 * - Filter bar (search + plane chips + modified toggle)
	 * - Expandable layer cards with contextual controls (only relevant edge-gap sliders shown,
	 *   human-friendly "Float / Reserve space" toggle, readable seconds for timeouts)
	 * - Low-level Wayland protocol controls tucked neatly inside a collapsed `Advanced` expander
	 * - 100% generic: zero knowledge of panels, notifications, OSDs, docks, or themes.
	 */
	import type { Component } from 'svelte';
	import type { ShellHost } from '#host';
	import IconWell from './IconWell.svelte';
	import {
		countLayerOverrides,
		formatLayerAnchor,
		listLayers,
		MatIcon,
		PresentationScope,
		resetAllLayers,
		resetLayer,
		SegmentedControl,
		SelectBox,
		setLayerOverride,
		ShellBoundary,
		Slider,
		type LayerEdge,
		type LayerExclusivity,
		type LayerInputMode,
		type LayerKeymode,
		type LayerPlane,
		type LayerSpec,
		type LayerTransitionPreset,
		type RegisteredLayer
	} from '#ui';

	let {
		host,
		onNavigate = undefined
	}: {
		host: ShellHost;
		onNavigate?: (pageId: string) => void;
	} = $props();

	const layers = $derived(listLayers());
	const overrideCount = $derived(countLayerOverrides());
	let filterText = $state('');
	let planeFilter = $state<'all' | 'modified' | LayerPlane>('all');
	let expandedId = $state<string | null>(null);
	let advancedOpen = $state<Record<string, boolean>>({});
	let loadedPanes = $state.raw<Record<string, Component<any>>>({});
	let loadingPaneId: string | null = null;

	const filteredLayers = $derived.by(() => {
		const q = filterText.trim().toLowerCase();
		return layers.filter((item) => {
			if (planeFilter === 'modified' && !item.hasOverride) return false;
			if (planeFilter !== 'all' && planeFilter !== 'modified' && item.spec.layer !== planeFilter) return false;
			if (!q) return true;
			return (
				item.meta.label.toLowerCase().includes(q) ||
				item.id.toLowerCase().includes(q) ||
				(item.meta.group ?? '').toLowerCase().includes(q) ||
				item.spec.layer.toLowerCase().includes(q)
			);
		});
	});

	// Group dynamically by owner-supplied `meta.group` (never hardcoded).
	const groupedLayers = $derived.by(() => {
		const map = new Map<string, RegisteredLayer[]>();
		for (const item of filteredLayers) {
			const g = item.meta.group?.trim() || 'Other';
			let list = map.get(g);
			if (!list) {
				list = [];
				map.set(g, list);
			}
			list.push(item);
		}
		return [...map.entries()].map(([group, items]) => ({ group, items }));
	});

	const expandedLayer = $derived<RegisteredLayer | null>(
		expandedId ? layers.find((l) => l.id === expandedId) ?? null : null
	);

	// Lazy-load owner-supplied content editor pane when a layer card expands.
	$effect(() => {
		const cur = expandedLayer;
		if (!cur || !cur.meta.loadContentPane || loadedPanes[cur.id] || loadingPaneId === cur.id) return;
		const id = cur.id;
		loadingPaneId = id;
		void cur.meta
			.loadContentPane()
			.then((comp) => {
				if (comp) loadedPanes = { ...loadedPanes, [id]: comp };
			})
			.catch((err) => {
				console.warn(`[layers] Failed to load content pane for ${id}:`, err);
			})
			.finally(() => {
				if (loadingPaneId === id) loadingPaneId = null;
			});
	});

	// === Pure Collision-Free Mini-Screen Preview Placement ===
	const PREVIEW_H = 152;

	interface PreviewPlacement {
		item: RegisteredLayer;
		halign: 'start' | 'center' | 'end' | 'fill';
		valign: 'start' | 'center' | 'end' | 'fill';
		stripH: boolean;
		stripV: boolean;
		w: number;
		h: number;
		mt: number;
		mr: number;
		mb: number;
		ml: number;
	}

	const previewLayout = $derived.by(() => {
		const order: Record<LayerPlane, number> = { background: 0, bottom: 1, top: 2, overlay: 3 };
		const sorted = [...layers].sort((a, b) => order[a.spec.layer] - order[b.spec.layer]);

		const fullLayers: RegisteredLayer[] = [];
		const strips: PreviewPlacement[] = [];
		const floats: RegisteredLayer[] = [];

		let topInset = 6;
		let bottomInset = 6;
		let leftInset = 8;
		let rightInset = 8;

		for (const item of sorted) {
			if (isFullscreen(item.spec.anchor) || item.spec.layer === 'background') {
				fullLayers.push(item);
				continue;
			}
			const set = new Set(item.spec.anchor);
			const t = set.has('top');
			const b = set.has('bottom');
			const l = set.has('left');
			const r = set.has('right');
			const stripH = l && r;
			const stripV = t && b;

			if (stripH) {
				const h = 18;
				if (t) {
					strips.push({
						item,
						halign: 'fill',
						valign: 'start',
						stripH: true,
						stripV: false,
						w: -1,
						h,
						mt: topInset,
						mr: 8,
						mb: 0,
						ml: 8
					});
					topInset += h + 5;
				} else {
					strips.push({
						item,
						halign: 'fill',
						valign: 'end',
						stripH: true,
						stripV: false,
						w: -1,
						h,
						mt: 0,
						mr: 8,
						mb: bottomInset,
						ml: 8
					});
					bottomInset += h + 5;
				}
			} else if (stripV) {
				const w = 24;
				if (l) {
					strips.push({
						item,
						halign: 'start',
						valign: 'fill',
						stripH: false,
						stripV: true,
						w,
						h: -1,
						mt: topInset,
						mr: 0,
						mb: bottomInset,
						ml: leftInset
					});
					leftInset += w + 5;
				} else {
					strips.push({
						item,
						halign: 'end',
						valign: 'fill',
						stripH: false,
						stripV: true,
						w,
						h: -1,
						mt: topInset,
						mr: rightInset,
						mb: bottomInset,
						ml: 0
					});
					rightInset += w + 5;
				}
			} else {
				floats.push(item);
			}
		}

		// Bucket floating chips by anchor corner/edge and stack them cleanly inward so labels never overlap.
		const bucketCounts = new Map<string, number>();
		const placedFloats: PreviewPlacement[] = [];
		const chipH = 20;
		const chipStep = chipH + 4;

		for (const item of floats) {
			const set = new Set(item.spec.anchor);
			const t = set.has('top');
			const b = set.has('bottom');
			const l = set.has('left');
			const r = set.has('right');
			const halign: 'start' | 'center' | 'end' = l ? 'start' : r ? 'end' : 'center';
			const valign: 'start' | 'center' | 'end' = t ? 'start' : b ? 'end' : 'center';
			const key = `${halign}:${valign}`;
			const idx = bucketCounts.get(key) ?? 0;
			bucketCounts.set(key, idx + 1);

			const extraX = Math.min(20, Math.round((l ? item.spec.margin.left : r ? item.spec.margin.right : 0) * 0.08));
			const mt = valign === 'start' ? topInset + idx * chipStep : valign === 'center' ? idx * chipStep : 0;
			const mb = valign === 'end' ? bottomInset + idx * chipStep : 0;
			const ml = halign === 'start' ? leftInset + extraX : 0;
			const mr = halign === 'end' ? rightInset + extraX : 0;

			placedFloats.push({
				item,
				halign,
				valign,
				stripH: false,
				stripV: false,
				w: -1,
				h: chipH,
				mt,
				mr,
				mb,
				ml
			});
		}

		const canvasItems = [...strips, ...placedFloats];
		return { canvasItems, fullLayers };
	});

	const filteredIds = $derived(new Set(filteredLayers.map((l) => l.id)));
	const hasActiveFilter = $derived(filterText.trim().length > 0 || planeFilter !== 'all');

	function planeLabel(plane: LayerPlane): string {
		if (plane === 'background') return 'Background';
		if (plane === 'bottom') return 'Bottom';
		if (plane === 'top') return 'Top';
		return 'Overlay';
	}

	// === Pure Human-Friendly Labels ===
	function describeExclusivity(ex: LayerExclusivity): string {
		if (typeof ex === 'number') return `Reserves ${ex}px`;
		if (ex === 'auto') return 'Auto reserve';
		if (ex === 'normal') return 'Respects bars';
		return 'Floats';
	}

	function describeSummary(item: RegisteredLayer): string {
		const parts = [formatLayerAnchor(item.spec.anchor)];
		if (
			item.meta.supportsWidth &&
			item.meta.supportsHeight &&
			typeof item.spec.width === 'number' &&
			typeof item.spec.height === 'number'
		) {
			parts.push(`${item.spec.width} × ${item.spec.height} px`);
		} else if (item.meta.supportsWidth && typeof item.spec.width === 'number') {
			parts.push(`${item.spec.width} px wide`);
		} else if (item.meta.supportsHeight && typeof item.spec.height === 'number') {
			parts.push(`${item.spec.height} px tall`);
		} else if (item.meta.supportsSize && typeof item.spec.outerSize === 'number') {
			parts.push(`${item.spec.outerSize} px`);
		}
		if (item.spec.exclusivity !== 'ignore') parts.push(describeExclusivity(item.spec.exclusivity));
		if (item.meta.supportsTimeout && typeof item.spec.timeoutMs === 'number' && item.spec.timeoutMs > 0) {
			parts.push(`${(item.spec.timeoutMs / 1000).toFixed(item.spec.timeoutMs % 1000 === 0 ? 0 : 1)}s`);
		}
		return parts.join(' · ');
	}

	function formatMs(ms: number): string {
		if (ms <= 0) return 'Off';
		if (ms >= 1000) return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 2)} s`;
		return `${ms} ms`;
	}

	type MarginControl = {
		id: string;
		label: string;
		value: number;
		apply: (val: number) => void;
	};

	// Pure Wayland geometry: expose ONLY margin controls that actually move the surface on its current anchor.
	function relevantMargins(cur: RegisteredLayer): ReadonlyArray<MarginControl> {
		const spec = cur.spec;
		const set = new Set(spec.anchor);
		if (isFullscreen(spec.anchor) || spec.anchor.length === 0) return [];
		const out: MarginControl[] = [];
		const t = set.has('top');
		const b = set.has('bottom');
		const l = set.has('left');
		const r = set.has('right');
		if (t && !b) {
			out.push({
				id: 'top',
				label: 'Top Gap',
				value: spec.margin.top,
				apply: (v) => setLayerOverride(cur.id, { margin: { top: v } })
			});
		}
		if (b && !t) {
			out.push({
				id: 'bottom',
				label: 'Bottom Gap',
				value: spec.margin.bottom,
				apply: (v) => setLayerOverride(cur.id, { margin: { bottom: v } })
			});
		}
		if (l && !r) {
			out.push({
				id: 'left',
				label: 'Left Gap',
				value: spec.margin.left,
				apply: (v) => setLayerOverride(cur.id, { margin: { left: v } })
			});
		}
		if (r && !l) {
			out.push({
				id: 'right',
				label: 'Right Gap',
				value: spec.margin.right,
				apply: (v) => setLayerOverride(cur.id, { margin: { right: v } })
			});
		}
		if (l && r) {
			out.push({
				id: 'side-inset',
				label: 'Side Inset',
				value: Math.max(spec.margin.left, spec.margin.right),
				apply: (v) => setLayerOverride(cur.id, { margin: { left: v, right: v } })
			});
		}
		if (t && b) {
			out.push({
				id: 'end-inset',
				label: 'End Inset',
				value: Math.max(spec.margin.top, spec.margin.bottom),
				apply: (v) => setLayerOverride(cur.id, { margin: { top: v, bottom: v } })
			});
		}
		return out;
	}

	// Exclusive zones only make sense on non-background, edge-anchored surfaces.
	function supportsExclusivity(spec: LayerSpec): boolean {
		if (spec.layer === 'background') return false;
		return spec.anchor.length > 0 && !isFullscreen(spec.anchor);
	}

	function exclusivityOptionsFor(spec: LayerSpec): Array<{ value: string; label: string }> {
		const isStrip = isFullWidth(spec.anchor) || isFullHeight(spec.anchor);
		if (isStrip || spec.exclusivity === 'auto' || typeof spec.exclusivity === 'number') {
			return EXCLUSIVITY_OPTIONS;
		}
		return EXCLUSIVITY_OPTIONS.slice(0, 2);
	}

	function supportsThickness(cur: RegisteredLayer): boolean {
		return Boolean(cur.meta.supportsSize && cur.spec.layer !== 'background' && !isFullscreen(cur.spec.anchor));
	}

	function isFullscreenBackground(spec: LayerSpec): boolean {
		return spec.layer === 'background' && isFullscreen(spec.anchor);
	}

	function toggleAnchorMode(cur: RegisteredLayer, mode: 'full-x' | 'full-y' | 'fullscreen'): void {
		const s = new Set(cur.spec.anchor);
		if (mode === 'fullscreen') {
			setLayerOverride(cur.id, { anchor: ['top', 'bottom', 'left', 'right'] });
			return;
		}
		if (mode === 'full-x') {
			if (s.has('left') && s.has('right')) {
				s.delete('left');
				s.delete('right');
			} else {
				s.add('left');
				s.add('right');
			}
		} else {
			if (s.has('top') && s.has('bottom')) {
				s.delete('top');
				s.delete('bottom');
			} else {
				s.add('top');
				s.add('bottom');
			}
		}
		setLayerOverride(cur.id, { anchor: [...s] });
	}

	function isFullscreen(anchor: readonly LayerEdge[]): boolean {
		return anchor.length === 4;
	}

	function isFullWidth(anchor: readonly LayerEdge[]): boolean {
		return anchor.includes('left') && anchor.includes('right') && !isFullscreen(anchor);
	}

	function isFullHeight(anchor: readonly LayerEdge[]): boolean {
		return anchor.includes('top') && anchor.includes('bottom') && !isFullscreen(anchor);
	}

	const ANCHOR_PRESETS: ReadonlyArray<{ id: string; label: string; anchor: readonly LayerEdge[] }> = [
		{ id: 'tl', label: 'Top Left', anchor: ['top', 'left'] },
		{ id: 'tc', label: 'Top Center', anchor: ['top'] },
		{ id: 'tr', label: 'Top Right', anchor: ['top', 'right'] },
		{ id: 'cl', label: 'Middle Left', anchor: ['left'] },
		{ id: 'cc', label: 'Center', anchor: [] },
		{ id: 'cr', label: 'Middle Right', anchor: ['right'] },
		{ id: 'bl', label: 'Bottom Left', anchor: ['bottom', 'left'] },
		{ id: 'bc', label: 'Bottom Center', anchor: ['bottom'] },
		{ id: 'br', label: 'Bottom Right', anchor: ['bottom', 'right'] }
	];

	const PLANE_OPTIONS: Array<{ id: LayerPlane; label: string }> = [
		{ id: 'background', label: 'Back' },
		{ id: 'bottom', label: 'Bottom' },
		{ id: 'top', label: 'Top' },
		{ id: 'overlay', label: 'Overlay' }
	];

	const TRANSITION_OPTIONS: Array<{ id: LayerTransitionPreset; label: string }> = [
		{ id: 'auto', label: 'Auto' },
		{ id: 'slide', label: 'Slide' },
		{ id: 'fade', label: 'Fade' },
		{ id: 'scale', label: 'Scale' },
		{ id: 'none', label: 'Off' }
	];

	const KEYMODE_OPTIONS = [
		{ value: 'none', label: 'None (pass through)' },
		{ value: 'on-demand', label: 'On Demand' },
		{ value: 'exclusive', label: 'Exclusive (modal)' }
	];

	const INPUT_OPTIONS = [
		{ value: 'full', label: 'Full surface' },
		{ value: 'children', label: 'Visible items only' },
		{ value: 'passthrough', label: 'Click-through' }
	];

	const EXCLUSIVITY_OPTIONS = [
		{ value: 'ignore', label: 'Float over windows' },
		{ value: 'normal', label: 'Respect bars' },
		{ value: 'auto', label: 'Auto reserve' },
		{ value: 'fixed', label: 'Fixed px' }
	];

	function anchorEquals(a: readonly LayerEdge[], b: readonly LayerEdge[]): boolean {
		if (a.length !== b.length) return false;
		const set = new Set(a);
		return b.every((e) => set.has(e));
	}

	function exclusivityMode(v: LayerExclusivity): string {
		return typeof v === 'number' ? 'fixed' : v;
	}

	function setExclusivityMode(cur: RegisteredLayer, mode: string): void {
		if (mode === 'fixed') {
			setLayerOverride(cur.id, {
				exclusivity: typeof cur.spec.exclusivity === 'number' ? cur.spec.exclusivity : cur.spec.outerSize ?? 46
			});
			return;
		}
		if (mode === 'ignore' || mode === 'normal' || mode === 'auto') {
			setLayerOverride(cur.id, { exclusivity: mode });
		}
	}

	function monitorOptions(cur: RegisteredLayer): Array<{ value: string; label: string }> {
		const opts = [
			{ value: 'focused', label: 'Focused display' },
			{ value: 'all', label: 'All displays' }
		];
		const seen = new Set(['focused', 'all']);
		const wm = host.registry.useOptional<{ outputs?: Array<{ name?: string }> }>('compositor');
		for (const out of wm?.outputs ?? []) {
			if (out?.name && !seen.has(out.name)) {
				seen.add(out.name);
				opts.push({ value: out.name, label: out.name });
			}
		}
		if (!seen.has(cur.spec.monitor)) opts.push({ value: cur.spec.monitor, label: cur.spec.monitor });
		return opts;
	}

	function toggleCard(id: string): void {
		expandedId = expandedId === id ? null : id;
	}
</script>

<box class="layers-page" orientation="vertical" spacing={10} hexpand>
	<!-- Live Interactive Mini-Screen Preview -->
	{#if layers.length > 0}
		<box orientation="vertical" spacing={4} hexpand>
			<box orientation="horizontal" spacing={8} valign="center" margin-start={4} margin-end={4}>
				<label class="m3-group-title layers-group-head" label="LIVE DISPLAY MAP" xalign={0} hexpand />
				<label
					class="m3-pref-desc"
					label={expandedLayer ? `Editing: ${expandedLayer.meta.label}` : 'Click any surface to edit'}
					xalign={1}
				/>
			</box>
			<box class="m3-pane-card layers-preview-card" orientation="vertical" spacing={8} hexpand>

			<overlay
				class="layers-preview-stage"
				height-request={PREVIEW_H}
				hexpand
				overflow="hidden"
			>
				<box type="child" class="layers-preview-wallpaper" hexpand vexpand />
				{#each previewLayout.canvasItems as p (p.item.id)}
					{@const isSelected = expandedId === p.item.id}
					{@const dimmed = hasActiveFilter && !filteredIds.has(p.item.id) && !isSelected}
					<button
						type="overlay"
						class={['layers-preview-chip', { selected: isSelected, strip: p.stripH || p.stripV, modified: p.item.hasOverride, dimmed }]}
						halign={p.halign}
						valign={p.valign}
						width-request={p.w > 0 ? p.w : undefined}
						height-request={p.h > 0 ? p.h : undefined}
						margin-top={p.mt}
						margin-end={p.mr}
						margin-bottom={p.mb}
						margin-start={p.ml}
						tooltip={`${p.item.meta.label} (${planeLabel(p.item.spec.layer)} · ${formatLayerAnchor(p.item.spec.anchor)})`}
						aria-label={`Select ${p.item.meta.label}`}
						focusable
						onclick={() => (expandedId = p.item.id)}
					>
						{#if !p.stripV}
							<label
								class="layers-preview-chip-label"
								label={p.item.meta.label}
								ellipsize="end"
								max-width-chars={p.stripH ? 32 : 18}
							/>
						{/if}
					</button>
				{/each}
			</overlay>

			{#if previewLayout.fullLayers.length > 0}
				<box orientation="horizontal" spacing={6} valign="center">
					<label class="shell-muted caption" label="Fullscreen:" valign="center" />
					<flowbox
						selection-mode="none"
						homogeneous={false}
						column-spacing={5}
						row-spacing={5}
						hexpand
					>
						{#each previewLayout.fullLayers as fl (fl.id)}
							{@const isSelected = expandedId === fl.id}
							{@const dimmed = hasActiveFilter && !filteredIds.has(fl.id) && !isSelected}
							<button
								class={['layers-preview-full-pill', { selected: isSelected, modified: fl.hasOverride, dimmed }]}
								focusable
								aria-label={fl.meta.label}
								tooltip={`${fl.meta.label} (${planeLabel(fl.spec.layer)} · ${formatLayerAnchor(fl.spec.anchor)})`}
								onclick={() => (expandedId = fl.id)}
							>
								<label label={fl.meta.label} ellipsize="end" />
							</button>
						{/each}
					</flowbox>
				</box>
			{/if}
			</box>
		</box>
	{/if}

	<!-- Single-row Search & Filter Bar -->
	<box orientation="vertical" spacing={6} hexpand>
		<box orientation="horizontal" spacing={8} valign="center">
			<entry
				class="m3-entry"
				placeholder-text="Search layers…"
				width-chars={1}
				text={filterText}
				hexpand
				oninput={(v: string) => (filterText = v)}
			/>
			{#if overrideCount > 0}
				<button
					class="m3-page-reset-btn"
					focusable
					aria-label="Reset all layer overrides"
					onclick={() => resetAllLayers()}
				>
					<box spacing={5} valign="center">
						<MatIcon name="restart_alt" size={14} />
						<label label={`Reset (${overrideCount})`} />
					</box>
				</button>
			{/if}
		</box>

		<flowbox
			class="layers-filter-flow"
			selection-mode="none"
			homogeneous={false}
			column-spacing={5}
			row-spacing={5}
			hexpand
		>
			{#each [
				{ id: 'all', label: `All (${layers.length})` },
				{ id: 'top', label: 'Top' },
				{ id: 'bottom', label: 'Bottom' },
				{ id: 'overlay', label: 'Overlay' },
				{ id: 'background', label: 'Back' },
				{ id: 'modified', label: `Edited (${overrideCount})` }
			] as chip (chip.id)}
				<button
					class={['shell-chip sm', { on: planeFilter === chip.id }]}
					focusable
					aria-label={chip.label}
					aria-pressed={planeFilter === chip.id}
					onclick={() => (planeFilter = chip.id as typeof planeFilter)}
				>
					<label label={chip.label} />
				</button>
			{/each}
		</flowbox>
	</box>

	<!-- Grouped Native Boxed-List Layer Rows (matching rest of Settings) -->
	{#if groupedLayers.length === 0}
		<box class="m3-pane-card" orientation="vertical" spacing={6} halign="fill">
			<box orientation="vertical" spacing={6} halign="center" margin-top={18} margin-bottom={18}>
				<MatIcon name="layers_clear" size={26} class="shell-muted" />
				<label class="m3-pref-title" label="No matching layers" />
				<label class="m3-pref-desc" label="Try clearing the search or filter chips." />
			</box>
		</box>
	{:else}
		{#each groupedLayers as entry (entry.group)}
			<box class="layers-group-wrap" orientation="vertical" spacing={4} hexpand>
				<label class="m3-group-title layers-group-head" label={entry.group.toUpperCase()} xalign={0} />
				<box class="layers-group-list" orientation="vertical" spacing={0} hexpand>
				{#each entry.items as cur, rowIdx (cur.id)}
					{@const isOpen = expandedId === cur.id}
					{@const isFirst = rowIdx === 0}
					{@const isLast = rowIdx === entry.items.length - 1}
					{@const showAdv = Boolean(advancedOpen[cur.id])}
					{@const margins = relevantMargins(cur)}
					{@const bgFull = isFullscreenBackground(cur.spec)}
					{@const showExcl = supportsExclusivity(cur.spec)}
					{@const showThickness = supportsThickness(cur)}
					{@const showDimensions = Boolean(cur.meta.supportsWidth || cur.meta.supportsHeight || showThickness)}
					{@const OwnerPane = loadedPanes[cur.id]}
					{@const ownerCtx = cur.meta.ownerModuleId ? host.getModuleContext(cur.meta.ownerModuleId) : null}
					{@const wRange = cur.meta.widthRange ?? { min: 200, max: 1400, step: 10 }}
					{@const hRange = cur.meta.heightRange ?? { min: 160, max: 1000, step: 20 }}
					{#if !isFirst}
						<separator class="layers-row-sep" />
					{/if}
					<box class={['layers-row-item', { expanded: isOpen, first: isFirst, last: isLast }]} orientation="vertical" spacing={0} hexpand>
						<!-- Clean Native Preference Row Header -->
						<button
							class={['layers-row-header', { first: isFirst, last: isLast && !isOpen }]}
							focusable
							aria-expanded={isOpen}
							onclick={() => toggleCard(cur.id)}
						>
							<box orientation="horizontal" spacing={12} valign="center" hexpand>
								<IconWell name={cur.meta.icon ?? 'layers'} size={30} iconSize={16} type={null} />
								<box orientation="vertical" spacing={1} hexpand valign="center">
									<box orientation="horizontal" spacing={6} valign="center">
										<label class="m3-pref-title" label={cur.meta.label} xalign={0} ellipsize="end" />
										{#if cur.hasOverride}
											<box class="shell-indicator-dot" valign="center" tooltip="Customized" />
										{/if}
									</box>
									<label class="m3-pref-desc" label={describeSummary(cur)} xalign={0} ellipsize="end" />
								</box>
								<label class="m3-pref-desc layers-plane-txt" label={planeLabel(cur.spec.layer)} valign="center" />
								<MatIcon name={isOpen ? 'expand_less' : 'expand_more'} size={18} class="shell-muted" />
							</box>
						</button>

						<!-- Nested Expanded Inspector Body (matches m3-advanced-expander nested rows) -->
						{#if isOpen}
							<box class={['layers-row-body', { last: isLast }]} orientation="vertical" spacing={14} hexpand>
								<!-- Description & Quick Actions -->
								{#if cur.meta.description || cur.meta.relatedPage || cur.hasOverride}
									<box orientation="horizontal" spacing={8} valign="center">
										{#if cur.meta.description}
											<label class="m3-pref-desc" label={cur.meta.description} xalign={0} hexpand wrap={true} />
										{:else}
											<box hexpand />
										{/if}
										{#if cur.meta.relatedPage && onNavigate}
											<button
												class="shell-chip sm"
												focusable
												aria-label="Module Settings"
												onclick={() => onNavigate(cur.meta.relatedPage!)}
											>
												<label label="Module Settings" />
											</button>
										{/if}
										{#if cur.hasOverride}
											<button
												class="m3-reset-btn"
												focusable
												tooltip="Reset layer overrides"
												aria-label={`Reset ${cur.meta.label}`}
												onclick={() => resetLayer(cur.id)}
											>
												<MatIcon name="restart_alt" size={15} />
											</button>
										{/if}
									</box>
								{/if}

								<!-- 1. Context-aware primary controls -->
								{#if bgFull}
									<!-- Background fullscreen layers: Display is the only everyday setting! -->
									<box orientation="horizontal" spacing={12} valign="center">
										<label class="m3-pref-title layers-field-lbl" label="Display" width-request={82} xalign={0} />
										<SelectBox
											value={cur.spec.monitor}
											options={monitorOptions(cur)}
											onchange={(v: string) => setLayerOverride(cur.id, { monitor: v })}
										/>
									</box>
									{#if cur.meta.supportsTimeout}
										<box orientation="horizontal" spacing={10} valign="center">
											<label class="m3-pref-title layers-field-lbl" label="Timeout" width-request={82} xalign={0} />
											<box hexpand valign="center">
												<Slider
													value={cur.spec.timeoutMs ?? 4000}
													min={0}
													max={15000}
													step={250}
													label="Auto-dismiss timeout"
													onchange={(val: number) => setLayerOverride(cur.id, { timeoutMs: Math.round(val) })}
												/>
											</box>
											<label class="m3-pref-value" label={formatMs(cur.spec.timeoutMs ?? 4000)} xalign={0.5} />
										</box>
									{/if}
								{:else}
									<!-- Position: visual 3×3 anchor + stretch pills + strictly relevant offsets/exclusivity -->
									<box orientation="horizontal" spacing={20} valign="start">
										<box orientation="vertical" spacing={8} valign="start">
											<label class="m3-group-title layers-inline-head" label="POSITION" xalign={0} />
											<grid row-spacing={4} column-spacing={4}>
												{#each ANCHOR_PRESETS as preset, idx (preset.id)}
													{@const active = anchorEquals(cur.spec.anchor, preset.anchor)}
													<button
														col={idx % 3}
														row={Math.floor(idx / 3)}
														class={['layers-anchor-cell', { on: active }]}
														width-request={32}
														height-request={26}
														tooltip={preset.label}
														aria-label={preset.label}
														aria-pressed={active}
														focusable
														onclick={() => setLayerOverride(cur.id, { anchor: [...preset.anchor] })}
													>
														<label label={active ? '●' : '·'} />
													</button>
												{/each}
											</grid>
											<box orientation="horizontal" spacing={4}>
												<button
													class={['shell-chip sm', { on: isFullWidth(cur.spec.anchor) }]}
													focusable
													aria-label="Stretch wide"
													onclick={() => toggleAnchorMode(cur, 'full-x')}
												>
													<label label="Wide" />
												</button>
												<button
													class={['shell-chip sm', { on: isFullHeight(cur.spec.anchor) }]}
													focusable
													aria-label="Stretch tall"
													onclick={() => toggleAnchorMode(cur, 'full-y')}
												>
													<label label="Tall" />
												</button>
												<button
													class={['shell-chip sm', { on: isFullscreen(cur.spec.anchor) }]}
													focusable
													aria-label="Fullscreen"
													onclick={() => toggleAnchorMode(cur, 'fullscreen')}
												>
													<label label="Full" />
												</button>
											</box>
										</box>

										<box orientation="vertical" spacing={10} hexpand valign="center">
											{#if margins.length > 0}
												<label class="m3-group-title layers-inline-head" label="OFFSET" xalign={0} />
												{#each margins as mf (mf.id)}
													<box orientation="horizontal" spacing={10} valign="center">
														<label class="m3-pref-title layers-field-lbl" label={mf.label} width-request={82} xalign={0} />
														<box hexpand valign="center">
															<Slider
																value={mf.value}
																min={0}
																max={160}
																step={2}
																label={mf.label}
																onchange={(val: number) => mf.apply(Math.round(val))}
															/>
														</box>
														<label class="m3-pref-value" label={`${mf.value} px`} xalign={0.5} />
													</box>
												{/each}
											{/if}

											{#if showExcl}
												<box orientation="horizontal" spacing={10} valign="center" margin-top={margins.length > 0 ? 4 : 0}>
													<label class="m3-pref-title layers-field-lbl" label="Windows" width-request={82} xalign={0} />
													<SelectBox
														value={exclusivityMode(cur.spec.exclusivity)}
														options={exclusivityOptionsFor(cur.spec)}
														onchange={(v: string) => setExclusivityMode(cur, v)}
													/>
												</box>
												{#if typeof cur.spec.exclusivity === 'number'}
													<box orientation="horizontal" spacing={10} valign="center">
														<label class="m3-pref-title layers-field-lbl" label="Reserve" width-request={82} xalign={0} />
														<box hexpand valign="center">
															<Slider
																value={cur.spec.exclusivity}
																min={0}
																max={160}
																step={2}
																label="Reserved space"
																onchange={(val: number) => setLayerOverride(cur.id, { exclusivity: Math.round(val) })}
															/>
														</box>
														<label class="m3-pref-value" label={`${cur.spec.exclusivity} px`} xalign={0.5} />
													</box>
												{/if}
											{/if}

											{#if margins.length === 0 && !showExcl}
												<label
													class="m3-pref-desc"
													label={isFullscreen(cur.spec.anchor) ? 'Spans the full display.' : 'Centered on the display.'}
													xalign={0}
												/>
											{/if}
										</box>
									</box>

									<!-- 2. Size (first-class layer dimensions when supported) -->
									{#if showDimensions}
										<separator class="shell-divider" />
										<label class="m3-group-title layers-inline-head" label="SIZE" xalign={0} />
										{#if showThickness}
											<box orientation="horizontal" spacing={10} valign="center">
												<label class="m3-pref-title layers-field-lbl" label="Thickness" width-request={72} xalign={0} />
												<box hexpand valign="center">
													<Slider
														value={cur.spec.outerSize ?? 46}
														min={24}
														max={120}
														step={2}
														label="Layer thickness"
														onchange={(val: number) => setLayerOverride(cur.id, { outerSize: Math.round(val) })}
													/>
												</box>
												<label class="m3-pref-value" label={`${cur.spec.outerSize ?? 46} px`} xalign={0.5} />
											</box>
										{/if}
										{#if cur.meta.supportsWidth}
											<box orientation="horizontal" spacing={10} valign="center">
												<label class="m3-pref-title layers-field-lbl" label="Width" width-request={72} xalign={0} />
												<box hexpand valign="center">
													<Slider
														value={cur.spec.width ?? 770}
														min={wRange.min}
														max={wRange.max}
														step={wRange.step ?? 10}
														label="Layer width"
														onchange={(val: number) => setLayerOverride(cur.id, { width: Math.round(val) })}
													/>
												</box>
												<label class="m3-pref-value" label={`${cur.spec.width ?? 770} px`} xalign={0.5} />
											</box>
										{/if}
										{#if cur.meta.supportsHeight}
											<box orientation="horizontal" spacing={10} valign="center">
												<label class="m3-pref-title layers-field-lbl" label="Height" width-request={72} xalign={0} />
												<box hexpand valign="center">
													<Slider
														value={cur.spec.height ?? 480}
														min={hRange.min}
														max={hRange.max}
														step={hRange.step ?? 20}
														label="Layer height"
														onchange={(val: number) => setLayerOverride(cur.id, { height: Math.round(val) })}
													/>
												</box>
												<label class="m3-pref-value" label={`${cur.spec.height ?? 480} px`} xalign={0.5} />
											</box>
										{/if}
									{/if}

									<separator class="shell-divider" />

									<!-- 3. Motion & Timing -->
									<label class="m3-group-title layers-inline-head" label="MOTION & TIMING" xalign={0} />
									<box orientation="horizontal" spacing={12} valign="center">
										<label class="m3-pref-title layers-field-lbl" label="Motion" width-request={72} xalign={0} />
										<SegmentedControl
											options={TRANSITION_OPTIONS}
											value={cur.spec.transition}
											label="Transition"
											onchange={(t: LayerTransitionPreset) => setLayerOverride(cur.id, { transition: t })}
										/>
									</box>

									{#if cur.spec.transition !== 'none'}
										<box orientation="horizontal" spacing={10} valign="center">
											<label class="m3-pref-title layers-field-lbl" label="Speed" width-request={72} xalign={0} />
											<box hexpand valign="center">
												<Slider
													value={cur.spec.durationMs}
													min={0}
													max={600}
													step={20}
													label="Transition duration"
													onchange={(val: number) => setLayerOverride(cur.id, { durationMs: Math.round(val) })}
												/>
											</box>
											<label class="m3-pref-value" label={formatMs(cur.spec.durationMs)} xalign={0.5} />
										</box>
									{/if}

									{#if cur.meta.supportsTimeout}
										<box orientation="horizontal" spacing={10} valign="center">
											<label class="m3-pref-title layers-field-lbl" label="Timeout" width-request={72} xalign={0} />
											<box hexpand valign="center">
												<Slider
													value={cur.spec.timeoutMs ?? 4000}
													min={0}
													max={15000}
													step={250}
													label="Auto-dismiss timeout"
													onchange={(val: number) => setLayerOverride(cur.id, { timeoutMs: Math.round(val) })}
												/>
											</box>
											<label class="m3-pref-value" label={formatMs(cur.spec.timeoutMs ?? 4000)} xalign={0.5} />
										</box>
									{/if}
								{/if}

								<!-- 4. Advanced Wayland Details (collapsed by default) -->
								<button
									class="layers-adv-toggle"
									focusable
									aria-expanded={showAdv}
									onclick={() => (advancedOpen = { ...advancedOpen, [cur.id]: !showAdv })}
								>
									<box orientation="horizontal" spacing={6} valign="center">
										<MatIcon name={showAdv ? 'expand_less' : 'tune'} size={14} class="shell-muted" />
										<label class="m3-pref-desc" label={showAdv ? 'Hide Advanced' : 'Advanced'} />
										<box hexpand />
										<label class="m3-pref-desc shell-num" label={cur.id} />
									</box>
								</button>

								{#if showAdv}
									<box class="layers-adv-body" orientation="vertical" spacing={10} hexpand>
										<box orientation="horizontal" spacing={12} valign="center">
											<label class="m3-pref-title layers-field-lbl" label="Plane" width-request={110} xalign={0} />
											<SegmentedControl
												options={PLANE_OPTIONS}
												value={cur.spec.layer}
												label="Layer plane"
												onchange={(plane: LayerPlane) => setLayerOverride(cur.id, { layer: plane })}
											/>
										</box>

										{#if bgFull}
											<box orientation="horizontal" spacing={12} valign="center">
												<label class="m3-pref-title layers-field-lbl" label="Motion" width-request={110} xalign={0} />
												<SegmentedControl
													options={TRANSITION_OPTIONS}
													value={cur.spec.transition}
													label="Transition"
													onchange={(t: LayerTransitionPreset) => setLayerOverride(cur.id, { transition: t })}
												/>
											</box>
										{:else}
											<box orientation="horizontal" spacing={12} valign="center">
												<label class="m3-pref-title layers-field-lbl" label="Display" width-request={110} xalign={0} />
												<SelectBox
													value={cur.spec.monitor}
													options={monitorOptions(cur)}
													onchange={(v: string) => setLayerOverride(cur.id, { monitor: v })}
												/>
											</box>
										{/if}

										<box orientation="horizontal" spacing={12} valign="center">
											<label class="m3-pref-title layers-field-lbl" label="Keyboard Mode" width-request={110} xalign={0} />
											<SelectBox
												value={cur.spec.keymode}
												options={KEYMODE_OPTIONS}
												onchange={(v: string) => setLayerOverride(cur.id, { keymode: v as LayerKeymode })}
											/>
										</box>

										<box orientation="horizontal" spacing={12} valign="center">
											<label class="m3-pref-title layers-field-lbl" label="Pointer Input" width-request={110} xalign={0} />
											<SelectBox
												value={cur.spec.inputMode}
												options={INPUT_OPTIONS}
												onchange={(v: string) => setLayerOverride(cur.id, { inputMode: v as LayerInputMode })}
											/>
										</box>
									</box>
								{/if}

								<!-- Optional Owner Content Pane (zero coupling) -->
								{#if OwnerPane}
									<separator class="shell-divider" />
									<ShellBoundary name={`${cur.meta.label} Content`} variant="card">
										<PresentationScope mode="settings">
											<OwnerPane ctx={ownerCtx} {host} layerId={cur.id} />
										</PresentationScope>
									</ShellBoundary>
								{/if}
							</box>
						{/if}
					</box>
				{/each}
				</box>
			</box>
		{/each}
	{/if}
</box>
