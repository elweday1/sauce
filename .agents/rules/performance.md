# Sauce Performance Rule — Zero Idle Waste & Lean Lifecycle

Sauce targets near-zero idle CPU, bounded native/GPU memory, and instantaneous startup across GTK4/GJS, Layer-1 host services, and compositor integrations.

## Mandatory Performance Invariants

1. **Zero idle work**:
   - Stop timers, frame ticks, visualizers, and polling when surfaces are unmapped or hidden, media is silent, or the session is locked / DPMS-off.
   - Synchronize active animations to the display frame clock; schedule coarse wall-clock transitions (minutes, expirations) to the next boundary; suspend `poll()` loops when paused or disconnected.

2. **Explicit native & GPU memory lifecycle**:
   - Release `Gdk.Paintable`, texture, pixbuf, and Cairo surface handles on replacement, unmount, or cache eviction; bound all in-memory and disk caches.
   - Probe image dimensions header-only before decoding, decode at target display scale, deduplicate concurrent decodes, and never keep full-resolution backdrops or freeze buffers pinned at idle.

3. **Lean GTK trees, controllers & CSS**:
   - Avoid eagerly building heavy hidden GTK subtrees at boot while keeping lazy UI code chunks warm; share/multiplex gesture and pointer controllers across repeated rows or pills.
   - Never query widget layout bounds or theme styles per frame inside pointer or Cairo `draw()` callbacks; intern or coalesce dynamic inline CSS instead of churning stylesheet rules.

4. **Scoped IPC & D-Bus**:
   - Always narrow D-Bus signal match rules by `sender`, `objectPath`, and `arg0`; never register wildcard `PropertiesChanged` listeners.
   - Filter signal metadata before `.deep_unpack()`, and diff or frame-coalesce high-frequency compositor/service broadcasts so unchanged state causes zero reactive churn.

5. **Fast startup & on-demand helpers**:
   - Keep host entry bundles free of wide barrel imports, execute pre-bundled modules directly without waking the runtime Svelte compiler, parallelize independent startup waves, and cache module lookup probes.
   - Defer non-critical indexing and subprocess probes until first use or post-boot idle; prefer native D-Bus, sysfs, or streaming sockets over spawning CLI subprocesses, launching heavy optional helpers lazily with idle shutdown.

6. **Compositor & blur efficiency**:
   - Tightly match Wayland blur/glass regions to visible surface geometry, skip unchanged region commits, and prefer wallpaper-backed `xray` blur on opaque tiled backdrops when visually equivalent.
