// The window that holds the dot and the bubble. Elsewhere Electron positions it; on
// Hyprland a client can't place or pin itself, so we ask the compositor to.
const { BrowserWindow, screen } = require('electron');
const path = require('path');
const hypr = require('./hyprland');
const { DOT, inside } = require('./layout');

const TITLE = 'bot-bubble';

// Our windows only ever show our own files.
function lockDown(wc) {
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
}

async function setRule(name, code) {
  const out = await hypr.rule(name, code);
  if (out.trim() !== 'ok') console.error(`hyprland rule: ${out.trim()}`);
}

function createDotWindow() {
  let win = null;
  let addr = null;   // Hyprland's address for it
  let placed = null; // last bounds we put it at

  // Runtime rule, nothing written to the user's config. hypr.rule() puts it back after a
  // Hyprland reload. A window that opens later opens at `pos`.
  const saveRule = (pos) => setRule('bot-bubble', `hl.window_rule({ name = "bot-bubble", match = { title = "^${TITLE}$" }, float = true, pin = true, tag = "+bot-bubble", `
    + `border_size = 0, rounding = 0, no_shadow = true, no_anim = true, no_blur = true, no_initial_focus = true, `
    + `size = "${DOT} ${DOT}", move = "${Math.round(pos.x)} ${Math.round(pos.y)}" })`);

  // old: the address before a remap. Hyprland may hand the remapped window a new
  // address or keep the old one, so wait a moment for a change, then take either.
  async function findAddress(old = null) {
    for (let i = 0; i < 50; i++) {
      const c = await hypr.findWindow(process.pid, TITLE);
      if (c && (c.address !== old || i >= 10)) return c.address;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('bot-bubble window never appeared in hyprctl clients');
  }

  async function open(pos) {
    if (hypr.available) await saveRule(pos);
    win = new BrowserWindow({
      title: TITLE,
      width: DOT,
      height: DOT,
      x: Math.round(pos.x),
      y: Math.round(pos.y),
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
    if (hypr.available) addr = await findAddress();
  }

  async function place(b, { refreshPointer = true, moveOnly = false } = {}) {
    if (addr) {
      // One round trip: the compositor resizes and moves in the same tick, so the
      // dot never visibly jumps and there's nothing to wait on.
      const w = `window = "address:${addr}"`;
      let lua = moveOnly ? '' : `hl.dispatch(hl.dsp.window.resize({ ${w}, x = ${b.width}, y = ${b.height} })) `;
      lua += `hl.dispatch(hl.dsp.window.move({ ${w}, x = ${b.x}, y = ${b.y} }))`;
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

  // Unmap the window and map it again at pos, as a restart would.
  async function remap(pos) {
    await saveRule(pos);
    const old = addr;
    win.hide();
    win.showInactive();
    addr = await findAddress(old);
    placed = null;
  }

  const alive = () => Boolean(win && !win.isDestroyed());
  return {
    open,
    place,
    remap,
    saveRule,
    alive,
    get win() { return win; },
    focus() { if (alive()) win.focus(); },
    send(channel, ...args) { if (alive()) win.webContents.send(channel, ...args); },
  };
}

module.exports = {
  createDotWindow,
  lockDown,
  setRule,
  cursor: async () => (hypr.available ? hypr.cursor() : screen.getCursorScreenPoint()),
  monitors: async () => (hypr.available ? hypr.monitors() : screen.getAllDisplays().map((d) => ({ ...d.workArea, screen: d.bounds }))),
};
