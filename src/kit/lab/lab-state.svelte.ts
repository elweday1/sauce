import type { EdgeName } from '#ui/surface';
import { desktopStyle } from '#ui/theme';
import type { ThemeMode } from '#host/theme-compiler';
import {
	applyPopupAnimPreset,
	POPUP_ANIM_PRESETS,
	readCurrentPopupAnimPreset,
	type PopupAnimPreset
} from './niri-popup-anim.ts';
import { applyLabTheme, type AppliedLabTheme, type LabThemeId } from './theme-loader.ts';

export type BarEdge = EdgeName;
export type MotionMode = 'smooth' | 'instant';
export type PanelMode = 'xdg' | 'corner';
export type LabTabId = 'palette' | 'displays' | 'telemetry' | 'controls' | 'studio';
export type { PopupAnimPreset };

export interface VirtualMonitor {
	id: string;
	name: string;
	x: number;
	y: number;
	width: number;
	height: number;
	scale: '1' | '1.25' | '1.5' | '2';
	refreshHz: '60' | '120' | '144' | '180';
	rotation: '0' | '90' | '180' | '270';
	vrr: boolean;
	brightness: number;
	primary: boolean;
}

export interface LabNotification {
	id: number;
	app: string;
	icon: string;
	title: string;
	body: string;
	time: string;
	urgent?: boolean;
	unread: boolean;
	replyDraft: string;
}

const INITIAL_NOTIFICATIONS: LabNotification[] = [
	{
		id: 1,
		app: 'Compositor',
		icon: 'deployed_code',
		title: 'LayerShell Surface Synced (ext-background-effect-v1)',
		body: 'Wayland backdrop blur regions and xdg_popup grabs active across all monitors.',
		time: 'now',
		unread: true,
		replyDraft: ''
	},
	{
		id: 2,
		app: 'Messages',
		icon: 'chat',
		title: 'مرحباً بك في اختبارات واجهة النظام المتقدمة',
		body: 'Quick reply test · 日本語テキスト · Mixing RTL & Emoji cleanly 🎧🔥',
		time: '2m',
		unread: true,
		replyDraft: ''
	},
	{
		id: 3,
		app: 'Power Daemon',
		icon: 'battery_charging_80',
		title: 'USB-PD Fast Charge Negotiation',
		body: 'Delivery stabilized at 96W · Thermals nominal (48°C).',
		time: '9m',
		urgent: true,
		unread: false,
		replyDraft: ''
	},
	{
		id: 4,
		app: 'Broken Alert Icon',
		icon: 'totally_broken_notification_icon_xyz',
		title: 'Self-Healing Icon Fallback Active',
		body: 'KitIcon automatically caught wide ligature blowout and swapped cleanly.',
		time: '14m',
		unread: false,
		replyDraft: ''
	}
];

class LabStateStore {
	smokeMode = false;
	themeId = $state<LabThemeId>('glass');
	mode = $state<ThemeMode>('dark');
	popupAnim = $state<PopupAnimPreset>('theme');
	private lastSmoothPopupAnim: PopupAnimPreset =
		POPUP_ANIM_PRESETS.find((p) => p.id !== 'off')?.id ?? 'theme';
	motionMode = $state<MotionMode>('smooth');
	panelMode = $state<PanelMode>('xdg');
	highContrastOverride = $state<boolean | null>(null);
	barEdge = $state<BarEdge>('bottom');
	wallpaperEnabled = $state(true);
	activeTab = $state<LabTabId>('palette');

	get highContrast(): boolean {
		return this.highContrastOverride ?? desktopStyle.highContrast;
	}

	appliedTheme = $state<AppliedLabTheme>({
		id: 'glass',
		label: 'Liquid Glass',
		mode: 'dark',
		blurEnabled: true,
		blurRadius: 14,
		instant: false,
		highContrast: false,
		cssBytes: 0
	});

	// Bar popovers
	leftPopoverOpen = $state(false);
	centerPopoverOpen = $state(false);
	rightPopoverOpen = $state(false);

	// Bento Control Center state
	wifiEnabled = $state(true);
	wifiExpanded = $state(false);
	wifiSsid = $state<'Sauce-5G' | 'Studio-Mesh' | 'Guest-Net'>('Sauce-5G');
	wifiPassword = $state('');
	btEnabled = $state(true);
	nightLight = $state(false);
	dnd = $state(false);
	brightness = $state(82);
	powerProfile = $state<'balanced' | 'performance' | 'saver'>('balanced');
	audioSink = $state<'headphones' | 'speakers' | 'hdmi'>('headphones');

	// Audio & Media Deck state
	volume = $state(68);
	muted = $state(false);
	mediaPlaying = $state(true);
	mediaProgress = $state(99);
	mediaTrackIdx = $state<'0' | '1' | '2'>('0');
	appSpotify = $state(82);
	appBrowser = $state(64);
	appDiscord = $state(90);
	audioBoost = $state(0);

	// Notification Center state
	notifFilter = $state<'all' | 'unread' | 'alerts'>('all');
	notifQuery = $state('');
	notifications = $state<LabNotification[]>(INITIAL_NOTIFICATIONS.map((n) => ({ ...n })));
	private lastClearedNotifications: LabNotification[] | null = null;

	// Workbench Display Studio
	selectedMonitorId = $state('eDP-1');
	monitors = $state<VirtualMonitor[]>([
		{
			id: 'eDP-1',
			name: 'Laptop OLED (eDP-1)',
			x: 60,
			y: 96,
			width: 140,
			height: 92,
			scale: '1.5',
			refreshHz: '180',
			rotation: '0',
			vrr: true,
			brightness: 84,
			primary: true
		},
		{
			id: 'DP-1',
			name: 'Ultrawide (DP-1)',
			x: 212,
			y: 72,
			width: 186,
			height: 82,
			scale: '1',
			refreshHz: '144',
			rotation: '0',
			vrr: true,
			brightness: 92,
			primary: false
		},
		{
			id: 'HDMI-A-1',
			name: 'Vertical Code (HDMI-A-1)',
			x: 410,
			y: 54,
			width: 72,
			height: 122,
			scale: '1',
			refreshHz: '60',
			rotation: '90',
			vrr: false,
			brightness: 70,
			primary: false
		}
	]);

	// Telemetry & XY Shader Pad
	cpuLoad = $state(44);
	gpuLoad = $state(62);
	ramLoad = $state(58);
	cpuHistory = $state<number[]>([28, 34, 31, 40, 38, 46, 52, 49, 43, 45, 41, 44]);
	gpuHistory = $state<number[]>([48, 52, 60, 58, 65, 70, 67, 62, 59, 64, 61, 62]);
	xyX = $state(0.55);
	xyY = $state(0.62);
	canvasPaused = $state(false);
	canvasFps = $state(0);
	barCanvasFps = $state(0);

	// Command Palette & Input Showcase state
	paletteQuery = $state('');
	paletteCategory = $state<'all' | 'system' | 'layout' | 'media'>('all');
	paletteScope = $state<string>('all');
	selectedCommandId = $state('cmd-toggle-blur');

	inputText = $state('niri-workspace-switcher');
	inputSearch = $state('');
	inputPassword = $state('super-secret-pass');
	inputPort = $state('8443');

	// Global Toast
	toastVisible = $state(false);
	toastMessage = $state('');
	toastIcon = $state('info');
	toastActionLabel = $state<string | undefined>(undefined);
	toastActionFn: (() => void) | undefined = undefined;
	private toastTimerId: ReturnType<typeof setTimeout> | null = null;

	// Diagnostics
	iconFallbacks = $state<Record<string, boolean>>({});
	rapidStressSummary = $state('not run');

	syncTheme(): AppliedLabTheme {
		const res = applyLabTheme(
			this.themeId,
			this.mode,
			this.motionMode === 'instant',
			this.highContrast
		);
		this.appliedTheme = res;
		return res;
	}

	setHighContrast(next: boolean): void {
		this.highContrastOverride = next;
		this.syncTheme();
	}

	setTheme(next: LabThemeId): void {
		this.themeId = next;
		this.syncTheme();
	}

	setMode(next: ThemeMode): void {
		this.mode = next;
		this.syncTheme();
	}

	syncPopupAnimFromDisk(): void {
		const cur = readCurrentPopupAnimPreset();
		this.popupAnim = cur;
		if (cur === 'off' || cur === 'instant') {
			this.motionMode = 'instant';
		} else {
			this.lastSmoothPopupAnim = cur;
			this.motionMode = 'smooth';
		}
		this.syncTheme();
	}

	setMotion(next: MotionMode): void {
		this.motionMode = next;
		const targetPreset: PopupAnimPreset =
			next === 'instant' ? 'off' : this.lastSmoothPopupAnim;
		this.popupAnim = targetPreset;
		this.syncTheme();
		if (!this.smokeMode) {
			applyPopupAnimPreset(targetPreset);
		}
	}

	setPopupAnim(next: PopupAnimPreset): void {
		this.popupAnim = next;
		if (next === 'off' || next === 'instant') {
			this.motionMode = 'instant';
		} else {
			this.lastSmoothPopupAnim = next;
			this.motionMode = 'smooth';
		}
		this.syncTheme();
		if (!this.smokeMode) {
			const ok = applyPopupAnimPreset(next);
			const meta = POPUP_ANIM_PRESETS.find((p) => p.id === next);
			this.showToast(
				ok
					? `Popup animation: ${meta?.label ?? next}`
					: `Failed to write Niri popup animation config`,
				{ icon: next === 'off' || next === 'instant' ? 'bolt' : 'animation' }
			);
		}
	}

	cyclePopupAnim(): void {
		const order = POPUP_ANIM_PRESETS.map((p) => p.id);
		const idx = order.indexOf(this.popupAnim);
		const next = order[(idx + 1) % Math.max(1, order.length)] ?? 'theme';
		this.setPopupAnim(next);
	}

	setPanelMode(next: PanelMode): void {
		this.leftPopoverOpen = false;
		this.centerPopoverOpen = false;
		this.rightPopoverOpen = false;
		this.panelMode = next;
	}

	openCornerPanel(which: 'left' | 'center' | 'right'): void {
		const nextLeft = which === 'left' ? !this.leftPopoverOpen : false;
		const nextCenter = which === 'center' ? !this.centerPopoverOpen : false;
		const nextRight = which === 'right' ? !this.rightPopoverOpen : false;
		this.leftPopoverOpen = nextLeft;
		this.centerPopoverOpen = nextCenter;
		this.rightPopoverOpen = nextRight;
	}

	setBarEdge(edge: BarEdge): void {
		this.leftPopoverOpen = false;
		this.centerPopoverOpen = false;
		this.rightPopoverOpen = false;
		this.barEdge = edge;
	}

	triggerAudioBurst(): void {
		this.audioBoost = 1.0;
	}

	recordIconFallback(key: string, used: boolean): void {
		if (this.iconFallbacks[key] === used) return;
		this.iconFallbacks = { ...this.iconFallbacks, [key]: used };
	}

	showToast(
		message: string,
		options?: { icon?: string; actionLabel?: string; onAction?: () => void; durationMs?: number }
	): void {
		if (this.toastTimerId !== null) {
			clearTimeout(this.toastTimerId);
			this.toastTimerId = null;
		}
		this.toastMessage = message;
		this.toastIcon = options?.icon ?? 'check_circle';
		this.toastActionLabel = options?.actionLabel;
		this.toastActionFn = options?.onAction;
		this.toastVisible = true;
		const ms = options?.durationMs ?? 4200;
		this.toastTimerId = setTimeout(() => {
			this.toastTimerId = null;
			this.toastVisible = false;
		}, ms);
	}

	dismissToast(): void {
		if (this.toastTimerId !== null) {
			clearTimeout(this.toastTimerId);
			this.toastTimerId = null;
		}
		this.toastVisible = false;
	}

	dismissNotification(id: number): void {
		this.lastClearedNotifications = this.notifications.map((n) => ({ ...n }));
		this.notifications = this.notifications.filter((n) => n.id !== id);
		this.showToast('Notification dismissed', {
			icon: 'notifications_off',
			actionLabel: 'Undo',
			onAction: () => {
				if (this.lastClearedNotifications) {
					this.notifications = this.lastClearedNotifications;
					this.lastClearedNotifications = null;
					this.dismissToast();
				}
			}
		});
	}

	clearAllNotifications(): void {
		if (this.notifications.length === 0) return;
		this.lastClearedNotifications = this.notifications.map((n) => ({ ...n }));
		this.notifications = [];
		this.showToast(`Cleared ${this.lastClearedNotifications.length} notifications`, {
			icon: 'clear_all',
			actionLabel: 'Undo',
			onAction: () => {
				if (this.lastClearedNotifications) {
					this.notifications = this.lastClearedNotifications;
					this.lastClearedNotifications = null;
					this.dismissToast();
				}
			}
		});
	}

	resetNotifications(): void {
		this.notifications = INITIAL_NOTIFICATIONS.map((n) => ({ ...n }));
	}

	pushTelemetrySample(): void {
		const nextCpu = Math.max(12, Math.min(96, Math.round(this.cpuLoad + (Math.random() - 0.48) * 14)));
		const nextGpu = Math.max(16, Math.min(98, Math.round(this.gpuLoad + (Math.random() - 0.48) * 16)));
		const nextRam = Math.max(30, Math.min(92, Math.round(this.ramLoad + (Math.random() - 0.5) * 4)));
		this.cpuLoad = nextCpu;
		this.gpuLoad = nextGpu;
		this.ramLoad = nextRam;
		this.cpuHistory = [...this.cpuHistory.slice(-19), nextCpu];
		this.gpuHistory = [...this.gpuHistory.slice(-19), nextGpu];
	}
}

export const labState = new LabStateStore();
