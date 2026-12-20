import {
	type EventEmitter,
	type EventHandle,
	type Unsubscribe
} from './types.ts';

export const EMIT_WITH_THREAD = Symbol('sauce.host.emitWithThread');

export interface InternalEventEmitter<TPayload extends Record<string, unknown>>
	extends EventEmitter<TPayload> {
	[EMIT_WITH_THREAD]?: (
		payload: Partial<TPayload> | undefined,
		thread: { threadId: string; parentId: string }
	) => EventHandle<TPayload>;
}

export const RESERVED_EMITTER_KEYS = new Set([
	'retain',
	'singleton',
	'key',
	'defaults',
	'sensitive',
	'external'
]);

export class EventHandleImpl<TPayload extends Record<string, unknown> = Record<string, unknown>>
	implements EventHandle<TPayload>
{
	readonly id: string;
	readonly threadId: string;
	readonly parentId: string | undefined;
	readonly topic: string;
	readonly source: string;
	readonly ownerModuleId: string;

	private _data: TPayload;
	private _disposed = false;
	private _cancelled = false;
	private _disposeReason: string | undefined;
	private _resolved = false;
	private _resolvedValue: unknown = undefined;
	private _resultPromise: Promise<unknown> | null = null;
	private _resultResolve: ((value: unknown) => void) | null = null;
	private _updateListeners: Set<(data: Readonly<TPayload>, patch: Partial<TPayload>) => void> | null =
		null;
	private _disposeListeners: Set<(reason?: string) => void> | null = null;
	private readonly _onCleanup: (() => void) | null;
	private readonly _onError: (msg: string, err?: unknown) => void;

	constructor(opts: {
		id: string;
		threadId: string;
		parentId?: string;
		topic: string;
		source: string;
		ownerModuleId: string;
		data: TPayload;
		onCleanup?: () => void;
		onError: (msg: string, err?: unknown) => void;
	}) {
		this.id = opts.id;
		this.threadId = opts.threadId;
		this.parentId = opts.parentId;
		this.topic = opts.topic;
		this.source = opts.source;
		this.ownerModuleId = opts.ownerModuleId;
		this._data = opts.data;
		this._onCleanup = opts.onCleanup ?? null;
		this._onError = opts.onError;
	}

	get data(): Readonly<TPayload> {
		return this._data;
	}

	get disposed(): boolean {
		return this._disposed;
	}

	get cancelled(): boolean {
		return this._cancelled;
	}

	emit(patch: Partial<TPayload>): void {
		if (this._disposed || !patch || typeof patch !== 'object') return;
		Object.assign(this._data, patch);
		if (!this._updateListeners || this._updateListeners.size === 0) return;
		for (const fn of [...this._updateListeners]) {
			try {
				fn(this._data, patch);
			} catch (err) {
				this._onError(`EventHandle.onUpdate error on "${this.topic}" (${this.id})`, err);
			}
		}
	}

	next<TNext extends Record<string, unknown> = Record<string, unknown>>(
		emitter: EventEmitter<TNext>,
		payload?: Partial<TNext>
	): EventHandle<TNext> {
		const internal = emitter as InternalEventEmitter<TNext>;
		const followUp = internal[EMIT_WITH_THREAD]
			? internal[EMIT_WITH_THREAD](payload, { threadId: this.threadId, parentId: this.id })
			: emitter(payload);
		this.dispose('chained');
		return followUp;
	}

	cancel(reason = 'cancelled'): void {
		if (this._disposed) return;
		this._cancelled = true;
		this.dispose(reason);
	}

	resolve(value: unknown): void {
		if (this._resolved) return;
		this._resolved = true;
		this._resolvedValue = value;
		if (this._resultResolve) {
			const fn = this._resultResolve;
			this._resultResolve = null;
			fn(value);
		}
	}

	get result(): Promise<unknown> {
		if (this._resolved) return Promise.resolve(this._resolvedValue);
		if (this._disposed) {
			return Promise.resolve({ dismissed: true, reason: this._disposeReason ?? 'disposed' });
		}
		if (!this._resultPromise) {
			this._resultPromise = new Promise<unknown>((resolve) => {
				this._resultResolve = resolve;
			});
		}
		return this._resultPromise;
	}

	dispose(reason?: string): void {
		if (this._disposed) return;
		this._disposed = true;
		this._disposeReason = reason;
		if (!this._resolved) {
			this.resolve({ dismissed: true, reason: reason ?? 'disposed' });
		}
		try {
			this._onCleanup?.();
		} catch (err) {
			this._onError(`EventHandle cleanup error on "${this.topic}" (${this.id})`, err);
		}
		const listeners = this._disposeListeners;
		this._updateListeners = null;
		this._disposeListeners = null;
		if (listeners && listeners.size > 0) {
			for (const fn of [...listeners]) {
				try {
					fn(reason);
				} catch (err) {
					this._onError(`EventHandle.onDispose error on "${this.topic}" (${this.id})`, err);
				}
			}
		}
	}

	onUpdate(listener: (data: Readonly<TPayload>, patch: Partial<TPayload>) => void): Unsubscribe {
		if (this._disposed) return () => {};
		if (!this._updateListeners) this._updateListeners = new Set();
		this._updateListeners.add(listener);
		return () => {
			this._updateListeners?.delete(listener);
		};
	}

	onDispose(listener: (reason?: string) => void): Unsubscribe {
		if (this._disposed) {
			try {
				listener(this._disposeReason);
			} catch (err) {
				this._onError(`EventHandle.onDispose error on "${this.topic}" (${this.id})`, err);
			}
			return () => {};
		}
		if (!this._disposeListeners) this._disposeListeners = new Set();
		this._disposeListeners.add(listener);
		return () => {
			this._disposeListeners?.delete(listener);
		};
	}
}

