# Indexer, ShowMe, Hooks & Automation — Design Direction

Status: **design / roadmap** (not yet implemented). This document records the intended direction for Sauce's search, event hooks, optional semantic indexing, and future workflow automation.

---

## Core decisions

1. **Remove `nl-planner`** from the official module set.
   - Sauce will not ship an LLM/natural-language command planner as a built-in module.
   - `sauce do` keeps its deterministic Tier-1 fast-path planner (`src/host/command-planner.ts`); deterministic grammar matching requires no model.
   - No `sauce-llm.service` dependency, `llama.cpp` model download, or `command-planner` UI page in the default install.
   - Natural-language interpretation, if desired, belongs in a third-party optional module/hook, never in Sauce core.

2. **Build an `indexer` module around ShowMe for semantic file search.**
   - ShowMe is the semantic/content engine: text, PDF pages, images, screenshots/OCR, audio, video keyframes/timestamps, code.
   - The Sauce module is a **capability adapter**, not a second parallel content indexer. It exposes opaque capabilities such as `file-index` and `semantic-index` to Sauce consumers.
   - ShowMe remains an optional external backend/daemon. Sauce works without it, with whatever fallback index/behavior the indexer chooses to provide.

3. **Keep hooks as the low-level event-reaction primitive, and improve them.**
   - Hooks stay imperative, fast, local, and scriptable (KDL `on` blocks and `~/.config/sauce/hooks/*.mjs`).
   - The indexer and ShowMe emit events/topics that hooks can subscribe to.
   - A future declarative `automation` workflow module can sit *above* hooks and the indexer; hooks are the execution substrate, not a separate user-facing workflow product.

4. **Keep zero coupling in core.**
   - `src/host/`, launcher, dash, hooks, and other consumers only see opaque capability keys and event topics (`file-index`, `semantic-index`, `host:index-changed`, etc.).
   - ShowMe socket paths, CLI flags, query grammar, and result schema translation live entirely inside `src/modules/indexer/`.
   - The launcher consumes the capability optionally; it never imports the indexer module or knows how ShowMe works.

---

## 1. Retiring `nl-planner`

Current state:
- `src/modules/nl-planner/` provides `command-planner` with a Tier-2 HTTP LLM fallback.
- `src/host/command-ops.ts` calls the optional `command-planner` capability when the deterministic fast-path cannot plan a query.
- `src/modules/nl-planner/setup.sh` installs `sauce-llm.service` / a local model.

Target state:
- Delete `src/modules/nl-planner/` and its setup script.
- Remove references in `docs/MODULES.md`, `README.md`, settings page links, and any service/preset references.
- Keep deterministic `planFastPath` and `splitCommandClauses` in `src/host/command-planner.ts` unchanged.
- Decide whether the optional `command-planner` capability contract stays as an extension point for external/user modules. It should not be populated by any official Sauce module.
- Remove or update `sauce-llm.service` references and stale `~/.config/systemd/user/sauce-llm.service` migration notes.

Migration checklist:
- [ ] Delete `src/modules/nl-planner/`.
- [ ] Remove `command-planner` from official module table/capability map.
- [ ] Remove launcher settings related-page reference to `system/nl-planner`.
- [ ] Update README module count and service docs.
- [ ] Ensure `sauce do` still reports the deterministic fallback message without suggesting an official LLM provider.

---

## 2. Indexer module (ShowMe-backed semantic search)

### Why

Sauce’s launcher currently has no first-class file/content search capability. File search is a thin extension-level `fd` lookup. ShowMe already solves the hard parts:

- Local EmbeddingGemma 2 embeddings for text, images, audio, and video.
- SQLite index with pages, frames, audio segments, OCR, code lines, and metadata.
- Incremental daemon indexing with pause/resume/sync/reload and a JSON-lines Unix socket API.
- Timestamp/page/line-aware results with excerpts and preview text.

A Sauce `indexer` module gives the desktop one generic search capability and makes ShowMe available everywhere without coupling to the launcher or any extension.

### Proposed module

- **Module ID:** `indexer`
- **Kind:** `service` (headless capability provider, optional UI surfaces)
- **Provides:**
  - `file-index` — file metadata/path/name lookup and recent/frecency queries
  - `semantic-index` — ShowMe-backed semantic and content search
- **Optional dependencies/binaries:**
  - `showme` CLI / `showme daemon`
  - `showme.service` systemd user service (optional; can be started on demand or left externally managed)
  - Unix socket: `$XDG_RUNTIME_DIR/showme.sock`
- **Storage:**
  - ShowMe owns its index under `~/.local/share/showme/index` and config under `~/.config/showme/config.toml`.
  - The Sauce module may keep only tiny cache/state (connection state, last status, recent query cache) under `$XDG_STATE_HOME/shell/indexer`.

### ShowMe transport

Preferred transport is the existing ShowMe daemon protocol (one JSON object per line over `$XDG_RUNTIME_DIR/showme.sock`):

```json
→ {"op":"search","query":"dog on the beach","limit":20,"kinds":["image","video"],"prefix_last":true}
← {"ok":true,"hits":[{"path":"/home/me/Pictures/dog.jpg","kind":"image","segment":"image","score":0.81,"excerpt":"…","modified":1760000000,"size":123456,"info":{"width":"1920","height":"1080"}}],"vectors":812,"ms":31}
```

Also used:

- `{"op":"status"}` / `{"op":"watch"}` — indexing progress, pending count, current file, model/download state, missing folders
- `{"op":"segment_text","segment_id":…}` — preview/snippet extraction
- `{"op":"prewarm"}` — warm query encoder when launcher opens
- `{"op":"sync"}` / `{"op":"reload"}` / `{"op":"pause"}` / `{"op":"resume"}` — control
- CLI fallback (`showme search "…" --json`, `showme status`, `showme pause/resume/reload`) when the socket is unavailable but the binary exists.

The module must never block the GTK main thread: socket I/O happens in the worker/background or via async Gio streams; queries are debounced/abortable.

### Capability contracts (opaque to consumers)

Consumers call generic methods through `ctx.useOptional('semantic-index')` / `ctx.useOptional('file-index')`:

```ts
interface SemanticSearchRequest {
  query: string;
  limit?: number;
  kinds?: Array<'pdf' | 'image' | 'screenshot' | 'doc' | 'audio' | 'video' | 'code'>;
  prefixLast?: boolean;
  wordsOnly?: boolean;
  signal?: AbortSignal;
}

interface SemanticHit {
  path: string;
  kind: string;
  segment: 'name' | 'page' | 'image' | 'ocr' | 'frame' | 'audio' | 'chunk' | 'lines' | string;
  score: number;
  strong?: boolean;
  excerpt?: string;
  loc?: number;
  locEnd?: number;
  focus?: number;
  modified?: number;
  size?: number;
  info?: Record<string, string>;
  // Opaque handle for preview text lookup; consumers never interpret it.
  previewHandle?: string;
}

interface SemanticIndex {
  readonly available: boolean;
  readonly status: IndexStatus;
  search(req: SemanticSearchRequest): Promise<SemanticHit[]>;
  previewText(hit: SemanticHit, opts?: { code?: boolean }): Promise<string>;
  sync?(): Promise<void>;
  pause?(): Promise<void>;
  resume?(): Promise<void>;
  reload?(): Promise<void>;
}
```

Also expose events:

- `semantic-index:status` — state/progress changes
- `semantic-index:ready` — index/model becomes usable
- `semantic-index:changed` — index changed (for hooks/automation)
- `file-index:changed` — metadata add/remove change events (event payload should be generic, not ShowMe-specific)

### Launcher integration

The launcher consumes the optional capabilities without knowing ShowMe:

- Root search begins showing a semantic section when the query is non-trivial and `semantic-index.available`.
- Search-as-you-type uses `wordsOnly`/`prefixLast` for fast first hits, then upgrades to semantic results.
- Filters map to ShowMe kinds/collections via generic request fields.
- Result detail shows:
  - file path, type, size, modified time
  - excerpt with `« »` match markers
  - for PDFs: page number
  - for audio/video: timestamp; open/preview at that moment where possible
  - for images/screenshots: thumbnail/preview
- Actions:
  - Open (and open at page/timestamp where supported)
  - Show in file manager
  - Copy path
  - Copy excerpt
  - Preview text (`segment_text`)
- Accessibility: result titles/subtitles announce match type and location; empty/error states clearly explain when ShowMe is unavailable or still indexing.

### Extension API integration

`FileSearch.search()` in the extension host should route through the launcher host RPC to the `file-index` capability when available, with the existing `fd` fallback only if no indexer is present. This keeps extensions unchanged while making file search fast and local.

### ShowMe UI / “show me” surface

The indexer can optionally register a lightweight surface or hook into `dash`/`launcher`:

- Status card: indexing progress, pause/resume, open ShowMe settings.
- “Show me …” query action: route a natural-language content query directly to semantic search results in the launcher.
- Keep the full ShowMe GTK panel optional/external; Sauce consumes ShowMe’s daemon API rather than duplicating its model/embedding stack.

### Privacy & safety

- No network calls from the indexer; ShowMe handles local model download separately.
- Only folders configured in ShowMe are indexed; respect ShowMe’s hidden/secret/cache exclusion rules.
- Never upload file content, excerpts, embeddings, or queries.
- Never modify/move/delete files through search; indexer is read-only.
- Do not expose absolute filesystem paths in log lines beyond what the user requested to open; respect existing Sauce hook/log hygiene.

### Graceful degradation

| ShowMe state | Behavior |
|---|---|
| Not installed | `semantic-index.available = false`; launcher hides semantic section; `file-index` fallback may use lightweight metadata search |
| Installed, daemon stopped | Show optional “Start indexer” action or auto-start `showme.service` if configured; search reports unavailable |
| Indexing/model downloading | Return status/progress events; serve existing index hits when available; avoid blocking UI |
| Error | Surface concise status/toast, keep launcher responsive |

---

## 3. Hooks improvements

Current hooks (`src/host/hooks.ts`) already provide:

- KDL `on "<event>" { run …; timeout …; debounce … }`
- Runtime JS hooks in `~/.config/sauce/hooks/*.mjs` with hot reload
- `sauce.emit`, `sauce.request`, `sauce.call`, `sauce.exec`, `sauce.log`
- Debounce, per-hook timeout, max concurrency/queue, direct argv execution
- Presets: `downloads.mjs`, `sounds.mjs`, `matugen.mjs`

Improvements to make hooks a stronger first-class integration layer:

### Hook runtime
- **Wildcard subscriptions** (`on: 'battery:*'`) and explicit `onAny` support.
- **Payload predicates** (`filter`/`where` re-evaluated before execution) to avoid spawning processes for irrelevant events.
- **Per-hook state** (`sauce.state.get/set/delete`) persisted under `$XDG_STATE_HOME/shell/hooks/`, with atomic writes and cleanup.
- **Execution controls:** `retry`, backoff, `concurrency`, `queuePolicy` (`drop` | `latest` | `queue`), `cooldown`, `maxOutputBytes`, `cwd`, per-hook env.
- **Lifecycle:** clean cancellation on disable/reload/shutdown, graceful disposal timeout, expose `AbortSignal` to JS hooks for long async work.
- **Structured results/logs:** capture exit code, duration, stderr/stdout summary; retain bounded ring buffer per hook and `sauce hooks logs <name>`.
- **Discovery/validation:** `sauce hooks list`, `sauce hooks validate`, `sauce hooks run <name> [payload]` (dry-run/test), `sauce hooks reload`.
- **Event catalog:** `sauce events list` shows topic, description, payload schema/example from module manifests or hook docs. Keep topics opaque in host; UI can read module-declared metadata.
- **JS API additions:**
  - `sauce.notify(title, body, opts)` → host notification/toast event
  - `sauce.launcher.show(query?)` / `sauce.launcher.toggle()` via IPC, not module import
  - `sauce.indexer.search(query, opts)`? No direct module coupling—call capability via existing IPC/capability adapter or simply `sauce.request('file-index:search', …)` / documented bus request topic.
  - `sauce.timer.after(ms, fn)` / `sauce.timer.every(ms, fn)` with automatic cleanup.
  - `sauce.env`, `sauce.paths` if useful, plus structured `sauce.log(level, …)`.
- **Security posture:** hooks are user-authored; no sandbox promise, but prevent implicit shell interpolation in KDL `run` argv, keep timeouts/output caps, and require explicit `shell: true` only if absolutely needed (prefer argv).

### KDL hook example (target)

```kdl
on "file-index:changed" {
  filter "path ~ *.pdf and event == created"
  debounce 500
  timeout 10s
  retry 2
  run notify-send "New PDF" "{{path}}"
}

on "battery:low" {
  filter "level < 20 and charging == false"
  debounce 30s
  run sauce call power save
}
```

### Preset/hook ecosystem

- Update `presets/hooks/downloads.mjs` to emit `file-index:changed` once indexer exists, or subscribe to it instead of using its own `Gio.FileMonitor` when the indexer is available.
- Keep hooks hot-reloadable and inspectable from Settings (a small Hooks page under system settings, if desired).

---

## 4. Automation module (future, built on hooks + indexer)

Automation is **not** an LLM feature and does not require `nl-planner`.

A future optional `automation` module can provide declarative, stateful workflows:

- **Triggers:** event topics (including indexer/hook events), schedule/cron, state changes, manual launcher command.
- **Conditions:** payload/state predicates, time windows, variables.
- **Actions:** call IPC target/method, emit event, run argv with template variables, open app/URI, show toast/notification, run indexer query, set state.
- **Control flow:** sequence, delay, wait-for-event, retry, branch, parallel.
- **Persistence:** workflow definitions in `$XDG_CONFIG_HOME/shell/automations/`, state in `$XDG_STATE_HOME/shell/automations/`, bounded logs/history.
- **UX:** launcher search entries for workflows, run/edit/enable/disable, dry-run, last run status. No natural-language planning in core.

Workflows can initially compile to hooks or reuse the hook runtime; hooks remain the low-level extension point.

---

## Suggested implementation order

1. **Documentation + `nl-planner` removal** — delete official LLM planner; update docs/README; keep deterministic `sauce do`.
2. **Hooks improvements** — wildcard/predicates, state, retries/logs, `sauce hooks` CLI, cleaner JS API.
3. **`indexer` module with ShowMe adapter** — Unix-socket client, capability contracts, status/control, graceful fallback.
4. **Launcher + extension integration** — semantic search section, previews/actions, `FileSearch` capability path.
5. **ShowMe surface polish** — status tile/dash card, query routing, collection/kind filters.
6. **Automation module** — only after hooks and indexer contracts are stable.

---

## Non-goals

- No built-in LLM/command-planner dependency in Sauce core.
- No duplicate embedding/model implementation inside Sauce; ShowMe owns semantic indexing.
- No host or launcher knowledge of ShowMe socket paths or schemas—only the `indexer` module translates.
- No automatic background file watching outside the user-configured ShowMe folders.
