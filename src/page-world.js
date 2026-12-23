// Runs in the bot page's own world, before its scripts: in the preload for in-app
// bots, and as a MAIN-world content script in real-browser mode. It only makes the
// page watchable from outside while its window is hidden:
//
//   - WebGL canvases keep their last frame, so a face drawn with WebGL can be copied.
//     Without this a copy taken between frames is blank.
//   - Animation frames keep coming, slowly. A hidden window gets none at all, which
//     freezes the face and leaves replies that render inside requestAnimationFrame
//     out of the page, where nothing could notice them.
//   - A web notification also tells page-watch.js that the bot has something to say.
//
// Plain browser JavaScript, self-contained: it's passed to the page as a function.
// eslint-disable-next-line no-unused-vars
function botBubblePageWorld() {
  const SLOW = 1000; // ms between frames while hidden
  const FAST = 125;  // while the dot is showing this page's face
  const STALE = 100; // a visible page's frame never waits this long

  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs, ...rest) {
    const webgl = /^(experimental-)?webgl2?$/.test(type);
    return getContext.call(this, type, webgl ? { ...attrs, preserveDrawingBuffer: true } : attrs, ...rest);
  };

  const request = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  const waiting = new Map(); // frame id -> { fn, at }
  window.requestAnimationFrame = (fn) => {
    if (typeof fn !== 'function') return request(fn); // let the browser throw its own error
    const id = request((t) => { waiting.delete(id); fn(t); });
    waiting.set(id, { fn, at: performance.now() });
    return id;
  };
  window.cancelAnimationFrame = (id) => { waiting.delete(id); cancel(id); };

  const pump = () => {
    const now = performance.now();
    for (const [id, { fn, at }] of [...waiting]) {
      // Checked again here: an earlier callback in this pass may have cancelled it.
      if (now - at < STALE || !waiting.delete(id)) continue;
      cancel(id);
      try { fn(now); } catch (e) { reportError(e); }
    }
  };
  let timer = setInterval(pump, SLOW);
  const pace = (ms) => () => { clearInterval(timer); timer = setInterval(pump, ms); };
  window.addEventListener('bot-bubble:frames-on', pace(FAST));
  window.addEventListener('bot-bubble:frames-off', pace(SLOW));

  const Native = window.Notification;
  if (!Native) return;
  function Wrapped(title, options) {
    const shown = new Native(title, options);
    window.dispatchEvent(new Event('bot-bubble:notify'));
    return shown;
  }
  Wrapped.prototype = Native.prototype;
  Object.defineProperty(Wrapped, 'permission', { get: () => Native.permission });
  Wrapped.requestPermission = Native.requestPermission.bind(Native);
  window.Notification = Wrapped;
}

if (typeof module !== 'undefined' && module.exports) module.exports.botBubblePageWorld = botBubblePageWorld;
