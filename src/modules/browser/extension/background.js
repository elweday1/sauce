/* global chrome, URL */

// NoTabs 3.0 (Sauce Browser Bridge):
// 1. Optional 1 tab = 1 chromeless compositor window ("popup" type), gated by persisted noTabsEnabled.
// 2. Maintains a persistent Native Messaging port to com.sauce.browser_bridge
//    ($XDG_RUNTIME_DIR/sauce-browser.sock) for live state streaming (tabs, media,
//    downloads, privacy, sessions) + bidirectional RPC control.

const NATIVE_HOST = "com.sauce.browser_bridge";
const DOWNLOAD_POLL_MS = 350;
const MANIFEST_STORAGE_KEY = "sauceManifestsV1";
const MAX_STORED_MANIFESTS = 160;

const detaching = new Set();
const pinnedNormalWindows = new Set();

const tabLastFocusedAt = new Map();
const tabLastAudibleAt = new Map();
const tabPrevAudible = new Map();
const tabLastFavUrl = new Map();
const tabLastUrl = new Map();
const tabNavigating = new Set();
const lastMediaTabSnap = new Map();
const tabMeta = new Map();
const tabBadge = new Map();
const tabWakeLock = new Map();
const siteManifests = new Map();
const tabFrameMedia = new Map();
const tabFramePrivacy = new Map();
const tabInfoCache = new Map();
const downloadStats = new Map();

let noTabsEnabled = true;
let focusedWindowId = chrome.windows.WINDOW_ID_NONE;
let port = null;
let reconnectTimer = null;
let reconnectDelayMs = 250;

let lastSentTabsSig = "";
let lastSentMediaSig = "";
let lastSentPrivacySig = "";
let lastSentDownloadsSig = "";
let lastSentSessionsSig = "";
let lastSentManifestsSig = "";

let tabsTimer = null;
let mediaTimer = null;
let mediaCoalesceTimer = null;
let mediaPendingFlush = false;
let manifestPersistTimer = null;
let downloadsPollTimer = null;
let downloadsSyncing = false;
let downloadsPendingResync = false;

function updateTabInfoCache(tab) {
  if (!tab || tab.id == null || tab.id < 0) return;
  const prev = tabInfoCache.get(tab.id);
  tabInfoCache.set(tab.id, {
    id: tab.id,
    windowId: tab.windowId ?? prev?.windowId,
    url: tab.url !== undefined ? tab.url : (prev?.url || ""),
    title: tab.title !== undefined ? tab.title : (prev?.title || ""),
    mutedInfo: tab.mutedInfo !== undefined ? tab.mutedInfo : prev?.mutedInfo,
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const configReady = chrome.storage.local
  .get({ noTabsEnabled: true, [MANIFEST_STORAGE_KEY]: [] })
  .then((res) => {
    noTabsEnabled = res.noTabsEnabled !== false;
    const stored = Array.isArray(res[MANIFEST_STORAGE_KEY]) ? res[MANIFEST_STORAGE_KEY] : [];
    for (const item of stored) {
      if (!item || typeof item !== "object") continue;
      const origin = getUrlOrigin(item.origin);
      const manifestUrl = String(item.manifestUrl || "").trim();
      if (!origin || !isHttpUrl(origin) || !isHttpUrl(manifestUrl)) continue;
      siteManifests.set(origin, { ...item, origin, manifestUrl });
    }
  })
  .catch(() => {
    noTabsEnabled = true;
  });

function getUrlOrigin(rawUrl) {
  const str = String(rawUrl || "").trim();
  if (!str) return "";
  try {
    return new URL(str).origin;
  } catch {
    return "";
  }
}

function isHttpUrl(rawUrl) {
  return /^https?:\/\//i.test(String(rawUrl || "").trim());
}

// ── Native Messaging Port ────────────────────────────────────────────────────

function ensurePort() {
  if (port) return port;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST);
    reconnectDelayMs = 250;
    port.onMessage.addListener((msg) => {
      reconnectDelayMs = 250;
      handleRpc(msg);
    });
    port.onDisconnect.addListener(() => {
      port = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const delay = reconnectDelayMs;
      reconnectDelayMs = Math.min(2000, reconnectDelayMs * 2);
      reconnectTimer = setTimeout(ensurePort, delay);
    });
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    pushFullSyncSoon();
  } catch (err) {
    console.warn("[sauce-browser-bridge] connectNative failed:", err);
    port = null;
  }
  return port;
}

function postNative(obj) {
  const p = ensurePort();
  if (!p) return;
  try {
    p.postMessage(obj);
  } catch (err) {
    console.warn("[sauce-browser-bridge] postMessage failed:", err);
    port = null;
  }
}

let fullSyncScheduled = false;
let didStartupResync = false;
function pushFullSyncSoon() {
  if (fullSyncScheduled) return;
  fullSyncScheduled = true;
  setTimeout(async () => {
    fullSyncScheduled = false;
    await configReady;
    lastSentTabsSig = "";
    lastSentMediaSig = "";
    lastSentPrivacySig = "";
    lastSentDownloadsSig = "";
    lastSentSessionsSig = "";
    lastSentManifestsSig = "";
    lastMediaTabSnap.clear();
    postNative({ type: "config_updated", config: { noTabsEnabled } });
    emitManifestsNow(true);
    if (!didStartupResync) {
      didStartupResync = true;
      try {
        const tabs = await chrome.tabs.query({});
        await Promise.all(
          tabs.map(async (t) => {
            if (t.id == null || !isHttpUrl(t.url)) return;
            if (chrome.scripting?.executeScript) {
              try {
                await chrome.scripting.executeScript({
                  target: { tabId: t.id, allFrames: true },
                  files: ["page-hook.js"],
                  world: "MAIN",
                });
                await chrome.scripting.executeScript({
                  target: { tabId: t.id, allFrames: true },
                  files: ["content-bridge.js"],
                  world: "ISOLATED",
                });
              } catch {
                // Ignore restricted frames/tabs.
              }
            }
            try {
              await chrome.tabs.sendMessage(t.id, { type: "media_control", action: "sync" });
            } catch {
              // Ignore tabs without an active bridge.
            }
          })
        );
      } catch {
        // Ignore tab query failure on startup.
      }
    }
    await syncTabsAndMediaNow();
    await syncMediaNow();
    await syncDownloadsNow();
    await syncPrivacyNow();
    await syncSessionsNow();
  }, 30);
}

// ── State Builders ───────────────────────────────────────────────────────────

async function buildTabsState() {
  const [tabs, windows] = await Promise.all([
    chrome.tabs.query({}),
    chrome.windows.getAll({ populate: false }),
  ]);
  const focusedWin = windows.find((w) => w.focused);
  if (focusedWin) {
    focusedWindowId = focusedWin.id;
  } else if (windows.every((w) => !w.focused)) {
    focusedWindowId = chrome.windows.WINDOW_ID_NONE;
  }

  const now = Date.now();
  const seenTabIds = new Set();
  const normalized = tabs.map((t) => {
    seenTabIds.add(t.id);
    updateTabInfoCache(t);
    const isFocused = Boolean(t.active) && t.windowId === focusedWindowId;
    if (isFocused && !tabLastFocusedAt.has(t.id)) {
      tabLastFocusedAt.set(t.id, now);
    }
    const isAudible = Boolean(t.audible);
    const wasAudible = tabPrevAudible.get(t.id) || false;
    if (isAudible && (!wasAudible || !tabLastAudibleAt.has(t.id))) {
      tabLastAudibleAt.set(t.id, now);
    }
    tabPrevAudible.set(t.id, isAudible);

    const meta = tabMeta.get(t.id);
    const badge = tabBadge.get(t.id);
    const wakeLockActive = Boolean(tabWakeLock.get(t.id));
    const mf = siteManifests.get(getUrlOrigin(t.url));
    return {
      id: t.id,
      windowId: t.windowId,
      title: t.title || "",
      url: t.url || "",
      favIconUrl: t.favIconUrl || "",
      active: Boolean(t.active),
      focused: isFocused,
      audible: isAudible,
      muted: Boolean(t.mutedInfo?.muted),
      loading: tabNavigating.has(t.id) && t.status === "loading",
      pinned: Boolean(t.pinned),
      themeColor: meta?.themeColor || mf?.themeColor || null,
      siteName: meta?.siteName || mf?.shortName || mf?.name || "",
      badgeCount: badge?.count ?? null,
      badgeFlag: Boolean(badge?.flag),
      wakeLockActive,
      lastAudibleAt: tabLastAudibleAt.get(t.id) || 0,
      lastFocusedAt: tabLastFocusedAt.get(t.id) || 0,
    };
  });

  for (const cachedId of Array.from(tabInfoCache.keys())) {
    if (!seenTabIds.has(cachedId)) tabInfoCache.delete(cachedId);
  }

  return { rawTabs: tabs, tabs: normalized };
}

async function buildMediaState(existingRawTabs) {
  const rawTabs = existingRawTabs || (await chrome.tabs.query({}));
  const tabMap = new Map(rawTabs.map((t) => [t.id, t]));
  const entries = [];

  for (const [tabId, frames] of Array.from(tabFrameMedia.entries())) {
    const tab = tabMap.get(tabId);
    if (!tab) {
      tabFrameMedia.delete(tabId);
      continue;
    }

    let best = null;
    let bestTier = 0;
    let bestTop = -1;
    let bestTs = -1;

    for (const frame of frames.values()) {
      const playing = Boolean(frame.playing);
      const durationSec = Number(frame.durationSec) || 0;
      const hasMeta = Boolean(
        frame.title || frame.artist || frame.album || frame.artUrl
      );

      let tier = 0;
      if (playing) {
        tier = 3;
      } else if (durationSec > 0) {
        tier = 2;
      } else if (hasMeta) {
        tier = 1;
      }
      if (tier === 0) continue;

      const topScore = frame.isTop ? 1 : 0;
      const ts = Number(frame.updatedAtMs) || 0;
      if (
        tier > bestTier ||
        (tier === bestTier && topScore > bestTop) ||
        (tier === bestTier && topScore === bestTop && ts >= bestTs)
      ) {
        best = frame;
        bestTier = tier;
        bestTop = topScore;
        bestTs = ts;
      }
    }

    if (!best) continue;

    const meta = tabMeta.get(tab.id);
    const mf = siteManifests.get(getUrlOrigin(tab.url));
    const volume =
      best.volume != null && Number.isFinite(Number(best.volume))
        ? Number(best.volume)
        : 1;

    entries.push({
      id: `browser:tab:${tab.id}`,
      tabId: tab.id,
      windowId: tab.windowId,
      url: tab.url || "",
      title: best.title || tab.title || "",
      artist: best.artist || "",
      album: best.album || "",
      artUrl: best.artUrl || "",
      playing: Boolean(best.playing),
      muted: Boolean(tab.mutedInfo?.muted || best.muted),
      positionSec: Number(best.positionSec) || 0,
      durationSec: Number(best.durationSec) || 0,
      rate: Number(best.rate) > 0 ? Number(best.rate) : 1,
      volume,
      canNext: Boolean(best.canNext),
      canPrev: Boolean(best.canPrev),
      canSeek: Boolean(best.canSeek),
      updatedAtMs: Number(best.updatedAtMs) || Date.now(),
      siteName: meta?.siteName || mf?.shortName || mf?.name || "",
    });
  }

  return entries;
}

function extractDownloadBasename(filename, url) {
  const fileTail = String(filename || "")
    .split(/[\\/]/)
    .pop();
  if (fileTail) return fileTail;
  try {
    const urlTail = new URL(String(url || "")).pathname.split("/").pop();
    if (urlTail) return urlTail;
  } catch {
    // Ignore invalid download URL.
  }
  return "download";
}

function stopDownloadPolling() {
  if (downloadsPollTimer) {
    clearInterval(downloadsPollTimer);
    downloadsPollTimer = null;
  }
}

function startDownloadPolling() {
  if (downloadsPollTimer) return;
  downloadsPollTimer = setInterval(() => {
    syncDownloadsNow();
  }, DOWNLOAD_POLL_MS);
}

async function buildDownloadsState(limit = 25, updateTimer = true) {
  const items = await chrome.downloads.search({
    orderBy: ["-startTime"],
    limit,
  });
  const now = Date.now();
  const seen = new Set();
  let hasActiveUnpaused = false;

  const list = items.map((d) => {
    seen.add(d.id);
    const state = d.state || "in_progress";
    const paused = Boolean(d.paused);
    const bytesReceived = Number(d.bytesReceived) || 0;
    const totalBytes = Number(d.totalBytes) || 0;
    const url = d.finalUrl || d.url || "";
    const progress =
      totalBytes > 0 ? Math.min(1, Math.max(0, bytesReceived / totalBytes)) : null;

    let speedBps = 0;
    const prev = downloadStats.get(d.id);
    if (state === "in_progress" && !paused) {
      hasActiveUnpaused = true;
      if (prev) {
        const dtSec = (now - prev.tsMs) / 1000;
        const dBytes = Math.max(0, bytesReceived - prev.bytesReceived);
        if (dtSec >= 0.05) {
          const instant = dBytes / dtSec;
          speedBps =
            prev.speedBps > 0 ? 0.6 * instant + 0.4 * prev.speedBps : instant;
        } else {
          speedBps = prev.speedBps || 0;
        }
      }
      downloadStats.set(d.id, { bytesReceived, tsMs: now, speedBps });
    } else {
      downloadStats.set(d.id, { bytesReceived, tsMs: now, speedBps: 0 });
    }

    const roundedSpeed = Math.round(speedBps);
    const etaSec =
      state === "in_progress" && !paused && roundedSpeed > 0 && totalBytes > 0
        ? Math.max(0, Math.round((totalBytes - bytesReceived) / roundedSpeed))
        : null;

    return {
      id: d.id,
      filename: d.filename || "",
      basename: extractDownloadBasename(d.filename, url),
      url,
      state,
      paused,
      bytesReceived,
      totalBytes,
      progress,
      speedBps: roundedSpeed,
      etaSec,
      mime: d.mime || "",
      exists: d.exists !== false,
      startTime: d.startTime || "",
      endTime: d.endTime || undefined,
    };
  });

  for (const id of Array.from(downloadStats.keys())) {
    if (!seen.has(id)) downloadStats.delete(id);
  }

  if (updateTimer) {
    if (hasActiveUnpaused) {
      startDownloadPolling();
    } else {
      stopDownloadPolling();
    }
  }

  return list;
}

async function buildPrivacyState(existingRawTabs) {
  const rawTabs = existingRawTabs || (await chrome.tabs.query({}));
  const tabMap = new Map(rawTabs.map((t) => [t.id, t]));
  const entries = [];

  for (const [tabId, frames] of Array.from(tabFramePrivacy.entries())) {
    const tab = tabMap.get(tabId);
    if (!tab) {
      tabFramePrivacy.delete(tabId);
      continue;
    }

    let mic = false;
    let camera = false;
    let screen = false;
    let origin = "";

    for (const frame of frames.values()) {
      if (frame.mic) mic = true;
      if (frame.camera) camera = true;
      if (frame.screen) screen = true;
      if (!origin && frame.origin) origin = frame.origin;
    }

    if (!mic && !camera && !screen) continue;
    const meta = tabMeta.get(tab.id);
    entries.push({
      tabId: tab.id,
      windowId: tab.windowId,
      url: tab.url || "",
      origin: origin || getUrlOrigin(tab.url),
      siteName: meta?.siteName || "",
      title: tab.title || "",
      mic,
      camera,
      screen,
    });
  }

  return entries;
}

async function buildSessionsState(limit = 25) {
  const maxResults = Math.min(25, Math.max(1, Number(limit || 25)));
  const sessions = await chrome.sessions.getRecentlyClosed({ maxResults });
  const entries = [];

  for (const s of sessions || []) {
    const rawTs = Number(s.lastModified) || 0;
    const closedAtMs = rawTs > 1e12 ? rawTs : rawTs * 1000;

    if (s.tab) {
      if (!s.tab.sessionId) continue;
      entries.push({
        sessionId: s.tab.sessionId,
        title: s.tab.title || s.tab.url || "",
        url: s.tab.url || "",
        favIconUrl: s.tab.favIconUrl || "",
        closedAtMs,
      });
    } else if (s.window && Array.isArray(s.window.tabs)) {
      if (s.window.tabs.length === 1) {
        const t = s.window.tabs[0];
        const sid = s.window.sessionId || t.sessionId;
        if (!sid) continue;
        entries.push({
          sessionId: sid,
          title: t.title || t.url || "",
          url: t.url || "",
          favIconUrl: t.favIconUrl || "",
          closedAtMs,
        });
      } else {
        for (const t of s.window.tabs) {
          const sid = t.sessionId || s.window.sessionId;
          if (!sid) continue;
          entries.push({
            sessionId: sid,
            title: t.title || t.url || "",
            url: t.url || "",
            favIconUrl: t.favIconUrl || "",
            closedAtMs,
          });
        }
      }
    }
  }

  return entries;
}

// ── Live Sync Emitters ───────────────────────────────────────────────────────

function computeTabsSig(tabs) {
  return JSON.stringify(
    tabs.map((t) => [
      t.id,
      t.windowId,
      t.title,
      t.url,
      t.favIconUrl,
      t.active,
      t.focused,
      t.audible,
      t.muted,
      t.loading,
      t.pinned,
      t.themeColor,
      t.siteName,
      t.badgeCount,
      t.badgeFlag,
      t.wakeLockActive,
    ])
  );
}

function computeMediaSig(media) {
  return JSON.stringify(media);
}

function computeDownloadsSig(downloads) {
  return JSON.stringify(downloads);
}

function computePrivacySig(privacy) {
  return JSON.stringify(privacy);
}

function computeSessionsSig(sessions) {
  return JSON.stringify(sessions);
}

function didMediaTabsChange(rawTabs) {
  const prevKeys = new Set(lastMediaTabSnap.keys());
  let changed = false;
  for (const t of rawTabs) {
    if (!tabFrameMedia.has(t.id)) continue;
    const snap = `${t.title || ""}|${t.url || ""}|${Boolean(t.mutedInfo?.muted)}`;
    if (lastMediaTabSnap.get(t.id) !== snap) {
      lastMediaTabSnap.set(t.id, snap);
      changed = true;
    }
    prevKeys.delete(t.id);
  }
  for (const oldId of prevKeys) {
    lastMediaTabSnap.delete(oldId);
    changed = true;
  }
  return changed;
}

function scheduleTabsSync() {
  if (tabsTimer) clearTimeout(tabsTimer);
  tabsTimer = setTimeout(syncTabsAndMediaNow, 60);
}

function scheduleMediaSync(immediate = false) {
  if (immediate) {
    if (mediaTimer) {
      clearTimeout(mediaTimer);
      mediaTimer = null;
    }
    if (mediaCoalesceTimer) {
      mediaPendingFlush = true;
      return;
    }
    void syncMediaFast();
    mediaCoalesceTimer = setTimeout(() => {
      mediaCoalesceTimer = null;
      if (mediaPendingFlush) {
        mediaPendingFlush = false;
        void syncMediaFast();
      }
    }, 16);
    return;
  }
  if (mediaTimer) clearTimeout(mediaTimer);
  mediaTimer = setTimeout(() => {
    mediaTimer = null;
    void syncMediaFast();
  }, 25);
}

async function syncMediaFast() {
  try {
    let allCached = true;
    for (const tabId of tabFrameMedia.keys()) {
      if (!tabInfoCache.has(tabId)) {
        allCached = false;
        break;
      }
    }
    const rawTabs = allCached
      ? Array.from(tabInfoCache.values())
      : await chrome.tabs.query({});
    if (!allCached) {
      for (const t of rawTabs) updateTabInfoCache(t);
    }
    didMediaTabsChange(rawTabs);
    const media = await buildMediaState(rawTabs);
    const mediaSig = computeMediaSig(media);
    if (mediaSig === lastSentMediaSig) return;
    lastSentMediaSig = mediaSig;
    postNative({ type: "media_updated", media });
  } catch (err) {
    console.warn("[sauce-browser-bridge] media sync failed:", err);
  }
}

async function syncTabsAndMediaNow() {
  tabsTimer = null;
  try {
    const { rawTabs, tabs } = await buildTabsState();
    const tabsSig = computeTabsSig(tabs);
    if (tabsSig !== lastSentTabsSig) {
      lastSentTabsSig = tabsSig;
      postNative({ type: "tabs_updated", tabs });
    }
    const mediaTabsChanged = didMediaTabsChange(rawTabs);
    if (tabFrameMedia.size > 0 && mediaTabsChanged) {
      const media = await buildMediaState(rawTabs);
      const mediaSig = computeMediaSig(media);
      if (mediaSig !== lastSentMediaSig) {
        lastSentMediaSig = mediaSig;
        postNative({ type: "media_updated", media });
      }
    }
  } catch (err) {
    console.warn("[sauce-browser-bridge] tabs sync failed:", err);
  }
}

async function syncMediaNow() {
  mediaTimer = null;
  try {
    const rawTabs = await chrome.tabs.query({});
    didMediaTabsChange(rawTabs);
    const media = await buildMediaState(rawTabs);
    const mediaSig = computeMediaSig(media);
    if (mediaSig === lastSentMediaSig) return;
    lastSentMediaSig = mediaSig;
    postNative({ type: "media_updated", media });
  } catch (err) {
    console.warn("[sauce-browser-bridge] media sync failed:", err);
  }
}

async function syncDownloadsNow() {
  if (downloadsSyncing) {
    downloadsPendingResync = true;
    return;
  }
  downloadsSyncing = true;
  try {
    do {
      downloadsPendingResync = false;
      const downloads = await buildDownloadsState(25, true);
      const downloadsSig = computeDownloadsSig(downloads);
      if (downloadsSig !== lastSentDownloadsSig) {
        lastSentDownloadsSig = downloadsSig;
        postNative({ type: "downloads_updated", downloads });
      }
    } while (downloadsPendingResync);
  } catch (err) {
    console.warn("[sauce-browser-bridge] downloads sync failed:", err);
  } finally {
    downloadsSyncing = false;
  }
}

async function syncPrivacyNow() {
  try {
    const privacy = await buildPrivacyState();
    const privacySig = computePrivacySig(privacy);
    if (privacySig === lastSentPrivacySig) return;
    lastSentPrivacySig = privacySig;
    postNative({ type: "privacy_updated", privacy });
  } catch (err) {
    console.warn("[sauce-browser-bridge] privacy sync failed:", err);
  }
}

async function syncSessionsNow() {
  try {
    const sessions = await buildSessionsState(25);
    const sessionsSig = computeSessionsSig(sessions);
    if (sessionsSig === lastSentSessionsSig) return;
    lastSentSessionsSig = sessionsSig;
    postNative({ type: "sessions_updated", sessions });
  } catch (err) {
    console.warn("[sauce-browser-bridge] sessions sync failed:", err);
  }
}

function getSortedManifestsList() {
  return Array.from(siteManifests.values())
    .sort((a, b) => (Number(b.updatedAtMs) || 0) - (Number(a.updatedAtMs) || 0))
    .slice(0, MAX_STORED_MANIFESTS);
}

function persistManifestsDebounced() {
  if (manifestPersistTimer) clearTimeout(manifestPersistTimer);
  manifestPersistTimer = setTimeout(() => {
    manifestPersistTimer = null;
    const pruned = getSortedManifestsList();
    if (siteManifests.size > MAX_STORED_MANIFESTS) {
      siteManifests.clear();
      for (const m of pruned) siteManifests.set(m.origin, m);
    }
    chrome.storage.local.set({ [MANIFEST_STORAGE_KEY]: pruned }).catch(() => {});
  }, 500);
}

function emitManifestsNow(force = false) {
  const manifests = getSortedManifestsList();
  const sig = JSON.stringify(manifests);
  if (!force && sig === lastSentManifestsSig) return;
  lastSentManifestsSig = sig;
  postNative({ type: "manifests_updated", manifests });
}

// ── Bookmarks & Tab Helpers ──────────────────────────────────────────────────

function flattenBookmarks(nodes, folder = "", out = []) {
  for (const node of nodes || []) {
    if (node.url) {
      out.push({
        id: node.id,
        title: node.title || node.url,
        url: node.url,
        folder,
        dateAdded: node.dateAdded || 0,
      });
    }
    if (node.children) {
      const nextFolder = node.title
        ? folder
          ? `${folder} / ${node.title}`
          : node.title
        : folder;
      flattenBookmarks(node.children, nextFolder, out);
    }
  }
  return out;
}

async function resolveTargetTab(tabId, strict = false) {
  if (tabId != null) {
    try {
      return await chrome.tabs.get(Number(tabId));
    } catch {
      if (strict) return null;
    }
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return active || null;
}

async function toggleWindowChrome(tab) {
  const win = await chrome.windows.get(tab.windowId);
  const nextType = win.type === "normal" ? "popup" : "normal";
  detaching.add(tab.id);
  try {
    const newWin = await chrome.windows.create({
      tabId: tab.id,
      type: nextType,
      focused: true,
    });
    if (nextType === "normal" && newWin?.id != null) {
      pinnedNormalWindows.add(newWin.id);
    } else {
      pinnedNormalWindows.delete(win.id);
    }
  } finally {
    detaching.delete(tab.id);
  }
  return { type: nextType };
}

async function addBookmark(urlRaw, titleRaw) {
  const url = String(urlRaw || "").trim();
  const title = String(titleRaw || url).trim();
  if (!url) throw new Error("Missing url");
  const existing = await chrome.bookmarks.search({ url });
  if (existing.length > 0) return { id: existing[0].id, alreadyExists: true };
  const created = await chrome.bookmarks.create({ title, url });
  return { id: created.id, alreadyExists: false };
}

// ── RPC Dispatcher ───────────────────────────────────────────────────────────

async function handleRpc(msg) {
  if (!msg || typeof msg !== "object" || msg.id == null) return;
  const { id, cmd, params = {} } = msg;
  try {
    const result = await executeRpc(cmd, params);
    postNative({ type: "rpc_response", id, ok: true, result });
  } catch (err) {
    postNative({
      type: "rpc_response",
      id,
      ok: false,
      error: err?.message || String(err),
    });
  }
}

async function executeRpc(cmd, params) {
  await configReady;

  switch (cmd) {
    case "get_snapshot": {
      const { rawTabs, tabs } = await buildTabsState();
      const [media, downloads, privacy, sessions] = await Promise.all([
        buildMediaState(rawTabs),
        buildDownloadsState(25, true),
        buildPrivacyState(rawTabs),
        buildSessionsState(25),
      ]);
      return {
        tabs,
        media,
        downloads,
        privacy,
        sessions,
        config: { noTabsEnabled },
      };
    }

    case "set_config": {
      if (typeof params.noTabsEnabled === "boolean") {
        noTabsEnabled = params.noTabsEnabled;
        await chrome.storage.local.set({ noTabsEnabled });
        postNative({ type: "config_updated", config: { noTabsEnabled } });
      }
      return { noTabsEnabled };
    }

    case "get_tabs": {
      const { tabs } = await buildTabsState();
      return tabs;
    }

    case "navigate": {
      const url = String(params.url || "").trim();
      if (!url) throw new Error("Missing url");
      if (params.newWindow) {
        const winType = params.normal ? "normal" : "popup";
        const win = await chrome.windows.create({ url, type: winType, focused: true });
        if (winType === "normal" && win?.id != null) pinnedNormalWindows.add(win.id);
        return { windowId: win?.id ?? null };
      }
      const tab = await resolveTargetTab(params.tabId, false);
      if (!tab?.id) {
        const win = await chrome.windows.create({ url, type: "popup", focused: true });
        return { windowId: win?.id ?? null };
      }
      await chrome.tabs.update(tab.id, { url });
      if (tab.windowId != null) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      return { tabId: tab.id };
    }

    case "media_control": {
      const action = String(params.action || "");
      if (!action) throw new Error("Missing media action");

      let tab = await resolveTargetTab(params.tabId, params.tabId != null);
      if (!tab?.id && params.tabId == null) {
        const media = await buildMediaState();
        const playing = media.find((m) => m.playing) || media[0];
        if (playing) {
          tab = await resolveTargetTab(playing.tabId, false);
        }
      }
      if (!tab?.id) throw new Error("Target tab not found");

      if (action === "mute_toggle" || action === "set_muted") {
        const muted =
          action === "set_muted" ? Boolean(params.value) : !tab.mutedInfo?.muted;
        await chrome.tabs.update(tab.id, { muted });
        return { ok: true, muted };
      }

      try {
        await chrome.tabs.sendMessage(tab.id, {
          type: "media_control",
          action,
          value: params.value,
        });
        return { ok: true };
      } catch (err) {
        if (action === "toggle" || action === "pause" || action === "play") {
          const muted =
            action === "pause"
              ? true
              : action === "play"
                ? false
                : !tab.mutedInfo?.muted;
          await chrome.tabs.update(tab.id, { muted });
          return { ok: true, muted, fallback: "mute" };
        }
        throw new Error(`media_control failed for tab ${tab.id}: ${err?.message || err}`, {
          cause: err,
        });
      }
    }

    case "tab_action": {
      const tab = await resolveTargetTab(params.tabId, params.tabId != null);
      if (!tab?.id) throw new Error("Target tab not found");
      const action = String(params.action || "");
      switch (action) {
        case "focus":
          if (tab.windowId != null) {
            await chrome.windows.update(tab.windowId, { focused: true });
          }
          await chrome.tabs.update(tab.id, { active: true });
          return { done: true, tabId: tab.id, windowId: tab.windowId };
        case "close":
          await chrome.tabs.remove(tab.id);
          return { done: true };
        case "reload":
          await chrome.tabs.reload(tab.id, { bypassCache: false });
          return { done: true };
        case "hard_reload":
          await chrome.tabs.reload(tab.id, { bypassCache: true });
          return { done: true };
        case "back":
          await chrome.tabs.goBack(tab.id);
          return { done: true };
        case "forward":
          await chrome.tabs.goForward(tab.id);
          return { done: true };
        case "mute_toggle": {
          const muted = !tab.mutedInfo?.muted;
          await chrome.tabs.update(tab.id, { muted });
          return { muted };
        }
        case "set_muted": {
          const muted = Boolean(params.muted);
          await chrome.tabs.update(tab.id, { muted });
          return { muted };
        }
        case "duplicate": {
          const dup = await chrome.tabs.duplicate(tab.id);
          return { tabId: dup?.id ?? null };
        }
        case "toggle_chrome":
          return await toggleWindowChrome(tab);
        case "bookmark":
          return await addBookmark(tab.url, tab.title || tab.url);
        default:
          throw new Error(`Unknown tab_action: ${action}`);
      }
    }

    case "page_action": {
      const tab = await resolveTargetTab(params.tabId, false);
      if (!tab?.id) throw new Error("No active browser tab");
      const action = String(params.action || "");
      switch (action) {
        case "back":
          await chrome.tabs.goBack(tab.id);
          return { done: true };
        case "forward":
          await chrome.tabs.goForward(tab.id);
          return { done: true };
        case "reload":
          await chrome.tabs.reload(tab.id, { bypassCache: false });
          return { done: true };
        case "hard_reload":
          await chrome.tabs.reload(tab.id, { bypassCache: true });
          return { done: true };
        case "mute_toggle": {
          const muted = !tab.mutedInfo?.muted;
          await chrome.tabs.update(tab.id, { muted });
          return { muted };
        }
        case "zoom_in": {
          const z = await chrome.tabs.getZoom(tab.id);
          const next = Math.min(3.0, Math.round((z + 0.1) * 100) / 100);
          await chrome.tabs.setZoom(tab.id, next);
          return { zoom: next };
        }
        case "zoom_out": {
          const z = await chrome.tabs.getZoom(tab.id);
          const next = Math.max(0.25, Math.round((z - 0.1) * 100) / 100);
          await chrome.tabs.setZoom(tab.id, next);
          return { zoom: next };
        }
        case "zoom_reset":
          await chrome.tabs.setZoom(tab.id, 0);
          return { zoom: 1.0 };
        case "close":
          await chrome.tabs.remove(tab.id);
          return { done: true };
        case "toggle_chrome":
          return await toggleWindowChrome(tab);
        default:
          throw new Error(`Unknown page_action: ${action}`);
      }
    }

    case "bookmarks_list": {
      const tree = await chrome.bookmarks.getTree();
      return flattenBookmarks(tree);
    }

    case "bookmark_add":
      return await addBookmark(params.url, params.title);

    case "bookmark_remove": {
      if (params.id) {
        await chrome.bookmarks.remove(String(params.id));
        return { removed: 1 };
      }
      if (params.url) {
        const matches = await chrome.bookmarks.search({ url: String(params.url) });
        for (const m of matches) {
          await chrome.bookmarks.remove(m.id);
        }
        return { removed: matches.length };
      }
      throw new Error("Missing id or url");
    }

    case "downloads_list": {
      const limit = Number(params.limit || 40);
      return await buildDownloadsState(limit, false);
    }

    case "download_action": {
      const id = Number(params.downloadId);
      const action = String(params.action || "");
      switch (action) {
        case "open":
          await chrome.downloads.open(id);
          return { done: true };
        case "show":
          chrome.downloads.show(id);
          return { done: true };
        case "pause":
          await chrome.downloads.pause(id);
          await syncDownloadsNow();
          return { done: true };
        case "resume":
          await chrome.downloads.resume(id);
          await syncDownloadsNow();
          return { done: true };
        case "cancel":
          await chrome.downloads.cancel(id);
          await syncDownloadsNow();
          return { done: true };
        case "erase":
          await chrome.downloads.erase({ id });
          await syncDownloadsNow();
          return { done: true };
        default:
          throw new Error(`Unknown download_action: ${action}`);
      }
    }

    case "extensions_list": {
      const all = await chrome.management.getAll();
      return all.map((e) => ({
        id: e.id,
        name: e.name,
        shortName: e.shortName || e.name,
        description: e.description || "",
        version: e.version || "",
        enabled: Boolean(e.enabled),
        mayDisable: Boolean(e.mayDisable),
        optionsUrl: e.optionsUrl || "",
        homepageUrl: e.homepageUrl || "",
        installType: e.installType || "",
        type: e.type || "extension",
      }));
    }

    case "extension_toggle": {
      await chrome.management.setEnabled(String(params.id), Boolean(params.enabled));
      return { done: true };
    }

    case "sessions_list":
      return await buildSessionsState(params.limit || 25);

    case "session_restore": {
      const sessionId = params.sessionId ? String(params.sessionId) : undefined;
      const restored = await chrome.sessions.restore(sessionId);
      return {
        ok: true,
        sessionId: restored?.tab?.sessionId || restored?.window?.sessionId || null,
        tabId: restored?.tab?.id ?? restored?.window?.tabs?.[0]?.id ?? null,
        windowId: restored?.window?.id ?? restored?.tab?.windowId ?? null,
      };
    }

    case "history_search": {
      const query = String(params.query || "");
      const maxResults = Math.min(200, Math.max(1, Number(params.limit || 20)));
      const items = await chrome.history.search({
        text: query,
        maxResults,
        startTime: 0,
      });
      return items.map((item) => ({
        id: item.id,
        title: item.title || item.url || "",
        url: item.url || "",
        visitCount: item.visitCount || 0,
        lastVisitTime: item.lastVisitTime || 0,
      }));
    }

    case "history_delete": {
      const url = String(params.url || "");
      if (!url) throw new Error("Missing url");
      await chrome.history.deleteUrl({ url });
      return { done: true };
    }

    case "reload_extension":
      setTimeout(() => chrome.runtime.reload(), 50);
      return { reloading: true };

    case "pip_toggle": {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab?.id) throw new Error("No active browser tab");
      const res = await chrome.tabs.sendMessage(tab.id, { type: "pip_toggle" }).catch(() => null);
      return { handled: res?.handled === true, action: res?.action ?? null, error: res?.error ?? null };
    }

    case "open_app": {
      const url = String(params.url || "").trim();
      if (!isHttpUrl(url)) throw new Error("Invalid http(s) url");
      postNative({ type: "open_app", url });
      return { ok: true };
    }

    case "notification_action": {
      const tabId = Number(params.tabId);
      const action = String(params.action || "click");
      const notifId = String(params.notifId || "");
      if (Number.isFinite(tabId) && tabId >= 0) {
        if (action === "click") {
          try {
            const tab = await chrome.tabs.get(tabId);
            await chrome.tabs.update(tabId, { active: true });
            if (tab?.windowId != null) {
              await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
            }
          } catch {
            // Ignore missing tab
          }
        }
        if (notifId) {
          await chrome.tabs
            .sendMessage(tabId, { type: "notification_action", notifId, action })
            .catch(() => {});
        }
      }
      return { ok: true };
    }

    default:
      throw new Error(`Unknown RPC cmd: ${cmd}`);
  }
}

// ── Tabless Window Enforcement ───────────────────────────────────────────────

async function enforcePopup(tabId, attempt = 0) {
  await configReady;
  if (!noTabsEnabled) return;
  if (tabId == null) return;
  if (attempt === 0 && detaching.has(tabId)) return;

  detaching.add(tabId);
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || tab.windowId == null) return;

    const win = await chrome.windows.get(tab.windowId, { populate: true });
    if (win.type !== "normal" && win.type !== "popup") return;

    if (win.type === "popup" && (!win.tabs || win.tabs.length <= 1)) return;

    if (
      win.type === "normal" &&
      pinnedNormalWindows.has(win.id) &&
      (!win.tabs || win.tabs.length <= 1)
    ) {
      return;
    }

    // If this is a 2nd tab (e.g. middle-click, Ctrl+click, target="_blank") with an http(s) URL,
    // spawn a true 0-chrome --app=<url> window via the native bridge and close the temp tab.
    const candidateUrl = tab.pendingUrl || tab.url || "";
    if (
      win.tabs &&
      win.tabs.length > 1 &&
      isHttpUrl(candidateUrl) &&
      ensurePort()
    ) {
      postNative({ type: "open_app", url: candidateUrl });
      await chrome.tabs.remove(tab.id).catch(() => {});
      return;
    }

    await chrome.windows.create({
      tabId: tab.id,
      type: "popup",
      focused: tab.active ?? true,
    });
  } catch (err) {
    if (attempt < 4) {
      await sleep(60 * (attempt + 1));
      return enforcePopup(tabId, attempt + 1);
    }
    console.warn("[sauce-browser-bridge] failed to detach tab", tabId, err);
  } finally {
    if (attempt === 0) detaching.delete(tabId);
  }
}

async function convertNormalWindow(windowId) {
  await configReady;
  if (!noTabsEnabled) return;
  if (windowId == null || pinnedNormalWindows.has(windowId)) return;
  try {
    const win = await chrome.windows.get(windowId, { populate: true });
    if (win.type !== "normal") return;
    for (const tab of win.tabs ?? []) {
      await enforcePopup(tab.id);
    }
  } catch {
    // Window may have already closed.
  }
}

async function convertAllNormalWindows() {
  await configReady;
  if (!noTabsEnabled) return;
  try {
    const windows = await chrome.windows.getAll({
      populate: true,
      windowTypes: ["normal"],
    });
    for (const win of windows) {
      if (pinnedNormalWindows.has(win.id)) continue;
      for (const tab of win.tabs ?? []) {
        await enforcePopup(tab.id);
      }
    }
  } catch (err) {
    console.warn("[sauce-browser-bridge] startup sweep failed:", err);
  }
}

// ── Page Bridge Event Listener ───────────────────────────────────────────────

function pruneTabEntries(tabId, newUrl) {
  const newOrigin = getUrlOrigin(newUrl);
  const nonHttp = !isHttpUrl(newUrl);
  let mediaChanged = false;
  let privacyChanged = false;

  const meta = tabMeta.get(tabId);
  if (meta && (nonHttp || getUrlOrigin(meta.url) !== newOrigin)) {
    tabMeta.delete(tabId);
  }
  const badge = tabBadge.get(tabId);
  if (badge && (nonHttp || getUrlOrigin(badge.url) !== newOrigin)) {
    tabBadge.delete(tabId);
    scheduleTabsSync();
  }
  if (nonHttp || (tabLastUrl.get(tabId) && getUrlOrigin(tabLastUrl.get(tabId)) !== newOrigin)) {
    if (tabWakeLock.delete(tabId)) {
      scheduleTabsSync();
    }
  }

  const mFrames = tabFrameMedia.get(tabId);
  if (mFrames) {
    for (const [fid, entry] of Array.from(mFrames.entries())) {
      if (nonHttp || (entry.isTop && getUrlOrigin(entry.frameUrl) !== newOrigin)) {
        mFrames.delete(fid);
        mediaChanged = true;
      }
    }
    if (mFrames.size === 0) tabFrameMedia.delete(tabId);
  }

  const pFrames = tabFramePrivacy.get(tabId);
  if (pFrames) {
    for (const [fid, entry] of Array.from(pFrames.entries())) {
      if (nonHttp || getUrlOrigin(entry.frameUrl) !== newOrigin) {
        pFrames.delete(fid);
        privacyChanged = true;
      }
    }
    if (pFrames.size === 0) tabFramePrivacy.delete(tabId);
  }

  if (mediaChanged) scheduleMediaSync();
  if (privacyChanged) syncPrivacyNow();
}

let pipState = null;

function setPipState(next) {
  pipState = next;
  postNative({ type: "pip_updated", pip: pipState });
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg && typeof msg === "object" && msg.type === "pip_state" && sender?.tab?.id != null) {
    const tabId = sender.tab.id;
    if (msg.active) {
      setPipState({ tabId, title: sender.tab.title || "", active: true });
    } else if (pipState?.tabId === tabId) {
      setPipState(null);
    }
    return false;
  }
  if (!msg || typeof msg !== "object" || msg.type !== "page_bridge_event") {
    return false;
  }
  ensurePort();

  const tab = sender?.tab;
  const tabId = tab?.id;
  if (tabId == null || tabId < 0) return false;

  const frameId = sender.frameId ?? 0;
  const docId = sender.documentId || "";
  const frameUrl = String(msg.frameUrl || tab.url || "");

  if (msg.kind === "media" && msg.payload) {
    updateTabInfoCache(tab);
    const p = msg.payload;
    const isActiveMedia = Boolean(
      p.playing ||
        Number(p.durationSec) > 0 ||
        p.title ||
        p.artist ||
        p.album ||
        p.artUrl
    );
    let frames = tabFrameMedia.get(tabId);
    const prevEntry = frames?.get(frameId);
    const isImmediate =
      !prevEntry ||
      Boolean(prevEntry.playing) !== Boolean(p.playing) ||
      prevEntry.title !== p.title ||
      prevEntry.artist !== p.artist;
    if (isActiveMedia) {
      if (!frames) {
        frames = new Map();
        tabFrameMedia.set(tabId, frames);
      }
      frames.set(frameId, {
        ...p,
        frameUrl,
        documentId: docId,
        isTop: Boolean(msg.isTop),
      });
    } else if (frames) {
      frames.delete(frameId);
      if (frames.size === 0) tabFrameMedia.delete(tabId);
    }
    scheduleMediaSync(isImmediate);
  } else if (msg.kind === "meta" && msg.payload && msg.isTop) {
    tabMeta.set(tabId, {
      themeColor: msg.payload.themeColor || null,
      siteName: String(msg.payload.siteName || ""),
      url: frameUrl,
    });
    scheduleTabsSync();
    if (tabFrameMedia.has(tabId)) scheduleMediaSync();
  } else if (msg.kind === "manifest" && msg.payload && msg.isTop) {
    const raw = msg.payload;
    const origin = getUrlOrigin(raw.origin || frameUrl);
    const manifestUrl = String(raw.manifestUrl || "").trim();
    if (origin && isHttpUrl(origin) && isHttpUrl(manifestUrl)) {
      siteManifests.set(origin, {
        ...raw,
        origin,
        manifestUrl,
        updatedAtMs: Date.now(),
      });
      persistManifestsDebounced();
      emitManifestsNow(false);
      scheduleTabsSync();
    }
  } else if (msg.kind === "badge" && msg.payload && msg.isTop) {
    const rawCount = msg.payload.count;
    const count =
      rawCount != null && Number.isFinite(Number(rawCount)) && Number(rawCount) > 0
        ? Math.floor(Number(rawCount))
        : null;
    const flag = Boolean(msg.payload.flag) || (count !== null && count > 0);
    if (!flag && count === null) {
      tabBadge.delete(tabId);
    } else {
      tabBadge.set(tabId, { count, flag, url: frameUrl });
    }
    scheduleTabsSync();
  } else if (msg.kind === "wakelock" && msg.payload && msg.isTop) {
    if (msg.payload.active) {
      tabWakeLock.set(tabId, true);
    } else {
      tabWakeLock.delete(tabId);
    }
    scheduleTabsSync();
  } else if (msg.kind === "notification" && msg.payload && msg.isTop) {
    const n = msg.payload;
    const origin = getUrlOrigin(n.origin || frameUrl);
    const meta = tabMeta.get(tabId);
    const mf = siteManifests.get(origin);
    postNative({
      type: "web_notification",
      notification: {
        id: String(n.id || ""),
        tabId,
        windowId: tab.windowId,
        url: tab.url || frameUrl,
        origin,
        siteName: meta?.siteName || mf?.shortName || mf?.name || "",
        title: String(n.title || ""),
        body: String(n.body || ""),
        icon: String(n.icon || ""),
        tag: String(n.tag || ""),
        silent: Boolean(n.silent),
        requireInteraction: Boolean(n.requireInteraction),
      },
    });
  } else if (msg.kind === "privacy" && msg.payload) {
    let frames = tabFramePrivacy.get(tabId);
    if (!frames) {
      frames = new Map();
      tabFramePrivacy.set(tabId, frames);
    }
    if (msg.payload.mic || msg.payload.camera || msg.payload.screen) {
      frames.set(frameId, {
        mic: Boolean(msg.payload.mic),
        camera: Boolean(msg.payload.camera),
        screen: Boolean(msg.payload.screen),
        origin: String(msg.payload.origin || getUrlOrigin(frameUrl)),
        frameUrl,
        documentId: docId,
      });
    } else {
      frames.delete(frameId);
      if (frames.size === 0) tabFramePrivacy.delete(tabId);
    }
    syncPrivacyNow();
  } else if (msg.kind === "unload") {
    if (msg.isTop) {
      const mFrames = tabFrameMedia.get(tabId);
      if (mFrames) {
        const topEntry = mFrames.get(0);
        const replacedByNewerDoc = Boolean(
          topEntry && docId && topEntry.documentId && topEntry.documentId !== docId
        );
        if (!replacedByNewerDoc) {
          tabFrameMedia.delete(tabId);
          scheduleMediaSync();
        }
      }

      const pFrames = tabFramePrivacy.get(tabId);
      if (pFrames) {
        const topEntry = pFrames.get(0);
        const replacedByNewerDoc = Boolean(
          topEntry && docId && topEntry.documentId && topEntry.documentId !== docId
        );
        if (!replacedByNewerDoc) {
          tabFramePrivacy.delete(tabId);
          syncPrivacyNow();
        }
      }

      const meta = tabMeta.get(tabId);
      if (meta && meta.url === frameUrl) {
        tabMeta.delete(tabId);
      }
      if (tabBadge.delete(tabId) || tabWakeLock.delete(tabId)) {
        scheduleTabsSync();
      }
    } else {
      const mFrames = tabFrameMedia.get(tabId);
      if (mFrames) {
        const existing = mFrames.get(frameId);
        if (existing && (!docId || !existing.documentId || existing.documentId === docId)) {
          mFrames.delete(frameId);
          if (mFrames.size === 0) tabFrameMedia.delete(tabId);
          scheduleMediaSync();
        }
      }

      const pFrames = tabFramePrivacy.get(tabId);
      if (pFrames) {
        const existing = pFrames.get(frameId);
        if (existing && (!docId || !existing.documentId || existing.documentId === docId)) {
          pFrames.delete(frameId);
          if (pFrames.size === 0) tabFramePrivacy.delete(tabId);
          syncPrivacyNow();
        }
      }
    }
  }

  return false;
});

// ── Chrome Event Listeners ───────────────────────────────────────────────────

chrome.tabs.onCreated.addListener((tab) => {
  ensurePort();
  updateTabInfoCache(tab);
  enforcePopup(tab.id);
  scheduleTabsSync();
});

chrome.tabs.onAttached.addListener((tabId) => {
  ensurePort();
  enforcePopup(tabId);
  scheduleTabsSync();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  ensurePort();
  updateTabInfoCache(tab);
  const prevUrl = tabLastUrl.get(tabId);
  const urlChanged =
    changeInfo.url !== undefined && changeInfo.url !== prevUrl;
  if (urlChanged) {
    tabLastUrl.set(tabId, changeInfo.url);
    if (changeInfo.status === "loading" || tab?.status === "loading") {
      tabNavigating.add(tabId);
    }
    pruneTabEntries(tabId, changeInfo.url);
  } else if (tab?.url && !tabLastUrl.has(tabId)) {
    tabLastUrl.set(tabId, tab.url);
  }

  if (changeInfo.status === "complete") {
    tabNavigating.delete(tabId);
  }

  const prevFav = tabLastFavUrl.get(tabId);
  const favChanged =
    changeInfo.favIconUrl !== undefined && changeInfo.favIconUrl !== prevFav;
  if (favChanged) {
    tabLastFavUrl.set(tabId, changeInfo.favIconUrl);
  }

  if (
    changeInfo.title !== undefined ||
    urlChanged ||
    favChanged ||
    changeInfo.audible !== undefined ||
    changeInfo.mutedInfo !== undefined ||
    changeInfo.pinned !== undefined ||
    changeInfo.status !== undefined
  ) {
    scheduleTabsSync();
  }
  if (changeInfo.mutedInfo !== undefined && tabFrameMedia.has(tabId)) {
    scheduleMediaSync();
  }
  if (changeInfo.audible) {
    tabLastAudibleAt.set(tabId, Date.now());
    tabPrevAudible.set(tabId, true);
    if (!tabFrameMedia.has(tabId) && isHttpUrl(tab?.url)) {
      void (async () => {
        try {
          await chrome.tabs.sendMessage(tabId, { type: "media_control", action: "sync" });
        } catch {
          if (!chrome.scripting?.executeScript) return;
          try {
            await chrome.scripting.executeScript({
              target: { tabId, allFrames: true },
              files: ["page-hook.js"],
              world: "MAIN",
            });
            await chrome.scripting.executeScript({
              target: { tabId, allFrames: true },
              files: ["content-bridge.js"],
              world: "ISOLATED",
            });
            await chrome.tabs.sendMessage(tabId, { type: "media_control", action: "sync" });
          } catch {
            // Ignore restricted frames/tabs.
          }
        }
      })();
    }
  } else if (changeInfo.audible === false) {
    tabPrevAudible.set(tabId, false);
  }
  if (tab?.active && tab.windowId === focusedWindowId && changeInfo.status === "complete") {
    tabLastFocusedAt.set(tabId, Date.now());
  }
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  ensurePort();
  if (activeInfo?.tabId != null) {
    tabLastFocusedAt.set(activeInfo.tabId, Date.now());
  }
  scheduleTabsSync();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  ensurePort();
  if (pipState?.tabId === tabId) setPipState(null);
  tabLastFocusedAt.delete(tabId);
  tabLastAudibleAt.delete(tabId);
  tabPrevAudible.delete(tabId);
  tabLastFavUrl.delete(tabId);
  tabLastUrl.delete(tabId);
  tabNavigating.delete(tabId);
  lastMediaTabSnap.delete(tabId);
  tabMeta.delete(tabId);
  tabBadge.delete(tabId);
  tabWakeLock.delete(tabId);
  tabInfoCache.delete(tabId);

  const hadMedia = tabFrameMedia.delete(tabId);
  const hadPrivacy = tabFramePrivacy.delete(tabId);

  scheduleTabsSync();
  if (hadMedia) scheduleMediaSync(true);
  if (hadPrivacy) syncPrivacyNow();
});

chrome.windows.onCreated.addListener((win) => {
  ensurePort();
  if (win.type === "normal" && !pinnedNormalWindows.has(win.id)) {
    setTimeout(() => convertNormalWindow(win.id), 60);
  }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  ensurePort();
  if (windowId === focusedWindowId) return;
  const prevFocusedWindowId = focusedWindowId;
  focusedWindowId = windowId;
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    try {
      const [activeTab] = await chrome.tabs.query({ windowId, active: true });
      if (activeTab?.id != null) {
        tabLastFocusedAt.set(activeTab.id, Date.now());
      }
    } catch {
      // Ignore transient window lookup failure.
    }
    scheduleTabsSync();
  } else if (prevFocusedWindowId !== chrome.windows.WINDOW_ID_NONE) {
    scheduleTabsSync();
  }
});

chrome.windows.onRemoved.addListener((windowId) => {
  ensurePort();
  pinnedNormalWindows.delete(windowId);
  scheduleTabsSync();
});

chrome.downloads.onCreated.addListener(() => {
  ensurePort();
  syncDownloadsNow();
});

chrome.downloads.onChanged.addListener((delta) => {
  ensurePort();
  if (
    delta.state ||
    delta.paused ||
    delta.filename ||
    delta.exists ||
    delta.totalBytes
  ) {
    syncDownloadsNow();
  }
});

chrome.downloads.onErased.addListener(() => {
  ensurePort();
  syncDownloadsNow();
});

chrome.sessions.onChanged.addListener(() => {
  ensurePort();
  syncSessionsNow();
});

chrome.commands.onCommand.addListener(async (command) => {
  ensurePort();
  if (command !== "toggle-chromeless") return;
  try {
    await executeRpc("page_action", { action: "toggle_chrome" });
  } catch (err) {
    console.warn("[sauce-browser-bridge] toggle failed:", err);
  }
});

ensurePort();
convertAllNormalWindows();
