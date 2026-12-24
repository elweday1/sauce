# Active Docs Index — `shell/docs/`

Start here. Only the docs marked **`ACTIVE`** are part of the current roadmap; everything else in `docs/` is older background/reference material.

## Active Track (2026-12 Dedupe, Consistency & Polish)

| Status | Doc | Purpose |
|---|---|---|
| **`MASTER`** | [MASTER_PLAN.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/MASTER_PLAN.md) | **Single consolidated roadmap (Stages 1–9):** combines all 6 active docs in execution order, starting with smallest Architecture v2 manifest changes |
| **`ACTIVE`** | [MODULE_PHILOSOPHY.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/MODULE_PHILOSOPHY.md) | **Authoring manifesto (humans & LLMs):** the 12 unwritten rules for building coherent, decoupled, forkable modules — zero stale code/jargon |
| **`ACTIVE`** | [ARCHITECTURE_V2.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/ARCHITECTURE_V2.md) | **North star architecture:** everything-is-a-module, `role`/`runtime`/`provides`, 4 verbs, `domain.action` IPC, Slots+`{#snippet}`, Wayland-native base, lean workers, true HMR, first-class forking, `shell.doctor` |
| **`ACTIVE`** | [SETTINGS_AUDIT.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/SETTINGS_AUDIT.md) | **Settings rewrite plan:** broken/split-listener diagnosis (`27`/`19` vs `4` on `useModuleConfig`), `sauce-compositor` 14-section gap, live round-trip target model |
| **`ACTIVE`** | [POLISH_PLAN.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/POLISH_PLAN.md) | **Action checklist:** blur halos, compositor↔shell parity, tokens, latency spikes, input/focus, RTL-safe prep |
| **`ACTIVE`** | [CONSISTENCY_AUDIT.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/CONSISTENCY_AUDIT.md) | **Measured drift:** hardcoded colors, `8` easing curves, durations, half-pixel fonts, split styling/animation paths |
| **`ACTIVE`** | [DEDUPLICATION_AUDIT.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/DEDUPLICATION_AUDIT.md) | **Deep-cut blueprint:** `Surface` + `UI Host` + `Anchoring`, Wayland-first compositor + extensions, `sauce_daemon.h`, `~42k–69k LOC` ceiling |

## Background / Reference Docs (Not Active Plan)

| Status | Doc | Notes |
|---|---|---|
| `REF` | [CORE_ABSTRACTIONS.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/CORE_ABSTRACTIONS.md) | Status notes on `useModuleConfig` (implemented) and deferred ideas |
| `REF` | [AUDIT_CHECKLIST.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/AUDIT_CHECKLIST.md) | Older general audit checklist |
| `REF` | [ROADMAP.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/ROADMAP.md) | Older high-level roadmap |
| `REF` | [PROPOSAL.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/PROPOSAL.md) | Historical proposal |
| `REF` | [MODULES.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/MODULES.md) | Module architecture reference |
| `REF` | [PLATFORM.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/PLATFORM.md) | Platform reference |
| `REF` | [PHILOSOPHY.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/PHILOSOPHY.md) | Design philosophy |
| `REF` | [MEMORY.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/MEMORY.md) | Memory architecture notes |
| `REF` | [INDEXER_HOOKS_AUTOMATION.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/INDEXER_HOOKS_AUTOMATION.md) | Indexer / hooks / automation notes |
