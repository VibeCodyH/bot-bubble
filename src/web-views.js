// In-app web bots: one WebContentsView per bot, each with its own signed-in session.
const { WebContentsView, ipcMain, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { EXP_W, EXP_H, DOT, HEADER, PAD } = require('./layout');

const WEB_PERMISSIONS = new Set(['media', 'notifications', 'clipboard-sanitized-write', 'fullscreen']);
const OPEN_REVEAL_MS = 135;
// Bot Bubble often starts at login, before the network is up.
const RETRY_MS = [2000, 5000, 15000, 30000, 60000];
const ERR_ABORTED = -3; // replaced by another navigation, not a failure

const isHttp = (url) => /^https?:\/\//i.test(url);

// The bot's own site and its subdomains, so mic and notifications don't go to
// whatever page a link or sign-in flow lands on.
function sameSite(url, botUrl) {
  try {
    const host = new URL(url).hostname;
    const base = new URL(botUrl).hostname.replace(/^www\./, '');
    return host === base || host.endsWith(`.${base}`);
  } catch { return false; }
}

// window.open popups (OAuth sign-in) stay in-app on the bot's session, which a
// shift-click popup wouldn't get by default; ordinary target=_blank links go to the
// real browser. Popups of popups get the same rules.
function guardPopups(wc, ses) {
  wc.setWindowOpenHandler(({ url, disposition }) => {
    if (disposition === 'new-window' && (isHttp(url) || url === 'about:blank')) {
      return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 720, autoHideMenuBar: true, webPreferences: { session: ses } } };
    }
    if (isHttp(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('did-create-window', (child) => guardPopups(child.webContents, ses));
}

// Sandboxed preloads can't require local files, so this one is built at startup.
function buildPreload(dataDir) {
  const file = path.join(dataDir, 'gen', 'web-preload.js');
  const parts = ['page-watch.js', 'page-world.js', 'wide-load.js', 'web-preload.js'];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, parts.map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n'));
  return file;
}

// win(): the bubble's window. find(id): the bot's current config. isVisible(id): it's
// open in the bubble. wantsFrames(p): the dot is showing its live face.
// on: { activity(id), avatar(id, payload), title(id, title), loading(id), loaded(id, title), escape() }
function createWebViews({ dataDir, win, find, isVisible, wantsFrames, isLive, on }) {
  const views = new Map(); // provider id -> { view, url, last, failed, failures, retry }
  const preparedSessions = new Set();
  let preload = null;
  let revealTimer = null;

  function prepareSession(ses, id) {
    if (preparedSessions.has(ses)) return;
    preparedSessions.add(ses);
    // Sites gate features (and some sign-in flows) on a plain Chrome UA.
    ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|bot-bubble)\/\S+/g, ''));
    // Looked up per request: the bot's URL can change in Settings while its session lives on.
    const allowed = (perm, url) => WEB_PERMISSIONS.has(perm) && sameSite(url, find(id)?.url);
    ses.setPermissionRequestHandler((_wc, perm, cb, details) => cb(allowed(perm, details.requestingUrl)));
    ses.setPermissionCheckHandler((_wc, perm, origin) => allowed(perm, origin));
  }

  function create(p) {
    const view = new WebContentsView({
      webPreferences: {
        partition: `persist:${p.id}`,
        preload: (preload ||= buildPreload(dataDir)),
        additionalArguments: Number(p.loadWidth) > 0 ? [`--bot-bubble-load-width=${Number(p.loadWidth)}`] : [],
        backgroundThrottling: true, // lifted while visible or streaming a face, see syncPerformance
      },
    });
    const wc = view.webContents;
    const entry = { view, url: p.url, last: {}, failed: false, failures: 0, retry: null };
    prepareSession(wc.session, p.id);
    view.setBorderRadius(18);
    view.setVisible(false);
    view.setBounds({ x: PAD, y: 0, width: EXP_W - 2 * PAD, height: EXP_H - DOT - HEADER - PAD });
    guardPopups(wc, wc.session);

    const retryLater = () => {
      if (entry.retry) return;
      const ms = RETRY_MS[Math.min(entry.failures++, RETRY_MS.length - 1)];
      entry.retry = setTimeout(() => { entry.retry = null; wc.reload(); }, ms);
    };
    wc.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return;
      entry.failed = false;
      on.loading(p.id);
    });
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (!isMainFrame || code === ERR_ABORTED) return;
      console.error(`${p.label}: ${desc || code} loading ${url}`);
      entry.failed = true;
      retryLater();
    });
    wc.on('render-process-gone', (_e, { reason }) => { if (reason !== 'clean-exit') retryLater(); });
    wc.on('did-finish-load', () => {
      if (!entry.failed) entry.failures = 0;
      on.loaded(p.id, wc.getTitle());
      entry.last = {}; // a new document knows none of what we told the last one
      syncPerformance();
    });
    wc.on('page-title-updated', (_e, title) => {
      if (sameSite(wc.getURL(), find(p.id)?.url)) on.title(p.id, title);
    });
    // Esc closes the bubble even while the bot's page has focus.
    wc.on('before-input-event', (_e, input) => { if (input.type === 'keyDown' && input.key === 'Escape') on.escape(); });

    wc.loadURL(p.url).catch(() => { /* did-fail-load handles it */ });
    win().contentView.addChildView(view);
    views.set(p.id, entry);
    syncPerformance();
  }

  function destroy(id) {
    const entry = views.get(id);
    if (!entry) return;
    on.loading(id);
    clearTimeout(entry.retry);
    win().contentView.removeChildView(entry.view);
    entry.view.webContents.close();
    views.delete(id);
  }

  function cancelReveal() {
    clearTimeout(revealTimer);
    revealTimer = null;
  }

  // Put the open bot's view on the card and hide the rest. active: the open web bot's
  // id, or null. bloom: the card is just opening, so let its animation play first.
  function sync({ active, bounds, keepLoaded, bloom }) {
    cancelReveal();
    if (active && !views.has(active)) create(find(active));
    for (const [id, { view }] of [...views]) {
      if (id !== active) {
        if (!keepLoaded) destroy(id);
        else if (view.getVisible()) view.setVisible(false);
        continue;
      }
      view.setBounds(bounds);
      if (view.getVisible()) continue;
      if (!bloom) { view.setVisible(true); continue; }
      revealTimer = setTimeout(() => {
        revealTimer = null;
        if (views.get(id)?.view !== view || !isVisible(id)) return;
        view.setVisible(true);
        view.webContents.focus();
      }, OPEN_REVEAL_MS);
    }
    syncPerformance();
  }

  function hideAll() {
    cancelReveal();
    for (const { view } of views.values()) if (view.getVisible()) view.setVisible(false);
    syncPerformance();
  }

  // Hidden pages get throttled, and a live face is only copied while the dot shows it.
  // Pages are told only about changes.
  function syncPerformance() {
    for (const [id, { view, last }] of views) {
      const wc = view.webContents;
      if (wc.isDestroyed()) continue;
      const visible = isVisible(id);
      const frames = wantsFrames(find(id));
      const throttle = !visible && !(frames && isLive(id));
      if (last.visible !== visible) wc.send('view:visible', last.visible = visible);
      if (last.frames !== frames) wc.send('view:want-frames', last.frames = frames);
      if (last.throttle !== throttle) wc.setBackgroundThrottling(last.throttle = throttle);
    }
  }

  // Reports from the pages' preload. Sign-in and redirect pages outside the bot's own
  // site don't count: a round profile photo there isn't the bot's face.
  const from = (sender) => {
    for (const [id, { view }] of views) {
      if (view.webContents === sender) return sameSite(sender.getURL(), find(id)?.url) ? id : null;
    }
    return null;
  };
  ipcMain.on('web:avatar', (e, payload) => { const id = from(e.sender); if (id) on.avatar(id, payload); });
  ipcMain.on('web:activity', (e) => { const id = from(e.sender); if (id) on.activity(id); });

  return {
    create,
    destroy,
    sync,
    hideAll,
    syncPerformance,
    has: (id) => views.has(id),
    entries: () => [...views].map(([id, { url }]) => ({ id, url })),
    focus(id) { if (!revealTimer) views.get(id)?.view.webContents.focus(); },
    reload: (id) => views.get(id)?.view.webContents.reload(),
    // After sleep, sockets reconnect and pages re-render; that isn't a reply.
    resume() { for (const { view } of views.values()) if (!view.webContents.isDestroyed()) view.webContents.send('view:resume'); },
  };
}

module.exports = { createWebViews, sameSite };
