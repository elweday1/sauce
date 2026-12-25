<script lang="ts">
	import Cairo from 'cairo';
	import { onDestroy } from 'svelte';
	import { LayerSurface, MatIcon, createDismissPolicy, createHardwareBusClient, createListNav, dismissTopmostSurface, getMonitorWorkarea, launchDesktopApp, registerLayer, useConfigRev } from '#ui';
	import { dragGesture, stylus } from '#ui/gestures';
	import { onFrame } from '#ui/motion';
	import { setup } from '#ui/surface';
	import { blurTarget, sampleWidgetPalette } from '#ui/theme';
	import { exec } from '#sys/process';
	import {
		radialActionsStore,
		type RadialActionItem
	} from './actions-store.svelte.ts';
	import {
		closeRadialMenu,
		getRadialMenuContext,
		subscribeRadialMenu,
		type RadialMenuState
	} from './index.ts';

	interface MediaLike {
		readonly playing?: boolean;
		playPause(): Promise<void>;
	}
	interface NotificationsLike {
		readonly dnd?: boolean;
		setDnd?(enabled: boolean): Promise<void> | void;
	}

	const INNER_RATIO = 0.42; // Matches `inner_ratio: 0.42` in assets/radial-donut.glsl
	const EDGE_PAD = 2; // Matches `edge_pad: 2.0` in assets/radial-donut.glsl

	const ctx = getRadialMenuContext();
	const hardware = createHardwareBusClient(ctx);
	const cfgRev = useConfigRev(() => ctx);
	let menuState = $state<RadialMenuState>({ open: false, mode: 'full', openSeq: 0 });
	let hoveredIdx = $state<number>(-1);

	// Smooth 180 Hz radiant spotlight state (driven by onFrame, 0% CPU when settled).
	let canvasWidget: any = null;
	let stopGlowTick: (() => void) | null = null;
	let glowAlpha = 0;
	let targetAlpha = 0;
	let glowAngle = Math.PI;
	let targetAngle = Math.PI;
	let glowActiveIdx = -1;

	// Unified drag/tap/stylus tracking so both quick click/tap AND press-slide-release work cleanly.
	let dragStartX = 0;
	let dragStartY = 0;
	let committedOpenSeq = -1;

	function stopGlow() {
		if (stopGlowTick) {
			stopGlowTick();
			stopGlowTick = null;
		}
	}

	const unsub = subscribeRadialMenu((next) => {
		menuState = next;
		if (next.open) {
			hoveredIdx = -1;
			glowAlpha = 0;
			targetAlpha = 0;
			glowActiveIdx = -1;
		} else {
			stopGlow();
		}
	});

	onDestroy(() => {
		unsub();
		hardware.dispose();
		stopGlow();
	});

	const isOpen = $derived(menuState.open);
	const mode = $derived(menuState.mode);

	const mediaCap = $derived(ctx?.useOptional<MediaLike>('media'));
	const notifCap = $derived(ctx?.useOptional<NotificationsLike>('notifications'));

	const midRadius = $derived.by(() => {
		void cfgRev.value;
		return Math.max(96, Math.min(168, Number(ctx?.config?.radius ?? 124)));
	});

	const halfYPercent = $derived.by(() => {
		void cfgRev.value;
		return Math.max(15, Math.min(85, Number(ctx?.config?.halfYPercent ?? 37)));
	});

	// Exact geometry synced 1:1 with `assets/radial-donut.glsl`:
	// - Full mode: centered 360° hollow donut (`stageW = stageH = outerR * 2 + 4`)
	// - Half mode: left-facing 180° hollow semicircle flush against the right screen edge
	//   beside the physical side button (`stageW = outerR + 2`, `stageH = outerR * 2 + 4`,
	//   circle center literally on the right bezel `cx = stageW`, `cy = stageH / 2`).
	const outerR = $derived(Math.round(midRadius / ((1 + INNER_RATIO) * 0.5)));
	const innerR = $derived(outerR * INNER_RATIO);
	const itemR = $derived((outerR + innerR) * 0.5);

	const stageW = $derived(mode === 'half' ? outerR + EDGE_PAD : outerR * 2 + EDGE_PAD * 2);
	const stageH = $derived(outerR * 2 + EDGE_PAD * 2);
	const cx = $derived(mode === 'half' ? stageW : stageW * 0.5);
	const cy = $derived(stageH * 0.5);

	const halfMarginTop = $derived.by(() => {
		void menuState.openSeq;
		const area = getMonitorWorkarea().workarea;
		const screenH = area?.height && area.height > 200 ? area.height : 1066;
		const raw = Math.round(screenH * (halfYPercent / 100) - stageH * 0.5);
		return Math.max(8, Math.min(Math.max(8, screenH - stageH - 8), raw));
	});

	const visibleActions = $derived.by<RadialActionItem[]>(() => {
		const base = radialActionsStore.getItems(mode);
		const dndOn = Boolean(notifCap?.dnd);
		const playing = Boolean(mediaCap?.playing);
		return base.map((a) => {
			if (a.kind === 'builtin' && a.action === 'dnd') {
				const isDefaultLabel =
					a.label === 'Enable DND' ||
					a.label === 'Disable DND' ||
					a.label === 'DND' ||
					a.label === 'DND On';
				return {
					...a,
					label: isDefaultLabel
						? mode === 'half'
							? dndOn
								? 'DND On'
								: 'DND'
							: dndOn
								? 'Disable DND'
								: 'Enable DND'
						: a.label,
					icon:
						a.iconKind !== 'desktop' && (a.icon === 'do_not_disturb_on' || a.icon === 'do_not_disturb_off')
							? dndOn
								? 'do_not_disturb_off'
								: 'do_not_disturb_on'
							: a.icon
				};
			}
			if (a.kind === 'builtin' && a.action === 'media') {
				const isDefaultLabel =
					a.label === 'Pause media' ||
					a.label === 'Play media' ||
					a.label === 'Pause' ||
					a.label === 'Play';
				return {
					...a,
					label: isDefaultLabel
						? mode === 'half'
							? playing
								? 'Pause'
								: 'Play'
							: playing
								? 'Pause media'
								: 'Play media'
						: a.label,
					icon:
						a.iconKind !== 'desktop' && (a.icon === 'pause' || a.icon === 'play_arrow')
							? playing
								? 'pause'
								: 'play_arrow'
							: a.icon
				};
			}
			return a;
		});
	});

	const itemW = $derived(mode === 'half' ? 68 : 88);
	const itemH = 54;

	const sliceStep = $derived(
		mode === 'half'
			? Math.PI / Math.max(1, visibleActions.length)
			: (Math.PI * 2) / Math.max(1, visibleActions.length)
	);

	// Always returns `start < end` in radians so `cr.arc(..., start, end)` sweeps positively.
	function sliceBounds(idx: number): { start: number; end: number; center: number } {
		if (mode === 'half') {
			const end = Math.PI * 1.5 - idx * sliceStep;
			const start = end - sliceStep;
			return { start, end, center: (start + end) * 0.5 };
		}
		const center = -Math.PI * 0.5 + idx * sliceStep;
		return { start: center - sliceStep * 0.5, end: center + sliceStep * 0.5, center };
	}

	const items = $derived(
		visibleActions.map((action, i, arr) => {
			const { center } = sliceBounds(i);
			const isHalfEnd = mode === 'half' && (i === 0 || i === arr.length - 1);
			const x = Math.round(cx + Math.cos(center) * itemR - itemW * 0.5) - (isHalfEnd ? 4 : 0);
			const y = Math.round(cy + Math.sin(center) * itemR - itemH * 0.5);
			return { ...action, x, y, index: i, angle: center };
		})
	);

	function ensureGlowAnim() {
		if (!canvasWidget) return;
		if (stopGlowTick) return;
		stopGlowTick = onFrame(canvasWidget, (dt) => {
			if (!canvasWidget) {
				stopGlowTick = null;
				return false;
			}
			const k = 1 - Math.exp(-Math.min(dt, 0.05) * 26);
			glowAlpha += (targetAlpha - glowAlpha) * k;
			const angleDiff = Math.atan2(
				Math.sin(targetAngle - glowAngle),
				Math.cos(targetAngle - glowAngle)
			);
			glowAngle += angleDiff * k;
			canvasWidget.queue_draw?.();
			const settled = Math.abs(targetAlpha - glowAlpha) < 0.004 && Math.abs(angleDiff) < 0.004;
			if (settled) {
				glowAlpha = targetAlpha;
				glowAngle = targetAngle;
				if (glowAlpha < 0.005) glowActiveIdx = -1;
				canvasWidget.queue_draw?.();
				stopGlowTick = null;
				return false;
			}
			return true;
		});
	}

	function setHover(idx: number, pointerAngle?: number) {
		hoveredIdx = idx;
		if (idx >= 0 && idx < visibleActions.length) {
			const nextAng = pointerAngle ?? sliceBounds(idx).center;
			if (glowAlpha < 0.03) {
				glowAngle = nextAng;
			}
			glowActiveIdx = idx;
			targetAngle = nextAng;
			targetAlpha = 1;
		} else {
			targetAlpha = 0;
		}
		ensureGlowAnim();
	}

	function hitTestPolar(x: number, y: number): { idx: number; angle: number; inRing: boolean } {
		const dx = x - cx;
		const dy = y - cy;
		const dist = Math.hypot(dx, dy);
		const rawAngle = Math.atan2(dy, dx);

		if (mode === 'half') {
			// Slight outer tolerance (+4px) makes thumb flicks near the rim feel effortless.
			if (dx > 2 || dist < innerR || dist > outerR + 4) {
				return { idx: -1, angle: rawAngle, inRing: false };
			}
			const clampedX = Math.min(dx, -0.001);
			let ang = Math.atan2(dy, clampedX);
			if (ang < 0) ang += Math.PI * 2; // strictly in [π/2, 3π/2]
			const t = Math.max(0, Math.min(Math.PI - 1e-6, Math.PI * 1.5 - ang));
			const idx = Math.min(visibleActions.length - 1, Math.floor(t / sliceStep));
			return { idx, angle: ang, inRing: true };
		}

		if (dist < innerR || dist > outerR + 4) {
			return { idx: -1, angle: rawAngle, inRing: false };
		}
		const start0 = -Math.PI * 0.5 - sliceStep * 0.5;
		const rel = (((rawAngle - start0) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
		const idx = Math.floor(rel / sliceStep) % visibleActions.length;
		return { idx, angle: rawAngle, inRing: true };
	}

	function updateHoverAt(x: number, y: number) {
		const hit = hitTestPolar(x, y);
		setHover(hit.idx, hit.inRing ? hit.angle : undefined);
	}

	function commitPolarAt(x: number, y: number) {
		if (!isOpen || committedOpenSeq === menuState.openSeq) return;
		committedOpenSeq = menuState.openSeq;
		const hit = hitTestPolar(x, y);
		if (hit.inRing && hit.idx >= 0 && hit.idx < visibleActions.length) {
			runAction(visibleActions[hit.idx]);
		} else {
			closeRadialMenu();
		}
	}

	function handlePointerMove(e: { offsetX: number; offsetY: number }) {
		updateHoverAt(e.offsetX, e.offsetY);
	}

	function handlePointerLeave() {
		setHover(-1);
	}

	function handleClick(e: { offsetX: number; offsetY: number; preventDefault?: () => void }) {
		e.preventDefault?.();
		commitPolarAt(e.offsetX, e.offsetY);
	}

	function handleContextMenu(e: { preventDefault?: () => void }) {
		e.preventDefault?.();
		closeRadialMenu();
	}

	const attachTouchAndMouseDrag = dragGesture({
		button: 1,
		onStart: (sx, sy) => {
			dragStartX = sx;
			dragStartY = sy;
			updateHoverAt(sx, sy);
		},
		onMove: (_dx, _dy, curX, curY) => {
			updateHoverAt(curX, curY);
		},
		onEnd: (dx, dy) => {
			commitPolarAt(dragStartX + dx, dragStartY + dy);
		}
	});

	const attachStylus = stylus({
		stylusOnly: true,
		onProximity: (ev) => updateHoverAt(ev.x, ev.y),
		onMotion: (ev) => updateHoverAt(ev.x, ev.y),
		onDown: (ev) => updateHoverAt(ev.x, ev.y),
		onUp: (ev) => commitPolarAt(ev.x, ev.y)
	});

	function parseCommandArgv(raw: string): string[] {
		const argv: string[] = [];
		let cur = '';
		let quote: '"' | "'" | null = null;
		let escaped = false;
		for (let i = 0; i < raw.length; i++) {
			const ch = raw[i]!;
			if (escaped) {
				cur += ch;
				escaped = false;
				continue;
			}
			if (ch === '\\' && quote !== "'") {
				escaped = true;
				continue;
			}
			if (quote) {
				if (ch === quote) quote = null;
				else cur += ch;
				continue;
			}
			if (ch === '"' || ch === "'") {
				quote = ch;
				continue;
			}
			if (/\s/.test(ch)) {
				if (cur.length > 0) {
					argv.push(cur);
					cur = '';
				}
				continue;
			}
			cur += ch;
		}
		if (cur.length > 0) argv.push(cur);
		return argv;
	}

	function runAction(item: RadialActionItem) {
		closeRadialMenu();

		if (item.kind === 'app') {
			setTimeout(() => {
				launchDesktopApp({ appId: item.action });
			}, 24);
			return;
		}
		if (item.kind === 'command') {
			const argv = parseCommandArgv(item.action.trim());
			if (argv.length > 0) {
				setTimeout(() => {
					void exec(argv);
				}, 24);
			}
			return;
		}

		// Built-in immediate non-overlay actions execute synchronously.
		if (item.action === 'dnd') {
			const n = ctx?.useOptional<NotificationsLike>('notifications');
			if (typeof n?.setDnd === 'function') void n.setDnd(!n.dnd);
			return;
		}
		if (item.action === 'media') {
			const m = ctx?.useOptional<MediaLike>('media');
			if (m) void m.playPause();
			return;
		}

		// Overlay-opening actions run after 1 frame so this exclusive-grab surface unmaps cleanly first.
		setTimeout(() => {
			switch (item.action) {
				case 'lock':
					if (ctx?.hasCapability?.('session-lock')) {
						ctx.emit('lock:request');
					} else {
						void exec(['loginctl', 'lock-session']);
					}
					break;
				case 'color-picker':
					ctx?.emit('color-picker:pick');
					break;
				case 'emoji':
					ctx?.emit('launcher:open', { category: 'emoji' });
					break;
				case 'screenshot':
					ctx?.emit('capture:open');
					break;
				case 'power':
					ctx?.emit('powermenu:toggle');
					break;
				case 'settings':
					ctx?.emit('host:settings-open', {});
					break;
				case 'launcher':
					ctx?.emit('launcher:toggle');
					break;
				case 'clipboard':
					ctx?.emit('launcher:open', { category: 'clipboard' });
					break;
				case 'notifications':
					ctx?.emit('notifications:toggle');
					break;
				case 'control-center':
					ctx?.emit('control-center:toggle');
					break;
				case 'performance': {
					const profs = hardware.powerProfiles;
					if (profs && profs.available.length > 1) {
						const idx = profs.available.indexOf(profs.active);
						const next = profs.available[(idx + 1) % profs.available.length];
						if (next) void profs.set(next);
					}
					break;
				}
				case 'bar-toggle':
					void exec(['sauce', 'call', 'bar', 'toggle']);
					break;
				case 'night-light':
					void exec(['sauce', 'call', 'night-light', 'toggle']);
					break;
				case 'keep-awake':
					void exec(['sauce', 'call', 'keep-awake', 'toggle']);
					break;
			}
		}, 24);
	}

	const dismissPolicy = createDismissPolicy({
		id: 'radial-menu:overlay',
		groupId: 'shell-overlay',
		onDismiss: () => closeRadialMenu()
	});
	$effect(() => {
		if (isOpen) dismissPolicy.activate();
		else dismissPolicy.deactivate();
		return () => dismissPolicy.dispose();
	});

	const radialListNav = createListNav({
		orientation: 'both',
		wrap: true,
		getCount: () => visibleActions.length,
		getIndex: () => hoveredIdx,
		setIndex: (idx) => setHover(idx),
		onCommit: (idx) => {
			committedOpenSeq = menuState.openSeq;
			runAction(visibleActions[idx]);
		},
		onCancel: () => {
			if (!dismissTopmostSurface()) closeRadialMenu();
		}
	});

	function handleKeyDown(e: { key: string; shiftKey?: boolean; preventDefault?: () => void }) {
		if (!isOpen) return false;
		if (radialListNav.handleKey(e)) return true;
		const n = visibleActions.length;
		if (e.key === 'Tab') {
			radialListNav.move(e.shiftKey ? -1 : 1);
			e.preventDefault?.();
			return true;
		}
		if (e.key === ' ') {
			if (hoveredIdx >= 0 && hoveredIdx < n) {
				committedOpenSeq = menuState.openSeq;
				runAction(visibleActions[hoveredIdx]);
				e.preventDefault?.();
				return true;
			}
		}
		if (/^[1-9]$/.test(e.key)) {
			const idx = Number(e.key) - 1;
			if (idx >= 0 && idx < n) {
				committedOpenSeq = menuState.openSeq;
				runAction(visibleActions[idx]);
				e.preventDefault?.();
				return true;
			}
		}
		return false;
	}

	function drawRadialOverlay(widget: any, cr: any) {
		const pal = sampleWidgetPalette(widget);
		const isLight = Boolean(pal?.isLight);
		const inkR = isLight ? 0.12 : 1.0;
		const inkG = isLight ? 0.14 : 1.0;
		const inkB = isLight ? 0.18 : 1.0;

		const n = visibleActions.length;

		// 1. Flowerfield active wedge soft highlight + radiant inner-rim spotlight bloom.
		if (glowAlpha > 0.005 && glowActiveIdx >= 0 && glowActiveIdx < n) {
			const { start, end } = sliceBounds(glowActiveIdx);
			cr.save();
			cr.newPath();
			cr.arc(cx, cy, outerR - 0.5, start, end);
			cr.arcNegative(cx, cy, innerR + 0.5, end, start);
			cr.closePath();
			cr.clip();

			cr.setSourceRGBA(inkR, inkG, inkB, (isLight ? 0.08 : 0.09) * glowAlpha);
			cr.paint();

			const gx = cx + Math.cos(glowAngle) * (innerR + 2);
			const gy = cy + Math.sin(glowAngle) * (innerR + 2);
			const glowR = (outerR - innerR) * 0.94;
			const rg = new Cairo.RadialGradient(gx, gy, 0, gx, gy, glowR);
			if (isLight) {
				rg.addColorStopRGBA(0.0, 1.0, 1.0, 1.0, 0.52 * glowAlpha);
				rg.addColorStopRGBA(0.32, 0.25, 0.35, 0.55, 0.18 * glowAlpha);
				rg.addColorStopRGBA(1.0, 0.25, 0.35, 0.55, 0.0);
			} else {
				rg.addColorStopRGBA(0.0, 1.0, 1.0, 1.0, 0.62 * glowAlpha);
				rg.addColorStopRGBA(0.26, 1.0, 1.0, 1.0, 0.28 * glowAlpha);
				rg.addColorStopRGBA(0.58, 1.0, 1.0, 1.0, 0.07 * glowAlpha);
				rg.addColorStopRGBA(1.0, 1.0, 1.0, 1.0, 0.0);
			}
			cr.setSource(rg);
			cr.paint();

			cr.newPath();
			cr.arc(cx, cy, innerR + 0.9, start, end);
			cr.setLineWidth(1.8);
			cr.setSourceRGBA(1.0, 1.0, 1.0, (isLight ? 0.65 : 0.78) * glowAlpha);
			cr.stroke();

			cr.restore();
		}

		// 2. Flowerfield crisp inset radial divider spokes.
		const spokeR0 = innerR + 14;
		const spokeR1 = outerR - 11;
		cr.save();
		cr.setLineWidth(1.0);
		cr.setLineCap(1); // Cairo.LineCap.ROUND
		cr.setSourceRGBA(inkR, inkG, inkB, isLight ? 0.22 : 0.22);

		if (mode === 'half') {
			for (let i = 1; i < n; i++) {
				const a = Math.PI * 0.5 + i * sliceStep;
				cr.moveTo(cx + Math.cos(a) * spokeR0, cy + Math.sin(a) * spokeR0);
				cr.lineTo(cx + Math.cos(a) * spokeR1, cy + Math.sin(a) * spokeR1);
			}
		} else {
			for (let i = 0; i < n; i++) {
				const a = -Math.PI * 0.5 + (i + 0.5) * sliceStep;
				cr.moveTo(cx + Math.cos(a) * spokeR0, cy + Math.sin(a) * spokeR0);
				cr.lineTo(cx + Math.cos(a) * spokeR1, cy + Math.sin(a) * spokeR1);
			}
		}
		cr.stroke();
		cr.restore();
	}

	const attachCanvas = setup((w: any) => {
		canvasWidget = w;
		w?.set_draw_func?.((widget: any, cr: any) => {
			drawRadialOverlay(widget, cr);
		});
		w?.queue_draw?.();
		return () => {
			stopGlow();
			if (canvasWidget === w) canvasWidget = null;
		};
	});

	const attachRadialDismiss = setup((w: any) => {
		if (!w || typeof w.connect !== 'function') return undefined;
		let hadFocus = false;
		const id = w.connect('notify::is-active', () => {
			try {
				const active = Boolean(w.is_active ?? w.get_property?.('is-active'));
				if (active) {
					hadFocus = true;
				} else if (hadFocus) {
					closeRadialMenu();
				}
			} catch {
				// ignore teardown
			}
		});
		return () => {
			try {
				w.disconnect?.(id);
			} catch {
				// ignore
			}
		};
	});
	let radialWinCleanup: (() => void) | null = null;
	function handleRadialWinBind(w: any | null): void {
		radialWinCleanup?.();
		radialWinCleanup = null;
		if (!w) return;
		const ret = attachRadialDismiss({ widget: w } as any);
		if (typeof ret === 'function') radialWinCleanup = ret;
	}

	$effect(() =>
		registerLayer('radial-menu.overlay', {
			label: 'Radial Action Wheel',
			description: 'Floating circular quick-action launcher wheel',
			icon: 'radio_button_checked',
			group: 'Overlays',
			ownerModuleId: 'radial-menu',
			relatedPage: 'workspace/radial-menu',
			defaults: {
				layer: 'overlay',
				anchor: ['top', 'right'],
				margin: { top: halfMarginTop, right: 0, bottom: 0, left: 0 },
				exclusivity: 'ignore',
				keymode: 'exclusive',
				inputMode: 'full',
				transition: 'scale',
				durationMs: 160
			}
		})
	);
</script>

{#if isOpen}
	{#key `${mode}-${menuState.openSeq}`}
		<LayerSurface
			id="radial-menu.overlay"
			namespace={mode === 'half' ? 'shell-radial-menu-half' : 'shell-radial-menu-full'}
			title="Radial Action Wheel"
			windowClass="radial-window"
			defaults={{
				layer: 'overlay',
				anchor: mode === 'half' ? ['top', 'right'] : [],
				margin: { top: mode === 'half' ? halfMarginTop : 0, right: 0, bottom: 0, left: 0 },
				exclusivity: 'ignore',
				keymode: 'exclusive',
				inputMode: 'full'
			}}
			onWindowBind={handleRadialWinBind}
			onkeydowncapture={handleKeyDown}
		>
			<box
				class="radial-stage"
				width-request={stageW}
				height-request={stageH}
				{@attach blurTarget(0)}
			>
				<fixed overflow="hidden" width-request={stageW} height-request={stageH}>
					<drawingarea
						class="radial-canvas"
						width-request={stageW}
						height-request={stageH}
						x={0}
						y={0}
						onpointerenter={handlePointerMove}
						onpointermove={handlePointerMove}
						onpointerleave={handlePointerLeave}
						onclick={handleClick}
						oncontextmenu={handleContextMenu}
						{@attach attachCanvas}
						{@attach attachTouchAndMouseDrag}
						{@attach attachStylus}
					/>

					{#each items as item (item.id)}
						<box
							class="radial-item"
							class:active={hoveredIdx === item.index}
							orientation="vertical"
							spacing={4}
							halign="center"
							valign="center"
							width-request={itemW}
							height-request={itemH}
							x={item.x}
							y={item.y}
							can-target={false}
						>
							{#if item.iconKind === 'desktop'}
								<image
									class="radial-item-app-icon"
									file={item.icon.startsWith('/') ? item.icon : undefined}
									icon-name={!item.icon.startsWith('/') ? item.icon : undefined}
									pixel-size={mode === 'half' ? 24 : 28}
								/>
							{:else}
								<MatIcon name={item.icon} size={mode === 'half' ? 24 : 26} class="radial-item-icon" />
							{/if}
							<label class="radial-item-label" label={item.label} justify="center" ellipsize="end" max-width-chars={12} />
						</box>
					{/each}
				</fixed>
			</box>
		</LayerSurface>
	{/key}
{/if}
