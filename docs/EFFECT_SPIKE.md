> **Status:** `PARKED` — Moved out of `ARCHITECTURE_V3.md` §16. Not approved for adoption and not a dependency in `package.json`.

# Effect in the Host (Parked Spike Note)

This note preserves the earlier Effect evaluation separately from [ARCHITECTURE_V3.md](ARCHITECTURE_V3.md) so the module architecture does not depend on it.

## Scope if ever revisited

- **Host-only boundary:** Modules would continue to see `ModuleContext`, promises, and `AsyncIterable` — zero Effect types in module signatures, imports, or manifests.
- **Avoid the big-bang platform rewrite:** Do **not** build a 6-service custom GLib/Gio platform layer (`FileSystem`, `ChildProcessSpawner`, `Socket`, `SocketServer`, `HttpClient`) or pull in 19 Effect modules up front.
- **Narrow experiment only:** If revisited, compare `Effect` + `Scope` + `FiberMap` solely on module lifecycle supervision (`start` / `stop` / `reload` / `probe` timeout) against the existing `createHostScope` + `withTimeout` in `src/host/module-start-ops.ts` and `src/host/registry.ts`.

## Earlier measurements & gaps

- **GJS 1.88.1 spike** (previously in `/tmp/opencode/effect-spike`, outside the repo): basic timers, scope finalizers, fiber interruption, `runPromise`, `Stream`, and `Schema` worked inside a GLib main loop.
- **Real GTK host gate:** not run.
- **Size (esbuild, minified/gzipped, subpath imports):**
  - Minimal `Effect`: 32,354 B min / 11,371 B gz
  - `Stream` + `Schema`: 75,035 B min / 25,735 B gz
  - Barrel import (minimal): 97,030 B min / 34,000 B gz
- **Note:** `Stream` + `Schema` alone already approaches a 30 KB gz budget before adding `Layer`, `Graph`, `Schedule`, `Config`, `FiberMap`, `RcMap`, or observability modules. No host-level baselines (boot time, stall rate, leak count, lifecycle LOC) have been recorded yet.
