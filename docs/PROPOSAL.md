# Proposal — Three Things To Build (and what not to build)

> **Status: suggestion, not decided.** Written up from a design discussion about merging
> `sauce` with `sauce-compositor`, protocol formats, and how the architecture should serve
> our principles. Nothing here is committed work.

---

## Where we are today

- **Two repos.** `sauce` (this one — TS/Svelte/GJS/GTK4 shell) and `sauce-compositor`
  (Rust, niri fork). They talk over one Unix socket: the shell sends commands, the
  compositor replies and pushes events (NDJSON, one message per line).
- **The data shapes are written twice.** Rust types on one side, hand-copied TypeScript on
  the other (`src/modules/sauce-compositor/types.ts` + `mapping.ts` + normalizers ≈ 1,300
  lines). They can drift, and when they do it fails at runtime.
- **Three compositor providers exist:** `niri`, `hyprland`, `sauce-compositor`. There is no
  generic one — so on COSMIC/GNOME nothing provides the `compositor` capability, even
  though `compositors/README.md` says sauce works on any compositor with standard protocols.
- **The module system is solid.** Capability registry, DAG resolution with cycle
  diagnostics, fault quarantine, zero-GTK and zero-cross-import audits, event bus.
  This plan does not touch it.

## Decisions already made

- **No repo merge.** Shared code between a smithay compositor and a GJS shell is zero;
  we share a *contract*, so we share the contract, not the repos.
- **No Rune rewrite.** GTK4 UX is heavily customized and good; Rune is buggy and
  pre-release. The shell stays TS/Svelte/GJS/GTK4.
- **No textproto on the socket.** Line framing (`read_line`) is load-bearing and text
  format parses slower than JSON. The encoding on disk can change independently later.

## The principles this is judged against

1. Maximum power for modules.
2. Zero coupling across modules, and between host and modules.
3. Modules usable standalone — launcher/notifications on COSMIC or GNOME.
4. Huge performance.
5. Authoring modules is easy; agents can do it with the least amount of code.

---

## Thing 1 — One source of truth for types (code generation)

**Problem.** Anyone writing a module that touches compositor state must copy type
definitions out of Rust by hand. Agents get it wrong. Nothing catches the mistake until
runtime.

**Do.** Pick one schema file as the single definition of the wire types (`.proto` files in
a small `sauce-protocol` repo, or JSON Schema generated from the existing
`schemars::JsonSchema` derive that the compositor already has). Generate `types.ts` from
it. CI fails if the generated file is stale.

**Result.** `types.ts`, `mapping.ts` and the `normalize*` shims shrink to imports. Module
authors and agents read one readable schema instead of 1,782 lines of Rust. A breaking
change to the contract fails CI instead of failing at runtime.

**Serves:** principle 5 (least code), principle 2 (the one legal coupling — provider to
engine — gets smaller and cannot drift).
**Effort:** small. No runtime change.

## Thing 2 — The compositor advertises what it can do

**Problem.** A module cannot ask "does this compositor support shaders, scratchpads,
gaming mode?" So it either assumes sauce-compositor and breaks elsewhere, or avoids those
features and wastes the power. The only workaround is provider-name branching inside
modules, which is coupling.

**Do.** Extend the existing version handshake with a feature list
(`Welcome { caps: ["engine.shaders", "engine.hybrid-layouts", ...] }`). The provider
module publishes those as ordinary capabilities through the existing registry
(`ctx.provide('engine.shaders', ...)`). Modules declare them in `optional.capabilities`.

**Result.** One module path with a gradient of power: nothing on COSMIC → Tier A on niri →
everything on sauce-compositor. No branching, no second module variant.

**Serves:** principle 1 (max power), principle 3 (graceful on other desktops),
principle 5 (one code path).
**Effort:** small to medium. Reuses the registry exactly as built.

## Thing 3 — Generic provider + conformance test

**Problem.** Principle 3 is not achievable right now: without a generic provider,
`--only=launcher` on COSMIC has nothing satisfying `compositor`, and "works elsewhere" is
an untested claim.

**Do.**
1. A `generic` provider speaking standard Wayland protocols
   (`zwlr-foreign-toplevel-management`, `ext-workspace-v1`, `wlr-layer-shell`,
   `ext-session-lock-v1`) so Tier A works on any desktop.
2. A conformance suite: golden request/reply/event transcripts that any provider must
   satisfy. Replay them against sauce-compositor (`--headless`), the generic provider, and
   a CI mock.

**Result.** "Launcher and notifications run on COSMIC/GNOME" becomes a test you can run,
not a hope. The portability invariant that took four milestones to build stops depending
on audit greps.

**Serves:** principle 3 (the actual enabler), principle 2 (protects the wall from the
outside), principle 5 (transcripts double as executable documentation for agents).
**Effort:** medium to large. This is the real project.

---

## Optional housekeeping — none of it touches modules

### a. Stop writing default fields (quick win, no format change)

`state.json` contains **zero** `skip_serializing_if` attributes, so every one of the 159
keybinds writes `on_release: false`, `allow_when_locked: false`, `cooldown_ms: null` and
friends on every save. Adding them to `BindSpec`, `WindowRule`, `LayerRule` cuts the binds
block ~33% immediately, with identical round-trip behavior (the defaults are symmetric).

Measured on the current file:

| | lines | bytes |
|---|---|---|
| `binds` today (pretty JSON) | **2,431** (68% of the whole file) | 31,434 |
| one `keybind { }` per line | **159** | 12,454 |

### b. Split `state.json`, binds first

Into `config/` (hand-edited: keybinds, rules, layout, input ≈ 50k) and `state/`
(machine-derived: outputs, workspaces, session ≈ 1.4k). Only rewrite the file that
changed instead of all 79k on every save; `config/` becomes git/dotfiles-able; a corrupt
file no longer nukes everything.

**Format decision: textproto, `.txtpb` extension** — validated against the official
[text format spec](https://protobuf.dev/reference/protobuf/textformat-spec) and a real
parser before committing to it:

```proto
# proto-file: keybinds.proto
# proto-message: Keybinds

keybind { key: "Mod+Space" action { emit: "launcher:toggle" } }
keybind { key: "Mod+Tab" action { spawn { argv: ["sauce", "call", "window-switcher", "next"] } } repeat: false }
keybind { key: "Mod+H" action { move_column_left {} } }
```

Decisions and gotchas, all tested:

- **Element named `keybind`**, field renamed in the `.proto`, **type stays `BindSpec`** —
  so shell imports (`ipc.ts`) and Rust constructors don't churn. Serialized key migrates
  `"binds"` → `"keybinds"` via `#[serde(alias = "binds")]` on load.
  - `shortcut` was rejected: in this codebase it already means the Wayland
    `keyboard_shortcuts_inhibit` protocol, the GlobalShortcuts portal, launcher's
    `IRKeyboardShortcut`, and UI labels — 4 unrelated things.
  - `bind` was rejected: ambiguous (socket/`wl_registry` binds) and the shell says
    `keybind` 400×.
- **Extension is `.txtpb`** — the spec explicitly discourages `.pb.txt` (`.textproto` is
  acceptable legacy).
- **Repeated args use list syntax**: `argv: ["sauce", "call", ...]`.
- **Only `#` line comments** (no `/* */`). Add the `# proto-file:` / `# proto-message:`
  header — tools read it.
- **Unknown fields are a parse error** — this closes the silent-typo hole (`"gaps": 12`
  currently vanishes into defaults).
- **Anything that rewrites these files must go through
  [`txtpbfmt`](https://github.com/protocolbuffers/txtpbfmt)** — the spec warns that
  implementations emit non-canonical formatting, which would wreck diffs.
- **Rejected:** `"Mod+Space" { ... }` (field names must be identifiers — that syntax is
  KDL, which we deliberately stripped in `988e3bd0`); `[key: "..."] { ... }` (brackets are
  reserved for extensions/`Any`); the map form `binds { key: ... value ... }` (map order
  isn't preserved and duplicate keys silently overwrite instead of erroring).
- **Cost:** Rust-side textproto isn't `serde_json`-easy — `prost-reflect`'s
  `text-format` feature works on dynamic messages, so there's glue to typed structs.
  That's why this stays housekeeping, not one of the three things.
- Caveat: the spec is "a draft reverse-engineered from the C++ implementation" and admits
  cross-language incompatibilities exist — round-trip a real file through both
  `prost-reflect` and the JS parser before relying on it.

### c. Also

- **Add `#[serde(deny_unknown_fields)]`.** Today a typo'd key is silently dropped into
  defaults — quiet config loss. Needed regardless of format, since JSON paths remain.
- **Measure the 60fps `PatchState(ephemeral)` path** before optimizing anything. If it is
  fast, stop. If not: coalesce emits, one write per frame.
- **Module scaffolding** (`sauce new module`: manifest + lifecycle + capability decls +
  test stub). Probably the highest-ROI item for principle 5 that costs almost nothing.

## Explicitly not doing

| Idea | Why not |
|---|---|
| Merge the repos / one Rust project | Zero shared code; only the contract is shared |
| Rewrite shell on Rune | Buggy, pre-release; GTK4 UX is customized and good |
| textproto on the socket | Breaks line framing, parses slower than JSON |
| textproto/JSON-Schema debate as blocking work | Encoding is a per-surface choice; the schema is the asset |

## Deferred decisions (stop deferring eventually)

1. **niri upstream.** 75 commits behind, 14 ahead, KDL config already stripped. Either
   sync now (cheapest it will ever be) or declare independence. Indefinite deferral is the
   expensive option — conflicts accumulate silently.
2. **License of the shared schema.** Compositor is GPL-3.0 (niri), shell is MIT. A `.proto`
   is largely uncopyrightable interface description, which helps; audit before labeling
   anything MIT.

## Suggested order

1 → 2 → 3, housekeeping any time. Items 1 and 2 are independent and small; item 3 is the
one that needs a real plan of its own.
