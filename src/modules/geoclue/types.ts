export type LocationSource = 'manual' | 'geoclue' | 'ip' | 'none';

export interface GeoclueModuleConfig {
	lat?: number | string;
	latitude?: number | string;
	lon?: number | string;
	longitude?: number | string;
	city?: string;
	allowIpLocation?: boolean;
	'allow-ip-location'?: boolean;
	desktopId?: string;
	'desktop-id'?: string;
}

export interface LocationContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly lat: number | null;
	readonly lon: number | null;
	readonly city: string | null;
	readonly source: LocationSource;
	/** `true` whenever `org.freedesktop.GeoClue2.Manager.InUse` reports active location access. */
	readonly inUse: boolean;
	/** `true` when the user has killed/blocked location sharing for this session. */
	readonly blocked?: boolean;
	refresh(): Promise<void>;
	/** Kills active location sharing (revokes portal grants & stops the user GeoClue2 agent). */
	killShare?(): Promise<void>;
	/** Re-enables location sharing after `killShare()`. */
	resumeShare?(): Promise<void>;
}
