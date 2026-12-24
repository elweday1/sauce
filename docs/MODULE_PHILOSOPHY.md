> **Status:** `ACTIVE` — Authoring manifesto for humans & LLMs · See [ACTIVE.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/ACTIVE.md)

# Module Philosophy — How to Think When Building a Module

Read this before creating or modifying a module. This is not an API reference — the types, tooling, and existing modules are the source of truth for exact signatures. These are the **unwritten rules** that keep the entire desktop coherent, lightweight, and easy to fork.

---

## 1. Everything Is a Module
There are no special plugins, themes, applets, or scripts outside the module system. Every piece of the desktop is a module with a clear **role**:
- **`feature`** — something the user sees and interacts with.
- **`service`** — headless capability or system integration.
- **`style`** — appearance: design tokens, shaders, blur/glass choices, and primitive skins.
- **`script`** — small reactive behavior, automation, or personal opinion.

Pick the smallest role that fits. If you are only changing how things look, write a `style`. If you are only connecting an event to a command, write a `script`.

---

## 2. Mechanism in Modules, Opinions Outside
A good `feature` or `service` module does **not** force one workflow on the user.
- Provide clean capabilities, state, and commands.
- Put personal policies ("auto-hide when fullscreen", "switch theme at sunset", "mute alerts during games") in settings or optional `script` modules.
- Ask yourself: *Could a macOS user, a GNOME user, a KDE user, and a minimal tiling user all use this module happily?*

---

## 3. Never Assume Any Other Module Exists
- Never import another module by path or assume it is installed.
- Consume **capabilities**, not concrete modules.
- Every dependency you do not strictly need should be optional and degrade gracefully — silence and clean omission are better than errors or broken UI.
- A single module should be able to run alone, or alongside 50 others.

---

## 4. Speak Through Four Ideas
Whether code runs on the UI thread, in the shared worker, or in a native helper, think in the same four primitives:
1. **State** — one canonical, read-only reactive source of truth. Derive from it; never mirror it into extra copies.
2. **Command** — a named `domain.action` declared once. It works identically from UI, CLI, IPC, launcher, keybinds, and scripts.
3. **Event** — a fact about something that happened, emitted so other modules and scripts can react.
4. **Slot** — a named place where UI snippets can be mounted or skinned.

Keep command names crisp and dot-separated (`window.minimize`, `module.fork`).

---

## 5. Content Is Chromeless; Containers Own the Chrome
When building a widget or panel that can live in a slot:
- Render **only its inner content** (controls, rows, empty/loading states).
- Do **not** bake in an outer card background, border, blur, shadow, outer margin, fixed width, or window frame.
- The enclosing surface/slot decides how to frame, pad, round, blur, and anchor it.

This is what makes the same widget look native inside a bar popover, Control Center, Settings, a desktop widget layer, or its own window.

---

## 6. Appearance Lives Strictly in `style` Modules
- Do not hardcode colors, borders, shadows, font sizes, blur, glass effects, Fresnel rims, easing curves, or animation durations inside feature modules.
- Use semantic tokens and standard UI primitives so any `style` module can reskin the entire desktop at once — including flat, matte, frosted, liquid-glass, light, dark, and high-contrast styles.
- Treat blur and glass as **opt-in style decisions**, never core assumptions.

---

## 7. Surfaces Own Presence, Anchoring, and Dismissal
Never hand-roll `isOpen` + `isClosing` booleans, hide `setTimeout`s, manual margin math, or ad-hoc outside-click listeners.
- One lifecycle: absent → entering → open → exiting (always reversible mid-flight with preserved velocity).
- One placement model: anchor to an edge, cursor, or element rect; clamp on screen; prefer logical `start`/`end` over hardcoded `left`/`right` so RTL works naturally later.
- One dismissal model: Escape closes only the topmost surface; pointer-leave grace never strands a surface open.

---

## 8. Own Everything You Create (Hot-Reload Safety)
Every module must be cleanly stoppable and reloadable **without restarting the shell**.
- Register every timer, listener, subscription, surface, cache, and resource with the module's scope.
- Leave nothing dangling in module-level globals.
- If a module stops or reloads, zero residue should remain; if a reload fails, the previous working version should stay intact.

---

## 9. Trust Contracts; Fail Loudly at Real Boundaries
- Do not bury bugs behind defensive `?.` chains, redundant `typeof` checks, or empty `catch` blocks on internal contracts you own.
- Guard real external boundaries (sockets, files, hardware, third-party data) and surface clear, contextual errors when something genuinely fails.
- Let types, `shell.doctor`, and tests catch missing wiring immediately instead of silently doing nothing.

---

## 10. Prefer Small, Boring, Forkable Code
- Write modules assuming a user will run `module.fork` on them and read them for the first time in 60 seconds.
- Keep settings honest: every setting shown must work live without a restart, persist cleanly, and have one owner.
- Use workers (`runtime: 'worker'`) only for genuinely heavy or blocking work, never for per-frame UI or animation ticks.
- Before inventing a new pattern, check if an existing module already solves the same shape cleanly — and match it.

---

## 11. This Is a Shell, Not a Distro
- **We do not own the user's apps.** Users pick their own terminal, browser, file manager, editor, and pre-installed tools; modules integrate with them cleanly instead of replacing or bundling them.
- **Let the platform abstract the hardware.** Relying on the Linux kernel, `systemd`, `D-Bus`, and standard system interfaces lets those layers absorb hardware and driver differences — so on any `systemd`-based distro, adding your own drivers just works out of the box.
- **Keep those dependencies in modules, not the host.** They are *module choices*, not hard host requirements — anyone can fork or replace them to run without `systemd`, `D-Bus`, or `journalctl` on top of the exact same host architecture and executable.

---

## 12. Separate the Brain from the Dumb View
For any non-trivial module with real state and UI:
- **Brain (`model` / `store`):** state, data, commands, events, and side effects — **zero UI**.
- **Dumb View (`View.svelte`):** pure props-in, callbacks-out — **zero business logic or system calls**.
- This lets you swap the backend without touching the UI, restyle/replace the view without touching logic, and test the brain without GTK.
- Do not force the split on tiny 20-line widgets — keep simple modules simple.
