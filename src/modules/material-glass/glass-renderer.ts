/**
 * Standalone GTK 4.22 MaterialGlass Renderer
 * (`src/modules/material-glass/glass-renderer.ts`).
 *
 * Implements Rahkeen/MaterialGlass `GlassShader.kt` + `GlassAppearance.kt` + `motion.md`
 * 1:1 inside a dedicated `Gtk.Widget` subclass backed by `Gdk.MemoryTexture` (zero
 * deprecated `Gsk.GLShader` crashes on GTK 4.22 Vulkan/NGL), keeping core shell untouched.
 *
 * Every spring, bevel anchor, corner anchor, merge radius, and tint alpha follows
 * `Rahkeen/MaterialGlass` defaults and runs at VSync via `add_tick_callback`, sleeping
 * at 0% CPU when settled.
 */

import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import Graphene from 'gi://Graphene?version=1.0';
import GLib from 'gi://GLib?version=2.0';
import GObject from 'gi://GObject?version=2.0';

export type MaterialGlassScene = 'toolbar' | 'media';
export type MaterialGlassBackdrop = 'scene' | 'dots';

interface SpringState {
	value: number;
	velocity: number;
}

const DEFAULT_CFG = {
	refraction: 1.0,
	dispersion: 0.32,
	pressScale: 1.12,
	neighborShove: true,
	travelRadius: 48,
	actorSpring: { stiffness: 300, dampingRatio: 0.8 },
	reactorSpring: { stiffness: 60, dampingRatio: 0.45 },
	cornerSpring: { stiffness: 600, dampingRatio: 0.8 },
	outSpring: { stiffness: 220, dampingRatio: 0.7 },
	bevelAnchors: [
		[32, 6, 2.5],
		[40, 8, 3.0],
		[56, 12, 4.0],
		[96, 20, 6.0]
	] as const,
	pressCornerAnchors: [
		[32, 8],
		[40, 12],
		[56, 16],
		[96, 20],
		[136, 24]
	] as const
};

export interface ShapeGeom {
	cx: number;
	cy: number;
	hw: number;
	hh: number;
	r: number;
	tint: [number, number, number, number];
	merge: number;
	icon?: 'home' | 'search' | 'chat' | 'bell' | 'plus' | 'prev' | 'play' | 'pause' | 'next';
	iconColor?: [number, number, number, number];
}

function clamp(v: number, lo: number, hi: number): number {
	return v < lo ? lo : v > hi ? hi : v;
}

function mix(a: number, b: number, t: number): number {
	return a + (b - a) * t;
}

function smoothstep(e0: number, e1: number, x: number): number {
	const t = clamp((x - e0) / (e1 - e0), 0, 1);
	return t * t * (3 - 2 * t);
}

function interp1(anchors: ReadonlyArray<readonly [number, number]>, h: number): number {
	if (h <= anchors[0][0]) return anchors[0][1];
	for (let i = 1; i < anchors.length; i++) {
		const [h0, v0] = anchors[i - 1];
		const [h1, v1] = anchors[i];
		if (h <= h1 || i === anchors.length - 1) {
			const t = h1 > h0 ? (h - h0) / (h1 - h0) : 0;
			return Math.max(0, v0 + (v1 - v0) * t);
		}
	}
	return anchors[anchors.length - 1][1];
}

function interp2(anchors: ReadonlyArray<readonly [number, number, number]>, h: number): [number, number] {
	if (h <= anchors[0][0]) return [anchors[0][1], anchors[0][2]];
	for (let i = 1; i < anchors.length; i++) {
		const [h0, b0, e0] = anchors[i - 1];
		const [h1, b1, e1] = anchors[i];
		if (h <= h1 || i === anchors.length - 1) {
			const t = h1 > h0 ? (h - h0) / (h1 - h0) : 0;
			return [Math.max(0, b0 + (b1 - b0) * t), Math.max(0, e0 + (e1 - e0) * t)];
		}
	}
	const last = anchors[anchors.length - 1];
	return [last[1], last[2]];
}

function travelMerge(radius: number, progress: number): number {
	const t = clamp(progress, 0, 1);
	return radius * 4 * t * (1 - t);
}

function stepSpringVal(s: SpringState, target: number, dt: number, stiffness: number, dampingRatio: number): boolean {
	const k = Math.max(1, stiffness);
	const zeta = Math.max(0.1, dampingRatio);
	const c = 2 * zeta * Math.sqrt(k);
	const force = -k * (s.value - target) - c * s.velocity;
	s.velocity += force * dt;
	s.value += s.velocity * dt;
	if (Math.abs(s.value - target) < 0.001 && Math.abs(s.velocity) < 0.005) {
		s.value = target;
		s.velocity = 0;
		return true;
	}
	return false;
}

// Exact port of GlassShader.kt sdRoundedRect (positive inside, 0 at edge, negative outside).
function sdRoundedRect(px: number, py: number, hw: number, hh: number, r: number): number {
	const cr = clamp(r, 0, Math.min(hw, hh));
	const qx = Math.abs(px) - hw + cr;
	const qy = Math.abs(py) - hh + cr;
	const mx = qx > 0 ? qx : 0;
	const my = qy > 0 ? qy : 0;
	const outside = Math.hypot(mx, my);
	const inside = Math.min(Math.max(qx, qy), 0);
	return -(outside + inside - cr);
}

function smoothUnion(a: number, b: number, k: number): number {
	if (k <= 0) return a > b ? a : b;
	const h = clamp(0.5 + (0.5 * (a - b)) / k, 0, 1);
	return mix(b, a, h) + k * h * (1 - h);
}

// High-contrast backdrop matching MaterialGlass docs/appearance.md & user's reference video.
function evalBackdrop(px: number, py: number, w: number, h: number, mode: MaterialGlassBackdrop, out: [number, number, number]): void {
	if (mode === 'dots') {
		const cx = ((px % 24) + 24) % 24 - 12;
		const cy = ((py % 24) + 24) % 24 - 12;
		const dot = 1 - smoothstep(2.1, 3.2, Math.hypot(cx, cy));
		out[0] = mix(0.075, 0.56, dot);
		out[1] = mix(0.095, 0.85, dot);
		out[2] = mix(0.125, 0.78, dot);
		return;
	}
	const u = px / Math.max(1, w);
	const v = py / Math.max(1, h);
	let r: number, g: number, b: number;

	if (u < 0.5) {
		const tTop = smoothstep(0, 0.42, v);
		const ltR = mix(0.28, 0.08, tTop);
		const ltG = mix(0.46, 0.13, tTop);
		const ltB = mix(0.92, 0.24, tTop);
		const tBot = smoothstep(0.15, 0.95, u);
		const lbR = mix(0.06, 0.18, tBot);
		const lbG = mix(0.32, 0.66, tBot);
		const lbB = mix(0.62, 0.84, tBot);
		const k = smoothstep(0.32, 0.40, v);
		r = mix(ltR, lbR, k);
		g = mix(ltG, lbG, k);
		b = mix(ltB, lbB, k);
		const bar = smoothstep(0.015, 0, Math.abs(v - 0.36));
		r = mix(r, 0.03, bar * 0.92);
		g = mix(g, 0.04, bar * 0.92);
		b = mix(b, 0.06, bar * 0.92);
	} else {
		const tSky = smoothstep(0.12, 0.88, v);
		const sr = mix(0.38, 0.94, tSky);
		const sg = mix(0.65, 0.76, tSky);
		const sb = mix(0.96, 0.54, tSky);
		const sun = 1 - smoothstep(0.08, 0.24, Math.hypot(u - 0.76, v - 0.74));
		const meadow = smoothstep(0.50, 0.56, v);
		const gr = mix(0.18, 0.96, sun);
		const gg = mix(0.50, 0.62, sun);
		const gb = mix(0.22, 0.16, sun);
		r = mix(sr, gr, meadow);
		g = mix(sg, gg, meadow);
		b = mix(sb, gb, meadow);
		const fx = (((px + 11) % 34) + 34) % 34 - 17;
		const fy = (((py + 7) % 34) + 34) % 34 - 17;
		const flower = (1 - smoothstep(2.6, 4.6, Math.hypot(fx, fy))) * meadow * 0.9;
		const pink = (Math.floor(px / 34) & 1) === 0;
		r = mix(r, pink ? 0.98 : 0.96, flower);
		g = mix(g, pink ? 0.48 : 0.97, flower);
		b = mix(b, pink ? 0.62 : 1.0, flower);
	}

	// Crisp dark vertical split line so bevel refraction visibly bends it!
	const div = smoothstep(1.5, 4.2, Math.abs(px - w * 0.5));
	out[0] = mix(0.02, r, div);
	out[1] = mix(0.025, g, div);
	out[2] = mix(0.035, b, div);
}

// Exact Snell refraction helper (IOR 1.5, eta = 1/1.5, viewDir = (0,0,1)).
function refractXY(nx: number, ny: number, nz: number, eta: number): [number, number] {
	// I = (0,0,-1) or (0,0,1) matching GLSL refract(vec3(0,0,1), n, eta)
	const dotNI = nz;
	const k = 1 - eta * eta * (1 - dotNI * dotNI);
	if (k < 0) return [0, 0];
	const scale = -(eta * dotNI + Math.sqrt(k));
	return [scale * nx, scale * ny];
}

function drawIcon(
	cr: any,
	icon: ShapeGeom['icon'],
	cx: number,
	cy: number,
	size: number,
	color: [number, number, number, number]
): void {
	if (!icon || !cr) return;
	cr.save();
	cr.setSourceRGBA(color[0], color[1], color[2], color[3]);
	cr.setLineWidth(Math.max(2.0, size * 0.11));
	cr.setLineCap(1);
	cr.setLineJoin(1);
	const s = size * 0.44;
	switch (icon) {
		case 'home':
			cr.moveTo(cx - s, cy - s * 0.05);
			cr.lineTo(cx, cy - s * 0.92);
			cr.lineTo(cx + s, cy - s * 0.05);
			cr.moveTo(cx - s * 0.72, cy - s * 0.05);
			cr.lineTo(cx - s * 0.72, cy + s * 0.85);
			cr.lineTo(cx + s * 0.72, cy + s * 0.85);
			cr.lineTo(cx + s * 0.72, cy - s * 0.05);
			cr.moveTo(cx - s * 0.24, cy + s * 0.85);
			cr.lineTo(cx - s * 0.24, cy + s * 0.28);
			cr.lineTo(cx + s * 0.24, cy + s * 0.28);
			cr.lineTo(cx + s * 0.24, cy + s * 0.85);
			cr.stroke();
			break;
		case 'search':
			cr.arc(cx - s * 0.14, cy - s * 0.14, s * 0.58, 0, Math.PI * 2);
			cr.stroke();
			cr.moveTo(cx + s * 0.28, cy + s * 0.28);
			cr.lineTo(cx + s * 0.86, cy + s * 0.86);
			cr.stroke();
			break;
		case 'chat':
			cr.moveTo(cx - s * 0.72, cy - s * 0.62);
			cr.lineTo(cx + s * 0.72, cy - s * 0.62);
			cr.lineTo(cx + s * 0.72, cy + s * 0.34);
			cr.lineTo(cx - s * 0.18, cy + s * 0.34);
			cr.lineTo(cx - s * 0.72, cy + s * 0.80);
			cr.closePath();
			cr.stroke();
			break;
		case 'bell':
			cr.arc(cx, cy - s * 0.16, s * 0.54, Math.PI, 0);
			cr.lineTo(cx + s * 0.72, cy + s * 0.48);
			cr.lineTo(cx - s * 0.72, cy + s * 0.48);
			cr.closePath();
			cr.stroke();
			cr.arc(cx, cy + s * 0.68, s * 0.18, 0, Math.PI * 2);
			cr.fill();
			break;
		case 'plus':
			cr.moveTo(cx - s * 0.72, cy);
			cr.lineTo(cx + s * 0.72, cy);
			cr.moveTo(cx, cy - s * 0.72);
			cr.lineTo(cx, cy + s * 0.72);
			cr.stroke();
			break;
		case 'prev':
			cr.moveTo(cx - s * 0.55, cy - s * 0.58);
			cr.lineTo(cx - s * 0.55, cy + s * 0.58);
			cr.stroke();
			cr.moveTo(cx + s * 0.58, cy - s * 0.58);
			cr.lineTo(cx - s * 0.34, cy);
			cr.lineTo(cx + s * 0.58, cy + s * 0.58);
			cr.closePath();
			cr.fill();
			break;
		case 'next':
			cr.moveTo(cx + s * 0.55, cy - s * 0.58);
			cr.lineTo(cx + s * 0.55, cy + s * 0.58);
			cr.stroke();
			cr.moveTo(cx - s * 0.58, cy - s * 0.58);
			cr.lineTo(cx + s * 0.34, cy);
			cr.lineTo(cx - s * 0.58, cy + s * 0.58);
			cr.closePath();
			cr.fill();
			break;
		case 'play':
			cr.moveTo(cx - s * 0.44, cy - s * 0.66);
			cr.lineTo(cx + s * 0.66, cy);
			cr.lineTo(cx - s * 0.44, cy + s * 0.66);
			cr.closePath();
			cr.fill();
			break;
		case 'pause':
			cr.rectangle(cx - s * 0.50, cy - s * 0.62, s * 0.34, s * 1.24);
			cr.rectangle(cx + s * 0.16, cy - s * 0.62, s * 0.34, s * 1.24);
			cr.fill();
			break;
	}
	cr.restore();
}

export interface MaterialGlassStageController {
	widget: any;
	setScene(scene: MaterialGlassScene): void;
	setBackdrop(backdrop: MaterialGlassBackdrop): void;
	selectTab(idx: number): void;
	triggerFab(): void;
	togglePlay(): void;
	getState(): { scene: MaterialGlassScene; backdrop: MaterialGlassBackdrop; activeTab: number; playing: boolean; fabExpanded: boolean };
	dispose(): void;
}

export function createMaterialGlassStageWidget(): MaterialGlassStageController {
	let scene: MaterialGlassScene = 'toolbar';
	let backdrop: MaterialGlassBackdrop = 'scene';
	let activeTab = 0;
	let playing = true;
	let fabExpanded = false;
	let pressedIdx = -1;

	const tabSpring: SpringState = { value: 0, velocity: 0 };
	const tabTravel: SpringState = { value: 0, velocity: 0 };
	const fabSpring: SpringState = { value: 0, velocity: 0 };
	// 0 = paused (side buttons tucked behind play), 1 = playing (side buttons emerged!)
	const expansionSpring: SpringState = { value: 1, velocity: 0 };
	const playTintSpring: SpringState = { value: 1, velocity: 0 };
	const pressActors: SpringState[] = Array.from({ length: 5 }, () => ({ value: 0, velocity: 0 }));
	const pressReactors: SpringState[] = Array.from({ length: 5 }, () => ({ value: 0, velocity: 0 }));
	const pressCorners: SpringState[] = Array.from({ length: 5 }, () => ({ value: 0, velocity: 0 }));
	let releasePending = false;

	let widget: any = null;
	let tickId = 0;
	let lastUs = 0;
	let cachedTex: any = null;
	let dirty = true;
	let lastW = 0;
	let lastH = 0;
	let rgbaBuf = new Uint8Array(0);

	const computeShapes = (w: number, h: number): { glass: ShapeGeom[]; icons: ShapeGeom[]; bevel: number; extrusion: number } => {
		const cfg = DEFAULT_CFG;
		const cy = h * 0.5;
		const tintDark: [number, number, number, number] = [0.09, 0.14, 0.19, 0.58];
		const tintPrimary: [number, number, number, number] = [0.66, 0.89, 0.84, 0.80];
		const iconLight: [number, number, number, number] = [0.95, 0.98, 0.97, 0.96];
		const iconDark: [number, number, number, number] = [0.06, 0.22, 0.20, 0.98];

		if (scene === 'media') {
			// Exact 1:1 GlassMediaControls.kt choreography from a single `expansion` driver!
			const pillH = Math.min(96, h * 0.56);
			const [bevel, extrusion] = interp2(cfg.bevelAnchors, pillH);
			const expansion = clamp(expansionSpring.value, -0.15, 1.25);
			const eClamped = clamp(expansion, 0, 1);
			const collapse = 1 - eClamped;
			const shrink = clamp((collapse - 0.35) / 0.65, 0, 1);
			const sideScale = Math.max(0.01, 1 - shrink);
			const sideIconAlpha = clamp(1 - collapse / 0.2, 0, 1);
			const travel = clamp(4 * eClamped * collapse, 0, 1);
			const mergeRadius = 60 * travel;

			const sideW = 64;
			const playW = 128;
			const gap = 8;
			const center = w * 0.5;
			const scale = cfg.pressScale;

			const sideGrowL = sideW * (scale - 1) * pressActors[0].value;
			const playGrow = playW * (scale - 1) * pressActors[1].value;
			const sideGrowR = sideW * (scale - 1) * pressActors[2].value;

			const curSideLW = Math.max(24, (sideW + sideGrowL - (cfg.neighborShove ? playGrow * 0.5 * pressReactors[1].value : 0)) * sideScale);
			const curPlayW = Math.max(60, playW + playGrow - (cfg.neighborShove ? (sideGrowL * pressReactors[0].value + sideGrowR * pressReactors[2].value) : 0));
			const curSideRW = Math.max(24, (sideW + sideGrowR - (cfg.neighborShove ? playGrow * 0.5 * pressReactors[1].value : 0)) * sideScale);
			const curSideH = pillH * sideScale;

			// Side buttons slide straight out from behind the play button's center!
			const outOffsetL = (curPlayW * 0.5 + gap + sideW * 0.5) * expansion;
			const outOffsetR = (curPlayW * 0.5 + gap + sideW * 0.5) * expansion;
			const leftCx = center - outOffsetL;
			const rightCx = center + outOffsetR;

			const playRestR = mix(pillH * 0.5, 24, eClamped);
			const pressR = interp1(cfg.pressCornerAnchors, pillH);
			const playR = playRestR + (pressR - playRestR) * pressCorners[1].value;

			const pt = clamp(playTintSpring.value, 0, 1);
			const playTint: [number, number, number, number] = [
				mix(tintDark[0], tintPrimary[0], pt),
				mix(tintDark[1], tintPrimary[1], pt),
				mix(tintDark[2], tintPrimary[2], pt),
				mix(0.68, 0.84, pt)
			];
			const playIconCol: [number, number, number, number] = [
				mix(iconLight[0], iconDark[0], pt),
				mix(iconLight[1], iconDark[1], pt),
				mix(iconLight[2], iconDark[2], pt),
				1
			];

			const glass: ShapeGeom[] = [];
			const icons: ShapeGeom[] = [];
			if (sideScale > 0.04) {
				glass.push({
					cx: leftCx, cy, hw: curSideLW * 0.5, hh: curSideH * 0.5,
					r: Math.min(curSideLW, curSideH) * 0.5 + (pressR - curSideH * 0.5) * pressCorners[0].value,
					tint: tintDark, merge: mergeRadius
				});
			}
			glass.push({
				cx: center, cy, hw: curPlayW * 0.5, hh: pillH * 0.5,
				r: playR,
				tint: playTint, merge: mergeRadius
			});
			if (sideScale > 0.04) {
				glass.push({
					cx: rightCx, cy, hw: curSideRW * 0.5, hh: curSideH * 0.5,
					r: Math.min(curSideRW, curSideH) * 0.5 + (pressR - curSideH * 0.5) * pressCorners[2].value,
					tint: tintDark, merge: mergeRadius
				});
			}

			if (sideIconAlpha > 0.02) {
				icons.push({
					cx: leftCx, cy, hw: 0, hh: 0, r: 0, tint: [0, 0, 0, 0], merge: 0,
					icon: 'prev', iconColor: [iconLight[0], iconLight[1], iconLight[2], sideIconAlpha]
				});
				icons.push({
					cx: rightCx, cy, hw: 0, hh: 0, r: 0, tint: [0, 0, 0, 0], merge: 0,
					icon: 'next', iconColor: [iconLight[0], iconLight[1], iconLight[2], sideIconAlpha]
				});
			}
			icons.push({
				cx: center, cy, hw: 0, hh: 0, r: 0, tint: [0, 0, 0, 0], merge: 0,
				icon: playing ? 'pause' : 'play', iconColor: playIconCol
			});

			return { glass, icons, bevel: bevel || 20, extrusion: extrusion || 6 };
		}

		// Toolbar + FAB scene (exact match to user's reference video frame!)
		const barH = 68;
		const barW = 280;
		const fabSize = 62;
		const gap = 14 + fabSpring.value * 10;
		const total = barW + gap + fabSize;
		const startX = (w - total) * 0.5;
		const barCx = startX + barW * 0.5;
		const fabCx = startX + barW + gap + fabSize * 0.5;
		const [bevel, extrusion] = interp2(cfg.bevelAnchors, fabSize);
		const mergeBell = travelMerge(cfg.travelRadius, fabSpring.value);
		const fabRestR = 19 + (fabSize * 0.5 - 19) * fabSpring.value;
		const fabPressR = interp1(cfg.pressCornerAnchors, fabSize);
		const fabScale = 1 + (cfg.pressScale - 1) * pressActors[4].value;

		const tabW = barW / 4;
		const activeCx = startX + tabW * (tabSpring.value + 0.5);
		const activeScale = 1 + (cfg.pressScale - 1) * pressActors[activeTab].value;
		const activeR = 29 + (interp1(cfg.pressCornerAnchors, 58) - 29) * pressCorners[activeTab].value;

		const icons: ShapeGeom[] = [];
		const iconNames: Array<ShapeGeom['icon']> = ['home', 'search', 'chat', 'bell'];
		for (let i = 0; i < 4; i++) {
			icons.push({
				cx: i === activeTab ? activeCx : startX + tabW * (i + 0.5),
				cy, hw: 0, hh: 0, r: 0, tint: [0, 0, 0, 0], merge: 0,
				icon: iconNames[i],
				iconColor: i === activeTab ? iconDark : iconLight
			});
		}
		icons.push({
			cx: fabCx, cy, hw: 0, hh: 0, r: 0, tint: [0, 0, 0, 0], merge: 0,
			icon: 'plus', iconColor: iconDark
		});

		const glass: ShapeGeom[] = [
			{ cx: barCx, cy, hw: barW * 0.5, hh: barH * 0.5, r: barH * 0.5, tint: tintDark, merge: mergeBell },
			{ cx: fabCx, cy, hw: fabSize * 0.5 * fabScale, hh: fabSize * 0.5 * fabScale, r: fabRestR + (fabPressR - fabRestR) * pressCorners[4].value, tint: tintPrimary, merge: mergeBell }
		];
		return { glass, icons, bevel: bevel || 14, extrusion: extrusion || 4.5 };
	};

	const renderTexture = (w: number, h: number, glass: ShapeGeom[], bevel: number, extrusion: number): any => {
		const need = w * h * 4;
		if (rgbaBuf.length !== need) rgbaBuf = new Uint8Array(need);
		const bg: [number, number, number] = [0, 0, 0];
		const rc: [number, number, number] = [0, 0, 0];
		const gc: [number, number, number] = [0, 0, 0];
		const bc: [number, number, number] = [0, 0, 0];
		const nShapes = glass.length;
		const eta = 1 / 1.5;
		const strength = DEFAULT_CFG.refraction * 100;
		const aberration = DEFAULT_CFG.dispersion * 100;
		const lx = 0.70710678;
		const ly = 0.70710678;

		// Helper: sceneSDF only (fast)
		const sdfOnly = (px: number, py: number): number => {
			let d = -1e5;
			let nearest = -1e5;
			let nearestK = 0;
			for (let i = 0; i < nShapes; i++) {
				const s = glass[i];
				const di = sdRoundedRect(px - s.cx, py - s.cy, s.hw, s.hh, s.r);
				const k = s.merge > nearestK ? s.merge : nearestK;
				d = smoothUnion(d, di, k);
				if (di > nearest) {
					nearest = di;
					nearestK = s.merge;
				}
			}
			return d;
		};

		const heightAt = (px: number, py: number): number => {
			const t = clamp(sdfOnly(px, py) / Math.max(bevel, 1), 0, 1);
			const om = 1 - t;
			return extrusion * Math.sqrt(Math.max(0, 1 - om * om));
		};

		let p = 0;
		for (let y = 0; y < h; y++) {
			const py = y + 0.5;
			for (let x = 0; x < w; x++) {
				const px = x + 0.5;
				evalBackdrop(px, py, w, h, backdrop, bg);

				// sceneSDFTint (exact GlassShader.kt blend across smoothUnion seam)
				let d = -1e5;
				let nearest = -1e5;
				let nearestK = 0;
				let tr = 0, tg = 0, tb = 0, ta = 0;
				for (let i = 0; i < nShapes; i++) {
					const s = glass[i];
					const di = sdRoundedRect(px - s.cx, py - s.cy, s.hw, s.hh, s.r);
					const k = s.merge > nearestK ? s.merge : nearestK;
					const blend = k <= 0 ? (d > di ? 1 : 0) : clamp(0.5 + (0.5 * (d - di)) / k, 0, 1);
					tr = mix(s.tint[0], tr, blend);
					tg = mix(s.tint[1], tg, blend);
					tb = mix(s.tint[2], tb, blend);
					ta = mix(s.tint[3], ta, blend);
					d = smoothUnion(d, di, k);
					if (di > nearest) {
						nearest = di;
						nearestK = s.merge;
					}
				}

				const mask = smoothstep(-1, 1, d);
				if (mask <= 0.001) {
					rgbaBuf[p++] = (clamp(bg[0], 0, 1) * 255) | 0;
					rgbaBuf[p++] = (clamp(bg[1], 0, 1) * 255) | 0;
					rgbaBuf[p++] = (clamp(bg[2], 0, 1) * 255) | 0;
					rgbaBuf[p++] = 255;
					continue;
				}

				let lr: number, lg: number, lb: number;
				if (d > bevel + 2) {
					lr = mix(bg[0], tr, ta);
					lg = mix(bg[1], tg, ta);
					lb = mix(bg[2], tb, ta);
				} else {
					const eps = 2;
					const hL = heightAt(px - eps, py);
					const hR = heightAt(px + eps, py);
					const hD = heightAt(px, py - eps);
					const hU = heightAt(px, py + eps);
					const vx = hL - hR;
					const vy = hD - hU;
					const vz = 2 * eps;
					const invLen = 1 / Math.hypot(vx, vy, vz);
					const nx = vx * invLen;
					const ny = vy * invLen;
					const nz = vz * invLen;

					const [rx, ry] = refractXY(nx, ny, nz, eta);
					const ox = rx * strength;
					const oy = ry * strength;
					const ax = rx * aberration;
					const ay = ry * aberration;

					evalBackdrop(px + ox + ax, py + oy + ay, w, h, backdrop, rc);
					evalBackdrop(px + ox, py + oy, w, h, backdrop, gc);
					evalBackdrop(px + ox - ax, py + oy - ay, w, h, backdrop, bc);

					lr = mix(rc[0], tr, ta);
					lg = mix(gc[1], tg, ta);
					lb = mix(bc[2], tb, ta);

					// Exact 45° mirrored directional Fresnel rim lighting (GlassShader.kt)
					const fresnel = Math.max(0, 1 - nz);
					const rlen = Math.hypot(nx + 1e-5, ny);
					const axis = ((nx + 1e-5) / rlen) * lx + (ny / rlen) * ly;
					const a2 = axis * axis;
					const directional = a2 * a2;
					const rim = fresnel * (0.15 + 0.85 * directional);
					lr = clamp(lr + rim, 0, 1);
					lg = clamp(lg + rim, 0, 1);
					lb = clamp(lb + rim, 0, 1);
				}

				rgbaBuf[p++] = (clamp(mix(bg[0], lr, mask), 0, 1) * 255) | 0;
				rgbaBuf[p++] = (clamp(mix(bg[1], lg, mask), 0, 1) * 255) | 0;
				rgbaBuf[p++] = (clamp(mix(bg[2], lb, mask), 0, 1) * 255) | 0;
				rgbaBuf[p++] = 255;
			}
		}

		const bytes = GLib.Bytes.new(rgbaBuf);
		return Gdk.MemoryTexture.new(w, h, Gdk.MemoryFormat.R8G8B8A8, bytes, w * 4);
	};

	const stepAll = (dt: number): boolean => {
		const cfg = DEFAULT_CFG;
		let done = true;
		if (!stepSpringVal(tabSpring, activeTab, dt, 260, 0.72)) done = false;
		if (!stepSpringVal(tabTravel, Math.min(1, Math.abs(tabSpring.velocity) * 0.08), dt, 220, 0.75)) done = false;
		if (!stepSpringVal(fabSpring, fabExpanded ? 1 : 0, dt, cfg.outSpring.stiffness, cfg.outSpring.dampingRatio)) done = false;
		// Playful bouncy out (0.7), calm non-bouncy in (1.0), matching GlassMediaControls.kt!
		if (!stepSpringVal(expansionSpring, playing ? 1 : 0, dt, 220, playing ? 0.65 : 1.0)) done = false;
		if (!stepSpringVal(playTintSpring, playing ? 1 : 0, dt, 380, 0.9)) done = false;
		if (releasePending && pressedIdx >= 0 && pressActors[pressedIdx].value >= 0.75) {
			pressedIdx = -1;
			releasePending = false;
		}
		for (let i = 0; i < 5; i++) {
			const isP = i === pressedIdx ? 1 : 0;
			if (!stepSpringVal(pressActors[i], isP, dt, cfg.actorSpring.stiffness, cfg.actorSpring.dampingRatio)) done = false;
			if (!stepSpringVal(pressReactors[i], isP, dt, cfg.reactorSpring.stiffness, cfg.reactorSpring.dampingRatio)) done = false;
			if (!stepSpringVal(pressCorners[i], isP, dt, cfg.cornerSpring.stiffness, cfg.cornerSpring.dampingRatio)) done = false;
		}
		dirty = true;
		return !done;
	};

	const stopTick = () => {
		if (tickId !== 0 && widget) {
			try { widget.remove_tick_callback(tickId); } catch {}
			tickId = 0;
		}
		lastUs = 0;
	};

	const ensureTick = () => {
		if (tickId !== 0 || !widget || typeof widget.add_tick_callback !== 'function') return;
		tickId = widget.add_tick_callback((_w: any, clock: any) => {
			const nowUs = clock?.get_frame_time?.() ?? 0;
			const dt = lastUs > 0 && nowUs > lastUs ? Math.min(0.04, (nowUs - lastUs) / 1e6) : 1 / 60;
			lastUs = nowUs;
			const moving = stepAll(dt);
			widget.queue_draw?.();
			if (!moving) {
				stopTick();
				return false;
			}
			return true;
		});
	};

	const GlassWidgetClass = GObject.registerClass(
		{ GTypeName: `SauceMaterialGlassStageWidget_${Date.now().toString(36)}` },
		class extends Gtk.Widget {
			vfunc_snapshot(snapshot: any) {
				const self = this as any;
				const w = Math.max(1, Math.round(self.get_width?.() ?? 460));
				const h = Math.max(1, Math.round(self.get_height?.() ?? 170));
				const { glass, icons, bevel, extrusion } = computeShapes(w, h);
				if (dirty || !cachedTex || w !== lastW || h !== lastH) {
					cachedTex = renderTexture(w, h, glass, bevel, extrusion);
					lastW = w;
					lastH = h;
					dirty = false;
				}
				const rect = new Graphene.Rect();
				rect.init(0, 0, w, h);
				snapshot.append_texture(cachedTex, rect);

				// Draw active sliding capsule pill + crisp vector icons directly on top via Cairo
				const cr = snapshot.append_cairo(rect);
				if (cr) {
					if (scene === 'toolbar') {
						const barW = 280;
						const fabSize = 62;
						const gap = 14 + fabSpring.value * 10;
						const startX = (w - (barW + gap + fabSize)) * 0.5;
						const tabW = barW / 4;
						const acx = startX + tabW * (tabSpring.value + 0.5);
						const acy = h * 0.5;
						const ascale = 1 + (DEFAULT_CFG.pressScale - 1) * pressActors[activeTab].value;
						const rw = 34 * ascale;
						const rh = 29 * ascale;
						const rr = Math.min(rw, rh) * (1 - 0.35 * pressCorners[activeTab].value);
						cr.save();
						cr.setSourceRGBA(0.66, 0.89, 0.84, 0.94);
						cr.newSubPath();
						cr.arc(acx + rw - rr, acy - rh + rr, rr, -Math.PI / 2, 0);
						cr.arc(acx + rw - rr, acy + rh - rr, rr, 0, Math.PI / 2);
						cr.arc(acx - rw + rr, acy + rh - rr, rr, Math.PI / 2, Math.PI);
						cr.arc(acx - rw + rr, acy - rh + rr, rr, Math.PI, Math.PI * 1.5);
						cr.closePath();
						cr.fill();
						cr.restore();
					}
					for (const s of icons) {
						if (s.icon && s.iconColor) {
							drawIcon(cr, s.icon, s.cx, s.cy, s.icon === 'plus' ? 28 : 26, s.iconColor);
						}
					}
				}
			}
		}
	);

	widget = new GlassWidgetClass();
	widget.set_size_request(460, 170);
	widget.set_hexpand(true);
	widget.set_vexpand(true);

	const hitTest = (x: number): number => {
		const w = Math.max(1, widget.get_width?.() ?? 460);
		if (scene === 'media') {
			const center = w * 0.5;
			if (!playing || expansionSpring.value < 0.35) return 1;
			if (x < center - 68) return 0;
			if (x > center + 68) return 2;
			return 1;
		}
		const barW = 280;
		const fabSize = 62;
		const gap = 14 + fabSpring.value * 10;
		const x0 = (w - (barW + gap + fabSize)) * 0.5;
		if (x >= x0 + barW + gap * 0.5) return 4;
		return clamp(Math.floor(((x - x0) / barW) * 4), 0, 3);
	};

	const click = new Gtk.GestureClick();
	click.connect('pressed', (_g: any, _n: number, x: number) => {
		releasePending = false;
		pressedIdx = hitTest(x);
		if (scene === 'toolbar') {
			if (pressedIdx === 4) fabExpanded = !fabExpanded;
			else activeTab = pressedIdx;
		} else if (pressedIdx === 1) {
			playing = !playing;
		}
		dirty = true;
		ensureTick();
		widget.queue_draw();
	});
	click.connect('released', () => {
		if (pressedIdx >= 0 && pressActors[pressedIdx].value >= 0.75) {
			pressedIdx = -1;
			releasePending = false;
		} else {
			releasePending = true;
		}
		ensureTick();
	});
	click.connect('stopped', () => {
		pressedIdx = -1;
		releasePending = false;
		ensureTick();
	});
	widget.add_controller(click);

	return {
		widget,
		setScene(next: MaterialGlassScene) {
			scene = next;
			dirty = true;
			widget.queue_draw();
		},
		setBackdrop(next: MaterialGlassBackdrop) {
			backdrop = next;
			dirty = true;
			widget.queue_draw();
		},
		selectTab(idx: number) {
			activeTab = clamp(idx, 0, 3);
			dirty = true;
			ensureTick();
		},
		triggerFab() {
			fabExpanded = !fabExpanded;
			dirty = true;
			ensureTick();
		},
		togglePlay() {
			playing = !playing;
			dirty = true;
			ensureTick();
		},
		getState() {
			return { scene, backdrop, activeTab, playing, fabExpanded };
		},
		dispose() {
			stopTick();
			try { widget.remove_controller(click); } catch {}
		}
	};
}
