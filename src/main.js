const { app, Menu, Tray, dialog, ipcMain, nativeImage, powerMonitor, screen, session, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// Web sign-ins live under userData. Pin it so a packaged build's product name
// doesn't move it away from ~/.config/bot-bubble.
app.setPath('userData', path.join(app.getPath('appData'), 'bot-bubble'));

const autostart = require('./autostart');
const browser = require('./browser');
const hypr = require('./hyprland');
const presets = require('./presets');
const { createAvatarStore } = require('./avatars');
const { startBridge } = require('./bridge');
const { createChats } = require('./chats');
const { loadConfig, saveConfig, loadState, saveState, configPath, dataDir } = require('./config');
const { createCursorWatch } = require('./cursor-watch');
const { createDotWindow, cursor, monitors } = require('./dot-window');
const { isGrokBot, drawsGrok, createGrokMonitor } = require('./grok-monitor');
const { DOT, inside, monitorUnder, computeAnchor, computeLayout } = require('./layout');
const { createSettingsWindow } = require('./settings-window');
const { createUnreadTracker } = require('./unread');
const { createWebViews } = require('./web-views');

const CLOSE_ANIM_MS = 145;
const inContainer = fs.existsSync('/run/.containerenv');

const loaded = loadConfig();
let cfg = loaded.config;
const saved = loadState();
const state = {
  pos: saved.pos || null,          // top-left of the dot, global logical coords
  locked: Boolean(saved.locked),
  large: Boolean(saved.large),
  active: cfg.providers.some((p) => p.id === saved.active && p.enabled !== false) ? saved.active : cfg.active,
  expanded: false,
  closing: false,                  // playing the close animation
  anchor: { h: 'right', v: 'bottom' },
  threads: saved.threads || {},    // cli provider id -> { sessionId, messages }
  browserError: {},                // provider id -> last real-browser launch error
};
const persist = () => saveState({ pos: state.pos, locked: state.locked, large: state.large, active: state.active, threads: state.threads });

let bridge = null; // loopback endpoint for real-browser bots' extension
let suspended = false;
let drag = null;

// ---------- bots ----------

const find = (id) => cfg.providers.find((p) => p.id === id);
const isEnabled = (p) => Boolean(p && p.enabled !== false);
const enabled = () => cfg.providers.filter(isEnabled);
const provider = () => find(state.active) || enabled()[0] || cfg.providers[0];
const embedded = (p) => p?.type === 'web' && p.browser !== true;  // lives in our WebContentsView
const inBrowser = (p) => p?.type === 'web' && p.browser === true; // lives in a real browser window
// An app's own window parked over the card. Needs Hyprland; elsewhere the tab shows an Open button.
const parkedApp = (p) => p?.type === 'app' && p.park !== false && hypr.available;
const external = (p) => inBrowser(p) || parkedApp(p);
// The dot shows the default bot when one is set (that's what a click opens), else the active one.
const dotProvider = () => enabled().find((p) => p.id === cfg.settings.defaultBot) || provider();

const isOpen = () => state.expanded && !state.closing;
const isBotVisible = (id) => isOpen() && state.active === id;
// A live face is copied only while something shows it: the dot, or Settings. It waits
// while an in-app bot is open: the dot's constant repaint looks to be what leaves that
// bot's page blank until it's scrolled.
const wantsFrames = (p) => isEnabled(p) && (p.avatarMode || 'bot') === 'bot'
  && (dotProvider().id === p.id || settings.isOpen())
  && !(state.expanded && embedded(provider()));

const dot = createDotWindow();
const settings = createSettingsWindow({ onToggle: () => views.syncPerformance() });
const unread = createUnreadTracker();
const avatars = createAvatarStore(dataDir);
const chats = createChats({
  threads: state.threads,
  dataDir,
  onChange: ({ save }) => { if (save) persist(); broadcast(); },
  onReply: (id) => markUnread(id),
});
const views = createWebViews({
  dataDir,
  win: () => dot.win,
  find,
  isVisible: isBotVisible,
  wantsFrames,
  isLive: (id) => avatars.get(id)?.kind === 'frame',
  on: {
    loading: (id) => unread.resetView(id),
    loaded: (id, title) => unread.markTitleReady(id, title),
    title: (id, title) => { if (unread.onTitleUpdate(id, title, attention(id))) broadcast(); },
    activity: (id) => markUnread(id),
    avatar: (id, payload) => saveAvatar(id, payload),
    escape: () => setExpanded(false),
  },
});
const grokMonitor = createGrokMonitor({
  storeDir: path.join(app.getPath('appData'), 'Grok Bot', 'sand-client-persistence'),
  isActive: () => !suspended && enabled().some(isGrokBot) && (isGrokBot(dotProvider()) || settings.isOpen()),
  onLookChange: () => { broadcast(); settings.avatarsChanged(); },
  onWorkingChange: () => broadcast(),
});
const avatarFor = (p) => avatars.forProvider(p, { grokLook: grokMonitor.look, grokWorking: grokMonitor.working });

const attention = (id) => ({ enabled: isEnabled(find(id)), visible: isBotVisible(id) });
function markUnread(id) {
  if (unread.mark(id, attention(id))) broadcast();
}

// A live face sends up to 8 frames a second. Those go straight to the dot's image:
// a full broadcast isn't needed for frame swaps.
function saveAvatar(id, payload) {
  const res = avatars.save(id, payload);
  if (!res.changed) return;
  if (res.kind === 'frame' && res.prevKind === 'frame') {
    if (dotProvider().id === id && wantsFrames(find(id))) dot.send('frame', res.url);
    return;
  }
  views.syncPerformance();
  broadcast();
  settings.avatarsChanged();
}

// ---------- layout ----------

const dotCenter = () => ({ x: state.pos.x + DOT / 2, y: state.pos.y + DOT / 2 });

async function defaultPos() {
  const mons = await monitors();
  const at = hypr.available ? await cursor() : null;
  const m = at ? mons.find((b) => inside(at, b)) || mons.find((b) => b.focused) || mons[0] : screen.getPrimaryDisplay().workArea;
  return { x: Math.round(m.x + m.width - DOT - 24), y: Math.round(m.y + m.height - DOT - 96) };
}

// The monitor the dot is on. A dot left on one that's gone (unplugged, undocked) would
// open off-screen with no way to get it back, so it moves to one that's there.
async function dotMonitor() {
  const m = state.pos && monitorUnder(state.pos, await monitors());
  if (m) return m;
  state.pos = await defaultPos();
  return monitorUnder(state.pos, await monitors());
}

function layout({ expanded = state.expanded, outside = external(provider()) } = {}) {
  return computeLayout({ pos: state.pos, expanded, anchor: state.anchor, large: state.large, showTabs: cfg.settings.showTabs, outside });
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
  const monitor = await dotMonitor(); // may move the dot, so read state.pos after it
  state.anchor = computeAnchor(state.pos, monitor);
  const l = layout();
  await dot.place(l.win).catch((e) => console.error(e.message));
  if (layoutAgain) return; // state changed while placing; the next pass lays out the new state
  syncBots(l);
  broadcast();
}

let bloom = false; // the next layout is the card opening
function syncBots(l) {
  const p = provider();
  for (const b of cfg.providers.filter(external)) {
    if (isBotVisible(b.id)) showExternal(b, l.browser);
    else browser.hide(b.id, dataDir);
  }
  views.sync({ active: isOpen() && embedded(p) ? p.id : null, bounds: l.card, keepLoaded: cfg.settings.keepLoaded, bloom });
  bloom = false;
}

async function showExternal(p, bounds) {
  if (isGrokBot(p)) grokMonitor.nudgeScan();
  try {
    if (parkedApp(p)) await browser.showApp(p, bounds);
    else await browser.show(p, bounds, dataDir, bridge, () => isBotVisible(p.id));
    // The bubble may have closed while it was starting.
    if (!isBotVisible(p.id)) browser.hide(p.id, dataDir);
    if (!state.browserError[p.id]) return;
    delete state.browserError[p.id];
  } catch (e) {
    state.browserError[p.id] = e.message;
  }
  broadcast();
}

// Web bots load up front so replies can light the badge before first open.
async function loadBots() {
  if (!cfg.settings.keepLoaded) return;
  for (const p of enabled()) if (embedded(p) && !views.has(p.id)) views.create(p);
  // One browser at a time; this often runs while the desktop is still logging in.
  for (const { id } of enabled().filter(inBrowser)) {
    const p = find(id); // Settings may have changed it, or dropped it, in the meantime
    if (!isEnabled(p) || !inBrowser(p) || isBotVisible(id)) continue;
    const wanted = () => find(id) === p && isEnabled(p);
    await browser.preload(p, layout({ expanded: true, outside: true }).browser, dataDir, bridge, wanted).catch((e) => console.error(e.message));
  }
}

// ---------- what the dot shows ----------

function publicState() {
  const p = provider();
  const en = enabled();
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
    unreadBy: unread.snapshot(en.map((x) => x.id)),
    unreadNames: unreadBots.map((x) => x.label),
    hint: external(p) ? (state.browserError[p.id] || `${p.label} is open in its own window.`) : 'Loading…',
    messages: p.type === 'cli' ? chats.messages(p.id) : [],
    busy: chats.busyId === p.id,
    busyAny: chats.busyId !== null,
  };
}

function broadcast() {
  dot.send('state', publicState());
  cursorWatch.update();
}

// Sprite-sheet pets (OpenAI Dots/Codex) turn toward the cursor anywhere on screen.
// Grok Bot only follows it over the dot, which the renderer sees by itself.
const cursorWatch = createCursorWatch({
  cursor,
  center() {
    if (suspended || drag || !state.pos || !dot.alive()) return null;
    const av = avatarFor(dotProvider());
    return av?.kind === 'sprite' && av.meta?.grid ? dotCenter() : null;
  },
  onMove: (look) => dot.send('look', look),
});

// ---------- actions ----------

let collapseTimer = null;
function cancelCollapse() {
  clearTimeout(collapseTimer);
  collapseTimer = null;
  state.closing = false;
}

// fromDot: opened by clicking the dot (or the launcher), which is when the
// default bot applies. Picking a bot explicitly never gets overridden.
async function setExpanded(open, { fromDot = false, instant = false } = {}) {
  if (open) {
    const wasOpen = isOpen();
    cancelCollapse();
    if (fromDot && !wasOpen && isEnabled(find(cfg.settings.defaultBot))) state.active = cfg.settings.defaultBot;
    unread.clear(state.active);
    state.expanded = true;
    bloom = !wasOpen && embedded(provider());
    await applyLayout();
    dot.focus();
    views.focus(state.active);
    return;
  }
  if (!state.expanded || (state.closing && !instant)) return;
  if (instant) {
    cancelCollapse();
    state.expanded = false;
    await applyLayout();
    return;
  }
  // Hide the bots right away so the card's own collapse animation is visible.
  state.closing = true;
  views.hideAll();
  for (const b of cfg.providers.filter(external)) browser.hide(b.id, dataDir);
  dot.send('closing');
  collapseTimer = setTimeout(() => {
    cancelCollapse();
    state.expanded = false;
    applyLayout();
  }, CLOSE_ANIM_MS);
}

const toggle = () => setExpanded(!isOpen(), { fromDot: true });

async function openBot(id) {
  state.active = id;
  persist();
  await setExpanded(true);
}

function setLarge(large) {
  state.large = Boolean(large);
  persist();
  return applyLayout();
}

function setLocked(locked) {
  state.locked = Boolean(locked);
  persist();
  broadcast();
}

function launchApp(p) {
  const cmd = inContainer ? ['distrobox-host-exec', ...p.command] : p.command;
  spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore' }).on('error', (e) => console.error(e.message)).unref();
}

function applyConfig(next) {
  const prev = cfg;
  cfg = saveConfig(next);
  for (const { id, url } of views.entries()) {
    const p = find(id);
    if (!isEnabled(p) || !embedded(p) || p.url !== url) views.destroy(id);
  }
  for (const old of prev.providers.filter(external)) {
    const p = find(old.id);
    const same = inBrowser(old) ? inBrowser(p) && p.url === old.url : parkedApp(p) && String(p.command) === String(old.command);
    if (!isEnabled(p) || !same) browser.close(old.id);
  }
  unread.prune(enabled().map((p) => p.id));
  if (!isEnabled(find(state.active))) state.active = enabled()[0].id;
  persist();
  applyLayout().then(loadBots);
}

async function clearData(id) {
  const p = find(id);
  if (p?.type !== 'web') return;
  unread.clear(id);
  avatars.clear(id);
  await browser.clearProfile(dataDir, id);
  const ses = session.fromPartition(`persist:${id}`);
  await ses.clearStorageData();
  await ses.clearCache();
  views.reload(id);
  settings.avatarsChanged();
  await applyLayout(); // its browser was closed; open it again if the bubble is on it
  loadBots();
}

// ---------- requests from our windows ----------

// Bot pages never get ipcRenderer, but only our own two windows may drive the app.
const trusted = (e) => (dot.alive() && e.sender === dot.win.webContents) || settings.owns(e.sender);
const handle = (channel, fn) => ipcMain.handle(channel, (e, ...args) => (trusted(e) ? fn(e, ...args) : undefined));
const listen = (channel, fn) => ipcMain.on(channel, (e, ...args) => { if (trusted(e)) fn(e, ...args); });

handle('state:get', () => publicState());
handle('win:toggle', () => toggle());
handle('win:collapse', () => setExpanded(false));
handle('win:lock', (_e, locked) => setLocked(locked));
handle('win:large', (_e, large) => setLarge(large));
handle('provider:set', async (_e, id) => {
  if (!isEnabled(find(id))) return;
  state.active = id;
  persist();
  if (isOpen()) await setExpanded(true);
});
handle('view:reload', () => views.reload(state.active));
handle('app:open', async () => {
  if (provider().type !== 'app') return;
  launchApp(provider());
  await setExpanded(false);
});
handle('app:quit', () => app.quit());

handle('chat:send', (_e, msg) => chats.send(provider(), msg));
handle('chat:cancel', () => chats.cancel());
handle('chat:new', () => { if (provider().type === 'cli') chats.clear(provider().id); });
handle('files:pick', async () => {
  const r = await dialog.showOpenDialog(dot.win, { properties: ['openFile', 'multiSelections'] });
  return r.canceled ? [] : r.filePaths;
});

// Right-click on the dot: everything, so the bot bar can be hidden.
handle('menu:open', () => {
  const p = provider();
  const en = enabled();
  Menu.buildFromTemplate([
    ...en.map((b) => ({
      label: unread.isUnread(b.id) ? `● ${b.label}` : b.label,
      type: 'radio',
      checked: b.id === state.active,
      click: () => openBot(b.id),
    })),
    { type: 'separator' },
    ...(unread.any(en.map((x) => x.id)) ? [{ label: 'Clear unread alerts', click: () => { if (unread.clearAll()) broadcast(); } }] : []),
    ...(p.type === 'cli' ? [{ label: 'New chat', click: () => chats.clear(p.id) }] : []),
    ...(embedded(p) ? [{ label: 'Reload', click: () => views.reload(p.id) }] : []),
    { label: 'Large window', type: 'checkbox', checked: state.large, click: (item) => setLarge(item.checked) },
    { label: 'Lock position', type: 'checkbox', checked: state.locked, click: (item) => setLocked(item.checked) },
    { label: 'Settings…', click: () => settings.open() },
    { type: 'separator' },
    { label: 'Quit Bot Bubble', click: () => app.quit() },
  ]).popup({ window: dot.win });
});

const settingsPayload = () => {
  const each = (fn) => Object.fromEntries(cfg.providers.map((p) => [p.id, fn(p)]));
  return {
    config: cfg,
    presets,
    avatars: each(avatarFor),
    botAvatars: each((p) => avatars.has(p.id)),
    drawnAvatars: each(drawsGrok),
    locked: state.locked,
    autostart: autostart.isOn(),
    version: app.getVersion(),
    paths: { config: configPath, data: dataDir },
  };
};
settings.register(handle);
handle('settings:get', () => settingsPayload());
handle('settings:save', (_e, next) => { applyConfig(next); return settingsPayload(); });
handle('settings:lock', (_e, locked) => setLocked(locked));
handle('settings:resetPosition', async () => {
  state.pos = await defaultPos();
  persist();
  await applyLayout();
});
handle('settings:autostart', (_e, on) => { autostart.set(Boolean(on)); return autostart.isOn(); });
handle('settings:clearData', (_e, id) => clearData(id));
handle('settings:clearThread', (_e, id) => chats.clear(id));
handle('settings:openInBrowser', (_e, id) => {
  const url = find(id)?.url;
  if (url && /^https?:\/\//i.test(url)) shell.openExternal(url);
});

// Drag: follow the cursor until the renderer says the button is up.
listen('drag:start', async () => {
  if (state.locked || drag) return;
  // Claimed before any await, so a drag:end that lands mid-setup still ends it.
  const d = drag = { busy: false };
  cursorWatch.stop();
  try {
    await setExpanded(false, { instant: true });
    const c = await cursor();
    d.dx = c.x - state.pos.x;
    d.dy = c.y - state.pos.y;
  } catch (e) {
    console.error(e.message);
    if (drag === d) drag = null;
    cursorWatch.update();
    return;
  }
  if (drag !== d) return;
  d.timer = setInterval(async () => {
    if (drag !== d || d.busy) return;
    d.busy = true;
    try {
      const c = await cursor();
      if (drag !== d) return;
      const x = Math.round(c.x - d.dx);
      const y = Math.round(c.y - d.dy);
      if (x !== state.pos.x || y !== state.pos.y) {
        state.pos = { x, y };
        await dot.place(layout().win, { refreshPointer: false, moveOnly: true });
      }
    } catch (e) { console.error(e.message); }
    d.busy = false;
  }, 16);
});
listen('drag:end', async () => {
  if (!drag) return;
  clearInterval(drag.timer);
  drag = null;
  await applyLayout();
  persist();
  if (hypr.available) dot.saveRule(state.pos).catch(() => {});
});

// ---------- boot ----------

// A tray icon, since the dot keeps itself out of the taskbar.
let tray = null;
function makeTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, '..', 'build', 'icon.png')).resize({ width: 32, height: 32 }));
  tray.setToolTip('Bot Bubble');
  tray.on('click', () => toggle());
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Bot Bubble', click: () => setExpanded(true, { fromDot: true }) },
    { label: 'Settings…', click: () => settings.open() },
    { type: 'separator' },
    { label: 'Quit Bot Bubble', click: () => app.quit() },
  ]));
}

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
  if (!monitorUnder(state.pos, await monitors())) return;
  remapping = true;
  try {
    await setExpanded(false, { instant: true });
    await dot.remap(state.pos);
    await applyLayout();
  } finally {
    remapping = false;
  }
}

// Reports from the extension in real-browser bots' windows.
const bridgeHandlers = {
  activity: (id) => { if (inBrowser(find(id))) markUnread(id); },
  avatar(id, a) {
    if (!isEnabled(find(id)) || !inBrowser(find(id))) return;
    saveAvatar(id, a.b64
      ? { kind: a.kind, meta: a.meta, data: Buffer.from(a.b64, 'base64') }
      : { kind: a.kind === 'frame' ? 'frame' : 'img', url: a.url });
  },
  escape: (id) => { if (isBotVisible(id)) setExpanded(false); },
  status: (id) => ({ frames: wantsFrames(find(id)) }),
};

async function boot() {
  await hypr.init();
  await browser.rescue(cfg.providers.filter((p) => p.type === 'app'));
  bridge = await startBridge(dataDir, bridgeHandlers);
  grokMonitor.start();

  powerMonitor.on('suspend', () => { suspended = true; cursorWatch.stop(); });
  powerMonitor.on('resume', () => { suspended = false; views.resume(); cursorWatch.update(); });

  await dotMonitor(); // a saved spot on a monitor that's gone would strand the dot off-screen
  if (hypr.available) await settings.saveRule();
  await dot.open(state.pos);
  if (hypr.available) hypr.onMonitorAdded(remapSoon);
  await applyLayout();
  makeTray();
  loadBots();
  if (process.argv.includes('--settings')) settings.open();
  if (loaded.error) {
    dialog.showMessageBox({
      type: 'warning',
      message: 'Bot Bubble couldn\'t read its config file.',
      detail: `It started with the default bots. ${loaded.brokenCopy
        ? `Your file is saved as ${loaded.brokenCopy}.`
        : `Your file couldn't be backed up, and changing anything in Settings replaces it: ${configPath}`}\n\n${loaded.error}`,
    });
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const open = argv.find((a) => a.startsWith('--open='))?.slice(7);
    if (argv.includes('--settings')) settings.open();
    else if (open && isEnabled(find(open))) openBot(open);
    else toggle();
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
    cursorWatch.stop();
    cancelCollapse();
    clearTimeout(remapTimer);
    clearInterval(drag?.timer);
    grokMonitor.stop();
    avatars.stop();
    chats.cancel();
    Promise.allSettled([browser.closeAll(), bridge?.close()]).finally(() => {
      hypr.close();
      app.quit();
    });
  });
}
