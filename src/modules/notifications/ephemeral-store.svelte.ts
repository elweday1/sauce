/**
 * Unified Ephemeral Surface Store (`src/modules/notifications/ephemeral-store.svelte.ts`).
 *
 * Powers all transient & modal event-driven UI surfaces inside the `notifications` UI Host
 * using the unified `#host` event API (`ctx.on(topic, (data, ev) => ..., { hook?: true })`):
 * - `toast` — unified bottom-center ephemeral pill (meters, toggles, media, action/undo feedback;
 *             click-through when passive, interactive when `action` is present)
 * - `flash` — hearing-accessibility screen-edge visual alert flash
 * - `preview` — interactive draggable floating preview card (screenshots, downloads, USB drives)
 * - `prompt` — persistent exclusive-keyboard modal (Polkit auth, Bluetooth PIN; never persisted)
 */

import type { EventHandle, ModuleContext } from '#host';
import { getStateDir, JsonStore } from '#sys/storage';
import { getLayerOverride } from '#ui';

export interface ToastAction {
	readonly label: string;
	readonly onActivate: () => void;
}

export interface ToastPayload extends Record<string, unknown> {
	readonly id?: string;
	readonly source?: string;
	readonly kind?: 'meter' | 'info' | 'media' | 'feedback' | 'live';
	readonly level?: 'info' | 'success' | 'warn' | 'error';
	readonly icon?: string;
	/** Primary title (alias: `label`). */
	readonly title?: string;
	/** Alias for `title` (used by meter/toggle emitters). */
	readonly label?: string;
	/** Secondary line (alias: `subtitle`). */
	readonly body?: string;
	readonly subtitle?: string;
	readonly artPath?: string | null;
	readonly value?: number;
	readonly maxValue?: number;
	readonly displayText?: string;
	readonly placeholder?: string;
	readonly bands?: readonly number[];
	readonly active?: boolean;
	readonly muted?: boolean;
	readonly danger?: boolean;
	readonly announceText?: string;
	readonly durationMs?: number;
	readonly action?: ToastAction;
}

export interface FlashPayload extends Record<string, unknown> {
	readonly tone?: 'accent' | 'danger';
	readonly force?: boolean;
}

export interface PreviewAction {
	readonly id: string;
	readonly label: string;
	readonly icon: string;
	readonly tooltip?: string;
	readonly primary?: boolean;
	readonly onActivate: () => void | Promise<void>;
}

export interface PreviewPayload extends Record<string, unknown> {
	readonly id?: string;
	readonly source?: string;
	readonly title: string;
	readonly detail?: string;
	readonly statusNote?: string;
	readonly durationMs?: number;
	/** Progress fraction in `[0, 1]`, or `-1` for indeterminate while active. */
	readonly progress?: number;
	/** Keeps the card open without auto-dismissing (e.g. active download/recording). */
	readonly persistent?: boolean;
	/** Shows the Shelve button to tuck the card into the Recents dock stack. */
	readonly shelvable?: boolean;
	/** Lifecycle hint for the card's icon/accent styling. */
	readonly status?: 'active' | 'done' | 'error';
	readonly media?: {
		readonly path: string;
		readonly draggable?: boolean;
		readonly tooltip?: string;
	};
	readonly actions?: readonly PreviewAction[];
	readonly onShelve?: () => void;
	readonly onDismiss?: () => void;
}

export interface PromptAction {
	readonly id: string;
	readonly label: string;
	readonly primary?: boolean;
	readonly onActivate: () => void | Promise<void>;
}

export interface PromptPayload extends Record<string, unknown> {
	readonly id?: string;
	readonly title: string;
	readonly message?: string;
	readonly detail?: string;
	readonly icon?: string;
	readonly identityLabel?: string;
	readonly status?: string;
	readonly statusTone?: 'info' | 'warn' | 'error' | 'success';
	readonly busy?: boolean;
	readonly input?: {
		readonly kind: 'password' | 'text';
		readonly label?: string;
		readonly placeholder?: string;
	};
	readonly actions?: readonly PromptAction[];
	readonly submitLabel?: string;
	readonly cancelLabel?: string;
	readonly onSubmit?: (value: string) => void | Promise<void>;
	readonly onCancel?: () => void;
}

export type AlertSourceStream = 'toast' | 'preview';

export interface AlertSourceRule {
	readonly id: string;
	readonly label: string;
	readonly icon: string;
	readonly stream: AlertSourceStream;
	readonly enabled: boolean;
	readonly durationMs?: number;
	readonly lastSeenMs: number;
}

interface PersistedAlertRules {
	sources: Record<string, AlertSourceRule>;
}

export interface ActiveToastState {
	readonly id: string;
	readonly kind: 'meter' | 'info' | 'media' | 'feedback' | 'live';
	readonly level: 'info' | 'success' | 'warn' | 'error';
	readonly icon: string;
	readonly title: string;
	readonly body?: string;
	readonly artPath?: string | null;
	readonly value: number;
	readonly maxValue: number;
	readonly displayText?: string;
	readonly placeholder?: string;
	readonly bands?: readonly number[];
	readonly active?: boolean;
	readonly muted: boolean;
	readonly danger: boolean;
	readonly announceText?: string;
	readonly interactive: boolean;
	readonly action?: ToastAction;
}

function normalizeStream(raw: string): AlertSourceStream {
	if (raw === 'card' || raw === 'preview') return 'preview';
	return 'toast';
}

function defaultIconForLevel(level: ActiveToastState['level']): string {
	switch (level) {
		case 'success':
			return 'check_circle';
		case 'warn':
			return 'warning';
		case 'error':
			return 'error';
		default:
			return 'info';
	}
}

class EphemeralSurfaceStore {
	ctx = $state.raw<ModuleContext | null>(null);

	// 1. Unified bottom-center Toast / OSD surface (in-place replacement, ignores DND, never persisted)
	toastVisible = $state(false);
	toastSeq = $state(0);
	activeToast = $state<ActiveToastState>({
		id: '',
		kind: 'info',
		level: 'info',
		icon: 'info',
		title: '',
		value: 0,
		maxValue: 100,
		muted: false,
		danger: false,
		interactive: false
	});

	// 2. Visual alert flash (hearing accessibility)
	flashActive = $state(false);
	flashTone = $state<'accent' | 'danger'>('accent');

	// 3. Draggable preview card (screenshots, downloads, removable drives)
	card = $state<PreviewPayload | null>(null);
	cardHovered = $state(false);
	cardPinned = $state(false);
	recentsOrigin = $state<{
		output: string | null;
		rect: { x: number; y: number; width: number; height: number };
	} | null>(null);

	// 4. Persistent exclusive-keyboard prompt modal (Polkit auth, Bluetooth PIN; never saved to history)
	prompt = $state<PromptPayload | null>(null);

	// 5. Runtime-discovered Alert / Toast source policy table (persisted via JsonStore)
	sourceRules = $state<Record<string, AlertSourceRule>>({});
	#rulesStore: JsonStore<PersistedAlertRules> | null = null;

	#toastTimer: ReturnType<typeof setTimeout> | null = null;
	#flashTimer: ReturnType<typeof setTimeout> | null = null;
	#cardTimer: ReturnType<typeof setTimeout> | null = null;

	#activeToastHandle: EventHandle<ToastPayload> | null = null;
	#activePreviewHandle: EventHandle<PreviewPayload> | null = null;
	#activePromptHandle: EventHandle<PromptPayload> | null = null;

	#ensureRulesStore(): JsonStore<PersistedAlertRules> {
		if (!this.#rulesStore) {
			this.#rulesStore = new JsonStore<PersistedAlertRules>({
				path: `${getStateDir('shell')}/alert_rules.json`,
				defaults: { sources: {} },
				debounceMs: 120
			});
			const loaded = this.#rulesStore.current;
			if (loaded?.sources && typeof loaded.sources === 'object') {
				const normalized: Record<string, AlertSourceRule> = {};
				for (const [k, v] of Object.entries(loaded.sources)) {
					if (v && typeof v === 'object') {
						normalized[k] = { ...v, stream: normalizeStream(String(v.stream ?? 'toast')) };
					}
				}
				this.sourceRules = normalized;
			}
		}
		return this.#rulesStore;
	}

	#saveRules(): void {
		try {
			this.#ensureRulesStore().set({ sources: this.sourceRules });
		} catch {
			// ignore headless / read-only state dir
		}
	}

	#recordAndCheckSource(
		id: string | undefined,
		stream: AlertSourceStream,
		label: string,
		icon: string
	): { allowed: boolean; durationMs?: number } {
		const key = (id || '').trim();
		if (!key) return { allowed: true };
		this.#ensureRulesStore();
		const existing = this.sourceRules[key];
		if (!existing) {
			this.sourceRules = {
				...this.sourceRules,
				[key]: {
					id: key,
					label: label || key,
					icon: icon || 'notifications',
					stream,
					enabled: true,
					lastSeenMs: Date.now()
				}
			};
			this.#saveRules();
			return { allowed: true };
		}
		return { allowed: existing.enabled !== false, durationMs: existing.durationMs };
	}

	get sourcesList(): AlertSourceRule[] {
		this.#ensureRulesStore();
		return Object.values(this.sourceRules).sort((a, b) => a.label.localeCompare(b.label));
	}

	setSourceEnabled(id: string, enabled: boolean): boolean {
		this.#ensureRulesStore();
		const key = id.trim();
		if (!key) return false;
		const existing = this.sourceRules[key];
		this.sourceRules = {
			...this.sourceRules,
			[key]: existing
				? { ...existing, enabled }
				: {
						id: key,
						label: key,
						icon: 'tune',
						stream: 'toast',
						enabled,
						lastSeenMs: Date.now()
					}
		};
		this.#saveRules();
		return enabled;
	}

	toggleSource(id: string): boolean {
		this.#ensureRulesStore();
		const cur = this.sourceRules[id]?.enabled !== false;
		return this.setSourceEnabled(id, !cur);
	}

	removeSourceRule(id: string): void {
		this.#ensureRulesStore();
		if (!(id in this.sourceRules)) return;
		const next = { ...this.sourceRules };
		delete next[id];
		this.sourceRules = next;
		this.#saveRules();
	}

	get visualFlashEnabled(): boolean {
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.visualFlash ?? cfg?.['visual-flash'];
		return raw === true || raw === 'true' || raw === 'on';
	}

	get defaultToastTimeoutMs(): number {
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = Number(cfg?.osdTimeoutMs ?? cfg?.['osd-timeout-ms']);
		return Number.isFinite(raw) && raw >= 300 ? Math.min(15_000, Math.round(raw)) : 1900;
	}

	// Legacy property aliases for IPC/status compatibility
	get meterVisible(): boolean {
		return this.toastVisible;
	}
	get meter(): ActiveToastState {
		return this.activeToast;
	}
	get meterTimeoutMs(): number {
		return this.defaultToastTimeoutMs;
	}

	bindContext(ctx: ModuleContext): () => void {
		this.ctx = ctx;

		const ingestTopicDecl = (topic: string, meta: Readonly<Record<string, unknown>>) => {
			const stream: AlertSourceStream | null =
				topic === 'toast' || topic === 'osd' ? 'toast' : topic === 'preview' ? 'preview' : null;
			if (!stream) return;
			const id =
				(typeof meta.id === 'string' && meta.id.trim()) ||
				(typeof meta.source === 'string' && meta.source.trim()) ||
				'';
			if (!id) return;
			this.#recordAndCheckSource(
				id,
				stream,
				typeof meta.label === 'string' && meta.label ? meta.label : id,
				typeof meta.icon === 'string' && meta.icon ? meta.icon : 'tune'
			);
		};

		for (const topic of ['toast', 'osd', 'preview']) {
			for (const entry of ctx.getRegistered?.(topic) ?? []) {
				ingestTopicDecl(entry.topic, entry.meta);
			}
		}

		// Pre-dispatch policy hooks (`ctx.on(..., { hook: true })`)
		const makePolicyHook =
			<T extends Record<string, unknown>>(stream: AlertSourceStream, fallbackIcon: string) =>
			(_data: Readonly<T>, ev: EventHandle<T>) => {
				const d = ev.data as { id?: string; label?: string; title?: string; icon?: string };
				const sourceId = (d.id || ev.source || '').trim();
				const label = d.label || d.title || sourceId || stream;
				const icon = d.icon || fallbackIcon;
				const policy = this.#recordAndCheckSource(sourceId, stream, label, icon);
				if (!policy.allowed) {
					ev.cancel('silenced-by-policy');
					return false;
				}
				if (typeof policy.durationMs === 'number') {
					(ev.data as Record<string, unknown>).durationMs = policy.durationMs;
				}
			};

		const unsubs: Array<() => void> = [
			ctx.on('host:topic-registered', (entry) => ingestTopicDecl(entry.topic, entry.meta)),

			// Policy hooks
			ctx.on<ToastPayload>('toast', makePolicyHook('toast', 'tune'), { hook: true }),
			ctx.on<ToastPayload>('osd', makePolicyHook('toast', 'tune'), { hook: true }),
			ctx.on<PreviewPayload>('preview', makePolicyHook('preview', 'photo_camera'), { hook: true }),

			// Unified lifecycle listeners
			ctx.on<ToastPayload>('toast', (_data, ev) => this.#attachToastHandle(ev)),
			ctx.on<ToastPayload>('osd', (_data, ev) => this.#attachToastHandle(ev)),
			ctx.on<FlashPayload>('flash', (data) => {
				this.triggerFlash(data?.tone === 'danger' ? 'danger' : 'accent', Boolean(data?.force));
			}),
			ctx.on<PreviewPayload>('preview', (_data, ev) => this.#attachPreviewHandle(ev)),
			ctx.on<PromptPayload>('prompt', (_data, ev) => this.#attachPromptHandle(ev)),
			ctx.on('preview:shelved-request', () => {
				this.#emitShelvedList();
			}),
			ctx.on<{ id?: string }>('preview:unshelve', (data) => {
				const id = typeof data?.id === 'string' ? data.id.trim() : '';
				if (!id || !this.#shelvedCardIds.has(id)) return;
				const handle = this.#shelvedHandles.get(id);
				this.#shelvedCardIds.delete(id);
				this.#shelvedHandles.delete(id);
				this.#shelvedData.delete(id);
				this.#emitShelvedList();
				if (handle && !handle.disposed) {
					this.#attachPreviewHandle(handle);
				}
			}),
			ctx.on<{
				output?: string | null;
				rect?: { x: number; y: number; width: number; height: number };
			}>('dock:recents-origin', (data) => {
				if (data?.rect && Number.isFinite(data.rect.x) && Number.isFinite(data.rect.y)) {
					this.recentsOrigin = { output: data.output ?? null, rect: data.rect };
				}
			}),

			// Backwards-compatible legacy aliases for external scripts / IPC
			ctx.on('osd:show', (payload) => {
				if (payload && typeof payload === 'object') this.showToast(payload as ToastPayload);
			}),
			ctx.on('osd:hide', () => this.dismissToast()),
			ctx.on('osd:visual-flash', (payload) => {
				const p = (payload && typeof payload === 'object' ? payload : {}) as FlashPayload;
				this.triggerFlash(p.tone === 'danger' ? 'danger' : 'accent', Boolean(p.force));
			}),
			ctx.on('notifications:critical', () => this.triggerFlash('accent', false)),
			ctx.on('session:locked', (payload) => {
				if (
					payload &&
					typeof payload === 'object' &&
					(payload as { locked?: unknown }).locked === false
				) {
					return;
				}
				this.dismissToast();
				this.dismissCard();
				this.dismissPrompt('session-locked');
			})
		];

		return () => {
			for (const off of unsubs) off();
			if (this.#flashTimer !== null) {
				clearTimeout(this.#flashTimer);
				this.#flashTimer = null;
			}
			this.flashActive = false;
			this.dismissToast();
			this.dismissCard();
			this.dismissPrompt('module-stopped');
			if (this.ctx === ctx) this.ctx = null;
		};
	}

	#attachToastHandle(ev: EventHandle<ToastPayload>): void {
		const prev = this.#activeToastHandle;
		if (prev && prev !== ev && !prev.disposed) {
			prev.dispose('superseded');
		}
		this.#activeToastHandle = ev;
		this.#applyToastData(ev.data, ev.id);
		ev.onUpdate((data) => {
			if (this.#activeToastHandle === ev) {
				this.#applyToastData(data, ev.id);
			}
		});
		ev.onDispose(() => {
			if (this.#activeToastHandle === ev) {
				this.#activeToastHandle = null;
				this.#clearToastVisual();
			}
		});
	}

	#applyToastData(payload: ToastPayload, fallbackId = 'toast'): void {
		const hasNumericValue = typeof payload.value === 'number' && Number.isFinite(payload.value);
		const hasAction = Boolean(payload.action);
		const level: ActiveToastState['level'] =
			payload.level === 'success' || payload.level === 'warn' || payload.level === 'error'
				? payload.level
				: 'info';

		const kind: ActiveToastState['kind'] =
			payload.kind ??
			(payload.artPath
				? 'media'
				: hasNumericValue
					? 'meter'
					: hasAction || payload.body || payload.level
						? 'feedback'
						: 'info');

		const maxVal = payload.maxValue && payload.maxValue > 0 ? payload.maxValue : 100;
		const clampedVal = hasNumericValue
			? Math.max(0, Math.min(maxVal, Math.round(payload.value!)))
			: 100;
		const title = payload.title || payload.label || '';
		const body = payload.body || payload.subtitle || undefined;
		const rawAction = payload.action as
			| (ToastAction & { id?: string; onActivate?: () => void })
			| undefined;
		const resolvedAction: ToastAction | undefined = rawAction?.label
			? typeof rawAction.onActivate === 'function'
				? rawAction
				: {
						label: rawAction.label,
						onActivate: () => {
							const h = this.#activeToastHandle;
							h?.resolve({ action: rawAction.id || rawAction.label });
							this.dismissToast();
						}
					}
			: undefined;
		const interactive = Boolean(resolvedAction);

		const nextId = payload.id || fallbackId;
		const inPlaceLiveUpdate =
			kind === 'live' &&
			this.toastVisible &&
			this.activeToast.kind === 'live' &&
			this.activeToast.id === nextId;

		this.activeToast = {
			id: nextId,
			kind,
			level,
			icon: payload.icon || defaultIconForLevel(level),
			title,
			body,
			artPath: payload.artPath ?? null,
			value: clampedVal,
			maxValue: maxVal,
			displayText: payload.displayText,
			placeholder: payload.placeholder,
			bands: payload.bands,
			active: payload.active,
			muted: Boolean(payload.muted),
			danger: Boolean(payload.danger) || level === 'error',
			announceText: payload.announceText,
			interactive,
			action: resolvedAction
		};
		if (!inPlaceLiveUpdate) {
			this.toastSeq += 1;
		}
		this.toastVisible = true;

		if (this.#toastTimer !== null) {
			clearTimeout(this.#toastTimer);
			this.#toastTimer = null;
		}
		if (payload.durationMs === 0) {
			return;
		}
		const layerTimeout = getLayerOverride('osd.pill')?.timeoutMs;
		const defaultDur =
			typeof layerTimeout === 'number' && layerTimeout > 0
				? layerTimeout
				: kind === 'feedback' || interactive
					? 3600
					: this.defaultToastTimeoutMs;
		const dur =
			typeof payload.durationMs === 'number' && Number.isFinite(payload.durationMs)
				? payload.durationMs
				: defaultDur;
		this.#toastTimer = setTimeout(() => {
			this.#toastTimer = null;
			const handle = this.#activeToastHandle;
			this.#activeToastHandle = null;
			this.toastVisible = false;
			if (handle && !handle.disposed) handle.dispose('timeout');
		}, Math.max(300, dur));
	}

	showToast(payload: ToastPayload): void {
		const policy = this.#recordAndCheckSource(
			payload.id ?? payload.source,
			'toast',
			payload.title || payload.label || payload.id || 'Toast',
			payload.icon || 'notifications'
		);
		if (!policy.allowed) return;
		this.#applyToastData(
			typeof policy.durationMs === 'number' ? { ...payload, durationMs: policy.durationMs } : payload
		);
	}

	showCustomMeter(icon: string, label: string, valueStr?: string): void {
		const parsed = valueStr !== undefined ? Number(valueStr) : NaN;
		if (Number.isFinite(parsed)) {
			const clamped = Math.max(0, Math.min(150, Math.round(parsed)));
			this.showToast({
				kind: 'meter',
				icon: icon || 'tune',
				label: label || 'Level',
				value: clamped,
				maxValue: clamped > 100 ? 150 : 100,
				displayText: `${clamped}%`,
				danger: clamped > 100
			});
		} else {
			this.showToast({
				kind: 'info',
				icon: icon || 'info',
				label: label || 'Notice',
				displayText: valueStr ? `${label} ${valueStr}`.trim() : label || 'Notice'
			});
		}
	}

	#clearToastVisual(): void {
		if (this.#toastTimer !== null) {
			clearTimeout(this.#toastTimer);
			this.#toastTimer = null;
		}
		this.toastVisible = false;
	}

	dismissToast(): void {
		const handle = this.#activeToastHandle;
		this.#activeToastHandle = null;
		this.#clearToastVisual();
		if (handle && !handle.disposed) handle.dispose('dismissed');
	}

	hideMeter(): void {
		this.dismissToast();
	}

	triggerFlash(tone: 'accent' | 'danger' = 'accent', force = false): void {
		if (!force && !this.visualFlashEnabled) return;
		this.flashTone = tone;
		this.flashActive = true;
		if (this.#flashTimer !== null) clearTimeout(this.#flashTimer);
		this.#flashTimer = setTimeout(() => {
			this.#flashTimer = null;
			this.flashActive = false;
		}, 420);
	}

	#normalizePreviewData(ev: EventHandle<PreviewPayload>, raw: Readonly<PreviewPayload>): PreviewPayload {
		const rawMedia = (raw as { media?: unknown }).media;
		const media =
			typeof rawMedia === 'string' && rawMedia.trim()
				? { path: rawMedia.trim() }
				: raw.media;
		const actions = Array.isArray(raw.actions)
			? raw.actions.map((a) =>
					typeof a.onActivate === 'function'
						? a
						: {
								...a,
								icon: a.icon || 'arrow_forward',
								onActivate: () => {
									ev.resolve({ action: a.id || a.label });
									this.dismissCard();
								}
							}
				)
			: raw.actions;
		return { ...raw, id: raw.id || ev.id, media, actions };
	}

	// Track active card IDs tucked into Recents so progress ticks don't pop them back open.
	#shelvedCardIds = new Set<string>();
	#shelvedHandles = new Map<string, EventHandle<PreviewPayload>>();
	#shelvedData = new Map<string, PreviewPayload>();

	#emitShelvedList(): void {
		const list = [...this.#shelvedData.values()];
		this.ctx?.emit('preview:shelved', {
			items: list.map((it) => ({
				id: it.id ?? '',
				title: it.title,
				detail: it.detail ?? '',
				statusNote: it.statusNote ?? '',
				icon: typeof it.icon === 'string' ? it.icon : 'downloading',
				progress: typeof it.progress === 'number' ? it.progress : -1,
				actions: it.actions ?? []
			}))
		});
	}

	#attachPreviewHandle(ev: EventHandle<PreviewPayload>): void {
		const incomingId = typeof ev.data?.id === 'string' ? ev.data.id.trim() : '';
		if (incomingId && this.#shelvedCardIds.has(incomingId)) {
			if (ev.data?.status === 'done' || ev.data?.status === 'error') {
				this.#shelvedCardIds.delete(incomingId);
				this.#shelvedHandles.delete(incomingId);
				this.#shelvedData.delete(incomingId);
				this.#emitShelvedList();
			} else {
				// Stay tucked in Recents while still active, syncing live progress.
				this.#shelvedHandles.set(incomingId, ev);
				this.#shelvedData.set(incomingId, this.#normalizePreviewData(ev, ev.data));
				this.#emitShelvedList();
				ev.onUpdate((data) => {
					if (data?.status === 'done' || data?.status === 'error') {
						this.#shelvedCardIds.delete(incomingId);
						this.#shelvedHandles.delete(incomingId);
						this.#shelvedData.delete(incomingId);
						this.#emitShelvedList();
						this.#attachPreviewHandle(ev);
					} else if (this.#shelvedCardIds.has(incomingId)) {
						this.#shelvedData.set(incomingId, this.#normalizePreviewData(ev, data));
						this.#emitShelvedList();
					}
				});
				ev.onDispose(() => {
					if (this.#shelvedHandles.get(incomingId) === ev) {
						this.#shelvedCardIds.delete(incomingId);
						this.#shelvedHandles.delete(incomingId);
						this.#shelvedData.delete(incomingId);
						this.#emitShelvedList();
					}
				});
				return;
			}
		}

		const prev = this.#activePreviewHandle;
		if (prev && prev !== ev && !prev.disposed) {
			prev.dispose('superseded');
		}
		this.#activePreviewHandle = ev;
		if (this.#cardTimer !== null) {
			clearTimeout(this.#cardTimer);
			this.#cardTimer = null;
		}
		this.cardHovered = false;
		this.cardPinned = false;
		this.card = this.#normalizePreviewData(ev, ev.data);
		this.#armCardTimer();

		ev.onUpdate((data) => {
			if (this.#activePreviewHandle === ev) {
				this.card = this.#normalizePreviewData(ev, data);
				if (this.card.persistent) {
					if (this.#cardTimer !== null) {
						clearTimeout(this.#cardTimer);
						this.#cardTimer = null;
					}
				} else {
					this.#armCardTimer();
				}
			}
		});
		ev.onDispose(() => {
			if (this.#activePreviewHandle === ev) {
				this.#activePreviewHandle = null;
				this.#clearCardVisual();
			}
		});
	}

	setCardHovered(hovered: boolean): void {
		this.cardHovered = hovered;
		if (hovered) {
			if (this.#cardTimer !== null) {
				clearTimeout(this.#cardTimer);
				this.#cardTimer = null;
			}
		} else {
			this.#armCardTimer();
		}
	}

	#clearCardVisual(): void {
		if (this.#cardTimer !== null) {
			clearTimeout(this.#cardTimer);
			this.#cardTimer = null;
		}
		const prev = this.card;
		this.card = null;
		this.cardHovered = false;
		this.cardPinned = false;
		try {
			prev?.onDismiss?.();
		} catch {
			// ignore
		}
	}

	toggleCardPinned(): void {
		this.cardPinned = !this.cardPinned;
		if (this.cardPinned) {
			if (this.#cardTimer !== null) {
				clearTimeout(this.#cardTimer);
				this.#cardTimer = null;
			}
		} else {
			this.#armCardTimer();
		}
	}

	shelveCard(): void {
		const prev = this.card;
		const prevId = typeof prev?.id === 'string' ? prev.id.trim() : '';
		if (prevId && prev?.status === 'active') {
			this.#shelvedCardIds.add(prevId);
			if (this.#activePreviewHandle) {
				this.#shelvedHandles.set(prevId, this.#activePreviewHandle);
			}
			this.#shelvedData.set(prevId, prev);
			this.#emitShelvedList();
		}
		try {
			prev?.onShelve?.();
		} catch {
			// ignore
		}
		const handle = this.#activePreviewHandle;
		this.#activePreviewHandle = null;
		this.#clearCardVisual();
		if (prevId && this.#shelvedCardIds.has(prevId)) {
			// Keep handle alive so updates continue feeding Recents until completion.
			return;
		}
		if (handle && !handle.disposed) handle.dispose('dismissed');
	}

	dismissCard(): void {
		const handle = this.#activePreviewHandle;
		this.#activePreviewHandle = null;
		this.#clearCardVisual();
		if (handle && !handle.disposed) handle.dispose('dismissed');
	}

	#armCardTimer(): void {
		if (!this.card || this.cardHovered || this.card.persistent || this.cardPinned) return;
		if (this.#cardTimer !== null) clearTimeout(this.#cardTimer);
		const layerPreviewTimeout = getLayerOverride('osd.preview')?.timeoutMs;
		const dur = Math.max(
			1500,
			this.card.durationMs ??
				(typeof layerPreviewTimeout === 'number' && layerPreviewTimeout > 0 ? layerPreviewTimeout : 5500)
		);
		this.#cardTimer = setTimeout(() => {
			this.#cardTimer = null;
			if (!this.cardHovered && !this.card?.persistent && !this.cardPinned) this.dismissCard();
		}, dur);
	}

	// ==================== PERSISTENT EXCLUSIVE-KEYBOARD PROMPT MODAL ====================

	#normalizePromptData(ev: EventHandle<PromptPayload>, raw: Readonly<PromptPayload>): PromptPayload {
		const actions = Array.isArray(raw.actions)
			? raw.actions.map((a) =>
					typeof a.onActivate === 'function'
						? a
						: {
								...a,
								onActivate: () => {
									ev.resolve({ accepted: true, action: a.id || a.label });
									this.dismissPrompt('action');
								}
							}
				)
			: raw.actions;
		return { ...raw, id: raw.id || ev.id, actions };
	}

	#attachPromptHandle(ev: EventHandle<PromptPayload>): void {
		const prev = this.#activePromptHandle;
		if (prev && prev !== ev && !prev.disposed) {
			prev.dispose('superseded');
		}
		this.#activePromptHandle = ev;
		this.prompt = this.#normalizePromptData(ev, ev.data);
		ev.onUpdate((data) => {
			if (this.#activePromptHandle === ev) {
				this.prompt = this.#normalizePromptData(ev, data);
			}
		});
		ev.onDispose(() => {
			if (this.#activePromptHandle === ev) {
				this.#activePromptHandle = null;
				this.prompt = null;
			}
		});
	}

	submitPrompt(value: string): void {
		const cur = this.prompt;
		const handle = this.#activePromptHandle;
		if (!cur) return;
		if (typeof cur.onSubmit === 'function') {
			try {
				void cur.onSubmit(value);
			} catch {
				// ignore
			}
			return;
		}
		handle?.resolve({ accepted: true, value });
		this.dismissPrompt('submitted');
	}

	dismissPrompt(reason = 'dismissed'): void {
		const handle = this.#activePromptHandle;
		const cur = this.prompt;
		this.#activePromptHandle = null;
		this.prompt = null;
		if (reason === 'dismissed') {
			handle?.resolve({ accepted: false, dismissed: true });
			try {
				cur?.onCancel?.();
			} catch {
				// ignore
			}
		}
		if (handle && !handle.disposed) handle.dispose(reason);
	}
}

export const ephemeralStore = new EphemeralSurfaceStore();
