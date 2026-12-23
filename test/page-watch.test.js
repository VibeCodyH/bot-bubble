const test = require('node:test');
const assert = require('node:assert/strict');
const { botBubbleWatch } = require('../src/page-watch');

// Minimal DOM harness so we can exercise botBubbleWatch's exact observer,
// filtering, baseline, streaming, and canvas-frame logic with zero dependencies.
function createDom() {
  const observers = [];
  const docListeners = new Map();
  const winListeners = new Map();

  class FakeNode {
    constructor(nodeType, tagName = '') {
      this.nodeType = nodeType;
      // Browsers report HTML tags in capitals and SVG ones as written.
      this.tagName = tagName === 'svg' ? tagName : tagName.toUpperCase();
      this.parentElement = null;
      this.children = [];
      this.attrs = new Map();
      this.hidden = false;
      this.isContentEditable = false;
      this.nodeValue = '';
      this.style = {};
      this.width = 0;
      this.height = 0;
    }

    get firstChild() { return this.children[0] || null; }
    get nextSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return this.parentElement.children[idx + 1] || null;
    }
    get isConnected() {
      let n = this;
      while (n) {
        if (n === document.body) return true;
        n = n.parentElement;
      }
      return false;
    }
    get textContent() {
      if (this.nodeType === 3) return this.nodeValue;
      return this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      if (v) this.append(text(String(v)));
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    append(...nodes) {
      for (const n of nodes) {
        n.parentElement = this;
        this.children.push(n);
      }
      notify(this);
      return this;
    }
    remove() {
      if (!this.parentElement) return;
      const p = this.parentElement;
      const i = p.children.indexOf(this);
      if (i >= 0) p.children.splice(i, 1);
      this.parentElement = null;
      notify(p);
    }
    closest(sel) {
      const checks = sel.split(',').map((s) => s.trim());
      for (let n = this; n; n = n.parentElement) {
        for (const c of checks) {
          const role = c.match(/^\[role="(\w+)"\]$/);
          if (role && n.getAttribute('role') === role[1]) return n;
          if (/^[a-z]\w*$/.test(c) && n.tagName === c.toUpperCase()) return n;
          if (c.startsWith('[contenteditable') && n.isContentEditable) return n;
        }
      }
      return null;
    }
    getBoundingClientRect() {
      return { width: this.width, height: this.height, top: 0, left: 0 };
    }
    querySelectorAll(sel) {
      const tags = new Set(sel.split(',').map((s) => s.trim().toUpperCase()));
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (c.nodeType === 1) {
            if (tags.has(c.tagName)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    getAnimations() { return []; }
  }

  function el(tag, attrs = {}, content = '') {
    const n = new FakeNode(1, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'hidden') n.hidden = v;
      else if (k === 'isContentEditable') n.isContentEditable = v;
      else if (k === 'width') n.width = v;
      else if (k === 'height') n.height = v;
      else if (k === 'value') n.value = v;
      else n.setAttribute(k, v);
    }
    if (content) n.append(text(content));
    return n;
  }

  function text(str) {
    const n = new FakeNode(3);
    n.nodeValue = str;
    return n;
  }

  function notify(target) {
    for (const o of observers) {
      if (o.active) o.cb([{ target }]);
    }
  }

  const body = new FakeNode(1, 'BODY');

  const document = {
    body,
    readyState: 'complete',
    hidden: false,
    focused: false,
    hasFocus: () => document.focused,
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    getAnimations: () => [],
    createElement: (tag) => {
      const c = el(tag);
      if (tag === 'canvas') {
        // Copies whatever `paint(x, y)` says the source canvas has drawn there.
        let shown = null;
        c.getContext = () => ({
          canvas: c,
          clearRect() { shown = null; },
          drawImage(src, sx, sy, sw, sh) { shown = { src, sx, sy, sw, sh }; },
          getImageData: (_x, _y, w, h) => {
            const data = new Uint8ClampedArray(w * h * 4);
            for (let i = 0; i < w * h; i++) {
              const { src, sx, sy, sw, sh } = shown;
              if ((src.paint || (() => true))(sx + ((i % w) / w) * sw, sy + (Math.floor(i / w) / h) * sh)) data[i * 4 + 3] = 255;
            }
            return { data };
          },
        });
        c.crop = () => shown;
        c.toDataURL = (mime) => `data:${mime || 'image/png'};base64,AAAA`;
      }
      return c;
    },
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, new Set());
      docListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) { docListeners.get(ev)?.delete(fn); },
    dispatch(ev, eventObj = { type: ev }) {
      for (const fn of docListeners.get(ev) || []) fn(eventObj);
    },
  };

  const location = { pathname: '/duet', search: '' };
  const window = {
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, new Set());
      winListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) { winListeners.get(ev)?.delete(fn); },
    dispatch(ev, eventObj = { type: ev }) {
      for (const fn of winListeners.get(ev) || []) fn(eventObj);
    },
    dispatchEvent(e) { window.dispatch(e.type, e); },
  };

  class MutationObserver {
    constructor(cb) { this.cb = cb; this.active = false; observers.push(this); }
    observe() { this.active = true; }
    disconnect() { this.active = false; }
  }

  return {
    el,
    text,
    notify,
    document,
    window,
    location,
    install() {
      const prev = {
        document: global.document,
        window: global.window,
        location: global.location,
        MutationObserver: global.MutationObserver,
        Element: global.Element,
        getComputedStyle: global.getComputedStyle,
      };
      global.document = document;
      global.window = window;
      global.location = location;
      global.MutationObserver = MutationObserver;
      global.Element = FakeNode;
      global.getComputedStyle = () => ({ borderTopLeftRadius: '0px', backgroundImage: 'none', backgroundSize: 'auto' });
      return () => Object.assign(global, prev);
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FAST = {
  startNow: true,
  hostVisibility: true,
  wantFrames: false,
  minWarmupMs: 60,
  warmupQuietMs: 50,
  maxWarmupMs: 400,
  settleMs: 40,
  confirmMs: 80,
  navSettleMs: 80,
  wakeSettleMs: 120,
  userGraceMs: 80,
  burstGapMs: 90,
  faceIntervalMs: 30,
};

test('slow hydration past initial warmup does not fire a ghost alert', async () => {
  const dom = createDom();
  const restore = dom.install();
  const events = [];
  const main = dom.el('main', {}, 'Initial shell header text');
  dom.document.body.append(main);

  const ctrl = botBubbleWatch((t, p) => events.push({ t, p }), FAST);
  try {
    // Keep mutating every 25ms during hydration (well past minWarmupMs=60ms).
    for (let i = 0; i < 4; i++) {
      await sleep(25);
      main.append(dom.el('p', {}, `Hydrated historical message number ${i} with plenty of words.`));
    }
    await sleep(260);
    assert.equal(events.filter((e) => e.t === 'activity').length, 0);
  } finally {
    ctrl.destroy();
    restore();
  }
});

test('real proactive reply and real streaming reply while hidden both fire activity', async () => {
  const dom = createDom();
  const restore = dom.install();
  const events = [];
  const main = dom.el('main', {}, 'Welcome to your assistant conversation.');
  dom.document.body.append(main);

  const ctrl = botBubbleWatch((t, p) => events.push({ t, p }), FAST);
  try {
    await sleep(140); // armed

    // 1) Single-push proactive reply
    main.append(dom.el('p', {}, 'Hey Cody, your background research summary is ready to check out.'));
    await sleep(180);
    assert.equal(events.filter((e) => e.t === 'activity').length, 1);

    // 2) Streaming reply across multiple ticks (even shorter than GROWTH=32, >= STREAM_GROWTH=20)
    const p = dom.el('p');
    main.append(p);
    p.append(dom.text('All done '));
    await sleep(55);
    p.append(dom.text('with the '));
    await sleep(55);
    p.append(dom.text('deploy now!'));
    await sleep(180);
    assert.equal(events.filter((e) => e.t === 'activity').length, 2);
  } finally {
    ctrl.destroy();
    restore();
  }
});

test('sidebar, toast, dialog, UI noise banner, and transient rotating tips never fire ghost alerts', async () => {
  const dom = createDom();
  const restore = dom.install();
  const events = [];
  const nav = dom.el('nav');
  const aside = dom.el('aside');
  const main = dom.el('main', {}, 'Existing chat thread.');
  dom.document.body.append(nav, aside, main);

  const ctrl = botBubbleWatch((t, p) => events.push({ t, p }), FAST);
  try {
    await sleep(140); // armed

    // Sidebar update (e.g. chatted on phone)
    nav.append(dom.el('a', {}, 'New conversation synced from your mobile device with a very long title'));
    aside.append(dom.el('div', {}, 'Complementary sidebar promo card with lots of extra copy'));

    // Alert/status/dialog banners
    main.append(dom.el('div', { role: 'alert' }, 'Connection interrupted. Attempting to reconnect automatically...'));
    main.append(dom.el('div', { role: 'dialog' }, 'Introducing our new Pro plan with higher limits and faster models!'));

    // Un-roled UI noise notice right inside main
    main.append(dom.el('div', {}, 'A new version is available. Reload the page to update.'));

    // Rotating tip that disappears before CONFIRM (80ms)
    const tip = dom.el('div', {}, 'Tip: press Cmd+K to jump between recent threads and saved prompts.');
    main.append(tip);
    await sleep(60); // past SETTLE (40ms), inside CONFIRM (80ms)
    tip.remove();

    await sleep(200);
    assert.equal(events.filter((e) => e.t === 'activity').length, 0);
  } finally {
    ctrl.destroy();
    restore();
  }
});

test('in-place timestamp tick inside a long message block does not fire a ghost alert', async () => {
  const dom = createDom();
  const restore = dom.install();
  const events = [];
  const main = dom.el('main');
  const msg = dom.el('div');
  const bodyText = dom.text('Here is a long existing assistant reply that you already read earlier today. ');
  const stamp = dom.text('9m ago');
  msg.append(bodyText, stamp);
  main.append(msg);
  dom.document.body.append(main);

  const ctrl = botBubbleWatch((t, p) => events.push({ t, p }), FAST);
  try {
    await sleep(140); // armed

    // Timestamp mutates in place inside the same block!
    stamp.nodeValue = '10m ago';
    dom.notify(msg);
    await sleep(200);
    assert.equal(events.filter((e) => e.t === 'activity').length, 0);
  } finally {
    ctrl.destroy();
    restore();
  }
});

// The dividers in a real Gemini Agent chat, which rewrite themselves as time passes.
test('time dividers between messages never fire a ghost alert', async () => {
  const dom = createDom();
  const restore = dom.install();
  const events = [];
  const chat = dom.el('div', { role: 'log' });
  dom.document.body.append(chat);
  const dividers = ['Dec 21 at 5:23\u202fPM', 'Yesterday at 7:38\u202fAM', 'Yesterday at 12:24\u202fPM', '51 minutes ago', '20 minutes ago'].map((t) => {
    const d = dom.el('div', {}, t);
    chat.append(d, dom.el('p', {}, `The message under the "${t}" divider, which has been read already.`));
    return d;
  });
  const [, first, second, older, newer] = dividers;
  const show = (d, t) => { d.textContent = t; dom.notify(d); };

  const ctrl = botBubbleWatch((t, p) => events.push({ t, p }), FAST);
  try {
    await sleep(160); // armed

    // Each one ticks once a minute, at its own second.
    for (const [a, b] of [[52, 21], [53, 22], [54, 23]]) {
      show(older, `${a} minutes ago`);
      await sleep(60);
      show(newer, `${b} minutes ago`);
      await sleep(60);
    }
    await sleep(200);
    assert.equal(activity(events), 0);

    // The hour passes, then midnight.
    show(older, '1 hour ago');
    show(newer, 'an hour ago');
    await sleep(200);
    show(first, 'Dec 22 at 7:38\u202fAM');
    show(second, 'Tuesday, December 22, 2026 at 12:24\u202fPM');
    show(older, 'Yesterday at 10:02\u202fPM');
    show(newer, 'Yesterday at 10:33\u202fPM');
    await sleep(260);
    assert.equal(activity(events), 0);

    chat.append(dom.el('div', {}, 'Just now'), dom.el('p', {}, 'Your 9 minutes ago question: the meeting moved to Tuesday at 3 PM.'));
    await sleep(260);
    assert.equal(activity(events), 1);
  } finally {
    ctrl.destroy();
    restore();
  }
});

test('small changes far apart are not a streaming reply', async () => {
  const dom = createDom();
  const restore = dom.install();
  const events = [];
  const chat = dom.el('main', {}, 'Ein Gespr\u00e4ch, das schon gelesen wurde.');
  const older = dom.el('div', {}, 'vor 51 Minuten');
  const newer = dom.el('div', {}, 'vor 20 Minuten');
  chat.append(older, newer);
  dom.document.body.append(chat);

  const ctrl = botBubbleWatch((t, p) => events.push({ t, p }), FAST);
  try {
    await sleep(160); // armed
    for (let i = 1; i <= 3; i++) {
      older.textContent = `vor ${51 + i} Minuten`;
      await sleep(130); // longer than burstGapMs
      newer.textContent = `vor ${20 + i} Minuten`;
      await sleep(130);
    }
    await sleep(150);
    assert.equal(activity(events), 0);
  } finally {
    ctrl.destroy();
    restore();
  }
});

test('closing the bubble right after interacting or submitting your own prompt does not fire a ghost alert', async () => {
  const dom = createDom();
  const restore = dom.install();
  const events = [];
  const main = dom.el('main', {}, 'Existing conversation.');
  const composer = dom.el('textarea', { value: 'Can you summarize the latest architecture changes in bot-bubble for me?' });
  main.append(composer);
  dom.document.body.append(main);

  const ctrl = botBubbleWatch((t, p) => events.push({ t, p }), FAST);
  try {
    await sleep(140); // armed

    // User opens bubble, scrolls/clicks, hits Enter to send prompt, closes bubble immediately.
    ctrl.setVisible(true);
    dom.document.dispatch('keydown', { type: 'keydown', key: 'Enter', shiftKey: false, target: composer });
    ctrl.setVisible(false);

    // User's own prompt renders 15ms AFTER bubble closed.
    await sleep(15);
    main.append(dom.el('p', {}, 'Can you summarize the latest architecture changes in bot-bubble for me?'));
    await sleep(200);
    assert.equal(events.filter((e) => e.t === 'activity').length, 0);

    // Now the bot sends a REAL reply after the user's prompt -> MUST fire!
    main.append(dom.el('p', {}, 'Sure! Here is a clean summary of all the refactoring and bug fixes we shipped.'));
    await sleep(200);
    assert.equal(events.filter((e) => e.t === 'activity').length, 1);
  } finally {
    ctrl.destroy();
    restore();
  }
});

test('SPA route change and system wake-up re-baseline without firing ghost alerts', async () => {
  const dom = createDom();
  const restore = dom.install();
  const events = [];
  const main = dom.el('main', {}, 'Old thread text.');
  dom.document.body.append(main);

  const ctrl = botBubbleWatch((t, p) => events.push({ t, p }), FAST);
  try {
    await sleep(140); // armed

    // SPA switches to another thread
    dom.location.pathname = '/duet/thread-99';
    main.append(dom.el('p', {}, 'Completely different long historical thread loaded from the server on route switch.'));
    await sleep(200);
    assert.equal(events.filter((e) => e.t === 'activity').length, 0);

    // System resumes from sleep and reconnect re-renders extra text
    ctrl.notifyResume();
    main.append(dom.el('p', {}, 'Rehydrated status and synced message list after waking up from overnight sleep.'));
    await sleep(220);
    assert.equal(events.filter((e) => e.t === 'activity').length, 0);
  } finally {
    ctrl.destroy();
    restore();
  }
});

test('live canvas face pauses polling when wantFrames is false and streams only when enabled', async () => {
  const dom = createDom();
  const restore = dom.install();
  const frames = [];
  const wrap = dom.el('div', { role: 'img' });
  const canvas = dom.el('canvas', { width: 64, height: 64 });
  let frameNum = 0;
  canvas.toDataURL = () => `data:image/png;base64,FRAME${++frameNum}`;
  // Also make scratch canvas produce varying frames each drawImage call.
  const origCreate = dom.document.createElement;
  dom.document.createElement = (tag) => {
    const node = origCreate(tag);
    if (tag === 'canvas') {
      node.toDataURL = () => `data:image/webp;base64,FRAME${++frameNum}`;
    }
    return node;
  };
  wrap.append(canvas);
  dom.document.body.append(wrap);

  const ctrl = botBubbleWatch((t, p) => {
    if (t === 'avatar' && p.kind === 'frame') frames.push(p.url);
  }, { ...FAST, wantFrames: false });

  try {
    await sleep(140);
    // Only 1 initial still frame should have been captured while wantFrames === false!
    assert.equal(frames.length, 1);

    // Enable live frames (e.g. Duet is now on the dot while bubble is closed).
    ctrl.setWantFrames(true);
    await sleep(120);
    const afterOn = frames.length;
    assert.ok(afterOn >= 3, `expected >= 3 frames while active, got ${afterOn}`);

    // Disable live frames again -> polling stops immediately!
    ctrl.setWantFrames(false);
    const snapshot = frames.length;
    await sleep(120);
    assert.equal(frames.length, snapshot);
  } finally {
    ctrl.destroy();
    restore();
  }
});

const activity = (events) => events.filter((e) => e.t === 'activity').length;

test('text inside an SVG is not conversation', async () => {
  const dom = createDom();
  const restore = dom.install();
  const events = [];
  const svg = dom.el('svg');
  dom.document.body.append(svg);
  const ctrl = botBubbleWatch((t, p) => events.push({ t, p }), FAST);
  try {
    await sleep(140);
    svg.append(dom.el('p', {}, 'A chart label redrawn by the page, long enough to look like a reply.'));
    await sleep(220);
    assert.equal(activity(events), 0);
  } finally {
    ctrl.destroy();
    restore();
  }
});

test('a page that never goes quiet still reports replies, also after waking up', async () => {
  const dom = createDom();
  const restore = dom.install();
  const events = [];
  const clock = dom.el('p', {}, '0');
  const chat = dom.el('main');
  dom.document.body.append(clock, chat);
  let n = 0;
  const ticking = setInterval(() => { clock.textContent = String(++n); }, 15); // well inside settleMs
  const ctrl = botBubbleWatch((t, p) => events.push({ t, p }), { ...FAST, maxSettleMs: 100, maxRebaselineMs: 150 });
  try {
    await sleep(500); // armed by maxWarmupMs
    chat.append(dom.el('p', {}, 'The first reply, which arrives while a clock on the page keeps ticking.'));
    await sleep(350);
    assert.equal(activity(events), 1);

    ctrl.notifyResume();
    await sleep(300);
    chat.append(dom.el('p', {}, 'Another reply, long after the computer woke up from its sleep.'));
    await sleep(350);
    assert.equal(activity(events), 2);
  } finally {
    clearInterval(ticking);
    ctrl.destroy();
    restore();
  }
});

// Measured on gemini.google.com/agent: a 170px canvas inside h1 > button, the logo drawn
// on its middle 66px, and the account photo as the page's only round image.
function geminiPage(dom, paint) {
  const canvas = dom.el('canvas', { width: 170, height: 170, 'aria-hidden': 'true' });
  canvas.paint = paint;
  const button = dom.el('button', { 'aria-label': 'Agent, open activity' });
  button.append(canvas);
  const heading = dom.el('h1');
  heading.append(button);
  const photo = dom.el('img', { width: 28, height: 28 });
  photo.src = 'https://lh3.googleusercontent.com/a/photo';
  const account = dom.el('a', { href: 'https://accounts.google.com/SignOutOptions', 'aria-label': 'Google Account' });
  account.append(photo);
  dom.document.body.append(heading, account);
  global.getComputedStyle = () => ({ borderTopLeftRadius: '9999px', backgroundImage: 'none', backgroundSize: 'auto' });
  return canvas;
}

test('a face in the page heading is cropped to what is drawn, and beats the account photo', async () => {
  const dom = createDom();
  const restore = dom.install();
  const seen = [];
  geminiPage(dom, (x, y) => x >= 52 && x <= 117 && y >= 52 && y <= 117);
  const scratch = [];
  const create = dom.document.createElement;
  dom.document.createElement = (tag) => { const c = create(tag); if (tag === 'canvas') scratch.push(c); return c; };
  const ctrl = botBubbleWatch((t, p) => { if (t === 'avatar') seen.push(p); }, FAST);
  try {
    await sleep(60);
    assert.deepEqual(seen.map((p) => p.kind), ['frame']);
    const { sx, sw } = scratch[0].crop();
    assert.ok(sw < 100 && sw >= 66, `cropped to ${sw}px of 170`);
    assert.equal(sx + sw / 2, 85);
  } finally {
    ctrl.destroy();
    restore();
  }
});

test('a face that has not drawn yet sends nothing, not a blank picture or the account photo', async () => {
  const dom = createDom();
  const restore = dom.install();
  const seen = [];
  geminiPage(dom, () => false);
  const ctrl = botBubbleWatch((t, p) => { if (t === 'avatar') seen.push(p); }, FAST);
  try {
    await sleep(60);
    assert.deepEqual(seen, []);
  } finally {
    ctrl.destroy();
    restore();
  }
});
