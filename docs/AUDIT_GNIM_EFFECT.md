> **Status:** `AUDIT` — Findings and decisions for two candidate libraries: **Effect** (host lifecycle, data and RPC) and **Gnim** (reactive core and GTK rendering). Nothing is adopted yet. The decision for each library is recorded in §7.

# Audit — Effect and Gnim for the Sauce Host

**Date:** 2026-12-25
**Companions:**
- [ARCHITECTURE_V3.md](ARCHITECTURE_V3.md) — §16 (Effect in the host) and §14 (open decisions)
- [MASTER_PLAN.md](MASTER_PLAN.md) — overall direction

---

## 1. Why this audit exists

The host's lifecycle has real faults, and the shell's own logs show them. Two candidate libraries cover parts of the same problems. This audit tests what each library actually does, on the shell's runtime, before any adoption decision.

Scope:
- **Effect** (`effect` 4.2.2, npm): lifecycle, timeouts, typed errors, streams, schemas, RPC, CLI, devtools.
- **Gnim** (`gnim` 2.2.2 and `@gnim-js/gtk4` 2.1.2, npm, MIT): reactive core, scopes, JSX rendering onto GTK 4.

Out of scope: rewriting modules, changing the UI framework, and the compositor.

## 2. Test environment

- **Runtime:** GJS 1.88.1 (`/usr/bin/gjs`), with `gi://` imports, running in a GLib main loop.
- **Node:** 22.23.1, used only for the `rpc`, `cli` and `devtools` checks, which were run under Node and not yet under GJS.
- **Bundling:** esbuild 0.25, ESM output, `gi://*` as an external. GJS cannot resolve bare package imports, so every test is bundled first.
- **Important:** a plain `gjs -m` script exits before timers fire. Every test that uses timers or Effect's scheduler runs inside a `GLib.MainLoop`.
- **Harness status:** the spike folder was under `/tmp/opencode`, which was cleared after the tests. The sources are not preserved. §8 gives reproduction snippets for each key result.

## 3. Current host evidence

These are the measured faults in the running shell that motivate the audit. Numbers come from the `sauce.service` journal for the seven days to 2026-12-24, and from counts over `src/`.

| Signal | Measurement |
|---|---|
| Event-loop stalls | 942 in seven days, 432 on 2026-12-24; 94 at 2 s or more; worst 17.1 s |
| Stop timeouts | 49 systemd stop timeouts with SIGABRT (`TimeoutStopSec=5`) |
| Slow IPC handlers | 122 events. `module.reload` averages 1.32 s, max 8.5 s. `host.do` 8.9 s. `capture.region` max 3.3 s |
| `SignalScope` callback errors | 1,012 (`getFocusedOutputName`, `onUpdate`, `getItemVisual` missing) |
| Svelte `effect_update_depth_exceeded` | 138, all on 2026-12-24 |
| Worker fallback to in-process | 4 (media, weather, launcher) |
| Raw timers in `src/modules` and `src/host` | 221 `setTimeout`/`setInterval`, against 156 managed via `ctx.every`/`watch`/`on` |
| Fire-and-forget `void` calls | 212 |
| `catch` sites | 1,341 total in host and modules, 8 empty |
| Blocking calls | 6 synchronous calls. `module.fork` runs `cp -r` with `wait_check` on the main loop |
| SIGTERM handler | none (`unix_signal_add` absent from `src/host`) |

Attribution: 571 of the 942 stalls have no recognisable preceding event in the logs. That gap is a finding, and it's the reason the next measurement needs a profiler or a stall tracker rather than log analysis.

## 4. Effect audit

### 4.1 Package and size

| Program (esbuild, minified) | Barrel import | Subpath imports (`effect/Effect`) |
|---|---|---|
| Minimal `Effect` | 97,030 B / 34,000 B gzip | **32,354 B / 11,371 B gzip** |
| `Stream` + `Schema` | 448,841 B / 146,203 B gzip | **75,035 B / 25,735 B gzip** |

- The vendor reports 7.1 kB for a minimal program. Not reproduced here (1.6× higher on our setup).
- Rule: import subpaths only. The barrel pulls in every module.
- The package has `sideEffects` set on the schema JIT compiler only.

### 4.2 GJS compatibility

Passed under a GLib main loop, from both the barrel and subpath bundles, with no shims for these paths:

- `Effect.timeout`: fires with a typed `TimeoutError`.
- `Scope` finalizers: run on scope close.
- `Effect.forkChild` plus `Fiber.interrupt`: runs `onInterrupt` handlers.
- `Effect.runPromise`: resolves to the promise.
- `Stream.runCollect` and `Schema.decodeUnknownSync`: work.

GJS does not provide `queueMicrotask`, `performance` or `AbortController`. None were needed for these paths. Paths not tested: streams under load, long-running fibers under GTK, anything using `AbortController`.

**Scheduler dependency:** Effect's scheduler yields through timers. A fork run with no running loop stalled silently. Every Effect use in the host must run inside the shell's main loop.

### 4.3 Behaviour inside the GTK loop

Test: an `acquireRelease` finalizer and a 120 ms body, run inside a live `Gtk` 4 main loop, with a 10 ms timer for jitter.

- Finalizer ran after the body, and the widget was still readable during release.
- Timer jitter over 49 ticks: average 0.07 ms, maximum 0.15 ms. Light load only.

**Hazard reproduced:** after `run_dispose()` on a `Gtk.Label`, a finalizer that reads the label logs a `GJS-CRITICAL` (`has been already disposed`) and returns a stale value. Finalizers must capture plain data and must not call into GTK objects.

### 4.4 Overhead

Inside a GLib loop, 10,000 operations (or 100 generator yields per run):

| Operation | Per operation |
|---|---|
| Plain `await` | 1.18 µs |
| `Effect.runPromise` | 3.44 µs |
| One `yield*` inside a generator | ~0.17 µs |
| `forkChild` + `join` (2,000 fibers) | 3.61 µs |

At 10,000 `runPromise` calls per second this is about 34 ms of CPU per second. Keep Effect out of per-event hot paths.

### 4.5 API facts

Checked against the installed 4.2.2 source. Several names differ from v3:

- `Effect.fork` does not exist. Use `Effect.forkChild`.
- `Schema.between` does not exist. Use `Schema.isBetween({ minimum, maximum })` with `.check(...)`.
- `Schema.TaggedErrorClass` does not exist. Use `Schema.TaggedError<T>()(tag, fields)`.
- Unstable modules (per the v4 migration guide): `ai`, `cli`, `cluster`, `devtools`, `eventlog`, `http`, `http-api`, `jsonschema`, `observability`, `persistence`, `process`, `reactivity`, `rpc`, `schema`, `socket`, `sql`, `workflow`, `workers`. These may change in minor releases.

### 4.6 RPC

A loopback test with `RpcServer.makeNoSerialization` and `RpcClient.makeNoSerialization` (Node 22):

- Success calls return values.
- A typed failure (`ModuleNotFound`) is catchable by tag.
- An invalid payload (`level: 2` against a 0–1 range) is a **defect** on the client, not a typed failure. Boundary validation must return typed errors before calling the client.

### 4.7 CLI

`Command.make`, `Command.withSubcommands` and `Command.runWith` ran under Node. `volume --level 0.5` and `modules` produced the expected output. Flags use `Flag.Finite`.

### 4.8 Devtools

`DevTools.layer(url)` with an unreachable URL, and with no URL at all, both leave the host running. Devtools cannot take the host down.

### 4.9 Platform layer

Effect's platform is a set of services (`FileSystem`, `Path`, `Stdio`, `Clock`, `Random`, `ChildProcessSpawner`, `Socket`, `SocketServer`, `DatagramSocket`, `HttpClient`, `WorkerRunner`). The official platform packages do not cover GJS. A GJS platform layer would implement the services used over GLib and Gio.

Typelibs present on the test machine: `Gio-2.0`, `GLib-2.0`, `GObject-2.0`, `Soup-3.0`, `Gtk4LayerShell-1.0`.

### 4.10 Effect findings

- **Strong fit:** `Scope`, `Layer`, `Schedule`, `Schema`, `Stream`, typed errors.
- **Useful:** `FiberMap`, `RcMap`, `Graph`, `Config`, `TestClock`, `Arbitrary`, `Tracer`, `Metric`.
- **Adapt behind wrappers:** `rpc`, `cli`, `devtools`, `jsonschema`.
- **Not relevant:** `cluster`, `sql`, `ai`, `graphql`, `protobuf`, `jose`, `net`, `chat`.
- **Not reproduced:** the vendor's performance claims (5× bundle, 6.4× throughput, 86% heap). These compare Effect 3 with Effect 4, not Effect adopted in our host.

## 5. Gnim audit

### 5.1 Package and size

| Package | Minified | Gzipped |
|---|---|---|
| `gnim` core (`createRoot`, `createState`, `effect`, `onCleanup`) | 8,266 B | 3,212 B |
| `gnim` core plus `@gnim-js/gtk4` renderer | 22,436 B | 7,261 B |

Both are MIT. The reactive core is in `dist/lib/jsx/`. `signal.js` and `graph.js` import no GI modules. `reactive.js`, `store.js`, `render.js` and `element.js` do, so the pure core is not a single file. The GI-dependent parts need care if we vendor.

### 5.2 Teardown order

Test: a root with two `onCleanup` registrations and one `effect` with its own cleanup.

Result: `effect cleanup > root-B > root-A`. Children first, reverse registration order. Re-running an effect runs its previous cleanup first.

### 5.3 Disposal

After `dispose()` on a root containing an effect, three further state writes ran the effect zero times.

### 5.4 JSX rendering and disposal

Test: `render(() => <Counter />, box)` with `count.as(c => \`n=${c}\`)` bound to a `Gtk.Label`.

- Initial label: `n=0`.
- After `setCount(5)`: `n=5`.
- After `dispose()`: no children on the box.

Note: `count(fn)` is not the derive call. The derive call is `count.as(fn)`. Calling the accessor with a function produced a type error inside the renderer.

### 5.5 Update cost

10,000 updates:

| Path | Per update |
|---|---|
| Raw `label.set_label` | 0.64 µs |
| Gnim `effect` → `set_label` | 0.91 µs |

The overhead is about 0.27 µs per update. That's negligible at UI rates, and cheaper than Effect's `runPromise` (3.44 µs).

### 5.6 Gnim findings

- **Lifecycle model:** scope trees with children-first teardown, one root `dispose`, and effects that run while widget refs are alive.
- **Construction phases:** `ref` runs after construction and before children and bindings. Documented.
- **Async dialogs:** a promise-returning pattern, with an explicit rule for cleanup.
- **Typed GObject surfaces:** `@register`, `@property`, `@signal` and `Annotations<>` type signal and property names. Not tested.
- **Errors:** `logError` prints source-mapped stacks. `console.error` does not.
- **Scope of the library:** reactivity, scopes and GTK rendering. It does not cover our module system, IPC, compositor integration, theming or panels.

### 5.7 Gnim risks and gaps

- **Synchronous updates.** A setter runs effects before it returns. Svelte batches. Re-entrancy (an effect writing a value it depends on) is untested.
- **Version drift.** The gnimjs.dev docs describe a v2 line. We tested the npm package 2.2.2. Docs and package may differ.
- **Two reactive systems.** Svelte runes already drive the UI. Adding Gnim's core to the host means two models unless the host uses only Gnim's core.
- **Untested:** decorators for GObject classes, async dialogs, the `For` and `Portal` elements.

## 6. Shared risks

- **Two runtimes in one host.** GLib's loop and Effect's scheduler both run callbacks. Checked only in a standalone harness with a GTK window, not in the running shell.
- **GJS engine bug, not checked against our version.** A September 2026 write-up describes a GJS 1.89.2 failure where a `GBytes` callback made the engine's associated-memory counter wrap, so every allocation triggered a full GC. The shell's stalls grow over uptime, which fits that pattern. We run 1.88.1, which is probably unaffected, but this has not been verified.
- **Unstable Effect modules.** `rpc`, `cli` and `devtools` may change in minor releases. Pin the version and wrap every import.

## 7. Decisions

| Item | Status | Reasoning |
|---|---|---|
| Effect for host lifecycle | **Not adopted** | Gnim's core covers scope trees and teardown at 3.2 kB gzip. Effect adds timeouts, typed errors and streams, which are not yet needed by a measured fault |
| Effect for RPC, CLI, devtools | **Adapt later, behind wrappers** | Each passed its test under Node. GJS runs still needed |
| Effect `Stream` and `Schema` | **Evaluate after the lifecycle decision** | Schema is a candidate for manifest validation and command arguments |
| Gnim core for host lifecycle and state | **Recommended, pending decision** | Smallest option that gives children-first teardown, one root dispose, and tested behaviour |
| Vendor the Gnim core | **Fallback** | Only if upstream changes block us or we need a modified teardown rule |
| Adopt Gnim's renderer and replace Svelte | **Not recommended now** | Large rewrite of 79 modules, and our UI path is unmeasured |
| Fork all of Gnim | **Not recommended** | Maintenance cost with no matching gain |

## 8. Reproduction snippets

The spike folder is gone, so these are the minimal forms of the key tests. Run each one inside a `GLib.MainLoop`.

**Effect bundle size**

```sh
npm install effect@4.2.2 esbuild@0.25
printf "import * as Effect from 'effect/Effect';\nEffect.runPromise(Effect.succeed(1)).then(console.log);\n" > mini.mjs
npx esbuild mini.mjs --bundle --format=esm --platform=neutral --minify --outfile=mini.js
wc -c < mini.js && gzip -c mini.js | wc -c
```

**GLib loop harness for GJS**

```js
import GLib from 'gi://GLib?version=2.0';
const loop = GLib.MainLoop.new(null, false);
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => { loop.quit(); return GLib.SOURCE_REMOVE; });
await import('./test.bundle.mjs');   // the bundled test under audit
loop.run();
```

**Gnim teardown order**

```js
import { createRoot, createState, effect, onCleanup } from 'gnim';
const order = [];
const [n, setN] = createState(0);
const dispose = createRoot((d) => {
	onCleanup(() => order.push('root-A'));
	onCleanup(() => order.push('root-B'));
	effect(() => { n(); onCleanup(() => order.push('effect-run-cleanup')); });
	return d;
});
dispose();
print(order.join(' > '));   // effect-run-cleanup > root-B > root-A
```

**Disposed-widget hazard**

```js
const label = new Gtk.Label({ label: 'hello' });
Effect.scoped(Effect.gen(function* () {
	yield* Effect.acquireRelease(Effect.void, () => Effect.sync(() => { label.run_dispose(); label.get_label(); }));
}));
```

This prints a `GJS-CRITICAL` (`has been already disposed`) and returns the stale text, as in §4.3.

## 9. Open questions

1. Re-entrancy in Gnim's synchronous setters: does an effect that writes a value it reads loop or fail?
2. Does Effect's scheduler stay stable across a long session inside the real shell, or does it add its own stalls?
3. Is the 1.89.2 GBytes GC behaviour present in 1.88.1, or only in later builds?
4. Can a stall tracker (operation names recorded against lag probes) attribute the 571 unexplained stalls?
5. Which of the 221 raw timers can move to scope-owned timers without behaviour change?

## 10. Next steps

1. Attribute the stalls first (open question 4), using a tracker or `gjs --profile` under sysprof. This needs a service restart, so it waits for a window agreed with the user.
2. Prototype the host lifecycle on Gnim's core for a single module, and compare its stop path with the current one under the GTK loop.
3. Decide Effect's `Schema` and `Stream` only after step 2 shows whether the lifecycle needs them.
4. Add the SIGTERM handler with a teardown budget inside `TimeoutStopSec=5`.
