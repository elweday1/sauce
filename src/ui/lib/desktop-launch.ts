/**
 * Thin re-export of `#sys/desktop-launch` (`src/sys/desktop-launch.ts`) for backwards compatibility
 * with `#ui/lib/desktop-launch` consumers.
 */

export {
	launchDesktopApp,
	openUriInAppScope,
	spawnInAppScope,
	type DesktopLaunchOptions
} from '../../sys/desktop-launch.ts';
