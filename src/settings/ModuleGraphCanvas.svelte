<script lang="ts">
	import type { ShellHost } from '#host';
	import { isWidgetLightSurface } from '#ui';
	import { setup } from '#ui/surface';
	import { desktopStyle } from '#ui/theme';

	let {
		host,
		revision = 0
	}: {
		host: ShellHost;
		revision?: number;
	} = $props();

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

	let activeOnly = $state(true);
	let showOptional = $state(false);
	let selectedId = $state<string | null>(null);
	let hoveredId = $state<string | null>(null);
	let canvasWidget: any = null;

	const graphData = $derived.by(() => {
		void revision;
		const activeMap = new Map(host.getActiveModules().map((m) => [m.id, m]));
		const failedSet = new Set(host.getFailedModules().map((f) => f.id));
		const allIds = [...new Set([...host.loader.listRegisteredModules(), ...activeMap.keys()])].sort();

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
				(!handle && !isolated && provides.length === 0 && Boolean(manifest?.meta?.defaultSection || manifest?.meta?.defaultSpan))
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
				h: 26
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

		const colCounts = [0, 0, 0];
		for (const n of nodes) colCounts[n.column]++;
		const maxRows = Math.max(4, ...colCounts);
		const height = Math.max(320, 56 + maxRows * 34 + 24);

		return { nodes, edges, height };
	});

	const focusNode = $derived.by(() => {
		const id = selectedId ?? hoveredId;
		if (!id) return null;
		return graphData.nodes.find((n) => n.id === id) ?? null;
	});

	const focusSummary = $derived.by(() => {
		const n = focusNode;
		if (!n) return 'Click or hover any module node to trace its capability dependencies.';
		const uses = [...new Set(graphData.edges.filter((e) => e.from === n.id).map((e) => e.to))];
		const usedBy = [...new Set(graphData.edges.filter((e) => e.to === n.id).map((e) => e.from))];
		const parts = [n.id];
		if (n.provides.length) parts.push(`provides: ${n.provides.join(', ')}`);
		if (uses.length) parts.push(`uses: ${uses.join(', ')}`);
		if (usedBy.length) parts.push(`used by: ${usedBy.length} module${usedBy.length === 1 ? '' : 's'}`);
		return parts.join('  ·  ');
	});

	function layoutNodes(width: number): void {
		const cols: [GraphNode[], GraphNode[], GraphNode[]] = [[], [], []];
		for (const n of graphData.nodes) cols[n.column].push(n);
		const padX = 16;
		const nodeW = Math.max(118, Math.min(168, Math.floor((width - padX * 2 - 140) / 3)));
		const colX = [
			padX,
			Math.round((width - nodeW) / 2),
			Math.max(padX + nodeW * 2 + 40, width - padX - nodeW)
		];
		for (let c = 0; c < 3; c++) {
			cols[c].forEach((n, idx) => {
				n.x = colX[c];
				n.y = 44 + idx * 34;
				n.w = nodeW;
				n.h = 26;
			});
		}
	}

	function roundedRect(cr: any, x: number, y: number, w: number, h: number, r: number): void {
		const rad = Math.min(r, w / 2, h / 2);
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
		cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	function drawGraph(area: any, cr: any, w: number, h: number): void {
		if (!cr || w < 40 || h < 40) return;
		layoutNodes(w);
		const isLight = isWidgetLightSurface(area);
		const fg = isLight ? [0.1, 0.12, 0.18] : [0.92, 0.94, 0.98];
		const muted = isLight ? [0.38, 0.42, 0.5] : [0.62, 0.67, 0.76];

		// Column headers
		const headers = ['PROVIDERS', 'SURFACES & ISOLATED', 'APPLETS'];
		const padX = 16;
		const nodeW = Math.max(118, Math.min(168, Math.floor((w - padX * 2 - 140) / 3)));
		const colX = [padX, Math.round((w - nodeW) / 2), Math.max(padX + nodeW * 2 + 40, w - padX - nodeW)];

		const sansFont = desktopStyle.getToken<string>('typography.sans', 'Adwaita Sans');
		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const shapeRadius = desktopStyle.getToken<number>('shape.radius', 12);
		const strokeW = desktopStyle.getToken<number>('stroke.width', 1);
		const nodeRad = corner === 'sharp' ? 0 : corner === 'crisp' ? Math.min(3, shapeRadius) : Math.min(8, shapeRadius);

		cr.selectFontFace(sansFont, 0, 1);
		cr.setFontSize(10.5);
		cr.setSourceRGBA(muted[0], muted[1], muted[2], 0.88);
		for (let c = 0; c < 3; c++) {
			cr.moveTo(colX[c] + 4, 24);
			cr.showText(headers[c]);
		}

		const byId = new Map(graphData.nodes.map((n) => [n.id, n]));
		const activeFocus = selectedId ?? hoveredId;
		const related = new Set<string>();
		if (activeFocus) {
			related.add(activeFocus);
			for (const e of graphData.edges) {
				if (!e.required && !showOptional) continue;
				if (e.from === activeFocus) related.add(e.to);
				if (e.to === activeFocus) related.add(e.from);
			}
		}

		// Draw Bezier edges
		for (const e of graphData.edges) {
			if (!e.required && !showOptional) continue;
			const a = byId.get(e.from);
			const b = byId.get(e.to);
			if (!a || !b) continue;

			const isHi = activeFocus && (e.from === activeFocus || e.to === activeFocus);
			if (activeFocus && !isHi) continue;

			const fromRight = a.x < b.x;
			const x1 = fromRight ? a.x + a.w : a.x;
			const y1 = a.y + a.h / 2;
			const x2 = fromRight ? b.x : b.x + b.w;
			const y2 = b.y + b.h / 2;
			const midX = (x1 + x2) / 2;

			cr.save();
			if (!e.required) cr.setDash([4, 4], 0);
			if (isHi) {
				if (e.to === activeFocus) {
					cr.setSourceRGBA(0.22, 0.78, 0.52, e.required ? 0.92 : 0.65);
				} else {
					cr.setSourceRGBA(0.38, 0.65, 0.98, e.required ? 0.95 : 0.65);
				}
				cr.setLineWidth(e.required ? 2.0 : 1.35);
			} else {
				cr.setSourceRGBA(0.38, 0.65, 0.98, e.required ? 0.25 : 0.1);
				cr.setLineWidth(e.required ? 1.15 : 0.8);
			}
			cr.moveTo(x1, y1);
			cr.curveTo(midX, y1, midX, y2, x2, y2);
			cr.stroke();
			cr.restore();
		}

		// Draw nodes
		cr.selectFontFace(sansFont, 0, 0);
		cr.setFontSize(11.5);
		for (const n of graphData.nodes) {
			const isSel = n.id === activeFocus;
			const dim = activeFocus && !related.has(n.id);
			const alpha = dim ? 0.24 : 1.0;

			let accent = n.column === 0 ? [0.22, 0.74, 0.97] : n.column === 1 ? [0.65, 0.54, 0.98] : [0.20, 0.82, 0.60];
			if (n.isolated) accent = [0.98, 0.57, 0.24];
			if (n.quarantined) accent = [0.95, 0.30, 0.34];

			// Node fill
			roundedRect(cr, n.x, n.y, n.w, n.h, nodeRad);
			const fillAlpha = isSel ? 0.32 : isLight ? 0.14 : 0.18;
			cr.setSourceRGBA(accent[0], accent[1], accent[2], fillAlpha * alpha);
			cr.fillPreserve();

			cr.setSourceRGBA(accent[0], accent[1], accent[2], (isSel ? 0.95 : 0.52) * alpha);
			cr.setLineWidth(isSel ? Math.max(1.8, strokeW + 0.6) : Math.max(1.0, strokeW));
			cr.stroke();

			// Status dot
			cr.arc(n.x + 11, n.y + n.h / 2, 3.2, 0, Math.PI * 2);
			cr.setSourceRGBA(accent[0], accent[1], accent[2], (n.active || n.quarantined ? 0.95 : 0.35) * alpha);
			cr.fill();

			// Label
			cr.setSourceRGBA(fg[0], fg[1], fg[2], alpha);
			cr.moveTo(n.x + 20, n.y + n.h / 2 + 4);
			const label = n.id.length > 17 ? `${n.id.slice(0, 16)}…` : n.id;
			cr.showText(label);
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
		void desktopStyle.themeRevision;
		void graphData;
		void showOptional;
		void selectedId;
		canvasWidget?.queue_draw?.();
	});
</script>

<box class="m3-pane-card" orientation="vertical" spacing={10} hexpand>
	<box spacing={8} valign="center" hexpand>
		<box orientation="vertical" spacing={2} hexpand>
			<label label="Module Dependency Graph" xalign={0} class="m3-pref-title" />
			<label label={focusSummary} xalign={0} class="m3-pref-desc" wrap />
		</box>
		<box class="m3-segmented" spacing={2} valign="center">
			<button
				class={`m3-seg-btn${activeOnly ? ' active' : ''}`}
				focusable
				onclick={() => (activeOnly = true)}
			>
				<label label="Active" />
			</button>
			<button
				class={`m3-seg-btn${!activeOnly ? ' active' : ''}`}
				focusable
				onclick={() => (activeOnly = false)}
			>
				<label label="All" />
			</button>
		</box>
		<button
			class={`m3-seg-btn m3-seg-chip${showOptional ? ' active' : ''}`}
			focusable
			onclick={() => (showOptional = !showOptional)}
		>
			<label label="Optional" />
		</button>
	</box>

	<scrolledwindow hscrollbar-policy="never" min-content-height={340} max-content-height={520} propagate-natural-height>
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
				if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
					e.preventDefault();
					const idx = selectedId ? nodes.findIndex((n) => n.id === selectedId) : -1;
					selectedId = nodes[(idx + 1) % nodes.length].id;
					canvasWidget?.queue_draw?.();
					return true;
				}
				if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
					e.preventDefault();
					const idx = selectedId ? nodes.findIndex((n) => n.id === selectedId) : 0;
					selectedId = nodes[(idx - 1 + nodes.length) % nodes.length].id;
					canvasWidget?.queue_draw?.();
					return true;
				}
			}}
			onpointermove={(e) => {
				const hit = hitNode(e.offsetX, e.offsetY);
				const next = hit?.id ?? null;
				if (next !== hoveredId) {
					hoveredId = next;
					canvasWidget?.queue_draw?.();
				}
			}}
			onpointerleave={() => {
				if (hoveredId !== null) {
					hoveredId = null;
					canvasWidget?.queue_draw?.();
				}
			}}
			onclick={(e) => {
				const hit = hitNode(e.offsetX, e.offsetY);
				selectedId = hit ? (selectedId === hit.id ? null : hit.id) : null;
				canvasWidget?.queue_draw?.();
			}}
		/>
	</scrolledwindow>
</box>
