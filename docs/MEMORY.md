# `memory` — Local-First Desktop Memory & Work Timeline

Status: **design / roadmap** (not yet implemented).

`memory` is Sauce's long-term desktop memory: a searchable timeline of what happened on screen, what you worked on, and what the desktop state looked like at any point.

It combines:

- cheap structured desktop events (windows, apps, workspaces, browser, media, calendar, screen-time)
- privacy-sensitive visual keyframes
- local vision-language summaries (“one sentence about the work”)
- aggressive deduplication, caching, and retention

The goal is Windows Recall-class usefulness without Recall's resource waste or cloud/privacy baggage.

---

## 1. Product goals

### Goals

- Answer **“What was I doing at 14:00 yesterday?”** with both structured context and a concise work summary.
- Answer **“Show me that receipt / slide / diagram / page I saw yesterday.”** by pairing visual memory with the semantic file indexer.
- Let users **resume a workspace** from a saved snapshot.
- Stay **local-first and encrypted**, with opt-in capture and hard exclusions for sensitive apps.
- Run efficiently on laptops: event-driven, low idle cost, aggressive dedupe, bounded storage, optional GPU acceleration.
- Stay zero-coupling: `memory` exposes capabilities and events; other modules never import it.

### Non-goals

- Not a cloud service or telemetry product.
- Not a keylogger or password/form-field recorder.
- Not a full screen recording archive.
- Not a natural-language command planner.
- Not a second file-content indexer; file/document search belongs to the `indexer` / ShowMe capability.

---

## 2. Architecture overview

```text
  compositor / screen-time / browser / media / calendar / notifications
                    │
                    ▼
        ┌───────────────────────┐
        │  memory (module)      │
        │  event ingestion      │
        │  sessionizer          │
        │  frame sampler        │
        │  dedupe + cache       │
        │  summary scheduler    │
        │  timeline store       │
        │  search + UI/API      │
        └───────┬───────────────┘
                │ optional capabilities
     ┌──────────┼───────────────────┐
     ▼          ▼                   ▼
screen-capture  vision-describer   semantic-index
(portal /       (local VLM         (ShowMe / indexer)
 compositor)     adapter)
```

### Module identity

- **Module ID:** `memory`
- **Kind:** `service` + UI surfaces
- **Provides:** `memory` capability (`activity-timeline`, search, status, controls, snapshots)
- **Consumes (all optional):**
  - `compositor` — active window, workspace, output, title, app ID
  - `screen-capture` — screenshot/window frame provider (portal/compositor; likely added to `capture` or a dedicated provider)
  - `vision-describer` — local VLM provider capability
  - `semantic-index` — embedding/vector search provider (e.g. ShowMe/indexer)
  - `screen-time` — app/website session telemetry
  - `browser` — active tab/URL/title (where permitted)
  - `media` — playback state
  - `calendar` — meeting/event context
  - `notifications` — optional context (metadata only)

If an optional capability is absent, `memory` degrades rather than fails.

---

## 3. Capture pipeline

### 3.1 Event ingestion (cheap, always-on when enabled)

Subscribe to structured events from the bus:

- window focus/blur, title changes, app launch/close
- workspace and output changes
- browser tab/URL changes
- media play/pause/track changes
- calendar event transitions
- screen-time app/site sessions
- clipboard/paste metadata only if explicitly enabled (never raw password fields)
- manual markers (`memory:mark`, e.g. “remember this”)

Events are tiny rows and form the backbone of the timeline even when screen framing is disabled.

### 3.2 Sessionizer

Collapse raw events into **work episodes**:

- merge dense events within a configurable time window (e.g. 2–10 minutes)
- group by app/window/file/URL/workspace
- ignore focus flicker (< 200 ms) and transient popups
- produce episodes like:
  - `LibreOffice Calc — Q3 budget — 14:02–14:41`
  - `Firefox — GitHub / niri PR — 14:41–15:10`

Episodes are searchable and can be displayed without any screenshots.

### 3.3 Frame sampling policy

Only capture when something meaningful changed:

- event-triggered capture on:
  - active app/window transitions
  - document/tab/URL changes
  - workspace switch after settling
  - manual marker
- periodic heartbeat capture only while the screen is active and only if change detection says the frame differs
- never capture while locked/greeter/screen-off/inhibited/secure session
- configurable per-monitor vs active-window mode

Suggested defaults:

- resolution: capped thumbnail/keyframe (e.g. 720px short edge / 1280px long edge)
- format: WebP/AVIF thumbnails; optional higher-res keyframe for pinned moments
- minimum interval: 5–15 s while active; 30–60 s heartbeat max
- skip duplicate frames before writing to disk

### 3.4 Frame change detection & dedupe

Every candidate frame passes through a cheap ladder before any VLM call:

1. **Context gate**
   - app ID, window title, workspace, URL/path change → new episode candidate
2. **Exact hash** (`blake3` / `xxhash`)
   - identical bytes → drop
3. **Perceptual hash** (`pHash` / `dHash`)
   - near-identical frame → drop or merge with previous keyframe
4. **Pixel diff / change ratio**
   - e.g. ignore cursor blink, clock ticks, video players with no semantic context change where configured
5. **OCR/text delta** (optional, if cheap OCR is available)
   - same text + same title + same layout → no new summary
6. **Semantic boundary confirmation**
   - combine context + diff score; only enqueue VLM when threshold exceeded

Track dedupe telemetry:

- `frames_captured`
- `frames_deduped`
- `vlm_jobs_enqueued` / `vlm_jobs_skipped`
- `avg_queue_delay`
- `bytes_written_per_hour`

### 3.5 Content-addressed blob store

- Thumbnails and pinned keyframes are stored by content hash.
- Duplicate images across time or monitors share one blob.
- Database references blob IDs; eviction removes unreferenced blobs.
- Optional full-res frame kept only for pinned entries or explicit export.

---

## 4. Vision summaries (“what did you do?”)

### 4.1 Summary unit

Summaries describe **work transitions**, not every frame:

```json
{
  "summary": "Comparing vendor totals in the Q3 budget spreadsheet.",
  "activity": "editing-spreadsheet",
  "app": "libreoffice-calc",
  "entities": ["Q3 budget", "vendor totals"],
  "confidence": 0.86,
  "provider": "local-vision",
  "modelVersion": "…",
  "createdAt": "2026-12-19T14:12:00Z"
}
```

### 4.2 Context prompt

Where available, send structured context alongside the keyframe:

- active app name + window title
- workspace/output
- previous episode summary (for continuity)
- recent event topics (file path, URL, media title, meeting name)
- optional OCR excerpt

The prompt asks the model for a concise one-sentence work description and a normalized activity label. The model should never invent UI details it cannot see.

### 4.3 Provider boundary

`memory` never embeds a specific model. It consumes an optional **`vision-describer`** capability:

```ts
interface VisionSummaryRequest {
  imagePath: string;
  context: {
    appId?: string;
    appName?: string;
    windowTitle?: string;
    workspace?: string;
    previousSummary?: string;
    entities?: string[];
    ocrText?: string;
  };
  signal?: AbortSignal;
}

interface VisionSummaryResult {
  summary: string;
  activity?: string;
  entities?: string[];
  confidence?: number;
}

interface VisionDescriber {
  readonly id: string;
  summarize(req: VisionSummaryRequest): Promise<VisionSummaryResult>;
}
```

Provider options:

- optional local VLM module/backend (`llama.cpp` with a small quantized VLM on GPU/CPU, ONNX Runtime, NPU where available)
- future external providers via user-installed modules
- when no provider exists, use deterministic summaries from app/title/URL/OCR context, e.g. `"Worked in LibreOffice Calc on 'Q3 budget'"`

The provider handles model lifecycle, idle unload, low-priority scheduling, and model download/configuration outside the `memory` module.

### 4.4 Queueing & scheduling

- Persistent job queue with bounded size.
- Coalesce queued jobs per episode; only the latest meaningful keyframe wins.
- Exponential retry/backoff for provider failures; jobs expire if stale.
- Run inference at low priority (`Nice=10`, idle IO class); pause on battery saver / explicit pause / fullscreen secure apps if configured.
- Cache summaries by `(keyframe hash, context hash, provider/model version, prompt version)` so identical frames/context never invoke the model twice.
- Batch multiple frames per provider call only if the provider supports it; otherwise sequential with a hard concurrency cap (default 1–2).

---

## 5. Storage model

Use SQLite (WAL mode) for metadata/search and a content-addressed blob directory for images.

Suggested tables:

```sql
episodes (
  id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  app_id TEXT,
  app_name TEXT,
  window_title TEXT,
  workspace TEXT,
  output TEXT,
  url TEXT,
  file_path TEXT,
  activity TEXT,
  summary TEXT,
  summary_id TEXT,
  frame_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0
);

events (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  episode_id TEXT,
  app_id TEXT,
  window_title TEXT,
  workspace TEXT,
  output TEXT,
  payload_json TEXT
);

frames (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  episode_id TEXT,
  output TEXT,
  width INTEGER,
  height INTEGER,
  content_hash TEXT NOT NULL,
  phash TEXT,
  blob_id TEXT NOT NULL,
  ocr_text TEXT,
  dedupe_score REAL,
  pinned INTEGER NOT NULL DEFAULT 0
);

summaries (
  id TEXT PRIMARY KEY,
  episode_id TEXT,
  frame_id TEXT,
  sentence TEXT NOT NULL,
  activity TEXT,
  entities_json TEXT,
  confidence REAL,
  provider TEXT,
  model_version TEXT,
  prompt_version TEXT,
  created_at INTEGER NOT NULL
);

meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
```

Optional FTS5 virtual table on `episodes.summary`, `window_title`, `url`, `file_path`, `ocr_text`.

Retention settings:

- `episodes` and `events`: keep by default indefinitely or 90/180/365 days (user-selectable)
- thumbnails/keyframes: 7/30/90 days, or forever for pinned
- raw frames: never stored unless pinned/exported
- auto-vacuum/prune blobs unreferenced after retention pass
- disk budget cap + warning/status in UI

### Encryption

- Default local-only storage with `0700` dirs / `0600` files.
- Optional encryption at rest for DB and/or blobs using a key stored in the OS keyring (Secret Service / libsecret) or passphrase.
- Encrypt text summaries and OCR text when enabled; never log contents.
- Export creates explicit user-requested archive; purge/delete removes DB rows + blobs.

---

## 6. Search & query UX

### Search layers

1. **Structured filters:** time range, app, workspace, activity, URL/file path, pinned
2. **Full-text search:** FTS5 over summaries/titles/URLs/OCR
3. **Semantic search:** via optional `semantic-index` capability (Send timeline summaries/keyframe embeddings to indexer/ShowMe provider)
4. **File-content search:** delegates file/document/image queries to `indexer`/ShowMe; timeline links matching paths/files to screen moments

### Launcher integration

Prefixes and examples:

- `memory: Q3 budget` / `when:` / `recall:`
- natural queries: “what was I doing at 2pm yesterday”, “that architecture diagram”, “receipt from Tuesday”

Results show:

- sentence summary, app icon, time, duration
- thumbnail/keyframe preview
- matched files/documents (when indexer is available)
- actions:
  - Open timeline entry / keyframe
  - Resume session/workspace
  - Open app/file/URL
  - Show in file manager
  - Copy summary/path
  - Pin / delete / exclude app

### Timeline UI

- Overlay/panel with day → hour → episode grouping
- keyboard-first navigation, search/filter bar, detail pane
- keyframe preview + summary + structured events + linked files
- recording indicator (recording/paused) with quick pause/resume/private-session controls
- storage usage and retention dashboard
- accessibility: full keyboard operation, screen-reader labels, high-contrast/reduced-motion support

### CLI / IPC

```text
sauce call memory status
sauce call memory search "architecture diagram"
sauce call memory pause
sauce call memory resume
sauce call memory toggle
sauce call memory recent 20
sauce call memory stats
sauce call memory pin <episode-id>
sauce call memory delete <episode-id>
sauce call memory purge --before 2026-01-01
```

---

## 7. Privacy & security

Privacy is a first-class product feature, not a setting footnote.

### Defaults

- Opt-in on first use with a clear explanation of what is stored.
- Visible recording state in bar/dash or tray-equivalent; one keyboard shortcut to pause.
- No network calls; model inference and search stay local.
- No telemetry/analytics from memory.

### Automatic exclusions

Never capture or summarize:

- lock screen, greeter, polkit auth dialogs, OSK secure fields
- password managers and credential UIs (app-id/title heuristics + user denylist)
- private/incognito browser windows (from browser capability if available)
- DRM-protected/black video frames and secure portals
- fullscreen games / explicit “private session” mode when user enables it
- hidden/temporary windows marked sensitive by compositor metadata when available

User-configurable:

- per-app allow/deny list (deny by default for newly detected sensitive apps if desired)
- per-monitor capture
- pause schedule / work hours
- text/OCR redaction patterns (API keys, tokens, email/phone regex if enabled)

### Delete & control

- Delete single episode, day, app, or time range; immediately removes blobs/FTS/embeddings.
- “Forget last 5 minutes” quick action.
- Export user data as JSON/zip for portability.
- Optional PIN/lock for viewing timeline inside session, separate from full-disk encryption.

---

## 8. Resource budgets & performance

Target: negligible idle cost, bounded active cost, graceful degradation on low-end machines.

- **Idle:** 0 Hz timers; only event subscriptions active.
- **Active capture:** event-driven, capped frequency; hashing in worker/helper; no synchronous full-res decode on GTK thread.
- **Frame pipeline:** downscale early; write-behind queue; batch SQLite transactions; WAL.
- **VLM:** only on meaningfully changed states; 1–2 concurrent jobs max; low priority; pause on battery/performance; configurable max jobs/hour; cache by hashes.
- **Memory:** bounded ring buffer for recent frames/hashes (e.g. 8–16 per monitor); LRU caches; explicit cleanup on lock/suspend.
- **Disk:** default caps (e.g. 500 MB–2 GB thumbnails) with tiered prune; content dedupe for identical frames; no raw video storage.
- **Status metrics:** capture rate, dedupe ratio, queue depth, inference latency, DB/blob size, dropped jobs.

If VLM is unavailable or too slow:

- timeline still works with event + app/title/URL/OCR summaries
- summaries are marked `provider: none / heuristic`
- VLM jobs remain queued only up to a bounded TTL and then downgrade to heuristic summaries

---

## 9. Integrations (zero coupling)

### `screen-time`
- source of app/website usage sessions and goals; memory enriches with keyframes/sentences.
- memory can emit `memory:episode` events for screen-time dashboards.

### `indexer` / ShowMe
- optional `semantic-index` provider for timeline semantic search.
- cross-link timeline entries to indexed files via path/URL/title matching.
- “show me” queries can merge file hits and memory moments; opening a timeline tied to a file can open at the matching page/timestamp.
- Never import ShowMe code into memory; all communication is through the generic capability contract.

### `launcher`
- consumes `memory` capability optionally; adds `memory:` prefix and natural-language timeline results.
- exposes actions (`Resume session`, `Open moment`, `Pause recording`).

### `compositor` / `screen-capture`
- generic window/workspace metadata and screenshot provider; no compositor-specific code in `memory`.

### `notifications` / `calendar` / `browser` / `media`
- optional contextual events; each integration is a capability subscription, not an import.

---

## 10. Workspace snapshots & session restore

A high-value extension built on the same store:

- Record structured desktop state at episode/snapshot boundaries:
  - open apps + window titles/workspace/output/floating/focused
  - browser tabs/URLs (via browser capability if permitted)
  - media playing + position
  - active document paths from window titles/recent files
- UI action: **“Resume this session”** / **“Restore workspace”**:
  - launches missing apps via `launcher`/desktop apps
  - moves windows to workspaces via `compositor`
  - offers to reopen browser tabs/documents where trustworthy
  - best-effort restore; never forced; preview before restore
- Snapshot storage is metadata-only by default; keyframes optional.

---

## 11. Failure handling

| Failure | Behavior |
| --- | --- |
| Screen capture permission denied | Event-only timeline; visible status/help |
| Compositor unavailable | Event-only timeline; no window metadata |
| `vision-describer` absent | Heuristic summaries from app/title/URL/OCR |
| VLM timeout/OOM | Retry with backoff, then heuristic fallback; bounded queue |
| Disk full | Stop new frame/blob writes, prune/compact candidates, warn via status/toast |
| DB corruption | Quarantine file, start fresh with recovery notice; never crash shell |
| Lock/suspend | Immediate pause, flush state, clear volatile frame buffers |
| `semantic-index` absent | Local FTS + structured search still work |

---

## 12. Testing & verification

- Unit tests for sessionization, hash/phash dedupe, retention, queue coalescing/cache keys.
- Privacy tests: locked/secure/denied apps never create frames or summaries.
- Provider contract tests with a mock `vision-describer`.
- SQLite migration/retention tests with synthetic events.
- No-GTK module lint (zero `#gtk`/`getGI`/`gi://` leakage).
- Resource tests: idle event count = 0, bounded queue, no growth after retention.
- UI/GJS smoke for timeline overlay, search, pause/resume, delete/export.
- Live integration tests with mock compositor/screen-capture + ShowMe/indexer provider.

---

## 13. Implementation phases

### Phase 1 — Event timeline foundation
- module scaffold + capability contract + events
- subscribe to compositor/screen-time/browser/media/calendar events
- sessionizer + SQLite schema + FTS5
- timeline UI/launcher `memory:` search
- pause/resume/status/privacy settings

### Phase 2 — Frames & dedupe
- generic `screen-capture` capability integration
- sampling policy, exact/perceptual hashing, change detection
- content-addressed encrypted/capped blob store + retention
- thumbnail display/detail preview + storage stats

### Phase 3 — Vision summaries
- `vision-describer` capability + local provider adapter module
- context prompt + JSON schema + summary cache/queue
- episode summaries in timeline and launcher
- heuristic fallback summaries

### Phase 4 — Search & pairing
- optional `semantic-index` integration with indexer/ShowMe
- cross-link files/content hits with timeline moments
- unified launcher ranking + natural query support

### Phase 5 — Workspace memory
- session snapshots + restore preview/action
- browser/document/media state capture where permitted
- export/import, encryption/keyring, retention presets

---

## 14. Open design questions

- Should screen capture live as an optional `screen-capture` capability on the `capture` module, or a standalone provider module?
- Which local VLM provider(runtime/model) ships as optional default, and how are model downloads/updates managed?
- SQLCipher vs native encryption helper for encrypted metadata storage; keyring vs passphrase unlock?
- How much OCR should run eagerly vs only when the VLM provider requests context?
- Should timeline embeddings be stored by `memory` or delegated entirely to `semantic-index` (ShowMe)?
- What is the default retention/disk budget so it feels magical without surprising disk use?
- How should workspace restore work across Niri/Hyprland/sauce-compositor without compositor-specific code in `memory`?
