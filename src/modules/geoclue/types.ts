export type LocationSource = 'manual' | 'geoclue' | 'ip' | 'none';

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
	refresh(): Promise<void>;
}
