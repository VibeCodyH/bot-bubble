const { app, BrowserWindow, Menu, Tray, WebContentsView, ipcMain, nativeImage, powerMonitor, screen, session, shell, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const hypr = require('./hyprland');
const { loadConfig, saveConfig, loadState, saveState, configPath, dataDir } = require('./config');
const presets = require('./presets');
const agents = require('./agents');
const browser = require('./browser');
const { startBridge } = require('./bridge');
const { DOT, EXP_W, EXP_H, HEADER, PAD, inside, computeAnchor, computeLayout } = require('./layout');
const { createUnreadTracker } = require('./unread');
const { isGrokBot, drawsGrok, createGrokMonitor } = require('./grok-monitor');
const { createAvatarStore } = require('./avatars');

// Web sign-ins live under userData. Pin it so a packaged build's product name
// doesn't move it away from ~/.config/bot-bubble.
app.setPath('userData', path.join(app.getPath('appData'), 'bot-bubble'));

const TITLE = 'bot-bubble';
const SETTINGS_TITLE = 'Bot Bubble Settings';
const AUTOSTART = path.join(app.getPath('home'), '.config', 'autostart', 'bot-bubble.desktop');
const MAX_MESSAGES = 100;
const OPEN_REVEAL_MS = 135;
const CLOSE_ANIM_MS = 145;
const WEB_PERMISSIONS = new Set(['media', 'notifications', 'clipboard-sanitized-write', 'fullscreen']);
const inContainer = fs.existsSync('/run/.containerenv');
const SUPPORT_URL = 'https://github.com/VibeCodyH/bot-bubble#support';

let cfg = loadConfig();
const saved = loadState();
const state = {
  pos: saved.pos || null,          // top-left of the dot, global logical coords
  locked: Boolean(saved.locked),
  large: Boolean(saved.large),
  active: cfg.providers.some((p) => p.id === saved.active && p.enabled !== false) ? saved.active : cfg.active,
  expanded: false,
  anchor: { h: 'right', v: 'bottom' },
  threads: saved.threads || {}, // cli provider id -> { sessionId, messages }
  busy: null,                   // { id, cancel } while an agent is answering
  browserError: {},             // provider id -> last real-browser launch error
};

let win = null;
let settingsWin = null;
let bridge = null; // loopback endpoint for real-browser bots' extension
let webPreloadFile = null;
let hyprAddr = null;
let systemSuspended = false;
let collapseTimer = null;
let revealTimer = null;
let closing = false;
let pendingOpenReveal = false;

const views = new Map(); // provider id -> { view, url, lastVisible, lastWantFrames, lastThrottled }
const unread = createUnreadTracker();
const avatars = createAvatarStore(dataDir);

const enabled = () => cfg.providers.filter((p) => p.enabled !== false);
const provider = (id = state.active) => cfg.providers.find((p) => p.id === id) || enabled()[0] || cfg.providers[0];
const isEnabled = (p) => Boolean(p && p.enabled !== false);
const embedded = (p) => p?.type === 'web' && p.browser !== true;  // lives in our WebContentsView
const inBrowser = (p) => p?.type === 'web' && p.browser === true; // lives in a real browser window
// An app's own window parked over the card. Needs Hyprland; elsewhere the tab shows an Open button.
const parkedApp = (p) => p?.type === 'app' && p.park !== false && hypr.available;
const external = (p) => inBrowser(p) || parkedApp(p);
// The dot shows the default bot when one is set (that's what a click opens), else the active one.
const dotProvider = () => enabled().find((p) => p.id === cfg.settings.defaultBot) || provider();
const persist = () => saveState({ pos: state.pos, locked: state.locked, large: state.large, active: state.active, threads: state.threads });
const thread = (id = state.active) => (state.threads[id] ||= { sessionId: null, messages: [] });

// Sandboxed preloads can't require local files, so the web preload is built
// from page-watch.js + wide-load.js + web-preload.js at startup.
function webPreload() {
  const file = path.join(dataDir, 'gen', 'web-preload.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, ['page-watch.js', 'wide-load.js', 'web-preload.js'].map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n'));
  return file;
}

const grokStore = path.join(app.getPath('appData'), 'Grok Bot', 'sand-client-persistence');
const grokMonitor = createGrokMonitor({
  storeDir: grokStore,
  isActive: () => !systemSuspended && enabled().some(isGrokBot)
    && (isGrokBot(dotProvider()) || Boolean(settingsWin && !settingsWin.isDestroyed())),
  onLookChange: () => {
    broadcast();
    settingsWin?.webContents.send('settings:avatars');
  },
  onWorkingChange: () => broadcast(),
});

const avatarFor = (p) => avatars.forProvider(p, { grokLook: grokMonitor.look, grokWorking: grokMonitor.working });

// ---------- geometry ----------

async function monitors() {
  if (!hypr.available) return screen.getAllDisplays().map((d) => d.workArea);
  return (await hypr.monitors()).map((m) => ({ x: m.x, y: m.y, width: m.width / m.scale, height: m.height / m.scale, focused: m.focused }));
}

async function monitorAt(pt) {
  const mons = await monitors();
  return mons.find((b) => inside(pt, b)) || mons.find((b) => b.focused) || mons[0];
}

async function defaultPos() {
  const m = hypr.available ? await monitorAt(await hypr.cursor()) : screen.getPrimaryDisplay().workArea;
  return { x: Math.round(m.x + m.width - DOT - 24), y: Math.round(m.y + m.height - DOT - 96) };
}

function layout() {
  return computeLayout({
    pos: state.pos,
    expanded: state.expanded,
    anchor: state.anchor,
    large: state.large,
    showTabs: cfg.settings.showTabs,
    outside: external(provider()),
  });
}

let placed = null; // last bounds we put the window at
async function place(b, { refreshPointer = true, moveOnly = false } = {}) {
  if (hyprAddr) {
    // One round trip: the compositor resizes and moves in the same tick, so the
    // dot never visibly jumps and there's nothing to wait on.
    const w = `window = "address:${hyprAddr}"`;
    let lua = moveOnly
      ? `hl.dispatch(hl.dsp.window.move({ ${w}, x = ${b.x}, y = ${b.y} }))`
      : `hl.dispatch(hl.dsp.window.resize({ ${w}, x = ${b.width}, y = ${b.height} })) `
        + `hl.dispatch(hl.dsp.window.move({ ${w}, x = ${b.x}, y = ${b.y} }))`;
    // Wayland only tells us where the pointer is when it moves. If the window
    // changed under a still cursor, our idea of it is stale and the next click
    // misses; re-warping to the same spot makes the compositor send it again.
    if (refreshPointer) {
      const c = await hypr.cursor();
      if (inside(c, b) || (placed && inside(c, placed))) lua += ` hl.dispatch(hl.dsp.cursor.move({ x = ${c.x}, y = ${c.y} }))`;
    }
    const out = await hypr.eval(lua);
    if (out.trim() !== 'ok') throw new Error(`hyprland place: ${out.trim()}`);
  } else {
    win.setBounds(b);
  }
  placed = b;
}

// Layout passes never overlap: a click mid-pass just schedules one more pass
// with the newest state, so rapid clicks can't leave the window half-placed.
let layoutRun = null;
let layoutAgain = false;
function applyLayout() {
  if (layoutRun) { layoutAgain = true; return layoutRun; }
  layoutRun = (async () => {
    do { layoutAgain = false; await layoutPass().catch((e) => console.error(e)); } while (layoutAgain);
  })().finally(() => { layoutRun = null; });
  return layoutRun;
}

async function layoutPass() {
  const m = await monitorAt({ x: state.pos.x + DOT / 2, y: state.pos.y + DOT / 2 });
  state.anchor = computeAnchor(state.pos, m);
  const l = layout();
  await place(l.win).catch((e) => console.error(e.message));
  if (layoutAgain) return; // state changed while placing; the next pass lays out the new state
  syncViews(l);
  broadcast();
}

// ---------- web providers ----------

const preparedSessions = new Set();
// The bot's own site and its subdomains, so mic and notifications don't go to
// whatever page a link or sign-in flow lands on.
function sameSite(url, botUrl) {
  try {
    const host = new URL(url).hostname;
    const base = new URL(botUrl).hostname.replace(/^www\./, '');
    return host === base || host.endsWith(`.${base}`);
  } catch { return false; }
}

function prepareSession(ses, id) {
  if (preparedSessions.has(ses)) return;
  preparedSessions.add(ses);
  // Sites gate features (and some sign-in flows) on a plain Chrome UA.
  ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|bot-bubble)\/\S+/g, ''));
  // Looked up per request: the bot's URL can change in Settings while its session lives on.
  const allowed = (perm, url) => WEB_PERMISSIONS.has(perm) && sameSite(url, provider(id)?.url);
  ses.setPermissionRequestHandler((_wc, perm, cb, details) => cb(allowed(perm, details.requestingUrl)));
  ses.setPermissionCheckHandler((_wc, perm, origin) => allowed(perm, origin));
}

// window.open popups (OAuth sign-in) stay in-app on the bot's session, which a
// shift-click popup wouldn't get by default; ordinary target=_blank links go to the
// real browser. Popups of popups get the same rules.
function guardPopups(wc, ses) {
  wc.setWindowOpenHandler(({ url, disposition }) => {
    if (disposition === 'new-window' && (/^https?:\/\//i.test(url) || url === 'about:blank')) {
      return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 720, autoHideMenuBar: true, webPreferences: { session: ses } } };
    }
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('did-create-window', (child) => guardPopups(child.webContents, ses));
}

function isBotVisible(id) {
  return state.expanded && !closing && state.active === id;
}

function markUnread(id) {
  const p = cfg.providers.find((x) => x.id === id);
  if (unread.mark(id, { enabled: isEnabled(p), visible: isBotVisible(id) })) broadcast();
}

// Dynamically throttle hidden WebContentsViews and pause live canvas face capture
// whenever that bot isn't on the dot — eliminates background GPU/CPU burn.
function syncViewPerformance() {
  const dotId = dotProvider().id;
  const settingsOpen = Boolean(settingsWin && !settingsWin.isDestroyed());
  for (const [id, entry] of views) {
    const wc = entry.view.webContents;
    if (wc.isDestroyed()) continue;
    const p = cfg.providers.find((x) => x.id === id);
    const visible = isBotVisible(id);
    const mode = p?.avatarMode || 'bot';
    const wantFrames = !state.expanded && mode === 'bot' && (dotId === id || settingsOpen);
    const keepUnthrottled = visible || (wantFrames && avatars.get(id)?.kind === 'frame');
    const throttle = !keepUnthrottled;

    if (entry.lastVisible !== visible) {
      entry.lastVisible = visible;
      wc.send('view:visible', visible);
    }
    if (entry.lastWantFrames !== wantFrames) {
      entry.lastWantFrames = wantFrames;
      wc.send('view:want-frames', wantFrames);
    }
    if (entry.lastThrottled !== throttle) {
      entry.lastThrottled = throttle;
      wc.setBackgroundThrottling(throttle);
    }
  }
}

function createView(p) {
  const view = new WebContentsView({
    webPreferences: {
      partition: `persist:${p.id}`,
      preload: (webPreloadFile ||= webPreload()),
      additionalArguments: Number(p.loadWidth) > 0 ? [`--bot-bubble-load-width=${Number(p.loadWidth)}`] : [],
      backgroundThrottling: true, // lifted dynamically when visible or streaming a dot face
    },
  });
  prepareSession(view.webContents.session, p.id);
  view.setBorderRadius(18);
  view.setVisible(false);
  view.setBounds({ x: PAD, y: 0, width: EXP_W - 2 * PAD, height: EXP_H - DOT - HEADER - PAD });
  const wc = view.webContents;
  const entry = { view, url: p.url, lastVisible: null, lastWantFrames: null, lastThrottled: true };
  guardPopups(wc, wc.session);

  wc.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) unread.resetView(p.id);
  });
  wc.on('did-finish-load', () => {
    unread.markTitleReady(p.id, wc.getTitle());
    entry.lastVisible = null;
    entry.lastWantFrames = null;
    syncViewPerformance();
  });
  wc.on('page-title-updated', (_e, title) => {
    const cur = cfg.providers.find((x) => x.id === p.id);
    if (!cur || !sameSite(wc.getURL(), cur.url)) return;
    if (unread.onTitleUpdate(p.id, title, { enabled: isEnabled(cur), visible: isBotVisible(p.id) })) {
      broadcast();
    }
  });
  // Esc closes the bubble even while the bot's page has focus.
  wc.on('before-input-event', (_e, input) => { if (input.type === 'keyDown' && input.key === 'Escape') setExpanded(false); });
  wc.loadURL(p.url);
  win.contentView.addChildView(view);
  views.set(p.id, entry);
  syncViewPerformance();
  return view;
}

function destroyView(id) {
  const v = views.get(id);
  if (!v) return;
  unread.resetView(id);
  win.contentView.removeChildView(v.view);
  v.view.webContents.close();
  views.delete(id);
}

function cancelReveal() {
  if (!revealTimer) return;
  clearTimeout(revealTimer);
  revealTimer = null;
}

function syncViews(l = layout()) {
  cancelReveal();
  const p = provider();
  const activeOpen = state.expanded && !closing;
  if (activeOpen && embedded(p) && !views.has(p.id)) createView(p);
  for (const b of cfg.providers.filter(external)) {
    if (activeOpen && b.id === state.active) {
      if (isGrokBot(b)) grokMonitor.nudgeScan();
      (parkedApp(b) ? browser.showApp(b, l.browser) : browser.show(b, l.browser, dataDir, bridge)).then(() => {
        // The bubble may have closed while the browser was starting.
        if (!(state.expanded && !closing && state.active === b.id)) browser.hide(b.id, dataDir);
        if (state.browserError[b.id]) { delete state.browserError[b.id]; broadcast(); }
      }).catch((e) => { state.browserError[b.id] = e.message; broadcast(); });
    } else {
      browser.hide(b.id, dataDir);
    }
  }
  const delayReveal = pendingOpenReveal;
  pendingOpenReveal = false;
  for (const [id, { view }] of views) {
    const show = activeOpen && id === state.active;
    if (!show && !cfg.settings.keepLoaded) { destroyView(id); continue; }
    if (show) {
      view.setBounds(l.card);
      if (!view.getVisible()) {
        if (delayReveal) {
          // Let the glass card's spring bloom play visibly before revealing the web view.
          revealTimer = setTimeout(() => {
            revealTimer = null;
            const cur = views.get(id);
            if (!cur || !isBotVisible(id) || cur.view.webContents.isDestroyed()) return;
            cur.view.setVisible(true);
            cur.view.webContents.focus();
          }, OPEN_REVEAL_MS);
        } else {
          view.setVisible(true);
        }
      }
    } else if (view.getVisible()) {
      view.setVisible(false);
    }
  }
  syncViewPerformance();
}

// A live face sends up to 8 frames a second. Those go straight to the dot's image:
// a full broadcast isn't needed for frame swaps.
function handleAvatarUpdate(id, res) {
  if (!res.changed) return;
  if (res.kind === 'frame' && res.prevKind === 'frame') {
    if (!state.expanded && dotProvider().id === id && win && !win.isDestroyed()) win.webContents.send('frame', res.url);
    return;
  }
  syncViewPerformance();
  broadcast();
  settingsWin?.webContents.send('settings:avatars');
}

ipcMain.on('web:avatar', (e, a) => {
  for (const [id, { view }] of views) {
    if (view.webContents !== e.sender) continue;
    const p = cfg.providers.find((x) => x.id === id);
    // A sign-in page's round profile photo isn't the bot's face.
    if (!p || !sameSite(view.webContents.getURL(), p.url)) continue;
    handleAvatarUpdate(id, avatars.save(id, a));
  }
});

ipcMain.on('web:activity', (e) => {
  for (const [id, { view }] of views) {
    if (view.webContents !== e.sender) continue;
    const p = cfg.providers.find((x) => x.id === id);
    // Ignore login/SSO/Cloudflare redirects outside the bot's own site.
    if (!p || !sameSite(view.webContents.getURL(), p.url)) continue;
    markUnread(id);
  }
});

// ---------- app providers ----------

function launchApp(p) {
  const cmd = inContainer ? ['distrobox-host-exec', ...p.command] : p.command;
  spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore' }).on('error', (e) => console.error(e.message)).unref();
}

// ---------- state + actions ----------

// Bot pages never get ipcRenderer, but only our own two windows may drive the app.
const trusted = (e) => [win, settingsWin].some((w) => w && !w.isDestroyed() && e.sender === w.webContents);
const handle = (channel, fn) => ipcMain.handle(channel, (e, ...args) => (trusted(e) ? fn(e, ...args) : undefined));
const listen = (channel, fn) => ipcMain.on(channel, (e, ...args) => { if (trusted(e)) fn(e, ...args); });

// Our windows only ever show our own files.
function lockDown(wc) {
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
}

function publicState() {
  const p = provider();
  const en = enabled();
  const enIds = en.map((x) => x.id);
  const unreadBots = unread.unreadList(en);
  return {
    providers: en.map(({ id, label, type }) => ({ id, label, type })),
    provider: p.id,
    type: p.type,
    label: p.label,
    avatar: avatarFor(p),
    dot: { label: dotProvider().label, avatar: avatarFor(dotProvider()) },
    locked: state.locked,
    large: state.large,
    expanded: state.expanded,
    anchor: state.anchor,
    layout: layout(),
    unread: unreadBots.length > 0,
    unreadBy: unread.snapshot(enIds),
    unreadNames: unreadBots.map((x) => x.label),
    hint: external(p) ? (state.browserError[p.id] || `${p.label} is open in its own window.`) : 'Loading…',
    messages: p.type === 'cli' ? thread(p.id).messages : [],
    busy: state.busy?.id === p.id,
    busyAny: Boolean(state.busy),
  };
}

function broadcast() {
  if (win && !win.isDestroyed()) win.webContents.send('state', publicState());
  updateLook();
}

// Sprite-sheet pets (OpenAI Dots/Codex) turn toward the cursor anywhere on screen.
// Grok Bot only tracks cursor hover directly over the dot, so the renderer drives it
// with native pointermove events (zero Hyprland IPC, zero idle CPU).
let lookTimer = null;
let lastLook = null;
let lastLookMoveAt = 0;

function stopLook() {
  if (!lookTimer) return;
  clearTimeout(lookTimer);
  lookTimer = null;
}

function updateLook() {
  const av = state.pos && avatarFor(dotProvider());
  const want = !systemSuspended && !drag && Boolean(av?.kind === 'sprite' && av.meta?.grid);
  if (!want) {
    stopLook();
    return;
  }
  if (lookTimer) return;
  const poll = async () => {
    lookTimer = null;
    if (systemSuspended || drag || !win || win.isDestroyed()) return;
    const cur = state.pos && avatarFor(dotProvider());
    if (!(cur?.kind === 'sprite' && cur.meta?.grid)) return;
    const c = hypr.available ? await hypr.cursor().catch(() => null) : screen.getCursorScreenPoint();
    const now = Date.now();
    if (c && win && !win.isDestroyed()) {
      const look = { dx: Math.round(c.x - (state.pos.x + DOT / 2)), dy: Math.round(c.y - (state.pos.y + DOT / 2)) };
      if (!lastLook || look.dx !== lastLook.dx || look.dy !== lastLook.dy) {
        lastLook = look;
        lastLookMoveAt = now;
        win.webContents.send('look', look);
      }
    }
    // Adaptive backoff: crisp 100ms while cursor is moving, gentle 350ms when still.
    const delay = now - lastLookMoveAt < 2000 ? 100 : 350;
    lookTimer = setTimeout(poll, delay);
    lookTimer.unref?.();
  };
  lookTimer = setTimeout(poll, 100);
  lookTimer.unref?.();
}

function cancelCollapse() {
  if (!collapseTimer) return;
  clearTimeout(collapseTimer);
  collapseTimer = null;
  closing = false;
}

// fromDot: opened by clicking the dot (or the launcher), which is when the
// default bot applies. Picking a bot explicitly never gets overridden.
async function setExpanded(open, fromDot = false, { instant = false } = {}) {
  if (open) {
    const wasExpanded = state.expanded && !closing;
    cancelCollapse();
    const def = cfg.settings.defaultBot;
    if (fromDot && !wasExpanded && def && def !== 'last' && enabled().some((p) => p.id === def)) state.active = def;
    unread.clear(state.active);
    state.expanded = true;
    pendingOpenReveal = !wasExpanded && embedded(provider());
    await applyLayout();
    if (win && !win.isDestroyed()) win.focus();
    if (!revealTimer) views.get(state.active)?.view.webContents.focus();
    return;
  }

  cancelReveal();
  if (!state.expanded) {
    cancelCollapse();
    return;
  }

  if (instant) {
    cancelCollapse();
    state.expanded = false;
    await applyLayout();
    return;
  }

  if (closing) return;
  closing = true;
  // Hide embedded & parked views right away so the glass card's collapse animation is visible.
  for (const [, { view }] of views) if (view.getVisible()) view.setVisible(false);
  for (const b of cfg.providers.filter(external)) browser.hide(b.id, dataDir);
  syncViewPerformance();
  if (win && !win.isDestroyed()) win.webContents.send('closing');
  await new Promise((resolve) => {
    collapseTimer = setTimeout(async () => {
      collapseTimer = null;
      if (!closing) { resolve(); return; }
      closing = false;
      state.expanded = false;
      await applyLayout();
      resolve();
    }, CLOSE_ANIM_MS);
  });
}

handle('state:get', () => publicState());
handle('win:toggle', () => setExpanded(!state.expanded || closing, true));
handle('win:collapse', () => setExpanded(false));
handle('win:lock', (_e, locked) => { state.locked = Boolean(locked); persist(); broadcast(); });
function setLarge(large) {
  state.large = Boolean(large);
  persist();
  return applyLayout();
}
handle('win:large', (_e, large) => setLarge(large));
handle('provider:set', async (_e, id) => {
  const p = cfg.providers.find((x) => x.id === id);
  if (!isEnabled(p)) return;
  state.active = id;
  persist();
  await setExpanded(state.expanded && !closing);
});
handle('app:open', async () => {
  if (provider().type !== 'app') return;
  launchApp(provider());
  await setExpanded(false);
});

// ---------- cli providers ----------

function addMessage(id, msg) {
  const t = thread(id);
  t.messages.push({ ts: Date.now(), ...msg });
  if (t.messages.length > MAX_MESSAGES) t.messages.splice(0, t.messages.length - MAX_MESSAGES);
}

async function sendChat({ text, attachments = [] }) {
  const p = provider();
  if (p.type !== 'cli' || state.busy || !(text.trim() || attachments.length)) return;
  const t = thread(p.id);
  addMessage(p.id, { role: 'user', text, attachments });
  const workDir = path.join(dataDir, 'workspace', p.id);
  fs.mkdirSync(workDir, { recursive: true });
  try {
    const job = agents.run(p.agent, { text, attachments, sessionId: t.sessionId, workDir });
    state.busy = { id: p.id, cancel: job.cancel };
    broadcast();
    const r = await job.promise;
    t.sessionId = r.sessionId || t.sessionId;
    addMessage(p.id, { role: 'assistant', text: r.text });
    markUnread(p.id);
  } catch (err) {
    addMessage(p.id, { role: 'system', text: err.message });
  } finally {
    state.busy = null;
    persist();
    broadcast();
  }
}
handle('chat:send', (_e, msg) => sendChat(msg));
handle('chat:cancel', () => state.busy?.cancel());
function newThread() {
  const p = provider();
  if (p.type !== 'cli' || state.busy?.id === p.id) return;
  state.threads[p.id] = { sessionId: null, messages: [] };
  persist();
  broadcast();
}
handle('chat:new', () => newThread());

// Right-click on the dot: everything, so the bot bar can be hidden.
handle('menu:open', () => {
  const p = provider();
  const en = enabled();
  const anyUnread = unread.any(en.map((x) => x.id));
  Menu.buildFromTemplate([
    ...en.map((b) => ({
      label: unread.isUnread(b.id) ? `● ${b.label}` : b.label,
      type: 'radio',
      checked: b.id === state.active,
      click: async () => { state.active = b.id; persist(); await setExpanded(true); },
    })),
    { type: 'separator' },
    ...(anyUnread ? [{ label: 'Clear unread alerts', click: () => { if (unread.clearAll()) broadcast(); } }] : []),
    ...(p.type === 'cli' ? [{ label: 'New chat', click: () => newThread() }] : []),
    ...(embedded(p) ? [{ label: 'Reload', click: () => views.get(p.id)?.view.webContents.reload() }] : []),
    { label: 'Large window', type: 'checkbox', checked: state.large, click: (item) => setLarge(item.checked) },
    { label: 'Lock position', type: 'checkbox', checked: state.locked, click: (item) => { state.locked = item.checked; persist(); broadcast(); } },
    { label: 'Settings…', click: () => openSettings() },
    { type: 'separator' },
    { label: 'Quit Bot Bubble', click: () => app.quit() },
  ]).popup({ window: win });
});
handle('files:pick', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] });
  return r.canceled ? [] : r.filePaths;
});
handle('view:reload', () => views.get(state.active)?.view.webContents.reload());
handle('app:quit', () => app.quit());

// ---------- settings ----------

function applyConfig(next) {
  const prev = cfg;
  cfg = saveConfig(next);
  for (const [id, v] of views) {
    const p = cfg.providers.find((x) => x.id === id);
    const keep = isEnabled(p) && embedded(p) && p.url === v.url;
    if (!keep) destroyView(id);
  }
  for (const old of prev.providers.filter(external)) {
    const p = cfg.providers.find((x) => x.id === old.id);
    const same = inBrowser(old) ? inBrowser(p) && p.url === old.url : parkedApp(p) && String(p.command) === String(old.command);
    if (!isEnabled(p) || !same) browser.close(old.id);
  }
  if (cfg.settings.keepLoaded) {
    for (const p of enabled()) if (embedded(p) && !views.has(p.id)) createView(p);
  }
  unread.prune(enabled().map((p) => p.id));
  if (!enabled().some((p) => p.id === state.active)) state.active = enabled()[0].id;
  persist();
  syncViewPerformance();
  applyLayout();
}

function settingsPayload() {
  return {
    config: cfg,
    presets,
    avatars: Object.fromEntries(cfg.providers.map((p) => [p.id, avatarFor(p)])),
    botAvatars: Object.fromEntries(cfg.providers.map((p) => [p.id, avatars.has(p.id)])),
    drawnAvatars: Object.fromEntries(cfg.providers.map((p) => [p.id, drawsGrok(p)])),
    locked: state.locked,
    autostart: autostartOn(),
    version: app.getVersion(),
    paths: { config: configPath, data: dataDir },
  };
}

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({
    title: SETTINGS_TITLE,
    width: 860,
    height: 600,
    minWidth: 720,
    minHeight: 480,
    frame: false,
    backgroundColor: '#14161b',
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'settings-preload.js') },
  });
  settingsWin.on('page-title-updated', (e) => e.preventDefault());
  lockDown(settingsWin.webContents);
  settingsWin.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
  settingsWin.on('closed', () => {
    settingsWin = null;
    syncViewPerformance();
  });
  syncViewPerformance();
}

// Linux uses an XDG autostart entry; macOS and Windows have their own login items.
const autostartOn = () => (process.platform === 'linux' ? fs.existsSync(AUTOSTART) : app.getLoginItemSettings().openAtLogin);

function setAutostart(on) {
  if (process.platform !== 'linux') { app.setLoginItemSettings({ openAtLogin: on }); return; }
  if (!on) { fs.rmSync(AUTOSTART, { force: true }); return; }
  // An AppImage runs from a new mount each time, so point at the AppImage itself.
  const bin = process.env.APPIMAGE || (app.isPackaged ? process.execPath : path.resolve(__dirname, '..', 'bin', 'bot-bubble'));
  fs.mkdirSync(path.dirname(AUTOSTART), { recursive: true });
  fs.writeFileSync(AUTOSTART, `[Desktop Entry]\nType=Application\nName=Bot Bubble\nComment=A floating dot for your AI bots\nExec="${bin}"\nX-GNOME-Autostart-enabled=true\n`);
}

handle('settings:open', () => openSettings());
handle('settings:get', () => settingsPayload());
handle('settings:save', (_e, next) => { applyConfig(next); return settingsPayload(); });
handle('settings:lock', (_e, locked) => { state.locked = Boolean(locked); persist(); broadcast(); });
handle('settings:resetPosition', async () => {
  state.pos = await defaultPos();
  persist();
  await applyLayout();
});
handle('settings:autostart', (_e, on) => { setAutostart(Boolean(on)); return autostartOn(); });
handle('settings:clearData', async (_e, id) => {
  const p = cfg.providers.find((x) => x.id === id);
  if (!p || p.type !== 'web') return;
  unread.clear(id);
  avatars.clear(id);
  await browser.clearProfile(dataDir, id);
  const ses = session.fromPartition(`persist:${id}`);
  await ses.clearStorageData();
  await ses.clearCache();
  views.get(id)?.view.webContents.reload();
  broadcast();
  settingsWin?.webContents.send('settings:avatars');
});
handle('settings:openInBrowser', (_e, id) => {
  const url = cfg.providers.find((x) => x.id === id)?.url;
  if (url && /^https?:\/\//i.test(url)) shell.openExternal(url);
});
handle('settings:clearThread', (_e, id) => {
  if (state.busy?.id === id) return;
  delete state.threads[id];
  persist();
  broadcast();
});
handle('settings:pickAvatar', async () => {
  const r = await dialog.showOpenDialog(settingsWin, { properties: ['openFile'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'] }] });
  return r.canceled ? null : r.filePaths[0];
});
handle('settings:openPath', (_e, which) => shell.openPath(which === 'config' ? configPath : dataDir));
handle('settings:close', () => settingsWin?.close());
handle('settings:support', () => shell.openExternal(SUPPORT_URL));

// Drag: follow the cursor until the renderer says the button is up.
let drag = null;
listen('drag:start', async () => {
  if (state.locked || drag) return;
  // Claimed before any await, so a drag:end that lands mid-setup still ends it.
  const d = drag = { busy: false };
  stopLook();
  const cursor = hypr.available ? hypr.cursor : async () => screen.getCursorScreenPoint();
  try {
    if (state.expanded || closing) await setExpanded(false, false, { instant: true });
    const c0 = await cursor();
    d.dx = c0.x - state.pos.x;
    d.dy = c0.y - state.pos.y;
  } catch (e) {
    console.error(e.message);
    if (drag === d) drag = null;
    updateLook();
    return;
  }
  if (drag !== d) return;
  d.timer = setInterval(async () => {
    if (drag !== d || d.busy) return;
    d.busy = true;
    try {
      const c = await cursor();
      if (drag !== d) return;
      const nx = Math.round(c.x - d.dx);
      const ny = Math.round(c.y - d.dy);
      if (nx !== state.pos.x || ny !== state.pos.y) {
        state.pos = { x: nx, y: ny };
        await place(layout().win, { refreshPointer: false, moveOnly: true });
      }
    } catch (e) { console.error(e.message); }
    d.busy = false;
  }, 16);
});
listen('drag:end', async () => {
  if (!drag) return;
  clearInterval(drag.timer);
  drag = null;
  persist();
  if (hypr.available) hypr.rule('bot-bubble', bubbleRule()).catch(() => {});
  await applyLayout();
});

// ---------- boot ----------

// A tray icon, since the dot keeps itself out of the taskbar.
let tray = null;
function makeTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'build', 'icon.png')).resize({ width: 32, height: 32 });
  tray = new Tray(icon);
  tray.setToolTip('Bot Bubble');
  tray.on('click', () => setExpanded(!state.expanded || closing, true));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Bot Bubble', click: () => setExpanded(true, true) },
    { label: 'Settings…', click: () => openSettings() },
    { type: 'separator' },
    { label: 'Quit Bot Bubble', click: () => app.quit() },
  ]));
}

// old: the address before a remap. Hyprland may hand the remapped window a new
// address or keep the old one, so wait a moment for a change, then take either.
async function findHyprWindow(old = null) {
  for (let i = 0; i < 50; i++) {
    const c = await hypr.findWindow(process.pid, TITLE);
    if (c && (c.address !== old || i >= 10)) return c.address;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('bot-bubble window never appeared in hyprctl clients');
}

// Runtime rule, nothing written to the user's config. hypr.rule() puts it back after a Hyprland reload.
const bubbleRule = () => `hl.window_rule({ name = "bot-bubble", match = { title = "^${TITLE}$" }, float = true, pin = true, tag = "+bot-bubble", `
  + `border_size = 0, rounding = 0, no_shadow = true, no_anim = true, no_blur = true, no_initial_focus = true, `
  + `size = "${DOT} ${DOT}", move = "${Math.round(state.pos.x)} ${Math.round(state.pos.y)}" })`;

// Powering a DisplayPort monitor off unplugs it, and Hyprland moves its windows
// away and back. Our window could come back looking fine, then vanish on the
// next click with no way to get it back short of a restart. So when a monitor
// comes back, do for the window what a restart does: unmap it and map a fresh
// one, which gets the window rule (float, pin) again. The bots stay loaded.
let remapTimer = null;
let remapping = false;
function remapSoon() {
  clearTimeout(remapTimer);
  // Hyprland is still moving workspaces back right after the event.
  remapTimer = setTimeout(() => remap().catch((e) => console.error(`remap: ${e.message}`)), 2000);
}

async function remap() {
  if (remapping || drag) { remapSoon(); return; }
  // The dot's own monitor may not be back yet; its own event brings us here again.
  const center = { x: state.pos.x + DOT / 2, y: state.pos.y + DOT / 2 };
  if (!(await monitors()).some((b) => inside(center, b))) return;
  remapping = true;
  try {
    if (state.expanded || closing) await setExpanded(false, false, { instant: true });
    const out = await hypr.rule('bot-bubble', bubbleRule()); // a fresh window opens where the dot is now
    if (out.trim() !== 'ok') console.error(`hyprland rule: ${out.trim()}`);
    const old = hyprAddr;
    win.hide();
    win.showInactive();
    hyprAddr = await findHyprWindow(old);
    placed = null;
    await applyLayout();
  } finally {
    remapping = false;
  }
}

async function boot() {
  await hypr.init();
  await browser.rescue(cfg.providers.filter((p) => p.type === 'app'));
  bridge = await startBridge(dataDir, {
    activity: (id) => {
      const p = cfg.providers.find((x) => x.id === id);
      if (isEnabled(p) && inBrowser(p)) markUnread(id);
    },
    avatar: (id, a) => {
      const p = cfg.providers.find((x) => x.id === id);
      if (!isEnabled(p) || !inBrowser(p)) return;
      const payload = a.b64
        ? { kind: a.kind, meta: a.meta, data: Buffer.from(a.b64, 'base64') }
        : { kind: a.kind === 'frame' ? 'frame' : 'img', url: a.url };
      handleAvatarUpdate(id, avatars.save(id, payload));
    },
  });
  grokMonitor.start();

  powerMonitor.on('suspend', () => {
    systemSuspended = true;
    stopLook();
  });
  powerMonitor.on('resume', () => {
    systemSuspended = false;
    // Tell loaded web bots to re-baseline after WebSocket reconnects so wake doesn't fire ghost alerts.
    for (const [, { view }] of views) {
      if (!view.webContents.isDestroyed()) view.webContents.send('view:resume');
    }
    updateLook();
  });

  // A saved spot on a monitor that's gone would strand the dot off-screen.
  const center = state.pos && { x: state.pos.x + DOT / 2, y: state.pos.y + DOT / 2 };
  if (!center || !(await monitors()).some((b) => inside(center, b))) state.pos = await defaultPos();
  if (hypr.available) {
    const rule = bubbleRule();
    const settingsRule = `hl.window_rule({ name = "bot-bubble-settings", match = { title = "^${SETTINGS_TITLE}$" }, `
      + `float = true, center = true, size = "860 600" })`;
    for (const [name, r] of [['bot-bubble', rule], ['bot-bubble-settings', settingsRule]]) {
      const out = await hypr.rule(name, r);
      if (out.trim() !== 'ok') console.error(`hyprland rule: ${out.trim()}`);
    }
  }
  win = new BrowserWindow({
    title: TITLE,
    width: DOT,
    height: DOT,
    x: Math.round(state.pos.x),
    y: Math.round(state.pos.y),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    // Hyprland sizes it from outside, and Wayland min/max would block that. On Windows a
    // resizable transparent window gets a faint frame, and setBounds works without it.
    resizable: process.platform !== 'win32',
    thickFrame: false, // Windows: no frame or border around the transparent dot
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  win.setAlwaysOnTop(true, 'floating');
  win.on('page-title-updated', (e) => e.preventDefault());
  lockDown(win.webContents);
  await win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.showInactive();
  if (hypr.available) {
    hyprAddr = await findHyprWindow();
    hypr.onMonitorAdded(remapSoon);
  }
  // Web bots load up front so replies can light the badge before first open.
  if (cfg.settings.keepLoaded) for (const p of enabled()) if (embedded(p)) createView(p);
  await applyLayout();
  if (process.argv.includes('--settings')) openSettings();
  makeTray();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const open = argv.find((a) => a.startsWith('--open='))?.slice(7);
    if (argv.includes('--settings')) openSettings();
    else if (open && enabled().some((p) => p.id === open)) { state.active = open; persist(); setExpanded(true); }
    else setExpanded(!state.expanded || closing, true);
  });
  app.whenReady().then(boot).catch((e) => {
    dialog.showErrorBox('Bot Bubble', e.stack || String(e));
    app.quit();
  });
  app.on('window-all-closed', () => app.quit());
  // Hand parked app windows back before quitting, so none is left on the hidden workspace.
  // Plain kills (pkill, logout, Ctrl+C) go through the same path.
  process.on('SIGTERM', () => app.quit());
  process.on('SIGINT', () => app.quit());
  let released = false;
  app.on('before-quit', (e) => {
    if (released) return;
    e.preventDefault();
    released = true;
    stopLook();
    cancelCollapse();
    cancelReveal();
    clearTimeout(remapTimer);
    if (drag) clearInterval(drag.timer);
    grokMonitor.stop();
    avatars.stop();
    state.busy?.cancel();
    Promise.allSettled([
      browser.closeAll(),
      bridge?.close?.(),
    ]).finally(() => {
      hypr.close();
      app.quit();
    });
  });
}
