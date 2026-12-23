// Launch at login. Linux uses an XDG autostart entry; macOS and Windows have their own login items.
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const ENTRY = path.join(app.getPath('home'), '.config', 'autostart', 'bot-bubble.desktop');

module.exports = {
  isOn: () => (process.platform === 'linux' ? fs.existsSync(ENTRY) : app.getLoginItemSettings().openAtLogin),
  set(on) {
    if (process.platform !== 'linux') { app.setLoginItemSettings({ openAtLogin: on }); return; }
    if (!on) { fs.rmSync(ENTRY, { force: true }); return; }
    // An AppImage runs from a new mount each time, so point at the AppImage itself.
    const bin = process.env.APPIMAGE || (app.isPackaged ? process.execPath : path.resolve(__dirname, '..', 'bin', 'bot-bubble'));
    fs.mkdirSync(path.dirname(ENTRY), { recursive: true });
    fs.writeFileSync(ENTRY, `[Desktop Entry]\nType=Application\nName=Bot Bubble\nComment=A floating dot for your AI bots\nExec="${bin}"\nX-GNOME-Autostart-enabled=true\n`);
  },
};
