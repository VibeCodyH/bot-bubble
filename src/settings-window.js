// The Settings window, and the few actions in it that don't touch the bubble's state.
const { BrowserWindow, dialog, shell } = require('electron');
const path = require('path');
const { configPath, dataDir } = require('./config');
const { lockDown, setRule } = require('./dot-window');

const TITLE = 'Bot Bubble Settings';
const SUPPORT_URL = 'https://github.com/VibeCodyH/bot-bubble#support';
const IMAGES = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'];

// onToggle(): it opened or closed.
function createSettingsWindow({ onToggle }) {
  let win = null;
  const isOpen = () => Boolean(win && !win.isDestroyed());

  function open() {
    if (isOpen()) { win.focus(); return; }
    win = new BrowserWindow({
      title: TITLE,
      width: 860,
      height: 600,
      minWidth: 720,
      minHeight: 480,
      frame: false,
      backgroundColor: '#14161b',
      autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, 'settings-preload.js') },
    });
    win.on('page-title-updated', (e) => e.preventDefault());
    lockDown(win.webContents);
    win.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
    win.on('closed', () => { win = null; onToggle(); });
    onToggle();
  }

  // The parts of Settings that need nothing from the bubble.
  function register(handle) {
    handle('settings:open', open);
    handle('settings:close', () => win?.close());
    handle('settings:openPath', (_e, which) => shell.openPath(which === 'config' ? configPath : dataDir));
    handle('settings:support', () => shell.openExternal(SUPPORT_URL));
    handle('settings:pickAvatar', async () => {
      const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Images', extensions: IMAGES }] });
      return r.canceled ? null : r.filePaths[0];
    });
  }

  return {
    open,
    isOpen,
    register,
    owns: (wc) => isOpen() && win.webContents === wc,
    avatarsChanged() { if (isOpen()) win.webContents.send('settings:avatars'); },
    saveRule: () => setRule('bot-bubble-settings', `hl.window_rule({ name = "bot-bubble-settings", match = { title = "^${TITLE}$" }, float = true, center = true, size = "860 600" })`),
  };
}

module.exports = { createSettingsWindow };
