/* global window, document, navigator, HTMLMediaElement, MediaSession, MediaStream, MediaStreamTrack, MutationObserver, URL, location, fetch, AbortController, EventTarget, Event */

(() => {
  const PAGE_HOOK_VERSION = 4;
  const prevVersion =
    window.__saucePageHookVersion || (window.__saucePageHookInstalled ? 1 : 0);
  if (prevVersion >= PAGE_HOOK_VERSION) return;
  window.__saucePageHookInstalled = true;
  window.__saucePageHookVersion = PAGE_HOOK_VERSION;

  function emit(kind, payload) {
    try {
      window.postMessage(
        { __sauceBridge: 1, __sauceBridgeV: PAGE_HOOK_VERSION, kind, payload },
        '*'
      );
    } catch {
      // Ignore postMessage errors in restricted or detached frames.
    }
  }

  function resolveAbsoluteUrl(rawUrl) {
    const str = String(rawUrl || '').trim();
    if (!str) return '';
    try {
      return new URL(str, location.href).href;
    } catch {
      return str;
    }
  }

  // Only install media/meta/privacy hooks on fresh injection (prevVersion === 0).
  // Upgrading v1 -> v2 installs the manifest harvester & sync bridge without double-hooking prototypes.

  function toHexByte(n) {
    return Math.min(255, Math.max(0, Math.round(n)))
      .toString(16)
      .padStart(2, '0');
  }

  function parseCssChannel(token) {
    const trimmed = token.trim();
    if (trimmed.endsWith('%')) {
      const pct = Number(trimmed.slice(0, -1));
      return Number.isFinite(pct) ? (pct * 255) / 100 : NaN;
    }
    return Number(trimmed);
  }

  function normalizeThemeColor(raw) {
    const str = String(raw || '').trim();
    if (!str) return null;

    const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(str);
    if (hexMatch) {
      const hex = hexMatch[1].toLowerCase();
      if (hex.length === 3) {
        return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
      }
      if (hex.length === 4) {
        if (hex[3] === '0') return null;
        return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
      }
      if (hex.length === 8 && hex.slice(6, 8) === '00') {
        return null;
      }
      return `#${hex.slice(0, 6)}`;
    }

    const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/i.exec(str);
    if (rgbMatch) {
      const body = rgbMatch[1].replace(/\s*\/\s*/, ' ').trim();
      const parts = body.includes(',')
        ? body.split(/\s*,\s*/)
        : body.split(/\s+/);
      if (parts.length < 3) return null;
      const r = parseCssChannel(parts[0]);
      const g = parseCssChannel(parts[1]);
      const b = parseCssChannel(parts[2]);
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
        return null;
      }
      if (parts.length >= 4) {
        const aToken = parts[3].trim();
        const alpha = aToken.endsWith('%')
          ? Number(aToken.slice(0, -1)) / 100
          : Number(aToken);
        if (Number.isFinite(alpha) && alpha <= 0) return null;
      }
      return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
    }

    return null;
  }

  // ── Web App Manifest harvesting ─────────────────────────────────────────────

  const MAX_MANIFEST_BYTES = 262144;
  const manifestCacheByUrl = new Map();
  const manifestInflight = new Set();
  let lastEmittedManifestUrl = '';
  let manifestTimer = null;

  function resolveManifestHttpUrl(rawUrl, baseUrl) {
    const str = String(rawUrl || '').trim();
    if (!str) return '';
    try {
      const parsed = new URL(str, baseUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
    } catch {
      // Ignore malformed URLs.
    }
    return '';
  }

  function resolveManifestIconUrl(rawUrl, baseUrl) {
    const str = String(rawUrl || '').trim();
    if (!str) return '';
    try {
      const parsed = new URL(str, baseUrl);
      if (
        parsed.protocol === 'http:' ||
        parsed.protocol === 'https:' ||
        (parsed.protocol === 'data:' && parsed.href.length <= 16384)
      ) {
        return parsed.href;
      }
    } catch {
      // Ignore malformed icon URLs.
    }
    return '';
  }

  function parseManifestIconMaxEdge(sizes) {
    const clean = String(sizes || '').trim().toLowerCase();
    if (!clean) return 0;
    if (clean.split(/\s+/).includes('any')) return -1;
    let maxEdge = 0;
    for (const token of clean.split(/\s+/)) {
      const m = /^(\d+)x(\d+)$/.exec(token);
      if (!m) continue;
      const edge = Math.max(Number(m[1]), Number(m[2]));
      if (Number.isFinite(edge) && edge > maxEdge) maxEdge = edge;
    }
    return maxEdge;
  }

  function pickBestManifestIcon(icons, baseUrl) {
    if (!Array.isArray(icons) || icons.length === 0) return null;
    let best = null;
    let bestScore = -1e9;

    for (const item of icons) {
      if (!item || typeof item !== 'object') continue;
      const resolved = resolveManifestIconUrl(item.src, baseUrl);
      if (!resolved) continue;

      const mime = String(item.type || '').trim().toLowerCase();
      const purposeTokens = String(item.purpose || 'any')
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      const isMono = purposeTokens.includes('monochrome') && !purposeTokens.includes('any');
      const hasAny = purposeTokens.includes('any') || purposeTokens.length === 0;
      const isMaskableOnly = !hasAny && purposeTokens.includes('maskable');
      const edge = parseManifestIconMaxEdge(item.sizes);
      const isSvg =
        mime === 'image/svg+xml' ||
        edge === -1 ||
        /\.svg(?:$|[?#])/i.test(resolved) ||
        resolved.startsWith('data:image/svg+xml');

      let score;
      if (isSvg) {
        score = 950;
      } else if (edge >= 192 && edge <= 512) {
        score = 800 + Math.min(200, Math.round((edge - 192) / 4));
      } else if (edge > 512) {
        score = 720 - Math.min(120, Math.round((edge - 512) / 32));
      } else if (edge > 0) {
        score = 200 + edge;
      } else {
        score = 250;
      }

      if (mime === 'image/png' || mime === 'image/webp' || /\.png(?:$|[?#])/i.test(resolved)) {
        score += 35;
      }
      if (hasAny) {
        score += 25;
      } else if (isMaskableOnly) {
        score -= 15;
      }
      if (isMono) {
        score -= 400;
      }
      if (resolved.startsWith('https://')) score += 5;

      if (score > bestScore) {
        bestScore = score;
        best = {
          url: resolved,
          maskable: isMaskableOnly || purposeTokens.includes('maskable'),
        };
      }
    }

    return best;
  }

  function collectAppleTouchIcon() {
    let bestUrl = '';
    let bestScore = -1;
    const links = document.querySelectorAll('link[rel~="apple-touch-icon" i], link[rel~="apple-touch-icon-precomposed" i], link[rel~="icon" i]');
    for (const el of links) {
      const rel = String(el.getAttribute('rel') || '').toLowerCase();
      const href = el.getAttribute('href');
      if (!href) continue;
      const resolved = resolveManifestIconUrl(href, location.href);
      if (!resolved) continue;
      const edge = parseManifestIconMaxEdge(el.getAttribute('sizes'));
      const isApple = rel.includes('apple-touch-icon');
      const isSvg = edge === -1 || String(el.getAttribute('type') || '').toLowerCase() === 'image/svg+xml' || /\.svg(?:$|[?#])/i.test(resolved);
      let score = isApple ? 400 : 100;
      if (isSvg) score += 300;
      else if (edge > 0) score += Math.min(300, edge);
      if (score > bestScore) {
        bestScore = score;
        bestUrl = resolved;
      }
    }
    return bestUrl;
  }

  function normalizeManifestPayload(raw, manifestUrl) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const origin = String(location.origin || '').trim();
    if (!/^https?:\/\//i.test(origin)) return null;

    const fallbackRoot = new URL('/', origin).href;
    const startUrl = resolveManifestHttpUrl(raw.start_url, manifestUrl) || fallbackRoot;
    const scope = resolveManifestHttpUrl(raw.scope, manifestUrl) || new URL('.', manifestUrl).href;
    let id = startUrl;
    if (typeof raw.id === 'string' && raw.id.trim()) {
      id = resolveManifestHttpUrl(raw.id, startUrl) || raw.id.trim().slice(0, 256);
    }

    const name = String(raw.name || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const shortName = String(raw.short_name || '').trim().replace(/\s+/g, ' ').slice(0, 64);
    const description = String(raw.description || '').trim().replace(/\s+/g, ' ').slice(0, 280);
    const display = String(raw.display || '').trim().toLowerCase().slice(0, 32);

    const bestIcon = pickBestManifestIcon(raw.icons, manifestUrl);
    const iconUrl = bestIcon?.url || collectAppleTouchIcon() || '';
    const iconMaskable = Boolean(bestIcon?.maskable);

    const categories = [];
    if (Array.isArray(raw.categories)) {
      for (const cat of raw.categories) {
        const clean = String(cat || '').trim().slice(0, 48);
        if (clean && !categories.includes(clean)) categories.push(clean);
        if (categories.length >= 6) break;
      }
    }

    const shortcuts = [];
    if (Array.isArray(raw.shortcuts)) {
      for (const sc of raw.shortcuts) {
        if (!sc || typeof sc !== 'object') continue;
        const scUrl = resolveManifestHttpUrl(sc.url, manifestUrl);
        const scName = String(sc.name || sc.short_name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
        if (!scUrl || !scName) continue;
        const scShortName = String(sc.short_name || '').trim().replace(/\s+/g, ' ').slice(0, 48);
        const scDesc = String(sc.description || '').trim().replace(/\s+/g, ' ').slice(0, 160);
        const scIcon = pickBestManifestIcon(sc.icons, manifestUrl);
        shortcuts.push({
          name: scName,
          shortName: scShortName,
          description: scDesc,
          url: scUrl,
          iconUrl: scIcon?.url || '',
        });
        if (shortcuts.length >= 10) break;
      }
    }

    let shareTarget = null;
    if (raw.share_target && typeof raw.share_target === 'object') {
      const st = raw.share_target;
      const action = resolveManifestHttpUrl(st.action, manifestUrl);
      const method = String(st.method || 'GET').trim().toUpperCase();
      if (action && method === 'GET' && st.params && typeof st.params === 'object') {
        const params = {};
        if (typeof st.params.title === 'string' && st.params.title.trim()) {
          params.title = st.params.title.trim().slice(0, 64);
        }
        if (typeof st.params.text === 'string' && st.params.text.trim()) {
          params.text = st.params.text.trim().slice(0, 64);
        }
        if (typeof st.params.url === 'string' && st.params.url.trim()) {
          params.url = st.params.url.trim().slice(0, 64);
        }
        if (params.title || params.text || params.url) {
          shareTarget = { action, method: 'GET', params };
        }
      }
    }

    const protocolHandlers = [];
    if (Array.isArray(raw.protocol_handlers)) {
      for (const ph of raw.protocol_handlers) {
        if (!ph || typeof ph !== 'object') continue;
        const protocol = String(ph.protocol || '').trim().toLowerCase().slice(0, 48);
        const phUrl = resolveManifestHttpUrl(ph.url, manifestUrl);
        if (!protocol || !/^[a-z0-9+.-]+$/i.test(protocol) || !phUrl || !phUrl.includes('%s')) continue;
        protocolHandlers.push({ protocol, url: phUrl });
        if (protocolHandlers.length >= 6) break;
      }
    }

    return {
      origin,
      manifestUrl,
      id,
      name,
      shortName,
      description,
      startUrl,
      scope,
      display,
      themeColor: normalizeThemeColor(raw.theme_color),
      backgroundColor: normalizeThemeColor(raw.background_color),
      iconUrl,
      iconMaskable,
      categories,
      shortcuts,
      shareTarget,
      protocolHandlers,
    };
  }

  async function discoverAndEmitManifest(force = false) {
    if (window !== window.top || !/^https?:$/i.test(String(location.protocol || ''))) return;
    if (manifestTimer) {
      clearTimeout(manifestTimer);
      manifestTimer = null;
    }

    const link = document.querySelector('link[rel~="manifest" i]');
    if (!link) return;
    const rawHref = (link.getAttribute('href') || '').trim();
    if (!rawHref) return;
    const manifestUrl = resolveManifestHttpUrl(rawHref, location.href);
    if (!manifestUrl) return;

    const cached = manifestCacheByUrl.get(manifestUrl);
    if (cached) {
      if (force || lastEmittedManifestUrl !== manifestUrl) {
        lastEmittedManifestUrl = manifestUrl;
        emit('manifest', cached);
      }
      return;
    }

    if (manifestInflight.has(manifestUrl)) return;
    manifestInflight.add(manifestUrl);

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 4000) : null;
    try {
      const credentials =
        String(link.crossOrigin || '').trim().toLowerCase() === 'use-credentials'
          ? 'include'
          : 'same-origin';
      const resp = await fetch(manifestUrl, {
        credentials,
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!resp.ok) return;
      const cl = Number(resp.headers.get('content-length') || 0);
      if (Number.isFinite(cl) && cl > MAX_MANIFEST_BYTES) return;
      const text = await resp.text();
      if (!text || text.length > MAX_MANIFEST_BYTES) return;
      const parsed = JSON.parse(text);
      const manifest = normalizeManifestPayload(parsed, manifestUrl);
      if (!manifest) return;
      manifestCacheByUrl.set(manifestUrl, manifest);
      lastEmittedManifestUrl = manifestUrl;
      emit('manifest', manifest);
    } catch {
      // Ignore fetch/parse errors for cross-origin or malformed manifests.
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      manifestInflight.delete(manifestUrl);
    }
  }

  function scheduleManifestCheck() {
    if (window !== window.top) return;
    if (manifestTimer) clearTimeout(manifestTimer);
    manifestTimer = setTimeout(() => {
      void discoverAndEmitManifest(false);
    }, 120);
  }

  function emitManifestOnSync() {
    void discoverAndEmitManifest(true);
  }

  window.__sauceEmitManifestSync = emitManifestOnSync;
  if (prevVersion < 2) {
    scheduleManifestCheck();
  }

  // ── v3 Bridges: App Badging, Web Wake Lock, window.Notification ─────────────

  const activeWakeLocks = new Set();
  const activeNotifs = new Map();
  let currentBadgeState = null;
  let notifSeq = 0;

  function emitBadgeState(count, flag) {
    currentBadgeState = { count, flag };
    emit('badge', currentBadgeState);
  }

  function installBadgeBridge() {
    if (window !== window.top) return;
    try {
      const nav = typeof navigator !== 'undefined' ? navigator : null;
      if (!nav) return;
      const target = Object.getPrototypeOf(nav) || nav;

      const origSet =
        typeof nav.setAppBadge === 'function' ? nav.setAppBadge : null;
      const origClear =
        typeof nav.clearAppBadge === 'function' ? nav.clearAppBadge : null;

      if (!origSet || !origSet.__sauceWrapped) {
        const wrappedSet = function setAppBadge(contents) {
          if (arguments.length === 0 || contents === undefined) {
            emitBadgeState(null, true);
          } else {
            const num = Number(contents);
            if (Number.isFinite(num) && num > 0) {
              emitBadgeState(Math.floor(num), true);
            } else {
              emitBadgeState(null, false);
            }
          }
          if (origSet) {
            try {
              return origSet.apply(this, arguments);
            } catch {
              return Promise.resolve();
            }
          }
          return Promise.resolve();
        };
        wrappedSet.__sauceWrapped = true;
        try {
          target.setAppBadge = wrappedSet;
        } catch {
          try {
            Object.defineProperty(nav, 'setAppBadge', {
              configurable: true,
              writable: true,
              value: wrappedSet,
            });
          } catch {
            // Ignore read-only navigator environments
          }
        }
      }

      if (!origClear || !origClear.__sauceWrapped) {
        const wrappedClear = function clearAppBadge() {
          emitBadgeState(null, false);
          if (origClear) {
            try {
              return origClear.apply(this, arguments);
            } catch {
              return Promise.resolve();
            }
          }
          return Promise.resolve();
        };
        wrappedClear.__sauceWrapped = true;
        try {
          target.clearAppBadge = wrappedClear;
        } catch {
          try {
            Object.defineProperty(nav, 'clearAppBadge', {
              configurable: true,
              writable: true,
              value: wrappedClear,
            });
          } catch {
            // Ignore read-only navigator environments
          }
        }
      }
    } catch {
      // Ignore badge API wrap errors
    }
  }

  function installWakeLockBridge() {
    if (window !== window.top) return;
    try {
      const wl = typeof navigator !== 'undefined' ? navigator.wakeLock : null;
      if (!wl || typeof wl.request !== 'function') return;
      const proto = Object.getPrototypeOf(wl);
      const hostObj = proto && typeof proto.request === 'function' ? proto : wl;
      const origReq = hostObj.request;
      if (!origReq || origReq.__sauceWrapped) return;

      const wrappedReq = function request() {
        const res = origReq.apply(this, arguments);
        if (res && typeof res.then === 'function') {
          return res.then((sentinel) => {
            if (sentinel && !sentinel.released) {
              activeWakeLocks.add(sentinel);
              emit('wakelock', { active: true, count: activeWakeLocks.size });
              if (typeof sentinel.addEventListener === 'function') {
                sentinel.addEventListener(
                  'release',
                  () => {
                    activeWakeLocks.delete(sentinel);
                    emit('wakelock', {
                      active: activeWakeLocks.size > 0,
                      count: activeWakeLocks.size,
                    });
                  },
                  { once: true }
                );
              }
            }
            return sentinel;
          });
        }
        return res;
      };
      wrappedReq.__sauceWrapped = true;
      try {
        hostObj.request = wrappedReq;
      } catch {
        Object.defineProperty(wl, 'request', {
          configurable: true,
          writable: true,
          value: wrappedReq,
        });
      }
    } catch {
      // Ignore wakeLock wrap errors
    }
  }

  function installNotificationBridge() {
    if (window !== window.top) return;
    try {
      const OrigNotification = window.Notification;
      if (typeof OrigNotification !== 'function' || OrigNotification.__sauceWrapped) return;

      class SauceWebNotification extends EventTarget {
        constructor(title, options) {
          super();
          const opts = options && typeof options === 'object' ? options : {};
          const cleanTitle = String(title ?? '');
          const body = typeof opts.body === 'string' ? opts.body : '';
          const tag = typeof opts.tag === 'string' ? opts.tag : '';
          const silent = Boolean(opts.silent);
          const requireInteraction = Boolean(opts.requireInteraction);
          const rawIcon = opts.icon || opts.badge || '';
          const icon = rawIcon ? resolveManifestIconUrl(rawIcon, location.href) : '';

          const id = `wn_${Date.now()}_${++notifSeq}`;
          this._sauceNotifId = id;
          this.title = cleanTitle;
          this.body = body;
          this.icon = icon;
          this.badge = typeof opts.badge === 'string' ? opts.badge : '';
          this.tag = tag;
          this.silent = silent;
          this.requireInteraction = requireInteraction;
          this.data = opts.data ?? null;
          this.onclick = null;
          this.onclose = null;
          this.onshow = null;
          this.onerror = null;

          activeNotifs.set(id, this);
          emit('notification', {
            id,
            title: cleanTitle,
            body,
            icon,
            tag,
            silent,
            requireInteraction,
            origin: String(location.origin || ''),
          });

          queueMicrotask(() => {
            if (!activeNotifs.has(id)) return;
            const showEv = new Event('show');
            this.dispatchEvent(showEv);
            if (typeof this.onshow === 'function') {
              try {
                this.onshow(showEv);
              } catch {
                // ignore handler errors
              }
            }
          });
        }

        close() {
          const id = this._sauceNotifId;
          if (!activeNotifs.has(id)) return;
          activeNotifs.delete(id);
          emit('notification_close', { id });
          const closeEv = new Event('close');
          this.dispatchEvent(closeEv);
          if (typeof this.onclose === 'function') {
            try {
              this.onclose(closeEv);
            } catch {
              // ignore handler errors
            }
          }
        }
      }

      const WrappedNotification = new Proxy(OrigNotification, {
        construct(target, args, newTarget) {
          if (OrigNotification.permission === 'granted') {
            return new SauceWebNotification(args[0], args[1]);
          }
          return Reflect.construct(target, args, newTarget);
        },
        get(target, prop) {
          if (prop === '__sauceWrapped') return true;
          const val = Reflect.get(target, prop, target);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });

      window.Notification = WrappedNotification;

      window.addEventListener('message', (event) => {
        if (event.source !== window) return;
        const data = event.data;
        if (!data || data.__sauceBridgeNotifCmd !== 1) return;
        const inst = activeNotifs.get(String(data.notifId || ''));
        if (!inst) return;
        if (data.action === 'click') {
          const ev = new Event('click');
          inst.dispatchEvent(ev);
          if (typeof inst.onclick === 'function') {
            try {
              inst.onclick(ev);
            } catch {
              // ignore handler errors
            }
          }
        } else if (data.action === 'close') {
          inst.close();
        }
      });
    } catch {
      // Ignore notification wrap errors
    }
  }

  installBadgeBridge();
  installWakeLockBridge();
  installNotificationBridge();

  window.__sauceEmitBadgeWakeSync = () => {
    if (currentBadgeState && (currentBadgeState.flag || (currentBadgeState.count ?? 0) > 0)) {
      emit('badge', currentBadgeState);
    }
    if (activeWakeLocks.size > 0) {
      emit('wakelock', { active: true, count: activeWakeLocks.size });
    }
  };

  if (prevVersion > 0 && prevVersion < 2 && typeof MutationObserver !== 'undefined' && document.head) {
    const upgradeHeadObs = new MutationObserver(() => scheduleManifestCheck());
    upgradeHeadObs.observe(document.head, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['href', 'rel'],
    });
  }

  // Upgrading v1-v3 -> v4 installs v4 media hooks (guarded with __sauceWrappedV4)
  // without re-wrapping unrelated meta/privacy prototypes.

  // ── MediaSession & HTML5 media tracking (0 Hz idle) ──────────────────────────

  const MEDIA_EVENTS = [
    'play',
    'playing',
    'pause',
    'ended',
    'loadedmetadata',
    'durationchange',
    'ratechange',
    'volumechange',
    'emptied',
    'seeking',
    'seeked',
    'waiting',
    'stalled',
  ];

  const mediaElements = new Set();
  const everConnected = new WeakSet();
  const hookedDetached = new WeakSet();
  const elStalled = new WeakSet();
  const lastElementEventAt = new WeakMap();
  const actionHandlers = new Map();

  let msMetadata = null;
  let msPlaybackState = 'none';
  let msPosState = null;
  let pendingSeek = null;
  let lastElStateMs = 0;
  let lastMsStateMs = 0;
  let mediaScheduled = false;
  let mediaForcePending = false;
  let mediaUserCmdPending = false;
  let lastMediaSig = '';
  let lastEmittedPlaying = false;
  let lastEmittedPosSec = 0;
  let lastEmittedRate = 1;
  let lastEmittedAtMs = 0;
  let lastTimeUpdateCheckMs = 0;
  let emittedMediaOnce = false;

  function clearPendingSeek() {
    if (!pendingSeek) return;
    if (pendingSeek.timer) {
      clearTimeout(pendingSeek.timer);
    }
    pendingSeek = null;
  }

  function metaIdentityKey(meta) {
    if (!meta) return '||';
    return `${String(meta.title || '').trim()}|${String(meta.artist || '').trim()}|${String(meta.album || '').trim()}`;
  }

  function scanExistingMediaElements() {
    try {
      const nodes = document.querySelectorAll('video, audio');
      let foundNew = false;
      for (const el of nodes) {
        if (!mediaElements.has(el)) {
          registerMediaElement(el, false);
          foundNew = true;
        }
      }
      if (foundNew) scheduleMediaEmit(false);
    } catch {
      // Ignore query errors on restricted documents.
    }
  }

  function readArtworkUrl(artwork) {
    if (!artwork || typeof artwork[Symbol.iterator] !== 'function') return '';
    let bestSrc = '';
    let bestScore = -1;
    for (const item of artwork) {
      if (!item || typeof item.src !== 'string' || !item.src.trim()) continue;
      const resolved = resolveAbsoluteUrl(item.src);
      if (!resolved) continue;
      let score = 1;
      const sizes = String(item.sizes || '').trim().toLowerCase();
      if (sizes === 'any') {
        score = 10000000;
      } else if (sizes) {
        for (const token of sizes.split(/\s+/)) {
          const match = /^(\d+)x(\d+)$/.exec(token);
          if (match) {
            const area = Number(match[1]) * Number(match[2]);
            if (area > score) score = area;
          }
        }
      }
      if (/^https?:/i.test(resolved)) score += 0.5;
      if (score >= bestScore) {
        bestScore = score;
        bestSrc = resolved;
      }
    }
    return bestSrc;
  }

  function readMediaSessionMetadata() {
    let meta = msMetadata;
    try {
      if (navigator.mediaSession && navigator.mediaSession.metadata) {
        meta = navigator.mediaSession.metadata;
      }
    } catch {
      // Ignore restricted navigator access.
    }
    if (!meta) {
      return { title: '', artist: '', album: '', artUrl: '' };
    }
    return {
      title: String(meta.title || '').trim(),
      artist: String(meta.artist || '').trim(),
      album: String(meta.album || '').trim(),
      artUrl: readArtworkUrl(meta.artwork),
    };
  }

  function pruneAndPickPrimary() {
    const candidates = [];
    for (const el of Array.from(mediaElements)) {
      if (!el || !(el instanceof HTMLMediaElement)) {
        mediaElements.delete(el);
        continue;
      }
      if (el.isConnected) {
        everConnected.add(el);
      } else if (
        everConnected.has(el) ||
        el.ended ||
        (!el.currentSrc && !el.src && el.paused)
      ) {
        mediaElements.delete(el);
        continue;
      }
      candidates.push(el);
    }

    if (candidates.length === 0) return null;

    let best = null;
    let bestTier = -1;
    let bestAudible = -1;
    let bestTime = -1;

    for (const el of candidates) {
      const isPlaying = !el.paused && !el.ended;
      const hasDuration = Number.isFinite(el.duration) && el.duration > 0;
      const hasReady = el.readyState > 0 || Boolean(el.currentSrc || el.src);

      let tier = 0;
      if (isPlaying) {
        tier = 3;
      } else if (hasDuration) {
        tier = 2;
      } else if (hasReady) {
        tier = 1;
      }

      const audibleScore = !el.muted && el.volume > 0 ? 1 : 0;
      const eventTime = lastElementEventAt.get(el) || 0;

      if (
        tier > bestTier ||
        (tier === bestTier && audibleScore > bestAudible) ||
        (tier === bestTier && audibleScore === bestAudible && eventTime >= bestTime)
      ) {
        best = el;
        bestTier = tier;
        bestAudible = audibleScore;
        bestTime = eventTime;
      }
    }

    return best;
  }

  function readHostPlayerTime(elRate) {
    try {
      const mp = document.getElementById('movie_player');
      if (
        !mp ||
        typeof mp.getCurrentTime !== 'function' ||
        typeof mp.getDuration !== 'function'
      ) {
        return null;
      }
      const duration = Number(mp.getDuration());
      const position = Number(mp.getCurrentTime());
      if (
        !Number.isFinite(duration) ||
        duration <= 0 ||
        !Number.isFinite(position) ||
        position < 0
      ) {
        return null;
      }
      const rawRate =
        typeof mp.getPlaybackRate === 'function' ? Number(mp.getPlaybackRate()) : NaN;
      const rate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : elRate;
      return {
        duration,
        position: Math.max(0, Math.min(duration, position)),
        rate,
        seek: typeof mp.seekTo === 'function' ? (sec) => mp.seekTo(sec, true) : null,
      };
    } catch {
      return null;
    }
  }

  function buildMediaPayload() {
    const primaryEl = pruneAndPickPrimary();
    const meta = readMediaSessionMetadata();
    const hasMeta = Boolean(meta.title || meta.artist || meta.album || meta.artUrl);

    let sessionState = msPlaybackState;
    try {
      if (navigator.mediaSession && typeof navigator.mediaSession.playbackState === 'string') {
        sessionState = navigator.mediaSession.playbackState;
      }
    } catch {
      // Ignore restricted property access.
    }

    const elPlaying = Boolean(primaryEl && !primaryEl.paused && !primaryEl.ended);
    let playing = false;
    if (elPlaying) {
      playing = true;
    } else if (!primaryEl) {
      playing = sessionState === 'playing';
    } else if (lastMsStateMs > lastElStateMs) {
      playing = sessionState === 'playing';
    }

    const elDurationSec =
      primaryEl && Number.isFinite(primaryEl.duration) && primaryEl.duration > 0
        ? primaryEl.duration
        : 0;
    const elPositionSec =
      primaryEl && Number.isFinite(primaryEl.currentTime) && primaryEl.currentTime >= 0
        ? primaryEl.currentTime
        : 0;
    const elRate =
      primaryEl && Number.isFinite(primaryEl.playbackRate) && primaryEl.playbackRate > 0
        ? primaryEl.playbackRate
        : 1;

    let durationSec = elDurationSec;
    let positionSec = elPositionSec;
    let rate = elRate;

    const hostPlayer = readHostPlayerTime(elRate);
    if (hostPlayer) {
      durationSec = hostPlayer.duration;
      positionSec = hostPlayer.position;
      rate = hostPlayer.rate;
    } else if (msPosState && Number.isFinite(msPosState.duration) && msPosState.duration > 0) {
      durationSec = msPosState.duration;
      rate = msPosState.playbackRate > 0 ? msPosState.playbackRate : elRate;
      if (
        primaryEl &&
        primaryEl === msPosState.el &&
        Number.isFinite(primaryEl.currentTime) &&
        Number.isFinite(msPosState.elTimeAtSet)
      ) {
        const elOffset = msPosState.elTimeAtSet - msPosState.position;
        const derived = primaryEl.currentTime - elOffset;
        if (derived >= -0.75 && derived <= msPosState.duration + 1.5) {
          positionSec = Math.max(0, Math.min(msPosState.duration, derived));
        } else {
          const elapsed = playing ? Math.max(0, (Date.now() - msPosState.updatedAtMs) / 1000) * rate : 0;
          positionSec = Math.max(0, Math.min(msPosState.duration, msPosState.position + elapsed));
        }
      } else {
        const elapsed = playing ? Math.max(0, (Date.now() - msPosState.updatedAtMs) / 1000) * rate : 0;
        positionSec = Math.max(0, Math.min(msPosState.duration, msPosState.position + elapsed));
      }
    }
    const volume =
      primaryEl && Number.isFinite(primaryEl.volume) ? primaryEl.volume : 1;
    const muted = primaryEl ? Boolean(primaryEl.muted) : false;

    const hasActiveMedia =
      playing || durationSec > 0 || hasMeta || sessionState === 'paused';

    if (!hasActiveMedia) {
      return { active: false, payload: null };
    }

    const fallbackTitle =
      window === window.top && (playing || durationSec > 0)
        ? String(document.title || '').trim()
        : '';
    const posterUrl =
      primaryEl && typeof primaryEl.poster === 'string' && primaryEl.poster
        ? resolveAbsoluteUrl(primaryEl.poster)
        : '';

    const payload = {
      playing,
      muted,
      positionSec,
      durationSec,
      rate,
      volume,
      title: meta.title || fallbackTitle,
      artist: meta.artist,
      album: meta.album,
      artUrl: meta.artUrl || posterUrl,
      canNext: actionHandlers.has('nexttrack'),
      canPrev: actionHandlers.has('previoustrack'),
      canSeek:
        actionHandlers.has('seekto') ||
        actionHandlers.has('seekforward') ||
        actionHandlers.has('seekbackward') ||
        durationSec > 0,
      updatedAtMs: Date.now(),
    };

    return { active: true, payload };
  }

  function emitMedia(force = false, opts = {}) {
    mediaScheduled = false;
    const isSync = Boolean(opts && opts.isSync);
    const fromUserCmd = Boolean((opts && opts.fromUserCmd) || mediaUserCmdPending);
    const forceEmit = force || mediaForcePending || fromUserCmd;
    mediaForcePending = false;
    mediaUserCmdPending = false;

    const { active, payload } = buildMediaPayload();
    if (!active) {
      if (!emittedMediaOnce) return;
      emittedMediaOnce = false;
      lastMediaSig = '';
      lastEmittedPlaying = false;
      lastEmittedPosSec = 0;
      lastEmittedRate = 1;
      lastEmittedAtMs = 0;
      emit('media', {
        playing: false,
        muted: false,
        positionSec: 0,
        durationSec: 0,
        rate: 1,
        volume: 1,
        title: '',
        artist: '',
        album: '',
        artUrl: '',
        canNext: false,
        canPrev: false,
        canSeek: false,
        updatedAtMs: Date.now(),
      });
      return;
    }

    const coreSig = [
      payload.playing,
      payload.muted,
      Math.round(payload.durationSec * 10),
      Math.round(payload.rate * 1000),
      Math.round(payload.volume * 1000),
      payload.title,
      payload.artist,
      payload.album,
      payload.artUrl,
      payload.canNext,
      payload.canPrev,
      payload.canSeek,
    ].join('|');

    const now = Date.now();
    const expectedPos =
      lastEmittedPlaying && lastEmittedAtMs > 0
        ? lastEmittedPosSec + ((now - lastEmittedAtMs) / 1000) * lastEmittedRate
        : lastEmittedPosSec;
    const drift = Math.abs(payload.positionSec - expectedPos);

    if (!forceEmit && coreSig === lastMediaSig) return;
    if (forceEmit && !isSync && !fromUserCmd && coreSig === lastMediaSig && drift < 0.25) {
      return;
    }

    payload.updatedAtMs = now;

    lastMediaSig = coreSig;
    lastEmittedPlaying = payload.playing;
    lastEmittedPosSec = payload.positionSec;
    lastEmittedRate = payload.rate;
    lastEmittedAtMs = now;
    emittedMediaOnce = true;
    emit('media', payload);
  }

  function scheduleMediaEmit(force = false, fromUserCmd = false) {
    if (force) mediaForcePending = true;
    if (fromUserCmd) mediaUserCmdPending = true;
    if (mediaScheduled) return;
    mediaScheduled = true;
    queueMicrotask(() => emitMedia(false));
  }

  function onTimeUpdate(ev) {
    if (!emittedMediaOnce || !lastEmittedPlaying) return;
    const target = ev?.target;
    if (!(target instanceof HTMLMediaElement)) return;
    const now = Date.now();
    if (now - lastTimeUpdateCheckMs < 500) return;
    lastTimeUpdateCheckMs = now;
    const { active, payload } = buildMediaPayload();
    if (!active || !payload.playing) return;
    const expectedPos =
      lastEmittedAtMs > 0
        ? lastEmittedPosSec + ((now - lastEmittedAtMs) / 1000) * lastEmittedRate
        : lastEmittedPosSec;
    if (Math.abs(payload.positionSec - expectedPos) >= 0.75) {
      scheduleMediaEmit(true);
    }
  }

  function onMediaEvent(ev) {
    const target = ev?.target;
    if (!(target instanceof HTMLMediaElement)) return;
    const now = Date.now();
    lastElementEventAt.set(target, now);
    if (ev.type === 'waiting' || ev.type === 'stalled') {
      elStalled.add(target);
      registerMediaElement(target, false);
      return;
    }
    const wasStalled = ev.type === 'playing' && elStalled.has(target);
    if (wasStalled) elStalled.delete(target);
    if (
      ev.type === 'play' ||
      ev.type === 'playing' ||
      ev.type === 'pause' ||
      ev.type === 'ended'
    ) {
      lastElStateMs = now;
    }
    if (ev.type === 'seeked') {
      clearPendingSeek();
    }
    registerMediaElement(target, ev.type === 'play');
    scheduleMediaEmit(ev.type === 'seeked' || ev.type === 'playing' || wasStalled);
  }

  function registerMediaElement(el, fromPlay) {
    if (!el || !(el instanceof HTMLMediaElement)) return;
    if (el.isConnected) {
      everConnected.add(el);
    } else if (!hookedDetached.has(el)) {
      hookedDetached.add(el);
      for (const type of MEDIA_EVENTS) {
        el.addEventListener(type, onMediaEvent, { passive: true });
      }
      el.addEventListener('timeupdate', onTimeUpdate, { passive: true });
    }
    if (fromPlay && !lastElementEventAt.has(el)) {
      lastElementEventAt.set(el, Date.now());
    }
    mediaElements.add(el);
  }

  for (const type of MEDIA_EVENTS) {
    document.addEventListener(type, onMediaEvent, { capture: true, passive: true });
  }
  document.addEventListener('timeupdate', onTimeUpdate, { capture: true, passive: true });

  if (typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype) {
    const proto = HTMLMediaElement.prototype;
    const origPlay = proto.play;
    const origPause = proto.pause;

    if (typeof origPlay === 'function' && !origPlay.__sauceWrappedV4) {
      const wrappedPlay = function play() {
        lastElStateMs = Date.now();
        lastElementEventAt.set(this, lastElStateMs);
        registerMediaElement(this, true);
        const res = origPlay.apply(this, arguments);
        scheduleMediaEmit(false);
        if (res && typeof res.then === 'function') {
          res.then(
            () => scheduleMediaEmit(true),
            () => scheduleMediaEmit(false)
          );
        }
        return res;
      };
      wrappedPlay.__sauceWrappedV4 = true;
      proto.play = wrappedPlay;
    }

    if (typeof origPause === 'function' && !origPause.__sauceWrappedV4) {
      const wrappedPause = function pause() {
        lastElStateMs = Date.now();
        lastElementEventAt.set(this, lastElStateMs);
        registerMediaElement(this, false);
        scheduleMediaEmit(false);
        return origPause.apply(this, arguments);
      };
      wrappedPause.__sauceWrappedV4 = true;
      proto.pause = wrappedPause;
    }
  }

  let inSetPositionStateV4 = false;
  function recordPositionStateV4(state) {
    if (
      !state ||
      typeof state !== 'object' ||
      !Number.isFinite(Number(state.duration)) ||
      Number(state.duration) <= 0
    ) {
      msPosState = null;
    } else {
      const duration = Number(state.duration);
      const position = Math.max(0, Math.min(duration, Number(state.position) || 0));
      const playbackRate =
        Number.isFinite(Number(state.playbackRate)) && Number(state.playbackRate) > 0
          ? Number(state.playbackRate)
          : 1;
      const el = pruneAndPickPrimary();
      const elTimeAtSet = el && Number.isFinite(el.currentTime) ? el.currentTime : null;
      msPosState = {
        duration,
        position,
        playbackRate,
        updatedAtMs: Date.now(),
        el,
        elTimeAtSet,
      };
      if (pendingSeek && Math.abs(position - pendingSeek.target) <= 2.0) {
        clearPendingSeek();
      }
    }
    scheduleMediaEmit(true);
  }

  function wrapSetPositionStateV4(targetObj) {
    if (!targetObj) return;
    const desc = Object.getOwnPropertyDescriptor(targetObj, 'setPositionState');
    if (desc && desc.configurable === false && desc.writable === false) return;
    const orig = targetObj.setPositionState;
    if (typeof orig !== 'function' || orig.__sauceWrappedV4) return;
    const wrapped = function setPositionState(state) {
      if (inSetPositionStateV4) {
        return orig.apply(this, arguments);
      }
      inSetPositionStateV4 = true;
      try {
        const result = orig.apply(this, arguments);
        recordPositionStateV4(state);
        return result;
      } finally {
        inSetPositionStateV4 = false;
      }
    };
    wrapped.__sauceWrappedV4 = true;
    try {
      targetObj.setPositionState = wrapped;
    } catch {
      try {
        Object.defineProperty(targetObj, 'setPositionState', {
          configurable: true,
          writable: true,
          value: wrapped,
        });
      } catch {
        // Ignore non-configurable setPositionState
      }
    }
  }

  try {
    if (typeof MediaSession !== 'undefined' && MediaSession.prototype) {
      wrapSetPositionStateV4(MediaSession.prototype);
    }
    const ms = navigator.mediaSession;
    if (ms) {
      msMetadata = ms.metadata || null;
      msPlaybackState = typeof ms.playbackState === 'string' ? ms.playbackState : 'none';
      const msProto = Object.getPrototypeOf(ms);

      const metaDesc = Object.getOwnPropertyDescriptor(ms, 'metadata');
      const protoMetaDesc = msProto ? Object.getOwnPropertyDescriptor(msProto, 'metadata') : null;
      const metaBaseDesc = metaDesc || protoMetaDesc;
      if (!metaDesc?.get?.__sauceWrappedV4 && (!metaBaseDesc || metaBaseDesc.configurable !== false)) {
        const metaGetter = function get() {
          return metaBaseDesc?.get ? metaBaseDesc.get.call(this) : msMetadata;
        };
        metaGetter.__sauceWrappedV4 = true;
        Object.defineProperty(ms, 'metadata', {
          configurable: true,
          enumerable: true,
          get: metaGetter,
          set(val) {
            const prevKey = metaIdentityKey(msMetadata);
            const nextKey = metaIdentityKey(val || null);
            msMetadata = val || null;
            if (prevKey !== nextKey) {
              msPosState = null;
              clearPendingSeek();
            }
            if (metaBaseDesc?.set) metaBaseDesc.set.call(this, val);
            scheduleMediaEmit(prevKey !== nextKey);
          },
        });
      }

      wrapSetPositionStateV4(ms);

      const pbDesc = Object.getOwnPropertyDescriptor(ms, 'playbackState');
      const protoPbDesc = msProto ? Object.getOwnPropertyDescriptor(msProto, 'playbackState') : null;
      const pbBaseDesc = pbDesc || protoPbDesc;
      if (!pbDesc?.get?.__sauceWrappedV4 && (!pbBaseDesc || pbBaseDesc.configurable !== false)) {
        const pbGetter = function get() {
          return pbBaseDesc?.get ? pbBaseDesc.get.call(this) : msPlaybackState;
        };
        pbGetter.__sauceWrappedV4 = true;
        Object.defineProperty(ms, 'playbackState', {
          configurable: true,
          enumerable: true,
          get: pbGetter,
          set(val) {
            msPlaybackState = String(val || 'none');
            lastMsStateMs = Date.now();
            if (pbBaseDesc?.set) pbBaseDesc.set.call(this, val);
            scheduleMediaEmit(false);
          },
        });
      }

      const origSetActionHandler =
        typeof ms.setActionHandler === 'function' ? ms.setActionHandler : null;
      if (origSetActionHandler && !origSetActionHandler.__sauceWrappedV4) {
        const wrappedSetActionHandler = function setActionHandler(action, handler) {
          const result = origSetActionHandler.apply(this, arguments);
          if (typeof handler === 'function') {
            actionHandlers.set(action, handler);
          } else {
            actionHandlers.delete(action);
          }
          scheduleMediaEmit(false);
          return result;
        };
        wrappedSetActionHandler.__sauceWrappedV4 = true;
        ms.setActionHandler = wrappedSetActionHandler;
      }
    }
  } catch (err) {
    console.warn('[sauce-page-hook] mediaSession hook failed:', err);
  }

  function invokeMediaHandler(action, details) {
    const fn = actionHandlers.get(action);
    if (typeof fn !== 'function') return false;
    try {
      fn({ action, ...(details || {}) });
      return true;
    } catch {
      return false;
    }
  }

  function handleMediaCommand(action, value) {
    const primaryEl = pruneAndPickPrimary();
    switch (action) {
      case 'play': {
        if (!invokeMediaHandler('play') && primaryEl) {
          const p = primaryEl.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        }
        break;
      }
      case 'pause': {
        if (!invokeMediaHandler('pause') && primaryEl) {
          primaryEl.pause();
        }
        break;
      }
      case 'toggle': {
        const current = buildMediaPayload();
        const isPlaying = current.active && current.payload.playing;
        handleMediaCommand(isPlaying ? 'pause' : 'play', value);
        return;
      }
      case 'next':
      case 'nexttrack':
        invokeMediaHandler('nexttrack');
        break;
      case 'prev':
      case 'previoustrack':
        invokeMediaHandler('previoustrack');
        break;
      case 'seek':
      case 'seekto': {
        const seekTime = Math.max(0, Number(value) || 0);
        const hostPlayer = readHostPlayerTime(1);
        if (hostPlayer?.seek) {
          const clamped = Math.max(0, Math.min(hostPlayer.duration, seekTime));
          hostPlayer.seek(clamped);
          clearPendingSeek();
          const timer = setTimeout(() => {
            pendingSeek = null;
            emitMedia(true, { fromUserCmd: true });
          }, 350);
          pendingSeek = { target: clamped, at: Date.now(), timer };
          return;
        }
        if (invokeMediaHandler('seekto', { seekTime })) {
          clearPendingSeek();
          const timer = setTimeout(() => {
            pendingSeek = null;
            emitMedia(true, { fromUserCmd: true });
          }, 350);
          pendingSeek = { target: seekTime, at: Date.now(), timer };
          return;
        }
        if (primaryEl) {
          if (msPosState && msPosState.el === primaryEl && Number.isFinite(msPosState.elTimeAtSet)) {
            const clampedTrack = Math.min(msPosState.duration, seekTime);
            const elOffset = msPosState.elTimeAtSet - msPosState.position;
            const rawElTarget = Math.max(0, clampedTrack + elOffset);
            const dur = primaryEl.duration;
            primaryEl.currentTime =
              Number.isFinite(dur) && dur > 0 ? Math.min(dur, rawElTarget) : rawElTarget;
            msPosState = {
              ...msPosState,
              position: clampedTrack,
              updatedAtMs: Date.now(),
              elTimeAtSet: primaryEl.currentTime,
            };
          } else {
            const dur = primaryEl.duration;
            primaryEl.currentTime =
              Number.isFinite(dur) && dur > 0 ? Math.min(dur, seekTime) : seekTime;
          }
        }
        break;
      }
      case 'seekforward': {
        const seekOffset = Number(value) || 10;
        if (!invokeMediaHandler('seekforward', { seekOffset }) && primaryEl) {
          primaryEl.currentTime = Math.max(0, (primaryEl.currentTime || 0) + seekOffset);
        }
        break;
      }
      case 'seekbackward': {
        const seekOffset = Number(value) || 10;
        if (!invokeMediaHandler('seekbackward', { seekOffset }) && primaryEl) {
          primaryEl.currentTime = Math.max(0, (primaryEl.currentTime || 0) - seekOffset);
        }
        break;
      }
      case 'setRate': {
        const rate = Number(value);
        if (primaryEl && Number.isFinite(rate) && rate > 0) {
          primaryEl.playbackRate = Math.min(16, Math.max(0.1, rate));
        }
        break;
      }
      case 'setVolume': {
        const vol = Number(value);
        if (primaryEl && Number.isFinite(vol)) {
          primaryEl.volume = Math.min(1, Math.max(0, vol));
          if (vol > 0 && primaryEl.muted) primaryEl.muted = false;
        }
        break;
      }
      case 'mute_toggle':
        if (primaryEl) primaryEl.muted = !primaryEl.muted;
        break;
      case 'set_muted':
        if (primaryEl) primaryEl.muted = Boolean(value);
        break;
      case 'sync':
        scanExistingMediaElements();
        emitMedia(true, { isSync: true });
        if (prevVersion === 0) emitMeta(true);
        emitManifestOnSync();
        window.__sauceEmitBadgeWakeSync?.();
        if (prevVersion === 0) emitPrivacy(true);
        return;
      default:
        return;
    }

    emitMedia(true, { fromUserCmd: true });
    queueMicrotask(() => emitMedia(false));
  }

  // ── Meta tags (theme-color + og:site_name) ───────────────────────────────────

  let lastMetaSig = '';
  let emittedMetaOnce = false;
  let metaTimer = null;
  let headObserver = null;
  let docElObserver = null;
  const watchedMediaQueries = new Map();

  function ensureMediaQueryWatcher(query) {
    if (!query || watchedMediaQueries.has(query)) return;
    try {
      const mql = window.matchMedia(query);
      const handler = () => scheduleMetaCheck();
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', handler);
      }
      watchedMediaQueries.set(query, mql);
    } catch {
      // Invalid media query string.
    }
  }

  function readMetaTags() {
    let themeColor = null;
    let ogSiteName = '';
    let appName = '';

    const metas = document.querySelectorAll('meta');
    for (const meta of metas) {
      const name = (meta.getAttribute('name') || '').trim().toLowerCase();
      const prop = (meta.getAttribute('property') || '').trim().toLowerCase();
      const content = (meta.getAttribute('content') || '').trim();

      if (name === 'theme-color' && themeColor === null) {
        const media = (meta.getAttribute('media') || '').trim();
        if (media) {
          ensureMediaQueryWatcher(media);
          let matches;
          try {
            matches = window.matchMedia(media).matches;
          } catch {
            matches = false;
          }
          if (!matches) continue;
        }
        const normalized = normalizeThemeColor(content);
        if (normalized) themeColor = normalized;
      } else if (prop === 'og:site_name' && content && !ogSiteName) {
        ogSiteName = content;
      } else if (name === 'application-name' && content && !appName) {
        appName = content;
      }
    }

    return {
      themeColor,
      siteName: ogSiteName || appName || null,
    };
  }

  function emitMeta(force = false) {
    if (metaTimer) {
      clearTimeout(metaTimer);
      metaTimer = null;
    }
    const payload = readMetaTags();
    if (!emittedMetaOnce && payload.themeColor === null && payload.siteName === null) {
      return;
    }
    const sig = `${payload.themeColor || ''}|${payload.siteName || ''}`;
    if (!force && sig === lastMetaSig) return;
    lastMetaSig = sig;
    emittedMetaOnce = true;
    emit('meta', payload);
  }

  function scheduleMetaCheck() {
    if (metaTimer) clearTimeout(metaTimer);
    metaTimer = setTimeout(() => emitMeta(false), 80);
  }

  function attachHeadObserver() {
    if (typeof MutationObserver === 'undefined') return;
    if (document.head) {
      if (docElObserver) {
        docElObserver.disconnect();
        docElObserver = null;
      }
      if (!headObserver) {
        headObserver = new MutationObserver(() => {
          scheduleMetaCheck();
          scheduleManifestCheck();
        });
        headObserver.observe(document.head, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['content', 'media', 'name', 'property', 'href', 'rel'],
        });
      }
      return;
    }

    if (document.documentElement && !docElObserver) {
      docElObserver = new MutationObserver(() => {
        if (document.head) {
          attachHeadObserver();
          scheduleMetaCheck();
          scheduleManifestCheck();
        }
      });
      docElObserver.observe(document.documentElement, { childList: true });
    }
  }

  if (prevVersion === 0) {
    attachHeadObserver();
    queueMicrotask(() => {
      attachHeadObserver();
      scanExistingMediaElements();
      emitMeta(false);
      scheduleManifestCheck();
    });
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        attachHeadObserver();
        scanExistingMediaElements();
        emitMeta(false);
        void discoverAndEmitManifest(false);
      },
      { once: true, passive: true }
    );
  }

  // ── WebRTC / Screen-share privacy tracking ───────────────────────────────────

  const activeMicTracks = new Set();
  const activeCamTracks = new Set();
  const activeScreenTracks = new Set();
  const trackBuckets = new Map();
  let lastPrivacySig = '0|0|0|';

  function emitPrivacy(force = false) {
    const mic = activeMicTracks.size > 0;
    const camera = activeCamTracks.size > 0;
    const screen = activeScreenTracks.size > 0;
    const origin = String(location.origin || '');
    const sig = `${mic ? 1 : 0}|${camera ? 1 : 0}|${screen ? 1 : 0}|${origin}`;
    if (!force && sig === lastPrivacySig) return;
    if (force && !mic && !camera && !screen && lastPrivacySig.startsWith('0|0|0|')) return;
    lastPrivacySig = sig;
    emit('privacy', { mic, camera, screen, origin });
  }

  function removeTrack(track) {
    const bucket = trackBuckets.get(track);
    if (!bucket) return;
    bucket.delete(track);
    trackBuckets.delete(track);
    emitPrivacy(false);
  }

  function registerTrack(track, bucket) {
    if (!track || track.readyState === 'ended') return;
    bucket.add(track);
    trackBuckets.set(track, bucket);
    if (typeof track.addEventListener === 'function') {
      track.addEventListener(
        'ended',
        () => {
          removeTrack(track);
        },
        { once: true }
      );
    }
  }

  if (prevVersion === 0 && typeof MediaStreamTrack !== 'undefined' && MediaStreamTrack.prototype) {
    const trackProto = MediaStreamTrack.prototype;
    const origStop = trackProto.stop;
    if (typeof origStop === 'function') {
      trackProto.stop = function stop() {
        try {
          return origStop.apply(this, arguments);
        } finally {
          removeTrack(this);
        }
      };
    }

    const origClone = trackProto.clone;
    if (typeof origClone === 'function') {
      trackProto.clone = function clone() {
        const cloned = origClone.apply(this, arguments);
        const bucket = trackBuckets.get(this);
        if (bucket) {
          registerTrack(cloned, bucket);
          emitPrivacy(false);
        }
        return cloned;
      };
    }
  }

  function isLegacyDesktopConstraint(constraints) {
    const video = constraints && constraints.video;
    if (!video || typeof video !== 'object') return false;
    return Boolean(
      video.chromeMediaSource ||
        (video.mandatory && video.mandatory.chromeMediaSource)
    );
  }

  function wrapMediaDevicesMethod(targetObj, methodName, handler) {
    if (!targetObj || typeof targetObj[methodName] !== 'function') return false;
    const orig = targetObj[methodName];
    if (orig.__sauceWrapped) return true;
    const wrapped = function wrappedMediaCapture() {
      const args = arguments;
      const res = orig.apply(this, args);
      if (res && typeof res.then === 'function') {
        return res.then((stream) => {
          if (stream && typeof MediaStream !== 'undefined' && stream instanceof MediaStream) {
            handler(stream, args[0]);
          } else if (
            stream &&
            typeof stream.getAudioTracks === 'function' &&
            typeof stream.getVideoTracks === 'function'
          ) {
            handler(stream, args[0]);
          }
          return stream;
        });
      }
      return res;
    };
    wrapped.__sauceWrapped = true;
    try {
      targetObj[methodName] = wrapped;
      return true;
    } catch {
      try {
        Object.defineProperty(targetObj, methodName, {
          configurable: true,
          writable: true,
          value: wrapped,
        });
        return true;
      } catch {
        return false;
      }
    }
  }

  try {
    const md = navigator.mediaDevices;
    if (md) {
      const mdProto = Object.getPrototypeOf(md);
      const userMediaHandler = (stream, constraints) => {
        const audioTracks = stream.getAudioTracks ? stream.getAudioTracks() : [];
        const videoTracks = stream.getVideoTracks ? stream.getVideoTracks() : [];
        const screenCapture = isLegacyDesktopConstraint(constraints);
        for (const t of audioTracks) {
          registerTrack(t, screenCapture ? activeScreenTracks : activeMicTracks);
        }
        for (const t of videoTracks) {
          registerTrack(t, screenCapture ? activeScreenTracks : activeCamTracks);
        }
        emitPrivacy(false);
      };
      const displayMediaHandler = (stream) => {
        const audioTracks = stream.getAudioTracks ? stream.getAudioTracks() : [];
        const videoTracks = stream.getVideoTracks ? stream.getVideoTracks() : [];
        for (const t of audioTracks) registerTrack(t, activeScreenTracks);
        for (const t of videoTracks) registerTrack(t, activeScreenTracks);
        emitPrivacy(false);
      };

      if (!wrapMediaDevicesMethod(mdProto, 'getUserMedia', userMediaHandler)) {
        wrapMediaDevicesMethod(md, 'getUserMedia', userMediaHandler);
      }
      if (!wrapMediaDevicesMethod(mdProto, 'getDisplayMedia', displayMediaHandler)) {
        wrapMediaDevicesMethod(md, 'getDisplayMedia', displayMediaHandler);
      }
    }
  } catch (err) {
    console.warn('[sauce-page-hook] mediaDevices hook failed:', err);
  }

  // ── Command listener from content-bridge.js ──────────────────────────────────

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data) return;
    if (prevVersion > 0) {
      if (data.__sauceBridgeCmd !== 4) return;
    } else if (data.__sauceBridgeCmd !== 1 && data.__sauceBridgeCmd !== 4) {
      return;
    }
    handleMediaCommand(String(data.action || ''), data.value);
  });

  if (prevVersion > 0) {
    scanExistingMediaElements();
    emitMedia(true, { isSync: true });
  }
})();
