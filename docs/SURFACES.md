# Module Surfaces: Glance, Actions, Strip, Card, View

> **Rule:** modules describe *what they are*; hosts decide *where and how* it appears.
> A module never asks "am I in the bar, the panels, or Control Center?".

## The contract

```ts
// src/ui/lib/glance.svelte.ts
interface Face       { icon?; label?; sublabel?; badge?; tone?; active?; tooltip? }
interface Glance     extends Face { progress?; available?; primary?(); secondary?(); scroll?(dy) }
interface Action     extends Face { id; group?; disabled?; busy?; run() }
interface Toggle     { on; disabled?; label?; set(on) }
interface ViewHeader { title; subtitle?; icon?; toggle?; actions? }
```

| Piece | Kind | Required | Meaning |
|---|---|---|---|
| `glance()` | data | recommended | What the module is right now: Battery 80%, 17:46, DND on |
| `actions()` | data | optional | What you can do: Scan, Refresh, DND presets, Clear all |
| `strip` | body | optional | Custom 1D body (media pill, systray, dock shelf) |
| `card` | body | optional | Custom 2D body (`span × rowSpan`) |
| `view` | body | optional | Unbounded interactive body (Wi-Fi list, notification centre) |

Bodies are **content only**: no header, chrome, scrolling or fixed width. The host owns every
container (popover, subpage, settings tab, modal, glass group).

## Publishing a glance

Glance ids equal module ids, so a host can open the module's `view` without per-module wiring.

```ts
import { registerGlance } from '#ui';

async start(ctx) {
	ctx.scope.add(
		registerGlance('battery', {
			glance: () => {
				const b = ctx.useOptional<BatteryContract>('battery');
				if (!b?.present) return null;            // null / available:false hides it
				return { icon: '…', label: `${pct}%`, progress: pct / 100, tone: 'success' };
			},
			actions: () => [{ id: 'saver', label: 'Battery saver', run: () => … }]
		})
	);
}
```

The getter reads the module's `$state`, so it stays reactive wherever a host calls
`resolveGlance(id)` inside `$derived` / markup.

## Host behaviour

| Gesture | Host does |
|---|---|
| Click | `glance.primary()`, else open the module's `view` |
| Middle-click | `glance.secondary()` |
| Scroll | `glance.scroll(dy)` |
| Right-click | `actions()` as a menu (`group` starts a section) |

Fallbacks when a module has no custom body:

- **strip** → `<GlanceView>` (chromeless inside a host group, or `variant="pill"`)
- **card** → `<ControlTile>` built from the glance (Control Center does this automatically)

## Who publishes today

| Module | Glance | Actions |
|---|---|---|
| `battery` | icon, `%`, progress, tone (success / warning / danger), charging | — |
| `clock` | time (respects 12h/24h), short date | — |
| `wifi` | connection icon, signal progress | — |
| `audio` | volume icon, progress; middle-click mute, scroll volume | — |
| `notifications` | bell, unread badge, DND state; middle-click toggles DND | DND presets, Clear all |
| `launcher` | search icon; `available` tracks `!surfaceVisible` (`launcher:surface`) | — |
| `media` | play/pause icon, title, artist; `available` tracks playing, 18s pause grace, or `media:hold` | Play/Pause, Next, Previous |
| `tray` | apps icon, pinned badge count; `available` tracks pinned tray items | — |

## View headers as data (`ViewHeader`)

Views publish `{ title, subtitle, icon, toggle, actions }` via `PanelShell`'s `actionItems` /
`toggle` props. When embedded inside a host that provides a `headerSink` on `<PresentationScope>`,
`PanelShell` suppresses its own header chrome and pushes that `ViewHeader` straight to the host so
`<PopoverHeader>` renders it in one place (compact drawer header, popover header, or settings bar).

Migrated panels: `WifiPanel`, `BluetoothPanel`, `AudioPanel`. The remaining panels still using the
deprecated opaque `headerActions` snippet continue to work via `PanelShell`'s fallback toolbar.

## Hosts

- **`panels`** (`src/modules/panels/`): lays out a saved row of ids. Visibility is always driven by
  `hasGlance(gid) && !resolveGlance(gid)` (`itemModuleId()` maps `systray` → `tray`). An id resolves
  to a `panel-item` slot body (dock, launcher, media, systray, control-center trigger) or else to
  the module's glance. Its `children()` starts exactly the modules the row shows.
- **Control Center**: falls back to a glance-built `ControlTile` when a module has no `card`, and
  hosts inline drawer views through `<PresentationScope chromeless={true} headerSink={...}>`.

## Not yet migrated

- Remaining 13 panels using the deprecated `headerActions` snippet can move to `actionItems` /
  `toggle`.
- Trivial `*Tile.svelte` wrappers (Keep Awake, Dark Mode, Night Light, Language) can become
  glance-only once their modules publish glances.
