// Preload for each in-app web bot. web-views.js prepends page-watch.js, page-world.js
// and wide-load.js to this file (sandboxed preloads can't require local modules), so
// their functions are in scope.
const { contextBridge, ipcRenderer } = require('electron');

const watch = botBubbleWatch((type, payload) => ipcRenderer.send(`web:${type}`, payload), {
  hostVisibility: true,
});

ipcRenderer.on('view:visible', (_e, visible) => watch.setVisible(visible));
ipcRenderer.on('view:want-frames', (_e, want) => watch.setWantFrames(want));
ipcRenderer.on('view:resume', () => watch.notifyResume());

contextBridge.executeInMainWorld({ func: botBubblePageWorld });

// A bot with a `loadWidth` (passed by web-views.js) loads as if its window were that wide.
const loadWidth = Number((process.argv.find((a) => a.startsWith('--bot-bubble-load-width=')) || '').split('=')[1]);
if (loadWidth > 0) contextBridge.executeInMainWorld({ func: botBubbleWideLoad, args: [loadWidth] });
