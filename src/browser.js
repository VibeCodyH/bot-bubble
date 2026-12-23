// "Real browser" mode for web bots whose sign-in refuses embedded browsers
// (Google sign-in does). The bot runs in an actual Chrome/Brave/Chromium app
// window with its own profile, and on Hyprland the dot parks that window over
// the bubble, pins it, and hides it on a special workspace when the bubble closes.
const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const hypr = require('./hyprland');
const winpark = process.platform === 'win32' ? require('./winpark') : null;

// Brave and Chromium still load our extension from the command line (avatar +
// unread badge). Branded Chrome refuses, so it's the fallback: sign-in works, no extras.
const CANDIDATES = ['brave-browser', 'brave', 'chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'];
const EXTENSIONS_OK = new Set(['brave-browser', 'brave', 'chromium', 'chromium-browser']);
// macOS and Windows browsers aren't on PATH, so look in their install folders.
const under = (dir, ...rest) => (process.env[dir] ? path.join(process.env[dir], ...rest) : null);
const APP_PATHS = {
  darwin: {
    'brave-browser': ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
    chromium: ['/Applications/Chromium.app/Contents/MacOS/Chromium'],
    'google-chrome': ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  },
  win32: {
    'brave-browser': ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].map((d) => under(d, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')),
    'google-chrome': ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].map((d) => under(d, 'Google', 'Chrome', 'Application', 'chrome.exe')),
  },
}[process.platform];
const HIDDEN = 'special:bot-bubble';
const inContainer = fs.existsSync('/run/.containerenv');
const host = (cmd) => (inContainer ? ['distrobox-host-exec', ...cmd] : cmd);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const APPEAR_TRIES = 150; // x 100 ms for a window to show up after we start it

let found; // promise of { name, cmd } for the browser to use, or null
function findBrowser() {
  if (APP_PATHS) {
    found ||= Promise.resolve(Object.entries(APP_PATHS)
      .map(([name, files]) => ({ name, cmd: files.find((f) => f && fs.existsSync(f)) }))
      .find((b) => b.cmd) || null);
  }
  found ||= new Promise((resolve) => {
    const [cmd, ...args] = host(['sh', '-c', CANDIDATES.map((b) => `command -v ${b} >/dev/null && echo ${b} && exit`).join('; ')]);
    execFile(cmd, args, (err, out) => {
      const name = err ? null : out.trim().split('\n')[0];
      resolve(name ? { name, cmd: name } : null);
    });
  });
  // Look again next time, in case one gets installed while we're running.
  found.then((b) => { if (!b) found = undefined; });
  return found;
}

const windows = new Map(); // provider id -> { addr, pid, shown, bounds, nudgeTimer, nudging, ... }
const starting = new Map(); // provider id -> { pid, stopped } from the start of a launch until its window appears
const closing = new Map(); // provider id -> promise that its old browser has exited
const inFlight = new Map(); // provider id -> Promise (coalesces concurrent show/showApp launches)
let quitting = false;
// One profile per browser: Brave and Chrome can't share one.
const profileDir = (dataDir, id, browser) => path.join(dataDir, 'browser', `${id}-${browser}`);

// Our extension for this bot: page-watch.js + glue, with the bridge details baked in,
// and page-world.js (plus wide-load.js for a bot with a `loadWidth`) in the page's own world.
// Browsers keep running their saved copy of an extension's service worker after its files
// change, even with a new version number. The folder is what identifies an extension, so
// every change gets a new one, named after its contents.
function writeExtension(dataDir, p, bridge) {
  const src = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
  const matches = [`${new URL(p.url).origin}/*`];
  const width = Number(p.loadWidth) > 0 ? Number(p.loadWidth) : 0;
  const files = {
    'manifest.json': JSON.stringify({
      manifest_version: 3,
      name: 'Bot Bubble bridge',
      version: '1',
      description: 'Tells Bot Bubble when this bot replies and which avatar it uses.',
      host_permissions: ['http://127.0.0.1/*'],
      background: { service_worker: 'background.js' },
      content_scripts: [
        { matches, js: ['content.js'], run_at: 'document_idle' },
        // In the page's own world, before its scripts. It gets nothing else of ours.
        { matches, js: ['page.js'], run_at: 'document_start', world: 'MAIN' },
      ],
    }, null, 2),
    'content.js': `${src('page-watch.js')}\n${src('ext/content.js')}`,
    // Wrapped, so none of our names end up on the page's window.
    'page.js': `(() => {\n${src('page-world.js')}\nbotBubblePageWorld();\n${
      width ? `${src('wide-load.js')}\nbotBubbleWideLoad(${width});\n` : ''}})();`,
    'background.js': `const BRIDGE = ${JSON.stringify({ port: bridge.port, token: bridge.token, bot: p.id })};\n${src('ext/background.js')}`,
  };
  const root = path.join(dataDir, 'browser-ext', p.id);
  const name = crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 16);
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const old of fs.readdirSync(root)) if (old !== name) fs.rmSync(path.join(root, old), { recursive: true, force: true });
  for (const [file, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, file), text, { mode: 0o600 }); // background.js holds the bridge token
  }
  return dir;
}
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function cmdline(pid) {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { return ''; }
}

// The window is ours when its process was started with our profile dir.
async function locate(dir) {
  const clients = await hypr.json('clients');
  return clients.find((c) => cmdline(c.pid).includes(`--user-data-dir=${dir}`)) || null;
}

async function place(addr, b) {
  const w = `window = "address:${addr}"`;
  await hypr.eval(`hl.dispatch(hl.dsp.window.resize({ ${w}, x = ${Math.round(b.width)}, y = ${Math.round(b.height)} })) `
    + `hl.dispatch(hl.dsp.window.move({ ${w}, x = ${Math.round(b.x)}, y = ${Math.round(b.y)} }))`);
}

function clearNudge(w) {
  if (!w) return;
  if (w.nudgeTimer) {
    clearTimeout(w.nudgeTimer);
    w.nudgeTimer = null;
  }
  w.nudging = false;
}

// The card belongs over the bar. If it gets dragged or resized while showing, put it back.
let guard = null;
let guardBusy = false;
function stopWatch() {
  if (!guard) return;
  clearInterval(guard);
  guard = null;
  guardBusy = false;
}

function watch() {
  if (guard) return;
  guard = setInterval(async () => {
    if (guardBusy) return;
    const shown = [...windows.values()].filter((w) => w.shown && w.bounds && !w.nudging);
    if (!shown.length) {
      if (![...windows.values()].some((w) => w.shown)) stopWatch();
      return;
    }
    guardBusy = true;
    try {
      const clients = await hypr.json('clients').catch(() => []);
      for (const w of shown) {
        if (!w.shown || w.nudging) continue;
        const c = clients.find((x) => x.address === w.addr);
        const b = w.bounds;
        if (c && (c.at[0] !== b.x || c.at[1] !== b.y || c.size[0] !== b.width || c.size[1] !== b.height)) {
          await place(w.addr, b).catch(() => {});
        }
      }
    } finally {
      guardBusy = false;
    }
  }, 750);
  guard.unref?.();
}

function serializeLaunch(id, fn) {
  const prev = inFlight.get(id);
  const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(fn);
  inFlight.set(id, run);
  // The caller handles a failed launch; this only cleans up after it.
  run.catch(() => {}).then(() => { if (inFlight.get(id) === run) inFlight.delete(id); });
  return run;
}

// The bot's window, unless it has been closed since we last looked.
async function running(id) {
  const w = windows.get(id);
  if (!w || !hypr.available) return w; // without Hyprland the browser's exit event keeps this current
  if ((await hypr.json('clients')).some((c) => c.address === w.addr)) return w;
  clearNudge(w);
  windows.delete(id);
  return undefined;
}

// Float it from the first frame so it never flashes in as a tiled window. `hidden`
// opens it straight onto our hidden workspace.
async function windowRule(p, bounds, hidden) {
  // Browsers name an app window after its site, without the port.
  const cls = `^[a-z-]+-${escape(new URL(p.url).hostname)}_.*$`;
  // JSON.stringify doubles the regex backslashes, which is what a Lua string needs.
  const name = `bot-bubble-browser-${p.id}`;
  const out = await hypr.rule(name, `hl.window_rule({ name = ${JSON.stringify(name)}, match = { class = ${JSON.stringify(cls)} }, float = true, tag = "+bot-bubble", `
    + `border_size = 0, rounding = 14, no_shadow = true, ${hidden ? `workspace = "${HIDDEN} silent", ` : ''}`
    + `size = "${Math.round(bounds.width)} ${Math.round(bounds.height)}", move = "${Math.round(bounds.x)} ${Math.round(bounds.y)}" })`);
  if (out.trim() !== 'ok') console.error(`hyprland rule: ${out.trim()}`);
}

// Start the bot's browser and wait for its window.
async function launch(p, bounds, dataDir, bridge, { hidden = false } = {}) {
  // Registered before anything is awaited, so a close() at any point stops it.
  const start = { pid: null, stopped: quitting };
  const checkStopped = () => { if (start.stopped) throw new Error(`${p.label} was closed while it was starting`); };
  starting.set(p.id, start);
  try {
    const browser = await findBrowser();
    if (!browser) throw new Error('Real-browser mode needs Brave, Chromium or Chrome installed.');
    const dir = profileDir(dataDir, p.id, browser.name);
    const ext = EXTENSIONS_OK.has(browser.name) && bridge ? writeExtension(dataDir, p, bridge) : null;
    // Its window stays up for a moment while it shuts down, and must not be taken back below.
    await closing.get(p.id);
    if (hypr.available) {
      // Still open from before a crash: take it back instead of opening a second one,
      // unless its extension is an older one, with the wrong address or token for us.
      const c = await locate(dir);
      checkStopped();
      if (c && (!ext || cmdline(c.pid).includes(`--load-extension=${ext}`))) {
        const w = { addr: c.address, pid: c.pid, shown: false };
        windows.set(p.id, w);
        if (hidden) await stash(w);
        return w;
      }
      if (c) await shutDown(p.id, c.pid);
      await windowRule(p, bounds, hidden);
    }
    fs.mkdirSync(dir, { recursive: true });
    if (winpark) await winpark.closeProfile(dir);
    checkStopped();
    const extras = ext ? [
      `--load-extension=${ext}`,
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      // Keep watching for replies while the window sits hidden.
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    ] : [];
    // Without Hyprland we can't park it later, so at least open it over the card.
    const geometry = hypr.available ? [] : [`--window-position=${Math.round(bounds.x)},${Math.round(bounds.y)}`, `--window-size=${Math.round(bounds.width)},${Math.round(bounds.height)}`];
    const [cmd, ...args] = host([browser.cmd, `--app=${p.url}`, `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', ...geometry, ...extras]);
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', (e) => console.error(e.message)).unref();
    if (!hypr.available) {
      // We can't see the window here, so treat the browser exiting as the window closing.
      const w = { addr: null, pid: child.pid, shown: false };
      windows.set(p.id, w);
      child.on('exit', () => { if (windows.get(p.id) === w) windows.delete(p.id); });
      return w;
    }
    start.pid = child.pid;
    let c = null;
    for (let i = 0; i < APPEAR_TRIES && !c && !start.stopped; i++) {
      c = await locate(dir);
      if (!c) await sleep(100);
    }
    checkStopped();
    if (!c) throw new Error(`${browser.name} window didn't appear`);
    const w = { addr: c.address, pid: c.pid, shown: false };
    windows.set(p.id, w);
    // Only the first window starts hidden; a sign-in popup it opens later must not.
    if (hidden) await windowRule(p, bounds, false);
    return w;
  } finally {
    starting.delete(p.id);
  }
}

// wanted(): whether the bubble still has this bot open. Starting a browser takes a while.
function show(p, bounds, dataDir, bridge, wanted) {
  return serializeLaunch(p.id, async () => {
    let w = await running(p.id);
    if (!w && !wanted()) return;
    w ||= await launch(p, bounds, dataDir, bridge);
    if (hypr.available) {
      if (wanted()) await park(w, bounds);
      else if (!w.shown) await stash(w);
      return;
    }
    // Windows can be parked too; elsewhere we can only launch it.
    winpark?.show(dataDir, w.pid, bounds);
    w.shown = true;
  });
}

// Start a bot's browser out of sight, so it can light the badge before it's first
// opened. Only on Hyprland, where a window can open hidden, and only with a browser
// that takes our extension: without it there's nothing to report.
// wanted(): whether the bot is still there, and unchanged.
function preload(p, bounds, dataDir, bridge, wanted) {
  return serializeLaunch(p.id, async () => {
    if (!hypr.available || !bridge || !EXTENSIONS_OK.has((await findBrowser())?.name)) return;
    if (!(await running(p.id)) && wanted()) await launch(p, bounds, dataDir, bridge, { hidden: true });
  });
}

// Hyprland: float and pin the window on the current workspace, over the card.
async function park(w, bounds) {
  const window = `address:${w.addr}`;
  clearNudge(w);
  if (!w.shown) {
    const ws = await hypr.json('activeworkspace');
    await hypr.dispatch('window.move', { window, workspace: String(ws.id), follow: false });
    await hypr.dispatch('window.float', { window, action: 'enable' });
    // Taskbars can skip tagged windows. Tag before pinning: the pin event is what makes them refresh.
    await hypr.dispatch('window.tag', { window, tag: '+bot-bubble' });
    await hypr.dispatch('window.pin', { window, action: 'enable' });
    w.shown = true;
  }
  w.bounds = bounds;
  await place(w.addr, bounds);
  // An app may refuse to get as small as the card. Then let it grow away from the
  // dot, and guard the size it actually took.
  await sleep(150); // the app's minimum applies a moment later
  if (!w.shown) return;
  const c = (await hypr.json('clients')).find((x) => x.address === w.addr);
  if (c && (c.size[0] > bounds.width || c.size[1] > bounds.height)) {
    const [width, height] = c.size;
    w.bounds = {
      x: bounds.right ? bounds.x + bounds.width - width : bounds.x,
      y: bounds.bottom ? bounds.y + bounds.height - height : bounds.y,
      width,
      height,
    };
    await place(w.addr, w.bounds);
  }
  // Grok Bot (Electron) can come back from a move or resize with its chat drawn blank
  // until it's scrolled. Going 1px wider and back, once it has settled, makes it
  // repaint the whole view. Right after parking is too early.
  if (w.app) {
    w.nudgeTimer = setTimeout(async () => {
      w.nudgeTimer = null;
      if (!w.shown) return;
      w.nudging = true;
      try {
        await place(w.addr, { ...w.bounds, width: w.bounds.width + 1 }).catch(() => {});
        await sleep(100);
        if (w.shown) await place(w.addr, w.bounds).catch(() => {});
      } finally {
        w.nudging = false;
      }
    }, 1000);
    w.nudgeTimer.unref?.();
  }
  watch();
}

// An app with no web client (Grok Bot): find its own window, or start it and wait,
// then park it like a real-browser window. Its window is matched by executable.
const resolved = new Map(); // command -> promise of its real path
function binary(cmd) {
  if (!resolved.has(cmd)) {
    resolved.set(cmd, new Promise((resolve) => {
      const [c, ...args] = host(['sh', '-c', 'readlink -f "$(command -v "$1")"', 'sh', cmd]);
      execFile(c, args, (err, out) => resolve(err ? '' : out.trim()));
    }));
  }
  return resolved.get(cmd);
}

// argv[0] rather than /proc/<pid>/exe: Electron apps can make the exe link unreadable.
// Chromium also rewrites its process title, so an app started with flags reads as one
// string, "/opt/App/app --flag ...". Cut it at the first flag.
const exeOf = (pid) => cmdline(pid).split('\0')[0].split(' --')[0];

async function findApp(p) {
  const bin = await binary(p.command[0]);
  const name = path.basename(p.command[0]);
  const mine = (await hypr.json('clients')).filter((c) => {
    const exe = exeOf(c.pid);
    return exe && (exe === bin || path.basename(exe) === name);
  });
  // The biggest one is the main window, not a popup or the app's own mini widget.
  return mine.sort((a, b) => b.size[0] * b.size[1] - a.size[0] * a.size[1])[0] || null;
}

function showApp(p, bounds) {
  if (!hypr.available || !p.command?.length) return Promise.resolve();
  return serializeLaunch(p.id, async () => {
    let w = await running(p.id);
    if (!w) {
      let c = await findApp(p);
      if (!c) {
        const [cmd, ...args] = host(p.command);
        spawn(cmd, args, { detached: true, stdio: 'ignore' }).on('error', (e) => console.error(e.message)).unref();
        for (let i = 0; i < APPEAR_TRIES && !c; i++) {
          await sleep(100);
          c = await findApp(p);
        }
        if (!c) throw new Error(`${p.label} window didn't appear`);
      }
      // Remember where it lived, to hand it back when the bubble lets go of it.
      w = { addr: c.address, pid: c.pid, shown: false, app: true, home: c.workspace.id, floating: c.floating };
      windows.set(p.id, w);
    }
    await park(w, bounds);
  });
}

// Put an app's window back on a normal workspace, unpinned, as it was.
async function release(w) {
  clearNudge(w);
  const window = `address:${w.addr}`;
  try {
    await hypr.dispatch('window.tag', { window, tag: '-bot-bubble' });
    await hypr.dispatch('window.pin', { window, action: 'disable' });
    const ws = w.home > 0 ? w.home : (await hypr.json('activeworkspace')).id;
    await hypr.dispatch('window.move', { window, workspace: String(ws), follow: false });
    if (!w.floating) await hypr.dispatch('window.float', { window, action: 'disable' });
  } catch { /* already closed */ }
}

async function hide(id, dataDir) {
  const w = windows.get(id);
  if (!w || !w.shown) return;
  clearNudge(w);
  if (!hypr.available) {
    if (winpark) { w.shown = false; winpark.hide(dataDir, w.pid); }
    return;
  }
  w.shown = false; // first, so a show() racing this one re-shows it instead of trusting stale state
  try { await stash(w); } catch { windows.delete(id); } // already closed by the user
  if (![...windows.values()].some((x) => x.shown)) stopWatch();
}

// Off the screen, onto our hidden workspace.
async function stash(w) {
  const window = `address:${w.addr}`;
  await hypr.dispatch('window.pin', { window, action: 'disable' });
  await hypr.dispatch('window.move', { window, workspace: HIDDEN, follow: false });
}

// After a crash an app's window can be left on our hidden workspace. Bring it back.
async function rescue(apps) {
  if (!hypr.available || !apps.length) return;
  const names = new Set(apps.filter((p) => p.command?.length).map((p) => path.basename(p.command[0])));
  if (!names.size) return;
  const clients = await hypr.json('clients');
  for (const c of clients) {
    if (c.workspace.name === HIDDEN && names.has(path.basename(exeOf(c.pid)))) {
      await release({ addr: c.address, shown: true, home: 0, floating: false });
    }
  }
}

const kill = (pid, signal) => { try { process.kill(pid, signal); } catch { /* already gone */ } };

// Our browsers are closed; an app is never killed, only handed back.
async function close(id) {
  const w = windows.get(id);
  clearNudge(w);
  windows.delete(id);
  const start = starting.get(id);
  if (start) start.stopped = true;
  const pid = start?.pid || (!w?.app && w?.pid);
  if (pid) shutDown(id, pid);
  if (w?.app) await release(w);
  if (![...windows.values()].some((x) => x.shown)) stopWatch();
}

// End a bot's browser. It needs a moment, and until then its profile is still in use.
function shutDown(id, pid) {
  kill(pid);
  const gone = waitForExit(pid).finally(() => { if (closing.get(id) === gone) closing.delete(id); });
  closing.set(id, gone);
  return gone;
}

async function waitForExit(pid) {
  for (let i = 0; i < 50; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await sleep(100);
  }
  kill(pid, 'SIGKILL');
  await sleep(100);
}

module.exports = {
  show,
  showApp,
  preload,
  rescue,
  hide,
  close,
  closeAll() {
    quitting = true;
    return Promise.all([...new Set([...windows.keys(), ...starting.keys()])].map(close));
  },
  async clearProfile(dataDir, id) {
    await close(id);
    await closing.get(id);
    const root = path.join(dataDir, 'browser');
    for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      if (d === id || CANDIDATES.some((b) => d === `${id}-${b}`)) {
        // Left open by a crash and not taken back yet, so close() didn't know about it.
        const c = hypr.available ? await locate(path.join(root, d)).catch(() => null) : null;
        if (c) await shutDown(id, c.pid);
        try { fs.rmSync(path.join(root, d), { recursive: true, force: true }); } catch { /* locked */ }
      }
    }
  },
};
