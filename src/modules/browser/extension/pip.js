/* global chrome, document, window, navigator, Element, documentPictureInPicture, getComputedStyle */

(() => {
  if (window.__saucePipInstalled) return;
  window.__saucePipInstalled = true;

  const DEFAULT_SHORTCUT = { alt: true, ctrl: false, shift: false, meta: false, code: 'KeyP' };
  let enabled = true;
  let shortcut = DEFAULT_SHORTCUT;

  chrome.storage.local
    .get({ pipEnabled: true, pipShortcut: DEFAULT_SHORTCUT })
    .then((cfg) => {
      enabled = cfg.pipEnabled !== false;
      shortcut = cfg.pipShortcut || DEFAULT_SHORTCUT;
    })
    .catch(() => {});

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.pipEnabled) enabled = changes.pipEnabled.newValue !== false;
    if (changes.pipShortcut) shortcut = changes.pipShortcut.newValue || DEFAULT_SHORTCUT;
  });

  function matchesShortcut(event) {
    const letter = shortcut.code.replace(/^Key/, '').toLowerCase();
    const keyMatches = event.code === shortcut.code || String(event.key).toLowerCase() === letter;
    return (
      keyMatches &&
      event.altKey === !!shortcut.alt &&
      event.ctrlKey === !!shortcut.ctrl &&
      event.shiftKey === !!shortcut.shift &&
      event.metaKey === !!shortcut.meta
    );
  }

  function isEditable(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }

  function collectVideos(root, out) {
    for (const video of root.querySelectorAll('video')) out.push(video);
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) collectVideos(el.shadowRoot, out);
    }
    return out;
  }

  function isOnScreen(rect) {
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight &&
      rect.left < window.innerWidth
    );
  }

  function pickVideo({ playingOnly = false } = {}) {
    let best = null;
    let bestScore = -1;
    for (const video of collectVideos(document, [])) {
      if (video.readyState === 0 || video.disablePictureInPicture || video.ended) continue;
      if (playingOnly && video.paused) continue;
      const rect = video.getBoundingClientRect();
      if (!isOnScreen(rect)) continue;
      const visibleW = Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0);
      const visibleH = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
      const area = Math.max(0, visibleW) * Math.max(0, visibleH);
      const score = (video.paused ? 0 : 1e12) + area;
      if (score > bestScore) {
        bestScore = score;
        best = video;
      }
    }
    return best;
  }

  function togglePip() {
    if (document.pictureInPictureElement) {
      document.exitPictureInPicture().catch(() => {});
      return true;
    }
    const video = pickVideo();
    if (!video) return false;
    video.requestPictureInPicture().catch((err) => {
      console.warn('[sauce-browser-bridge] picture-in-picture failed', err && err.name, err && err.message);
    });
    return true;
  }

  function reportPipState(active) {
    try {
      const pending = chrome.runtime.sendMessage({ type: 'pip_state', active });
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {
      // Extension context invalidated after reload.
    }
  }

  document.addEventListener('enterpictureinpicture', () => reportPipState(true), true);
  document.addEventListener('leavepictureinpicture', () => reportPipState(false), true);

  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.setActionHandler('enterpictureinpicture', () => {
        const video = pickVideo({ playingOnly: true });
        if (video && !document.pictureInPictureElement) video.requestPictureInPicture().catch(() => {});
      });
    } catch {
      // Browser without the Media Session PiP action.
    }
  }

  let docPipWin = null;
  let pickActive = false;
  let suppressNextClick = false;

  const highlight = document.createElement('div');
  highlight.setAttribute('data-sauce-pip-highlight', '');
  highlight.style.cssText =
    'position:fixed;left:0;top:0;width:0;height:0;display:none;pointer-events:none;' +
    'z-index:2147483647;box-sizing:border-box;border:2px solid #4285f4;' +
    'background:rgba(66,133,244,0.14);border-radius:6px;';

  function isPickable(el) {
    return (
      el instanceof Element &&
      el !== document.documentElement &&
      el !== document.body &&
      el.tagName !== 'VIDEO' &&
      el.tagName !== 'IFRAME' &&
      !el.hasAttribute('data-sauce-pip-highlight')
    );
  }

  // Zapper-style target: climb out of inline text wrappers and tiny fragments.
  function smartTarget(el) {
    if (!isPickable(el)) return null;
    let target = el;
    const canClimb = (n) => n.parentElement && n.parentElement !== document.body;
    while (canClimb(target) && getComputedStyle(target).display.startsWith('inline')) {
      target = target.parentElement;
    }
    while (canClimb(target)) {
      const rect = target.getBoundingClientRect();
      if (rect.width >= 60 && rect.height >= 24) break;
      target = target.parentElement;
    }
    return target;
  }

  // The whole app: the body child that contains the element (usually #root or #app).
  function appRootFor(el) {
    if (!isPickable(el)) return null;
    let top = el;
    while (top.parentElement && top.parentElement !== document.body) top = top.parentElement;
    return top.parentElement === document.body ? top : null;
  }

  function currentTargetFor(event, root) {
    return root ? appRootFor(event.target) : smartTarget(event.target);
  }

  function showHighlight(target) {
    if (!target) {
      highlight.style.display = 'none';
      return;
    }
    const rect = target.getBoundingClientRect();
    highlight.style.display = 'block';
    highlight.style.left = `${rect.left}px`;
    highlight.style.top = `${rect.top}px`;
    highlight.style.width = `${rect.width}px`;
    highlight.style.height = `${rect.height}px`;
  }

  function ensureHighlightMounted() {
    if (!highlight.isConnected) document.documentElement.append(highlight);
  }

  function floatTarget(target, isRoot) {
    if (!('documentPictureInPicture' in window)) return false;
    if (docPipWin) docPipWin.close();
    const rect = target.getBoundingClientRect();
    const width = Math.min(Math.max(Math.round(rect.width), 280), 1200);
    const height = Math.min(Math.max(Math.round(rect.height), 160), 900);
    documentPictureInPicture.requestWindow({ width, height }).then(
      (win) => attachTarget(win, target, isRoot),
      (err) => console.warn('[sauce-browser-bridge] document picture-in-picture failed', err && err.name)
    );
    return true;
  }

  function copyThemeInto(win) {
    const root = win.document.documentElement;
    const source = document.documentElement;
    root.className = source.className;
    for (const attr of ['lang', 'dir', 'data-theme', 'color-scheme']) {
      if (source.hasAttribute(attr)) root.setAttribute(attr, source.getAttribute(attr));
    }
    const rootStyle = getComputedStyle(source);
    for (let i = 0; i < rootStyle.length; i++) {
      const name = rootStyle[i];
      if (name.startsWith('--')) root.style.setProperty(name, rootStyle.getPropertyValue(name));
    }
    const body = win.document.body;
    for (const attr of document.body.attributes) {
      if (attr.name !== 'style') body.setAttribute(attr.name, attr.value);
    }
    const bodyStyle = getComputedStyle(document.body);
    body.style.cssText =
      `margin:0;min-height:100vh;overflow:auto;box-sizing:border-box;` +
      `background:${bodyStyle.backgroundColor};color:${bodyStyle.color};` +
      `font-family:${bodyStyle.fontFamily};font-size:${bodyStyle.fontSize};`;
  }

  function copySheetsInto(win) {
    for (const node of document.querySelectorAll('link[rel="stylesheet"], style')) {
      win.document.head.append(node.cloneNode(true));
    }
    for (const sheet of document.adoptedStyleSheets || []) {
      const style = win.document.createElement('style');
      style.textContent = Array.from(sheet.cssRules, (rule) => rule.cssText).join('\n');
      win.document.head.append(style);
    }
  }

  // Recreates the target's ancestor chain as empty shells with the same tags and
  // attributes, so selectors like `.app > main` and inherited styles still match.
  function buildAncestorShells(target, win) {
    const chain = [];
    for (let n = target.parentElement; n && n !== document.body; n = n.parentElement) {
      chain.unshift(n);
    }
    let parent = win.document.body;
    for (const original of chain) {
      const shell = win.document.createElement(original.tagName.toLowerCase());
      for (const attr of original.attributes) shell.setAttribute(attr.name, attr.value);
      parent.append(shell);
      parent = shell;
    }
    return parent;
  }

  const INHERITED_PROPS = [
    'color', 'font-family', 'font-size', 'font-weight', 'font-style', 'font-variant',
    'line-height', 'letter-spacing', 'word-spacing', 'text-align', 'text-transform',
    'text-indent', 'white-space', 'direction', 'visibility', 'cursor', '-webkit-font-smoothing',
  ];

  // Single elements lose their layout context, so pin their computed box.
  function pinElementBox(target) {
    const cs = getComputedStyle(target);
    const rect = target.getBoundingClientRect();
    for (const prop of INHERITED_PROPS) {
      target.style.setProperty(prop, cs.getPropertyValue(prop));
    }
    target.style.setProperty('width', `${rect.width}px`);
    target.style.setProperty('height', `${rect.height}px`);
    target.style.setProperty('max-width', 'none');
    target.style.setProperty('margin', '0');
    target.style.setProperty('position', 'static');
  }

  function attachTarget(win, target, isRoot) {
    const marker = document.createComment('sauce-pip-placeholder');
    target.before(marker);
    const originalStyle = target.getAttribute('style');
    copySheetsInto(win);
    copyThemeInto(win);

    const container = isRoot ? win.document.body : buildAncestorShells(target, win);
    if (!isRoot) pinElementBox(target);
    container.append(target);

    win.document.title = 'Picture in picture';
    docPipWin = win;
    showHighlight(null);
    reportPipState(true);
    win.addEventListener(
      'pagehide',
      () => {
        if (originalStyle === null) target.removeAttribute('style');
        else target.setAttribute('style', originalStyle);
        if (marker.parentNode) marker.before(target);
        marker.remove();
        docPipWin = null;
        reportPipState(false);
      },
      { once: true }
    );
  }

  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && pickActive) {
        pickActive = false;
        showHighlight(null);
        return;
      }
      if (event.ctrlKey && event.altKey) {
        pickActive = true;
        ensureHighlightMounted();
      }
    },
    true
  );

  window.addEventListener(
    'keyup',
    (event) => {
      if (!(event.ctrlKey && event.altKey)) {
        pickActive = false;
        showHighlight(null);
      }
    },
    true
  );

  window.addEventListener(
    'mousemove',
    (event) => {
      if (!pickActive || !enabled) return;
      ensureHighlightMounted();
      showHighlight(currentTargetFor(event, event.shiftKey));
    },
    true
  );

  // Ctrl+Alt+click floats the highlighted element; Ctrl+Alt+Shift+click floats the whole app.
  window.addEventListener(
    'mousedown',
    (event) => {
      if (!enabled || event.button !== 0 || !event.altKey || !event.ctrlKey) return;
      const target = currentTargetFor(event, event.shiftKey);
      if (!target || !floatTarget(target, event.shiftKey)) return;
      suppressNextClick = true;
      event.preventDefault();
      event.stopPropagation();
    },
    true
  );

  window.addEventListener(
    'click',
    (event) => {
      if (!suppressNextClick) return;
      suppressNextClick = false;
      event.preventDefault();
      event.stopPropagation();
    },
    true
  );

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return false;
    if (msg.type === 'pip_toggle') {
      if (docPipWin) {
        docPipWin.close();
        sendResponse({ handled: true, action: 'exit' });
        return false;
      }
      if (document.pictureInPictureElement) {
        document.exitPictureInPicture().then(
          () => sendResponse({ handled: true, action: 'exit' }),
          (err) => sendResponse({ handled: false, error: err && err.name })
        );
        return true;
      }
      const video = pickVideo();
      if (!video) return false;
      video.requestPictureInPicture().then(
        () => sendResponse({ handled: true, action: 'enter' }),
        (err) => sendResponse({ handled: false, error: err && err.name })
      );
      return true;
    }
    return false;
  });

  window.addEventListener(
    'keydown',
    (event) => {
      if (!enabled || event.repeat || !matchesShortcut(event)) return;
      if (isEditable(event.target)) return;
      if (togglePip()) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true
  );
})();
