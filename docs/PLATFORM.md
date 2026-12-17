# Sauce Platform & UI Architecture Guide

Sauce is structured into strict layers so shell modules and UI components never depend on GTK, GDK, GLib, Gio, Pango, or GObject Introspection (`getGI`).

---

## 1. Layer Model

- **`src/modules/*` & `src/settings/*`** — Domain logic and UI panels. Allowed imports:
  - Standard **Web & Svelte 5 APIs** (`fetch`, `Headers`, `Response`, `AbortController`/`AbortSignal` + `AbortSignal.timeout`/`AbortSignal.any`, `setTimeout`, `setInterval`, `requestAnimationFrame`, `URL`/`URLSearchParams`, `TextEncoder`/`TextDecoder`, `crypto.getRandomValues`)
  - **`#sys/*`** — Stateless Linux/desktop OS capabilities (`fs`, `process`, `desktop`, `dbus`, `socket`, `storage`, `dialog`, `types`)
  - **`#ui`** / **`#ui/*`** — UI primitives, W3C intrinsic events, generic `window-decorators`, Cairo/canvas text helpers, OKLCH math, motion, gestures, accessibility, surfaces, images
  - **`#kit`** — Stabilized zero-GTK UI primitives (also promoted onto `#ui`)
  - **`#host`** / **`#host/*`** — Module runtime, capability bus, IPC, settings registry (`defineSettings`), theme manager, env & native helpers
- **`src/gtk/*` (Private)** — Toolkit backend (GTK 4, `Gtk4LayerShell`, `GLib`, `Gio`, `PangoCairo`, blur integration). **Never import `#gtk` or call `getGI()` or `gi://` from `src/modules/` or `src/settings/`.**

---

## 2. Intrinsic Elements & W3C Events

Lowercase layout and intrinsic tags (`<box>`, `<label>`, `<button>`, `<grid>`, `<scrolledwindow>`, `<entry>`) expose standard **W3C / DOM event names and payloads**:

- **Pointer / Mouse:** `onclick`, `oncontextmenu`, `onpointerdown`, `onpointermove`, `onpointerup`, `onpointerenter`, `onpointerleave`, `onpointercancel`
  - Payload includes `button` (`0` = primary, `1` = middle, `2` = secondary), `clientX`/`clientY`, `offsetX`/`offsetY`, `ctrlKey`/`shiftKey`/`altKey`/`metaKey`, `target`, `currentTarget`, `preventDefault()`, `stopPropagation()`.
  - `oncontextmenu` fires for **both** right-click (`button === 2`) **and** keyboard context triggers (`ContextMenu` key or `Shift+F10`), carrying `source: 'mouse' | 'keyboard' | 'touch'`.
- **Capture Phase:** Standard Svelte capture attributes (`onpointerdowncapture`, `onkeydowncapture`, etc.) intercept events in GTK capture phase and honor `e.preventDefault()` / `e.stopPropagation()`.
- **Keyboard:** `onkeydown`, `onkeyup` with normalized W3C `key: KeyName` (`'Escape'`, `'Enter'`, `'Tab'`, `' '`, `'ArrowUp'`, `'ArrowDown'`, `'ArrowLeft'`, `'ArrowRight'`, `'Backspace'`, `'Delete'`, `'Home'`, `'End'`, `'PageUp'`, `'PageDown'`, `'ContextMenu'`, `'F1'`..`'F12'`). Never import `Gdk.KEY_*`.
- **Wheel / Focus / Resize:** `onwheel` (`deltaX`, `deltaY`, `deltaMode`), `onfocus` / `onblur`, `onresize` (`rect: { x, y, width, height }`).

Example:

```svelte
<box
	tabindex={0}
	oncontextmenu={(e) => {
		e.preventDefault();
		menuPos = { x: e.offsetX, y: e.offsetY };
		menuOpen = true;
	}}
	onkeydown={(e) => {
		if (e.key === 'Escape') {
			e.preventDefault();
			close();
		}
	}}
>
	<label label="Right-click or press Shift+F10" />
</box>
```

---

## 3. OS Capabilities (`#sys/*`)

All async operations support standard `AbortSignal` cancellation (`signal?: AbortSignal`). Every `#sys/*` subpath delegates to an internal runtime adapter (GJS/Gio in production, native Node.js in `npm test`), so modules can be unit-tested cleanly without GJS.

### `#sys/fs`

Typed async/sync filesystem access backed by `Gio.File` + `GLib` in GJS (and `node:fs` in Node tests):

- `readText(path, opts?)`, `readTextSync(path)`
- `writeText(path, content, { mkdir?, atomic?, mode?, signal? })`, `writeTextSync(...)` (pass `atomic: false` for sysfs/in-place attributes)
- `readBytes(path, opts?)`, `writeBytes(path, data, opts?)`
- `readJson<T>(path, opts?)`, `writeJson(path, value, { pretty?, mkdir?, atomic?, mode?, signal? })`
- `exists(path, opts?)`, `existsSync(path)`, `stat(path, opts?)` → `FileStat | null`, `statFs(path, opts?)` → `FsVolumeStat | null`
- `listDir(path, opts?)`, `listDirSync(path)` → `DirEntry[]`, `readLink(path, opts?)` → `string | null`
- `mkdir(path, { recursive?, mode?, signal? })`, `chmod(path, mode, opts?)`, `touch(path, opts?)`, `copy(src, dst, opts?)`, `move(src, dst, opts?)`, `remove(path, { recursive?, signal? })`
- `watch(path, (ev) => void)` → `Unsubscribe`
- Throws typed `FsError` with normalized `code`: `'ENOENT' | 'EACCES' | 'EEXIST' | 'EISDIR' | 'ENOTDIR' | 'EABORTED' | 'EIO'`.

### `#sys/process`

Structured child processes and binary lookup without raw `Gio.Subprocess` or `DataInputStream`:

- `exec(argv, { cwd?, env?, stdin?, timeoutMs?, signal? })` → `Promise<{ ok, code, signal?, stdout, stderr }>`
- `spawn(argv, { cwd?, env?, stdout?, stderr?, signal? })` → `ChildProcess` (`pid`, async iterable `stdoutLines` / `stderrLines`, `writeStdin()`, `closeStdin()`, `kill()`, `exited`)
- `launchDetached(argv, { cwd?, env? })`
- `which(binary)` → `string | null`

### `#sys/dbus`

Schema-typed D-Bus client & service host without raw `GLib.Variant` or introspection XML strings:

- Phantom codecs `t`: `t.str`, `t.bool`, `t.byte`, `t.i16`, `t.u16`, `t.i32`, `t.u32`, `t.i64`, `t.u64`, `t.f64`, `t.objPath`, `t.bytes`, `t.variant`, `t.array(item)`, `t.dict(val)`, `t.struct(...fields)`.
- `createDbusClient<Schema>({ bus, name, path, iface }, schema)` → `{ call, getProp, setProp, getAllProps, watchProps, watchSignal, dispose }`.
- `watchName(bus, name, { onAppear, onVanish })`, `watchObjectManager(bus, name, path, handlers)`, `exportService(opts)`.
- `hasDbusBus(bus)`, `subscribeDbusSignal(bus, { sender?, interfaceName?, member?, objectPath?, arg0? }, (unpackedParams, meta) => void)` → `Unsubscribe`.
- `acquireUnixFdCall({ bus?, name, path, iface, method, args?, codecs?, timeoutMs?, signal? })` → `Promise<UnixFdHandle | null>` (`{ fd, close() }`).
- Low-level variant/proxy helpers when schemas are dynamic: `callDbusMethod`, `createDbusProxy`, `getDbusProperty`, `setDbusProperty`, `getAllDbusProperties`, `watchDbusName`, `exportDbusService`, `packVariant`, `unpackVariant`.

### `#sys/socket`

Async Unix domain socket client/server over `Gio.SocketClient` in GJS and `node:net` in tests:

- `connectUnix(path, { signal?, timeoutMs? })` → `UnixSocket` (`peerPid`, `peerUid`, `write`, `writeLine`, `lines(signal?)`, `bytes(signal?)`, `close()`).
- `listenUnix(path, (sock) => void)` → `UnixServer` (`path`, `close()`).

### `#sys/storage` & `#sys/dialog`

- `#sys/storage`: `JsonStore`, `createSchemaStore`, and OS Keyring `secrets` (`get`, `set`, `delete`).
- `#sys/dialog`: `openFile`, `saveFile`, `pickFolder`, `pickColor`, `choose`, `alert`, `confirm`, `prompt`.

### `#sys/desktop`

Desktop environment, XDG paths, apps, clipboard, icons, monitors, seat hardware, volumes, settings, idle inhibition, memory pressure, accessibility announcements, and main-loop idle scheduling:

- `env`: `get(key)`, `set(key, value, overwrite?)`, `user`, `host`, `desktopSession`, `waylandDisplay` (and `#host/env` exports `setEnv(...)` for bootstrap code)
- `getAppId()` → active application ID (`string`)
- `paths`: `home()`, `config(...sub)`, `data(...sub)`, `state(...sub)`, `cache(...sub)`, `runtime(...sub)`, `join(...parts)`
- `apps`: `list()`, `listAll()`, `find(desktopId)`, `search(query)`, `launch(desktopId, uris?)`, `launchAction(desktopId, actionId)`, `getDefaultForType(mimeType)`, `getAllForType(mimeType)`, `setDefaultForType(mimeType, desktopId)`, `openUri(uri)`, `watchInstalled(cb)` (`DesktopAppInfo` includes `actions`, `iconNames`, `iconPath`, `startupWmClass`)
- `icons`: `exists(name)`
- `clipboard`: `readText(signal?)`, `writeText(text)`, `writeSecret(text)`, `writeBytes(mime, data)`, `watch(cb)`
- `monitors`: `{ all, primary, subscribe(cb) }`
- `seat`: `{ getCapabilities(), subscribe(cb), getKeyboardLockStates(), subscribeKeyboardLockStates(cb) }`
- `volumes`: `{ list(), subscribe(cb), mount(id, signal?), unmount(id, signal?), eject(id, signal?) }`
- `settings`: schema-aware `get(schema, key)`, `set(schema, key, val)` (infers GVariant `d`/`u`/`i`/`b`/`s`/`as`), `reset(schema, key)`, `watch(schema, key, cb)`
- `memoryPressure`: `{ subscribe((warningLevel) => void) }`
- `udev`: `watch(subsystems, (ev) => void)` → `Unsubscribe` (`action`, `subsystem`, `name`, `syspath`, `getSysfsAttr(attr)`)
- `inhibit(reason, scopes?)` → `Unsubscribe` (`'idle' | 'suspend' | 'logout'`)
- `a11y`: `announce(text, priority?)`, `reducedMotion`, `highContrast`
- `scheduleIdle(fn)` → `Unsubscribe`

*(Or import `import { fs, process, desktop, dbus, socket, storage, dialog } from '#sys'`.)*

---

## 4. UI Visual, Window Decoration & Animation Capabilities (`#ui/*`)

- **`#ui/image`**: Branded opaque `ImageHandle` & `PaintableHandle` + `loadImage(path, opts?)`, `imageFromBytes(bytes, opts?)`, `imageFromRgbaBytes(rgba, w, h, rowstride?)`, `scaleImage(img, w, h, opts?)`, `cropImage(img, x, y, w, h)`, `getImageSize(img)`, `saveImagePng(img, path, { mode?, signal? })`, `drawImageToCairo(...)`, `imageToPaintable(img)`, `loadPaintable(path, signal?)`, `paintableFromRgbBytes(rgb, w, h, rowstride?)`, `releaseImage(img)`, `releasePaintable(paintable)`.
- **`#ui/canvas-text`**: `measureCanvasText`, `drawCanvasText`, `listSystemFontFamilies()`, and `createWrappedTextLayout(cr, text, style)` (word/char wrapping, alignment, `lineCount`, `.draw(...)`).
- **`#ui/motion`**: `onFrame(target, (dtSec, elapsedSec) => boolean)` VSync loop returning `Unsubscribe`, `animatePopover`, `animateMount`, `createToastController`, `createWidgetAnimator`, `elasticTabIndicator`, `wavySeekbar`, `specularSpotlight`, plus `SpringValue`, `TweenValue`, `stepSpring`, `springPresets`, `springFromDurationBounce`, `easings`, `cubicBezier`, `project`, `rubberBand`, `scaleDuration`, `scaleSpringDt`, `isReducedMotion`.
- **`#ui/theme`**: `desktopStyle` / `theme`, `loadCss`, `loadCssFile`, `blurTarget`, `liquidGlassBackdrop`, `liquidMeterBar`, `sampleWidgetPalette`, `isWidgetFocusVisible`, OKLCH/WCAG color math (`hexToOklch`, `oklchToHex`, `contrastRatio`, `ensureContrast`, `pickReadableOnColor`, `mixHex`), and material palette extraction (`extractPaletteFromFile`, `extractPaletteFromFileAsync`, `extractPaletteFromPixels`, `generateMaterialTokens`).
- **`#ui/gestures`**: `dragGesture`, `listenContextMenu`, `listenCapturePress`, `hoverIntent`, `longPress`, `pan`, `pinchZoom`, `stylus`, `swipe`, `swipeToDismiss`, `swipeTracker`, `classifySwipe`, `clickOutside`, native DnD (`nativeDragSource`, `nativeDropTarget`), and sortable DnD controllers (`createDndContext`, `createSortableList`, `createSortableGrid`, `computeMagneticResize`, `computeMagneticResize2D`, `placeGridItems`, collision/modifier helpers).
- **`#ui/a11y`**: `rovingTabIndex`, `focusTrap`, `focusOnMount`, `collectFocusableChildren`, `shortcut`, `announce`, plus `type AnnouncementPriority`, `type FocusTrapOptions`, `type RovingTabIndexOptions`.
- **`#ui/surface`**: `setup`, `ref`, `bindProp`, `controller`, `glist`, `gprop`, `gsignal`, `hover`, `monitorFile`, `poll`, `presentDialog`, `virtualList`, `SignalScope`, `MonitorQuery`, `createSessionLock`, `isSessionLockSupported`, `noBlur`, `quitApp()`, `setPopoverPointingTo`, `measureWidgetSize`, `measureWidgetHeight`, `getSurfaceMonitorWorkarea`, `getLayerSurfaceGeometry`, `setWidgetCursor`, `setWidgetTransform`, `setFixedChildTransform`, `attachFontPreviewFactory`, `isPointerInsideButton`, `pickWidgetHasClass`, `isFocusedEditable`, `isWidgetRtl`, `watchModifiers`, `inhibitCompositorShortcuts`, `captureKeyController`.
- **Generic Window Decorators (`#ui` / `window-decorators`)**:
  - `registerWindowDecorator(decorator: WindowDecorator)` → idempotent `Unsubscribe`
  - `resolveWindowDecoration(win: WindowDecorationTarget)` → reactive merged `WindowDecoration` (`iconPath`, `subtitle`, `loading`, `themeColor`, `badgeCount`, `badgeDot`, `statusIcon`, `statusTooltip`, `audio`)
  - `collectWindowMenuItems(win: WindowDecorationTarget)` → merged `ContextMenuItem[]`
  - Allows providers such as `browser` (or any third-party module) to enrich compositor windows in `dock` and `tab-bar` with zero cross-module imports or hardcoded app checks.
- **`#ui` Thumbnail Helpers**: `requestThumbnail(path, w, h, { crop?, blur?, signal? })` and `requestThumbnailImage(path, w, h, opts?)` (returning opaque `ImageHandle`).
- **`Canvas` helpers (`#kit` / `#ui`)**: `KitCanvasDrawContext` provides full Cairo `cr` **plus** `ctx.drawText(text, x, y, style?)`, `ctx.measureText(text, style?)`, and `ctx.drawImage(img, x, y, w?, h?)` (hiding `Pango`, `PangoCairo`, and `GdkPixbuf`).

---

## 5. Promoted UI Primitives & User-Module Bridge (`#ui` / `#kit`)

Stabilized zero-GTK primitives from `#kit` (`src/kit/`) are promoted directly onto the `#ui` barrel (`src/ui/index.ts`):

- **Interactive controls & layout**: `Button`, `Switch`, `Row`, `Group`, `Segmented`, `Select`, `Input`, `Tabs`, `Tile`, `Toast` (plus explicit `Kit*` aliases including `KitSlider`, `KitContextMenu`, and `KitIcon`).
- **Visualizations & surfaces**: `Gauge`, `Sparkline`, `Canvas`, `Popover`, `LayerPopover`, `LayerSurface`, `PopoverHost`, `kitCss`, anchoring utilities (`computeAnchoredPosition`, `resolveTriggerRect`, etc.), and `POPOVER_HOST_KEY` / `createPopoverCoordinator`.
- **External user modules**: `#sys`, `#sys/*`, `#ui`, `#ui/{image,motion,canvas-text,theme,gestures,a11y,surface}`, and `#kit` are all exposed via the host runtime bridge (`globalThis.__SHELL_RUNTIME__`) and auto-synced atomically into the `_bridge/` cache whenever the host runtime ABI stamp changes.

---

## 6. Zero-Toolchain Drop-In Modules & Live HMR (`$SAUCE_MODULES_DIR`)

Modules can be developed, dropped in, edited, and removed at runtime with **zero build step** (no Node.js required at runtime — `dist/svelte-compiler.js` compiles `.svelte` and `.ts` transactionally on load inside GJS):

### Discovery & Resolution Order

1. **`$SAUCE_MODULES_DIR`** (and `$SHELL_MODULES_DIR`) — colon-separated override paths with `~` expansion (highest priority, ideal for pointing directly at a checkout's `src/modules/`).
2. **`~/.config/shell/modules/`** — local user overrides and hand-dropped modules.
3. **`~/.local/share/sauce/modules/`** — installed userspace modules.
4. **`/usr/share/sauce/modules/`** & built-in catalog — system-packaged defaults.

Both flat (`<root>/<id>/`) and 1-level grouped directories (`<root>/applets/<id>/`) are discovered via `manifest.json`, and roots that do not exist yet at boot are watched deferred once created.

### Transactional Reload & Removal Safety

- **Atomic compilation & cache-busting**: Multi-file module edits compile transactionally into a staged cache and rewrite relative imports with version query strings (`?v=...`) so GJS ESM never serves stale chunks.
- **Two-phase atomic `reloadModule` with rollback**: If a hot-reloaded module fails to compile or start, the host rolls back cleanly to the last good instance without tearing down the desktop.
- **Automatic cleanup on delete**: Deleting a watched userspace module directory automatically calls `disableModule(id)` (unregistering IPC, CSS, and surfaces) when no fallback copy exists, or calls `reloadModule(id)` to fall back cleanly to a lower-priority/built-in copy.
- **CLI helpers**: `sauce module new <id>`, `sauce module add <path|git-url>`, `sauce module remove <id>`, and `sauce module doctor [id]` (validates manifests, entrypoints, zero-GTK boundaries, and bridge caches).
