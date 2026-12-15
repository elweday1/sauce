/** Local self-contained capability interfaces consumed by `oobe` (zero cross-module coupling). */

export interface OobeOutputInfo {
	readonly name: string;
	readonly width: number;
	readonly height: number;
	readonly scale?: number;
}

export interface CompositorContract {
	readonly id: string;
	readonly outputs: readonly OobeOutputInfo[];
}
