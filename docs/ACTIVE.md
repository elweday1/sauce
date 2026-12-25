# Docs Index — `shell/docs/`

Start here. Everything in `docs/` is grouped by whether it describes **what exists today**, **active work**, **parked designs**, or **archived baseline snapshots**.

## 1. Current Reference (What Exists / Rules)

| Doc | Purpose |
| --- | --- |
| [MODULE_PHILOSOPHY.md](MODULE_PHILOSOPHY.md) | 12 authoring rules for humans & LLMs (chromeless content, tokens, `start`/`end`, hot-reload hygiene) |
| [ARCHITECTURE_V2.md](ARCHITECTURE_V2.md) | Active north star: everything-is-a-module, `role`/`runtime`/`provides`, 4 verbs, `domain.action`, Slots, HMR, forking |
| [PLATFORM.md](PLATFORM.md) | `#sys/*`, `#ui/*`, `#kit`, W3C intrinsic events, drop-in HMR & runtime bridge reference |
| [SURFACES.md](SURFACES.md) | `Glance`, `Action`, `Toggle`, `ViewHeader`, `strip`/`card`/`view` contracts |
| [THEMING.md](THEMING.md) | `theme.json` tokens, generic CSS contracts, `<SurfaceFrame>` / `<SurfaceButton>`, layer stacks |
| [MODULES.md](MODULES.md) | Module & capability catalog *(slightly stale: still lists `60` modules, `nl-planner`, `oobe`, `software-depot`, `prayer`)* |
| [AUDIT_CHECKLIST.md](AUDIT_CHECKLIST.md) | Per-module review checklist (modularity, zero-GTK, Svelte 5, security, a11y) |
| [PHILOSOPHY.md](PHILOSOPHY.md) | Original architecture principles — keeps unique **§7 App-Agnostic Shell** rule (linked by `README.md`) |
| [ROADMAP.md](ROADMAP.md) | Release posture (`0.3.0`), split packaging (`sauce`/`sauce-modules`/`sauce-desktop`), parked **`window-tamer`** design (linked by `README.md`) |

## 2. Active Plan & Fresh Audits

| Doc | Purpose |
| --- | --- |
| [MASTER_PLAN.md](MASTER_PLAN.md) | Consolidated Stages 1–9 roadmap (many Stages 1–4 items already `[x]`) |
| [AUDIT_GNIM_EFFECT.md](AUDIT_GNIM_EFFECT.md) | **2026-12-25** journal fault evidence (`942` stalls, `49` stop timeouts, `1,012` `SignalScope` errors, `138` `effect_update_depth_exceeded`, `221` raw timers, missing `SIGTERM` handler) + Effect vs Gnim benchmarks |

## 3. Proposed / Parked Designs (Not Committed)

| Doc | Purpose |
| --- | --- |
| [ARCHITECTURE_V3.md](ARCHITECTURE_V3.md) | Draft proposal: single-file modules, static manifest reading, flat discovery, typed IPC, `shell.doctor` codes *(needs schema/root/table cleanup; §16 superseded by `AUDIT_GNIM_EFFECT.md`)* |
| [PROPOSAL.md](PROPOSAL.md) | `sauce` ↔ `sauce-compositor` contract: schema codegen from Rust `schemars`, `Welcome { caps }` capability handshake, generic Wayland provider + golden conformance transcripts, `deny_unknown_fields`, niri upstream drift |
| [INDEXER_HOOKS_AUTOMATION.md](INDEXER_HOOKS_AUTOMATION.md) | Retire `nl-planner`, optional ShowMe `indexer` (`file-index`/`semantic-index`), hooks runtime upgrades (wildcards, predicates, state, retries, `sauce hooks logs`), future declarative `automation` |
| [MEMORY.md](MEMORY.md) | Optional local-first `memory` timeline: event ingestion + sessionizer + frame dedupe ladder + content-addressed blob store + `vision-describer` capability + workspace snapshots + strict privacy exclusions |

## 4. Archive (`docs/archive/` — Rolled into `MASTER_PLAN.md`)

| Doc | Why Archived |
| --- | --- |
| [archive/DEDUPLICATION_AUDIT.md](archive/DEDUPLICATION_AUDIT.md) | 2026-12-23 structural blueprint; rolled into `MASTER_PLAN.md` Stages 3–4, 7–9 |
| [archive/CONSISTENCY_AUDIT.md](archive/CONSISTENCY_AUDIT.md) | 2026-12-23 token/easing/font baseline snapshot; ratchet enforced in `test/design-tokens.test.mjs` |
| [archive/POLISH_PLAN.md](archive/POLISH_PLAN.md) | 2026-12-23 checklist; rolled into `MASTER_PLAN.md` Stage 5 |
| [archive/SETTINGS_AUDIT.md](archive/SETTINGS_AUDIT.md) | 2026-12-23 diagnosis; rolled into `MASTER_PLAN.md` Stage 6 *(listener counts outdated)* |
| [archive/CORE_ABSTRACTIONS.md](archive/CORE_ABSTRACTIONS.md) | 2026-12-19 24-line stub; `deps.types.ts` LOC figure already superseded |

*(Outside `docs/`: root [milestone.md](../milestone.md) is a temporary migration tracker with 3 remaining cleanup TODOs.)*
