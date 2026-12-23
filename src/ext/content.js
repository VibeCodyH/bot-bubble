// Content script for real-browser bots. browser.js prepends page-watch.js, so
// botBubbleWatch is in scope. Bytes travel as base64 (messages are JSON).
const STATUS_MS = 4000;

// Bot Bubble answers every report with whether the dot is showing this bot's live
// face right now. No answer (it isn't running) counts as no.
function send(type, payload) {
  return chrome.runtime.sendMessage({ type, payload })
    .then((r) => watch.setWantFrames(Boolean(r?.frames)), () => watch.setWantFrames(false));
}

const watch = botBubbleWatch((type, payload) => {
  if (payload && payload.data) {
    let bin = '';
    for (let i = 0; i < payload.data.length; i += 0x8000) bin += String.fromCharCode.apply(null, payload.data.subarray(i, i + 0x8000));
    payload = { kind: payload.kind, mime: payload.mime, meta: payload.meta, b64: btoa(bin) };
  }
  send(type, payload);
});

// Nothing can push to us, so a page with a live face asks now and then.
setInterval(() => { if (watch.hasFace()) send('status'); }, STATUS_MS);

// Esc closes the bubble, unless the page used it for something of its own.
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && e.isTrusted && !e.defaultPrevented) send('escape');
});
