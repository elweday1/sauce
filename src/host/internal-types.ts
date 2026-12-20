import {
	type ResolvedModuleNode
} from './registry.ts';
import {
	type ActiveModuleHandle,
	type EventHandle,
	type EventListener,
	type HostScope,
	type ModuleActivationSpec,
	type Unsubscribe
} from './types.ts';

export interface DormantModuleRecord {
	readonly id: string;
	readonly activation: ModuleActivationSpec;
	readonly triggers: readonly string[];
	readonly cleanups: Unsubscribe[];
	readonly pendingEvents: Array<{ topic: string; data: any; ev: EventHandle<any> }>;
	hydrating: Promise<ActiveModuleHandle> | null;
}

export interface InternalActiveModule {
	readonly id: string;
	readonly handle: ActiveModuleHandle;
	readonly resolvedNode: ResolvedModuleNode;
	readonly scope: HostScope;
	readonly pendingAsyncCleanups: Promise<void>[];
	readonly configFingerprint: string;
	readonly fromPath?: string;
	readonly autoResolved: boolean;
	readonly eventHandlers: Map<string, Set<EventListener<any>>>;
	readonly deliveredEvents: WeakSet<EventHandle<any>>;
}

