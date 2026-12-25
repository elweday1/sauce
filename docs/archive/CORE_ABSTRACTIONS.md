# Core abstractions: status & design notes

## `useModuleConfig(ctx, defaults, onChange?)` — implemented (`#ui`)
`src/ui/lib/module-config.svelte.ts`. Call once from `start()`. Resolves camelCase then
kebab-case keys from `ctx.config`, falls back to `defaults`, and exposes `get/number/boolean/string`
plus a reactive `revision`. Subscribes to `host:setting-changed` (this module only) and
`host:config-applied` on `ctx.scope`. Adopted in `screen-time`, `applets/audio-input`,
`applets/focus-mode`. (Screen-time's provider keeps its own "undefined = leave unchanged" clamping.)

## `#contracts` type barrel — deferred
Proposal: replace 48 per-module `deps.types.ts` (~8.7k LOC) with one type-only `#contracts` barrel.
Trade-offs: `deps.types.ts` deliberately duplicates the *consumer's view* of a provider so modules
stay droppable/decoupled (a consumer compiles without the provider present). A central barrel
couples every module's typecheck to every other, requires a new `package.json#imports` alias +
tsconfig paths + build handling, and the dedup only pays off if the types are truly identical
(they are often narrowed subsets). Needs a per-contract diff first; suggested path: generate the
barrel from provider `types.ts` for the ~10 most-duplicated contracts only. Not half-implemented.

## `kind: 'style'` modules — deferred
Proposal: CSS-only modules with no entrypoint. Touches `ModuleKind` (`src/host/types.ts`),
`module-loader.ts`, `css-loader.ts`, build copy rules, hot-reload watcher and manifest schema —
all host-core files under concurrent edit, plus the dormancy/hydration paths that assume an entry.
Low user value: modules with only `style.css` are rare. Prefer an existing module with an empty
behavior (`{ style: () => import('./style.css') }`), which already works today.
