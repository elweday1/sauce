/** Reactive revision bumped whenever one of this module's owned settings (or the whole config) changes. */
let revision = $state(0);

/** Read inside `$derived` / `$effect` so config-derived values re-evaluate on live setting changes. */
export function configRevision(): number {
	return revision;
}

/** Bumps the revision; wired from `useModuleConfig`'s `onChange` in `start()`. */
export function bumpConfigRevision(): void {
	revision += 1;
}
