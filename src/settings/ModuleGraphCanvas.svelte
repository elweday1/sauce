<script module lang="ts">
	import type { Rgb01, Rgba01 } from '#ui';

	interface GraphNode {
		readonly id: string;
		readonly column: 0 | 1 | 2; // 0 = providers, 1 = surfaces/isolated, 2 = applets
		readonly active: boolean;
		readonly isolated: boolean;
		readonly quarantined: boolean;
		readonly provides: readonly string[];
		readonly req: readonly string[];
		readonly opt: readonly string[];
		x: number;
		y: number;
		w: number;
		h: number;
	}

	interface GraphEdge {
		readonly from: string;
		readonly to: string;
		readonly cap: string;
		readonly required: boolean;
	}

	const COLUMN_LABELS = ['Providers', 'Surfaces & Core', 'Applets'] as const;

	function clamp01(v: number): number {
		return Math.max(0, Math.min(1, v));
	}

	function rgbaCss(c: Rgb01 | Rgba01, alphaScale = 1): string {
		const r = Math.round(clamp01(c[0]) * 255);
		const g = Math.round(clamp01(c[1]) * 255);
		const b = Math.round(clamp01(c[2]) * 255);
		const baseA = c.length === 4 ? c[3] : 1;
		const a = Number(clamp01(baseA * alphaScale).toFixed(3));
		return `rgba(${r}, ${g}, ${b}, ${a})`;
	}

	function mixRgb(a: Rgb01, b: Rgb01, t: number): Rgb01 {
		const k = clamp01(t);
		return [a[0] * (1 - k) + b[0] * k, a[1] * (1 - k) + b[1] * k, a[2] * (1 - k) + b[2] * k];
	}

	function setSourceRgb(cr: any, c: Rgb01, alpha = 1): void {
		cr.setSourceRGBA(clamp01(c[0]), clamp01(c[1]), clamp01(c[2]), clamp01(alpha));
	}
</script>

<script lang="ts">
	import type { ShellHost } from '#host';
	import { Icon, sampleWidgetPalette, type SampledWidgetPalette } from '#ui';
	import { drawCanvasText, measureCanvasText } from '#ui/canvas-text';
	import { setup } from '#ui/surface';
	import { desktopStyle } from '#ui/theme';

	let {
		host,
		revision = 0,
		oninspect
	}: {
		host: ShellHost;
		revision?: number;
		oninspect?: (moduleId: string) => void;
	} = $props();

	let activeOnly = $state(true);
	let showOptional = $state(false);
	let selectedId = $state<string | null>(null);
	let hoveredId = $state<string | null>(null);
	let canvasWidget: any = null;

	const graphData = $derived.by(() => {
		void revision;
		const activeMap = new Map(host.getActiveModules().map((m) => [m.id, m]));
		const registeredIds = new Set(host.loader.listRegisteredModules());
		const failedSet = new Set(
			host
				.getFailedModules()
				.filter((f) => {
					if (activeMap.has(f.id)) return false;
					const cfg = host.config.modules[f.id];
					if (cfg && cfg.enabled === false) return false;
					return registeredIds.has(f.id) || Boolean(cfg?.enabled);
				})
				.map((f) => f.id)
		);
		const allIds = [...new Set([...registeredIds, ...activeMap.keys()])].sort();

		const nodes: GraphNode[] = [];
		const capToProviders = new Map<string, string[]>();

		for (const id of allIds) {
			const handle = activeMap.get(id);
			const manifest = handle?.def ?? host.loader.getManifest(id);
			const active = Boolean(handle);
			const quarantined = failedSet.has(id);
			if (activeOnly && !active && !quarantined) continue;

			const rawProvides = manifest?.provides;
			const provides = Array.isArray(rawProvides)
				? rawProvides.map(String)
				: rawProvides
					? [String(rawProvides)]
					: [];
			const req = (manifest?.requires?.capabilities ?? []).map(String);
			const opt = (manifest?.optional?.capabilities ?? []).map(String);
			const isolated = manifest?.process?.isolation === 'isolated';

			let column: 0 | 1 | 2 = 1;
			if (provides.length > 0 && !handle?.surfaces?.overlay && !handle?.surfaces?.pill) {
				column = 0;
			} else if (
				handle?.surfaces?.pill ||
				handle?.surfaces?.tile ||
				(!handle &&
					!isolated &&
					provides.length === 0 &&
					Boolean(manifest?.meta?.defaultSection || manifest?.meta?.defaultSpan))
			) {
				column = 2;
			}

			for (const cap of provides) {
				const list = capToProviders.get(cap) ?? [];
				list.push(id);
				capToProviders.set(cap, list);
			}

			nodes.push({
				id,
				column,
				active,
				isolated,
				quarantined,
				provides,
				req,
				opt,
				x: 0,
				y: 0,
				w: 148,
				h: 28
			});
		}

		const nodeSet = new Set(nodes.map((n) => n.id));
		const edges: GraphEdge[] = [];
		for (const n of nodes) {
			for (const cap of n.req) {
				for (const pid of capToProviders.get(cap) ?? []) {
					if (pid !== n.id && nodeSet.has(pid)) {
						edges.push({ from: n.id, to: pid, cap, required: true });
					}
				}
			}
			for (const cap of n.opt) {
				for (const pid of capToProviders.get(cap) ?? []) {
					if (pid !== n.id && nodeSet.has(pid)) {
						edges.push({ from: n.id, to: pid, cap, required: false });
					}
				}
			}
		}

		const colCounts: [number, number, number] = [0, 0, 0];
		for (const n of nodes) colCounts[n.column]++;
		const maxRows = Math.max(4, ...colCounts);
		const height = Math.max(320, 48 + maxRows * 36 + 20);

		return { nodes, edges, colCounts, height };
	});

	const visibleEdgeCount = $derived(
		graphData.edges.filter((e) => e.required || showOptional).length
	);

	const focusNode = $derived.by(() => {
		const id = selectedId ?? hoveredId;
		if (!id) return null;
		return graphData.nodes.find((n) => n.id === id) ?? null;
	});

	const focusDetails = $derived.by(() => {
		const n = focusNode;
		if (!n) return null;
		const visibleEdges = graphData.edges.filter((e) => e.required || showOptional);
		const uses = [...new Set(visibleEdges.filter((e) => e.from === n.id).map((e) => e.to))];
		const usedBy = [...new Set(visibleEdges.filter((e) => e.to === n.id).map((e) => e.from))];
		const statusLabel = n.quarantined ? 'Quarantined' : n.active ? 'Active' : 'Disabled';
		return { node: n, uses, usedBy, statusLabel };
	});

	function computeColumns(width: number): {
		padX: number;
		nodeW: number;
		colX: [number, number, number];
		laneGap: number;
	} {
		const padX = 22;
		const usable = Math.max(260, width - padX * 2);
		const minGap = 48;
		const nodeW = Math.max(96, Math.min(182, Math.floor((usable - minGap * 2) / 3)));
		const laneGap = Math.max(24, Math.floor((usable - nodeW * 3) / 2));
		const colX: [number, number, number] = [
			padX,
			padX + nodeW + laneGap,
			padX + (nodeW + laneGap) * 2
		];
		return { padX, nodeW, colX, laneGap };
	}

	function layoutNodes(width: number): ReturnType<typeof computeColumns> {
		const cols: [GraphNode[], GraphNode[], GraphNode[]] = [[], [], []];
		for (const n of graphData.nodes) cols[n.column].push(n);
		const geom = computeColumns(width);
		for (let c = 0; c < 3; c++) {
			cols[c].forEach((n, idx) => {
				n.x = geom.colX[c];
				n.y = 44 + idx * 36;
				n.w = geom.nodeW;
				n.h = 28;
			});
		}
		return geom;
	}

	function roundedRect(cr: any, x: number, y: number, w: number, h: number, r: number): void {
		const rad = Math.max(0, Math.min(r, w / 2, h / 2));
		if (rad <= 0.25) {
			cr.rectangle(x, y, w, h);
			return;
		}
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
		cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	function nodeAccent(n: GraphNode, pal: SampledWidgetPalette): Rgb01 {
		if (n.quarantined) return pal.error;
		if (n.isolated) return pal.warning;
		if (n.column === 0) return pal.primary;
		if (n.column === 1) return pal.secondary;
		return pal.diffNoColor ? pal.primary : pal.success;
	}

	function drawGraph(area: any, cr: any, w: number, h: number): void {
		if (!cr || w < 40 || h < 40) return;
		const geom = layoutNodes(w);
		const pal = sampleWidgetPalette(area);
		const fgRgb: Rgb01 = [pal.fg[0], pal.fg[1], pal.fg[2]];
		const bgAnchor: Rgb01 = pal.isLight ? [0.97, 0.97, 0.98] : [0.08, 0.09, 0.12];
		const mutedRgb = mixRgb(fgRgb, bgAnchor, pal.highContrast ? 0.28 : 0.44);

		const sansFont = desktopStyle.getToken<string>('typography.sans', 'Adwaita Sans');
		const monoFont = desktopStyle.getToken<string>('typography.mono', 'Adwaita Mono');
		const upperHeaders = desktopStyle.getToken<string>('typography.headers', 'normal') === 'upper';
		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const shapeRadius = desktopStyle.getToken<number>('shape.radius', 12);
		const strokeW = Math.max(0.75, desktopStyle.getToken<number>('stroke.width', 1));
		const elevation = desktopStyle.getToken<string>('chrome.elevation', 'glass-rim');
		const nodeRad =
			corner === 'sharp'
				? 0
				: corner === 'crisp'
					? Math.min(4, shapeRadius)
					: corner === 'pill' || corner === 'stadium'
						? Math.min(14, shapeRadius)
						: Math.min(8, shapeRadius);

		// Subtle column lane separators
		cr.save();
		setSourceRgb(cr, fgRgb, pal.isLight ? 0.09 : 0.08);
		cr.setLineWidth(1);
		for (let c = 0; c < 2; c++) {
			const divX = Math.round(geom.colX[c] + geom.nodeW + geom.laneGap / 2) + 0.5;
			cr.moveTo(divX, 14);
			cr.lineTo(divX, h - 10);
			cr.stroke();
		}
		cr.restore();

		// Column headers via PangoCairo (drawCanvasText)
		const headerFont = `${sansFont} Bold 9.5`;
		const headerColor = rgbaCss(mutedRgb, 0.92);
		for (let c = 0; c < 3; c++) {
			const base = upperHeaders ? COLUMN_LABELS[c].toUpperCase() : COLUMN_LABELS[c];
			const title = `${base} (${graphData.colCounts[c]})`;
			drawCanvasText(cr, title, geom.colX[c] + 2, 16, {
				font: headerFont,
				color: headerColor,
				maxWidth: geom.nodeW,
				ellipsis: true
			});
		}

		const byId = new Map(graphData.nodes.map((n) => [n.id, n]));
		const activeFocus = focusNode?.id ?? null;
		const related = new Set<string>();
		if (activeFocus) {
			related.add(activeFocus);
			for (const e of graphData.edges) {
				if (!e.required && !showOptional) continue;
				if (e.from === activeFocus) related.add(e.to);
				if (e.to === activeFocus) related.add(e.from);
			}
		}

		// Bezier capability edges
		const outColor = pal.primary;
		const inColor = pal.diffNoColor ? pal.secondary : pal.success;
		const idleEdgeColor = mixRgb(pal.primary, fgRgb, 0.35);

		for (const e of graphData.edges) {
			if (!e.required && !showOptional) continue;
			const a = byId.get(e.from);
			const b = byId.get(e.to);
			if (!a || !b) continue;

			const isHi = Boolean(activeFocus && (e.from === activeFocus || e.to === activeFocus));
			if (activeFocus && !isHi) continue;

			cr.save();
			if (!e.required) cr.setDash([4, 4], 0);

			let x1: number;
			let y1: number;
			let x2: number;
			let y2: number;
			let c1x: number;
			let c2x: number;

			if (a.column === b.column) {
				const side = a.column === 2 ? 1 : -1;
				const offset = Math.min(24, Math.max(14, Math.floor(geom.laneGap * 0.42)));
				x1 = side > 0 ? a.x + a.w : a.x;
				y1 = a.y + a.h / 2;
				x2 = side > 0 ? b.x + b.w : b.x;
				y2 = b.y + b.h / 2;
				c1x = x1 + side * offset;
				c2x = x2 + side * offset;
			} else {
				const fromLeft = a.x < b.x;
				x1 = fromLeft ? a.x + a.w : a.x;
				y1 = a.y + a.h / 2;
				x2 = fromLeft ? b.x : b.x + b.w;
				y2 = b.y + b.h / 2;
				const midX = (x1 + x2) / 2;
				c1x = midX;
				c2x = midX;
			}

			if (isHi) {
				const col = e.to === activeFocus ? inColor : outColor;
				setSourceRgb(cr, col, e.required ? 0.94 : 0.72);
				cr.setLineWidth(e.required ? 2.1 : 1.45);
			} else {
				const idleAlpha = pal.isLight ? (e.required ? 0.34 : 0.18) : e.required ? 0.28 : 0.13;
				setSourceRgb(cr, idleEdgeColor, idleAlpha);
				cr.setLineWidth(e.required ? 1.15 : 0.85);
			}

			cr.moveTo(x1, y1);
			cr.curveTo(c1x, y1, c2x, y2, x2, y2);
			cr.stroke();

			if (isHi) {
				cr.setDash([], 0);
				cr.arc(x1, y1, 2.6, 0, Math.PI * 2);
				cr.arc(x2, y2, 2.6, 0, Math.PI * 2);
				cr.fill();
			}
			cr.restore();
		}

		// Nodes
		for (const n of graphData.nodes) {
			const isSel = n.id === activeFocus;
			const dim = Boolean(activeFocus && !related.has(n.id));
			const alpha = dim ? 0.26 : 1.0;
			const accent = nodeAccent(n, pal);
			const activeFillMix = isSel ? (pal.isLight ? 0.2 : 0.25) : pal.isLight ? 0.085 : 0.14;
			const borderAlpha = isSel
				? 0.98
				: pal.highContrast
					? 0.86
					: pal.isLight
						? 0.56
						: 0.52;

			// Hard offset shadow when Paper/offset elevation is active
			if (elevation === 'offset' && !dim) {
				roundedRect(cr, n.x + 2, n.y + 2, n.w, n.h, nodeRad);
				setSourceRgb(cr, fgRgb, pal.isLight ? 0.22 : 0.32);
				cr.fill();
			}

			roundedRect(cr, n.x, n.y, n.w, n.h, nodeRad);
			if (n.active || n.quarantined || isSel) {
				setSourceRgb(cr, accent, activeFillMix * alpha);
			} else {
				setSourceRgb(cr, fgRgb, (pal.isLight ? 0.04 : 0.06) * alpha);
			}
			cr.fillPreserve();

			const borderRgb = n.active || n.quarantined || isSel ? accent : mutedRgb;
			setSourceRgb(cr, borderRgb, borderAlpha * alpha);
			cr.setLineWidth(
				isSel
					? Math.max(1.8, strokeW + 0.75)
					: pal.highContrast
						? Math.max(1.5, strokeW)
						: strokeW
			);
			cr.stroke();

			// Status indicator dot
			const dotX = n.x + 11;
			const dotY = n.y + n.h / 2;
			cr.newSubPath();
			cr.arc(dotX, dotY, 3.2, 0, Math.PI * 2);
			if (n.active || n.quarantined) {
				setSourceRgb(cr, accent, 0.96 * alpha);
				cr.fill();
			} else {
				setSourceRgb(cr, mutedRgb, 0.72 * alpha);
				cr.setLineWidth(1.3);
				cr.stroke();
			}

			// Optional capability count pill on wide provider nodes
			let rightReserve = 8;
			if (n.provides.length > 0 && n.w >= 126) {
				const capTag = `${n.provides.length}`;
				const tagFont = `${monoFont} Bold 8.5`;
				const tagMetrics = measureCanvasText(cr, capTag, { font: tagFont });
				const tagX = n.x + n.w - 8 - tagMetrics.width;
				const tagY = Math.round(n.y + (n.h - tagMetrics.height) / 2);
				drawCanvasText(cr, capTag, tagX, tagY, {
					font: tagFont,
					color: rgbaCss(accent, 0.86 * alpha)
				});
				rightReserve = Math.ceil(tagMetrics.width) + 14;
			}

			// Node ID label via PangoCairo (sharp, font-matched, ellipsized)
			const labelFont = `${sansFont} ${isSel ? 'Bold ' : ''}10.5`;
			const availW = Math.max(36, n.w - 20 - rightReserve);
			const textMetrics = measureCanvasText(cr, n.id, {
				font: labelFont,
				maxWidth: availW,
				ellipsis: true
			});
			const textY = Math.round(n.y + (n.h - textMetrics.height) / 2);
			drawCanvasText(cr, n.id, n.x + 20, textY, {
				font: labelFont,
				color: rgbaCss(fgRgb, (n.active || n.quarantined || isSel ? 0.98 : 0.78) * alpha),
				maxWidth: availW,
				ellipsis: true
			});
		}
	}

	function hitNode(px: number, py: number): GraphNode | null {
		for (const n of graphData.nodes) {
			if (px >= n.x && px <= n.x + n.w && py >= n.y && py <= n.y + n.h) {
				return n;
			}
		}
		return null;
	}

	const attachCanvas = setup((area: any) => {
		canvasWidget = area;
		area.set_draw_func?.((a: any, cr: any, w: number, h: number) => {
			drawGraph(a, cr, w, h);
		});

		return () => {
			area.set_draw_func?.(null);
			if (canvasWidget === area) canvasWidget = null;
		};
	});

	$effect(() => {
		const nodeIds = new Set(graphData.nodes.map((n) => n.id));
		if (selectedId && !nodeIds.has(selectedId)) selectedId = null;
		if (hoveredId && !nodeIds.has(hoveredId)) hoveredId = null;
	});

	$effect(() => {
		void desktopStyle.themeRevision;
		void graphData;
		void showOptional;
		void selectedId;
		void hoveredId;
		canvasWidget?.queue_draw?.();
	});
</script>

<box class="m3-pane-card" orientation="vertical" spacing={10} hexpand>
	<box spacing={8} valign="center" hexpand>
		<box orientation="vertical" spacing={2} hexpand>
			<label label="Module Dependency Graph" xalign={0} class="m3-pref-title" />
			<label
				label={`${graphData.nodes.length} module${graphData.nodes.length === 1 ? '' : 's'} · ${visibleEdgeCount} capability link${visibleEdgeCount === 1 ? '' : 's'}`}
				xalign={0}
				class="m3-pref-desc"
			/>
		</box>
		<box class="m3-segmented" spacing={2} valign="center">
			<button
				class={`m3-seg-btn${activeOnly ? ' active' : ''}`}
				focusable
				aria-label="Show active modules only"
				aria-pressed={activeOnly}
				onclick={() => (activeOnly = true)}
			>
				<label label="Active" />
			</button>
			<button
				class={`m3-seg-btn${!activeOnly ? ' active' : ''}`}
				focusable
				aria-label="Show all modules"
				aria-pressed={!activeOnly}
				onclick={() => (activeOnly = false)}
			>
				<label label="All" />
			</button>
		</box>
		<button
			class={`m3-seg-btn m3-seg-chip${showOptional ? ' active' : ''}`}
			focusable
			aria-label="Toggle optional capability links"
			aria-pressed={showOptional}
			tooltip="Include optional capability links (dashed lines)"
			onclick={() => (showOptional = !showOptional)}
		>
			<label label="Optional" />
		</button>
		{#if selectedId}
			<button
				class="m3-seg-btn m3-seg-chip"
				focusable
				aria-label="Clear node selection"
				tooltip="Clear node selection"
				onclick={() => (selectedId = null)}
			>
				<label label="Clear" />
			</button>
		{/if}
	</box>

	<!-- Legend strip -->
	<box spacing={10} valign="center" hexpand>
		{#each [
			{ label: 'Provider', varName: 'var(--shell-primary)' },
			{ label: 'Surface', varName: 'var(--shell-secondary)' },
			{ label: 'Applet', varName: 'var(--shell-success)' },
			{ label: 'Isolated', varName: 'var(--shell-warn)' },
			{ label: 'Fault', varName: 'var(--shell-error)' }
		] as item (item.label)}
			<box spacing={5} valign="center">
				<box
					width-request={8}
					height-request={8}
					hexpand={false}
					vexpand={false}
					valign="center"
					style={`background-color: ${item.varName}; border-radius: var(--shell-radius-chip);`}
				/>
				<label class="m3-pref-desc" label={item.label} />
			</box>
		{/each}
		<box hexpand />
		<label
			class="m3-pref-desc"
			label={showOptional ? 'Solid = required · Dashed = optional' : 'Solid = required'}
		/>
	</box>

	<!-- Focus inspector strip -->
	<box class="shell-confirm-banner" spacing={10} valign="center" hexpand>
		{#if focusDetails}
			{@const n = focusDetails.node}
			<Icon
				name={n.quarantined ? 'error' : n.isolated ? 'shield' : n.active ? 'hub' : 'radio_button_unchecked'}
				size={15}
			/>
			<box orientation="vertical" spacing={2} hexpand>
				<box spacing={6} valign="center">
					<label class="shell-confirm-title" label={n.id} xalign={0} />
					<label class="m3-source-pill" label={focusDetails.statusLabel} />
					{#if n.isolated}
						<label class="m3-iso-pill" label="isolated" />
					{/if}
					{#if n.quarantined}
						<label class="m3-fault-pill" label="quarantined" />
					{/if}
				</box>
				<label
					class="shell-confirm-msg"
					xalign={0}
					wrap
					label={[
						n.provides.length ? `Provides: ${n.provides.join(', ')}` : 'Provides: none',
						focusDetails.uses.length ? `Uses: ${focusDetails.uses.join(', ')}` : 'Uses: none',
						`Used by: ${focusDetails.usedBy.length} module${focusDetails.usedBy.length === 1 ? '' : 's'}`
					].join('  ·  ')}
				/>
			</box>
			{#if oninspect}
				<button
					class="shell-confirm-btn"
					focusable
					aria-label={`Inspect module ${n.id}`}
					onclick={() => oninspect?.(n.id)}
				>
					<label label="Inspect" />
				</button>
			{/if}
		{:else}
			<Icon name="touch_app" size={15} />
			<label
				class="shell-confirm-msg"
				label="Hover or click a module node (or use arrow keys) to trace capability dependencies."
				xalign={0}
				hexpand
				wrap
			/>
		{/if}
	</box>

	<scrolledwindow
		hscrollbar-policy="never"
		min-content-height={320}
		max-content-height={520}
		propagate-natural-height
	>
		<drawingarea
			{@attach attachCanvas}
			hexpand
			focusable
			height-request={graphData.height}
			accessible-role="img"
			aria-label="Interactive module dependency graph"
			onkeydown={(e) => {
				const nodes = graphData.nodes;
				if (nodes.length === 0) return;
				if (e.key === 'Escape' && selectedId) {
					e.preventDefault();
					selectedId = null;
					return true;
				}
				if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
					e.preventDefault();
					const idx = selectedId ? nodes.findIndex((n) => n.id === selectedId) : -1;
					selectedId = nodes[(idx + 1) % nodes.length].id;
					return true;
				}
				if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
					e.preventDefault();
					const idx = selectedId ? nodes.findIndex((n) => n.id === selectedId) : 0;
					selectedId = nodes[(idx - 1 + nodes.length) % nodes.length].id;
					return true;
				}
			}}
			onpointermove={(e) => {
				const hit = hitNode(e.offsetX, e.offsetY);
				const next = hit?.id ?? null;
				if (next !== hoveredId) {
					hoveredId = next;
				}
			}}
			onpointerleave={() => {
				if (hoveredId !== null) {
					hoveredId = null;
				}
			}}
			onclick={(e) => {
				const hit = hitNode(e.offsetX, e.offsetY);
				const next = hit ? (selectedId === hit.id ? null : hit.id) : null;
				if (next !== selectedId) {
					selectedId = next;
				}
			}}
		/>
	</scrolledwindow>
</box>
