// Runs inside a bot's web page, both in Bot Bubble's own views (bundled into the
// preload) and in real-browser mode (bundled into a tiny extension). Plain browser
// JavaScript, no imports: main.js concatenates it with the matching glue file.
//
// It reports two things, with no site-specific selectors:
//   report('activity')        genuinely new non-chrome conversation text appeared
//                             while the user wasn't viewing the bot, settled, and
//                             stayed (a streaming or proactive reply).
//   report('avatar', media)   the bot's own avatar, sent as bytes; re-sent only
//                             when it changes. Supports round <video>/<img>,
//                             sprite sheets, and live canvas faces (one still, then
//                             a stream only while the dot is showing that bot).
//
// page-world.js runs beside it in the page's own world and makes the hidden page watchable.
// eslint-disable-next-line no-unused-vars
function botBubbleWatch(report, options = {}) {
  const GROWTH = options.growth ?? 32;            // chars of new text for a single-push reply
  const STREAM_GROWTH = options.streamGrowth ?? 20; // lower threshold when text visibly streamed
  const SETTLE = options.settleMs ?? 1500;        // ms of quiet before measuring
  const MAX_SETTLE = options.maxSettleMs ?? 15000; // measure anyway on a page that never goes quiet
  const BURST_GAP = options.burstGapMs ?? 10000;  // changes further apart than this aren't one stream
  const CONFIRM = options.confirmMs ?? 4000;      // new text must stay present this long
  const MIN_WARMUP = options.minWarmupMs ?? 6000; // minimum ms after load before arming
  const WARMUP_QUIET = options.warmupQuietMs ?? 3500; // ms of DOM quiet before arming
  const MAX_WARMUP = options.maxWarmupMs ?? 25000; // hard cap so busy pages still arm
  const NAV_SETTLE = options.navSettleMs ?? 4000; // re-baseline window after SPA route change
  const WAKE_SETTLE = options.wakeSettleMs ?? 8000; // re-baseline window after system sleep/wake
  const USER_GRACE = options.userGraceMs ?? 2500; // ignore mutations caused by user interaction
  const MAX_SEEN = options.maxSeen ?? 1200;       // bounded memory for seen text blocks
  const MAX_AVATAR = 4 * 1024 * 1024;
  const FACE_SIZE = 112; // 2x retina for the 56px dot
  const FACE_INTERVAL = options.faceIntervalMs ?? 125;
  const FACE_FILLS = 0.75; // a face reaching this far out already fills its canvas
  const MAX_REBASELINE = options.maxRebaselineMs ?? 20000; // busy pages must still arm again

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME',
    'NAV', 'ASIDE', 'HEADER', 'FOOTER', 'DIALOG', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
  ]);
  const SKIP_ROLES = new Set([
    'navigation', 'banner', 'complementary', 'contentinfo', 'dialog', 'alertdialog',
    'alert', 'status', 'tooltip', 'menu', 'menubar', 'listbox', 'progressbar', 'toolbar',
  ]);
  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'LI', 'ARTICLE', 'SECTION', 'MAIN', 'PRE', 'BLOCKQUOTE',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR', 'TD', 'TH', 'DT', 'DD', 'FIGCAPTION', 'BR',
  ]);
  const TRIVIAL_RE = /^(?:\d+\s*[smhdwy](?:\s*ago)?|\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?|just now|today|yesterday|online|offline|active|idle|typing\.{0,3}|thinking\.{0,3}|loading\.{0,3}|copied!?|saved!?|\d+\/\d+)$/i;
  // One word of a written-out time: "51 minutes ago", "Yesterday at 7:38 AM", "Dec 21, 2026".
  const TIME_WORD_RE = /^(?:\d+(?:st|nd|rd|th|[smhdwy]|am|pm)?|an?|about|few|last|at|on|in|ago|just|now|today|yesterday|tomorrow|(?:second|sec|minute|min|hour|hr|day|week|month|year)s?|am|pm|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/i;
  const UI_NOISE_RE = /\b(?:new version(?: is)? available|reload(?: the page)? to update|refresh(?: the page)? to update|reconnecting|connection lost|you(?:'re| are) (?:offline|back online)|network error|session expired|sign in to continue|log in to continue|please sign in|rate limit|too many requests|something went wrong|try again later|upgrade to (?:plus|pro|max|super)|enable notifications|allow notifications|cookie|accept all)\b/i;

  const hasHostVisibility = Boolean(options.hostVisibility);
  let hostVisible = false;
  let wantFrames = Boolean(options.wantFrames); // the app asks for them while the dot shows this bot
  let sentInitialFace = false;

  let warm = false;
  let startedAt = 0;
  let lastMutAt = 0;
  let lastRoute = `${location.pathname}${location.search}`;
  let rebaselineUntil = 0;
  let rebaselineSince = 0;
  let lastUserActionAt = 0;

  let settleTimer = null;
  let settleSince = 0;
  let confirmTimer = null;
  let warmupTimer = null;
  let rebaselineTimer = null;
  let avatarTimer = null;
  let faceTimer = null;
  let heartbeatTimer = null;
  let lastHeartbeat = Date.now();
  let observer = null;

  let burstTicks = 0;
  let lastBurstTickAt = 0;
  let burstHadVisible = false;
  let pendingCandidates = null;
  let pendingStreamed = false;

  // Bounded insertion-ordered Set of normalized text blocks already seen, plus
  // prefix/suffix length maps so a 1-char timestamp tick inside a long block
  // never counts as hundreds of brand-new characters.
  const seenChunks = new Set();
  const seenByPrefix = new Map();
  const seenBySuffix = new Map();
  const KEY_LEN = 32;

  let avatarSrc = '';
  let trackedAvatarEl = null;
  let trackedKind = '';
  let faceCanvas = null;
  let faceCtx = null;
  let faceReach = 0; // how far from the canvas center the face is drawn, 0 to 1
  let lastFaceUrl = '';
  let sawFace = false; // a page with a face never falls back to its round images

  const norm = (s) => s.replace(/\s+/g, ' ').trim();

  // A divider or timestamp on its own rewrites itself as time passes. That's never a message.
  const isTimeText = (c) => c.length <= 48 && c.split(/[\s,.:\u00b7]+/).every((w) => !w || TIME_WORD_RE.test(w));

  function isSkippedElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (SKIP_TAGS.has(el.tagName.toUpperCase())) return true; // SVG elements report a lowercase name
    if (el.hidden || el.isContentEditable) return true;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return true;
    const role = el.getAttribute && el.getAttribute('role');
    if (role && SKIP_ROLES.has(role.toLowerCase())) return true;
    return false;
  }

  function isInsideSkipped(node) {
    for (let n = node && node.nodeType === 1 ? node : node?.parentElement; n && n !== document.body; n = n.parentElement) {
      if (isSkippedElement(n)) return true;
    }
    return false;
  }

  function isViewing() {
    if (hasHostVisibility) return hostVisible;
    return !document.hidden && (typeof document.hasFocus === 'function' ? document.hasFocus() : false);
  }

  function indexChunk(chunk) {
    if (chunk.length >= KEY_LEN) {
      const pre = chunk.slice(0, KEY_LEN);
      const suf = chunk.slice(-KEY_LEN);
      seenByPrefix.set(pre, Math.max(seenByPrefix.get(pre) || 0, chunk.length));
      seenBySuffix.set(suf, Math.max(seenBySuffix.get(suf) || 0, chunk.length));
      if (seenByPrefix.size > MAX_SEEN) seenByPrefix.delete(seenByPrefix.keys().next().value);
      if (seenBySuffix.size > MAX_SEEN) seenBySuffix.delete(seenBySuffix.keys().next().value);
    }
  }

  function rememberChunk(chunk) {
    if (!chunk || chunk.length < 6) return;
    indexChunk(chunk);
    if (seenChunks.has(chunk)) {
      // Refresh LRU position.
      seenChunks.delete(chunk);
      seenChunks.add(chunk);
      return;
    }
    seenChunks.add(chunk);
    if (seenChunks.size > MAX_SEEN) {
      const oldest = seenChunks.values().next().value;
      seenChunks.delete(oldest);
    }
  }

  function rememberText(text) {
    if (!text) return;
    for (const part of String(text).split(/\n+/)) {
      const c = norm(part);
      if (c.length >= 6) rememberChunk(c);
    }
  }

  // Walk non-chrome DOM text grouped by block boundaries — zero CSS reflows!
  function collectChunks(root = document.body) {
    const chunks = [];
    if (!root) return chunks;
    let buf = '';
    const flush = () => {
      const c = norm(buf);
      buf = '';
      if (c.length >= 8 && !TRIVIAL_RE.test(c) && !isTimeText(c)) chunks.push(c);
    };
    function walk(node) {
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3) {
          if (child.nodeValue) buf += child.nodeValue;
        } else if (child.nodeType === 1) {
          if (isSkippedElement(child)) continue;
          const isBlock = BLOCK_TAGS.has(child.tagName);
          if (isBlock) flush();
          walk(child);
          if (isBlock) flush();
        }
      }
    }
    walk(root);
    flush();
    return chunks;
  }

  function takeBaseline() {
    for (const c of collectChunks()) rememberChunk(c);
  }

  function cancelPending() {
    clearTimeout(confirmTimer);
    confirmTimer = null;
    pendingCandidates = null;
    pendingStreamed = false;
  }

  function resetBurst() {
    burstTicks = 0;
    lastBurstTickAt = 0;
    burstHadVisible = false;
  }

  // stillChanging: the page changed during a re-baseline, which asks for a little longer.
  // That's capped, or a page that never goes quiet would never report a reply again.
  function enterRebaseline(ms, stillChanging = false) {
    const now = Date.now();
    if (!stillChanging) rebaselineSince = now;
    const until = stillChanging ? Math.min(now + ms, rebaselineSince + MAX_REBASELINE) : now + ms;
    if (until > rebaselineUntil) rebaselineUntil = until;
    cancelPending();
    clearTimeout(settleTimer);
    settleTimer = null;
    settleSince = 0;
    resetBurst();
    clearTimeout(rebaselineTimer);
    rebaselineTimer = setTimeout(() => {
      rebaselineTimer = null;
      if (Date.now() < rebaselineUntil) return;
      takeBaseline();
    }, Math.max(50, rebaselineUntil - now));
  }

  function isUiNoise(chunks) {
    const joined = chunks.join(' ');
    return joined.length <= 160 && UI_NOISE_RE.test(joined);
  }

  function netNewLength(c) {
    if (seenChunks.has(c)) return 0;
    if (c.length >= KEY_LEN) {
      const preLen = seenByPrefix.get(c.slice(0, KEY_LEN)) || 0;
      const sufLen = seenBySuffix.get(c.slice(-KEY_LEN)) || 0;
      const prev = Math.max(preLen, sufLen);
      if (prev > 0) return Math.max(0, c.length - prev);
    }
    return c.length;
  }

  // Find chunks that are genuinely new (or grew meaningfully past an earlier
  // prefix/suffix), skipping tiny in-place timestamp edits on existing blocks.
  function diffNewChunks(current) {
    const fresh = [];
    let chars = 0;
    const dup = new Set();
    for (const c of current) {
      if (dup.has(c)) continue;
      dup.add(c);
      const added = netNewLength(c);
      if (added <= 0) continue;
      fresh.push(c);
      chars += added;
    }
    return { fresh, chars };
  }

  // Check whether candidate chunks from SETTLE are still present at CONFIRM time
  // (allowing continued streaming where a paragraph grows longer in place).
  function countPersisted(candidates, current) {
    let chars = 0;
    const dup = new Set();
    for (const cur of current) {
      if (dup.has(cur)) continue;
      dup.add(cur);
      const added = netNewLength(cur);
      if (added <= 0) continue;
      const head = cur.slice(0, 24);
      const matched = candidates.some((cand) => cur === cand || cur.startsWith(cand) || (head.length >= 16 && cand.startsWith(head)));
      if (matched) chars += added;
    }
    return chars;
  }

  function checkRoute() {
    const route = `${location.pathname}${location.search}`;
    if (route === lastRoute) return false;
    lastRoute = route;
    if (warm) enterRebaseline(NAV_SETTLE);
    return true;
  }

  function measure() {
    settleTimer = null;
    settleSince = 0;
    if (!warm) return;
    if (checkRoute()) return;

    const now = Date.now();
    const recentlyInteracted = now - lastUserActionAt < USER_GRACE;
    if (now < rebaselineUntil || isViewing() || burstHadVisible || recentlyInteracted) {
      takeBaseline();
      cancelPending();
      resetBurst();
      return;
    }

    const current = collectChunks();
    const { fresh, chars } = diffNewChunks(current);
    const streamed = burstTicks >= 3;
    const threshold = streamed ? STREAM_GROWTH : GROWTH;

    if (chars < threshold || isUiNoise(fresh)) {
      if (chars === 0) resetBurst();
      if (!confirmTimer) return;
      // If previously queued candidates vanished, drop the pending confirmation.
      if (pendingCandidates && countPersisted(pendingCandidates, current) < (pendingStreamed ? STREAM_GROWTH : GROWTH)) {
        cancelPending();
      }
      return;
    }

    resetBurst();

    if (confirmTimer) {
      // Keep growing candidates up to date if the bot kept streaming during CONFIRM.
      pendingCandidates = fresh;
      pendingStreamed = pendingStreamed || streamed;
      return;
    }

    pendingCandidates = fresh;
    pendingStreamed = streamed;
    confirmTimer = setTimeout(() => {
      confirmTimer = null;
      const cands = pendingCandidates;
      const wasStreamed = pendingStreamed;
      pendingCandidates = null;
      pendingStreamed = false;
      if (!warm || !cands || checkRoute()) return;
      const t = Date.now();
      if (t < rebaselineUntil || isViewing() || t - lastUserActionAt < USER_GRACE) {
        takeBaseline();
        return;
      }
      const nowChunks = collectChunks();
      const persisted = countPersisted(cands, nowChunks);
      const req = wasStreamed ? STREAM_GROWTH : GROWTH;
      if (persisted >= req && !isUiNoise(cands)) {
        for (const c of nowChunks) rememberChunk(c);
        report('activity');
      } else {
        // Transient banner or toast disappeared before CONFIRM; ignore it.
      }
    }, CONFIRM);
  }

  function scheduleWarmupCheck() {
    clearTimeout(warmupTimer);
    if (warm) return;
    const now = Date.now();
    const elapsed = now - startedAt;
    const quiet = now - lastMutAt;
    if (elapsed >= MAX_WARMUP || (elapsed >= MIN_WARMUP && quiet >= WARMUP_QUIET)) {
      warm = true;
      lastRoute = `${location.pathname}${location.search}`;
      takeBaseline();
      return;
    }
    const waitMs = Math.max(25, Math.min(MAX_WARMUP - elapsed, Math.max(MIN_WARMUP - elapsed, WARMUP_QUIET - quiet)));
    warmupTimer = setTimeout(scheduleWarmupCheck, waitMs);
  }

  function onMutations(records) {
    if (checkRoute()) return;
    let relevant = false;
    for (let i = 0; i < records.length; i++) {
      if (!isInsideSkipped(records[i].target)) {
        relevant = true;
        break;
      }
    }
    if (!relevant) return;

    const now = Date.now();
    lastMutAt = now;
    if (!warm) {
      scheduleWarmupCheck();
      return;
    }
    if (now < rebaselineUntil) {
      enterRebaseline(Math.min(1500, rebaselineUntil - now + 500), true);
      return;
    }
    if (isViewing() || now - lastUserActionAt < USER_GRACE) {
      burstHadVisible = true;
      cancelPending();
    } else {
      const tickGap = Math.min(50, Math.max(10, Math.floor(SETTLE / 2)));
      if (now - lastBurstTickAt >= tickGap) {
        if (now - lastBurstTickAt > BURST_GAP) burstTicks = 0;
        burstTicks++;
        lastBurstTickAt = now;
      }
    }
    settleSince ||= now;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(measure, Math.max(0, Math.min(SETTLE, settleSince + MAX_SETTLE - now)));
  }

  function captureComposer(el) {
    if (!el) return;
    const box = el.closest?.('textarea, input, [contenteditable="true"], [contenteditable=""]');
    if (!box) return;
    const text = 'value' in box ? box.value : box.textContent;
    if (text && text.trim()) rememberText(text);
  }

  function noteUserAction(e) {
    lastUserActionAt = Date.now();
    if (e && (e.type === 'submit' || (e.type === 'keydown' && e.key === 'Enter' && !e.shiftKey))) {
      captureComposer(e.target);
    }
    if (warm && isViewing()) cancelPending();
  }

  // ---------- avatar discovery & live face mirroring ----------

  function circular(el) {
    for (let n = el, i = 0; n && i < 4; n = n.parentElement, i++) {
      const r = getComputedStyle(n).borderTopLeftRadius;
      const w = n.getBoundingClientRect().width;
      if (r.endsWith('%') ? parseFloat(r) >= 40 : parseFloat(r) >= w * 0.4) return true;
    }
    return false;
  }

  // Your own profile photo is often the only round image on a page.
  function isAccountPhoto(el) {
    const c = el.closest('a, button, [role="button"]');
    return Boolean(c) && /account|(?:sign|log).?out/i.test(`${c.getAttribute('href') || ''} ${c.getAttribute('aria-label') || ''}`);
  }

  function findAvatar() {
    const found = [...document.querySelectorAll('video, img')].filter((el) => {
      if (isAccountPhoto(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 28 && r.width <= 128 && Math.abs(r.width - r.height) <= 4 && (el.currentSrc || el.src) && circular(el);
    });
    found.sort((a, b) => (b.tagName === 'VIDEO') - (a.tagName === 'VIDEO') || a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    return found[0] || null;
  }

  function grid(cs) {
    const m = cs.backgroundSize.match(/^(\d+)% (\d+)%$/);
    if (!m || +m[1] % 100 || +m[2] % 100 || (+m[1] === 100 && +m[2] === 100)) return null;
    return { cols: +m[1] / 100, rows: +m[2] / 100 };
  }

  function findSprite() {
    const candidates = new Set(document.querySelectorAll('[style*="background-image"]'));
    for (const a of document.getAnimations()) if (a.effect && a.effect.target instanceof Element) candidates.add(a.effect.target);
    for (const el of candidates) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const ratio = r.width / r.height;
      if (r.width < 28 || r.width > 128 || ratio < 0.75 || ratio > 1.33 || !/^url\(/.test(cs.backgroundImage)) continue;
      if (grid(cs) || el.getAnimations().length) return el;
    }
    return null;
  }

  function spriteMeta(el) {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const all = el.getAnimations();
    const loops = all.filter((a) => a.effect.getTiming().iterations === Infinity);
    return {
      grid: grid(cs),
      width: Math.round(r.width),
      height: Math.round(r.height),
      backgroundSize: cs.backgroundSize,
      backgroundRepeat: cs.backgroundRepeat,
      backgroundPosition: cs.backgroundPosition,
      animations: (loops.length ? loops : all).map((a) => {
        const t = a.effect.getTiming();
        return {
          keyframes: a.effect.getKeyframes().map(({ computedOffset, ...k }) => k),
          timing: {
            duration: t.duration,
            delay: t.delay,
            easing: t.easing,
            direction: t.direction,
            fill: t.fill,
            iterations: t.iterations === Infinity ? 'Infinity' : t.iterations,
          },
        };
      }),
    };
  }

  async function scanSprite() {
    const el = findSprite();
    if (!el) return false;
    const meta = spriteMeta(el);
    const m = getComputedStyle(el).backgroundImage.match(/^url\("?(.*?)"?\)/);
    if (!m) return false;
    const url = m[1];
    const key = `${url}|${JSON.stringify(meta.grid)}|${JSON.stringify(meta.animations)}`;
    trackedAvatarEl = el;
    trackedKind = 'sprite';
    if (key === avatarSrc) return true;
    avatarSrc = key;
    try {
      const blob = await (await fetch(url)).blob();
      if (blob.size <= MAX_AVATAR) report('avatar', { kind: 'sprite', mime: blob.type, data: new Uint8Array(await blob.arrayBuffer()), meta });
    } catch { /* sheet not readable from here */ }
    return true;
  }

  // A face drawn in script: an avatar-sized canvas marked as an image, or else one
  // that sits in the page's main heading, outside the conversation. That kind can be
  // larger, since it's often mostly empty margin for a glow.
  function findFace() {
    let other = null;
    for (const c of document.querySelectorAll('canvas')) {
      const r = c.getBoundingClientRect();
      if (r.width < 28 || r.width > 200 || Math.abs(r.width - r.height) > 4) continue;
      if (r.width <= 128 && c.closest('[role="img"]')) return c;
      if (c.closest('h1') && !c.closest('[role="log"], article')) other ||= c;
    }
    return other;
  }

  // The farthest anything is drawn from the canvas center, 0 to 1. 0 means it's blank.
  function reachOf(ctx) {
    const { data } = ctx.getImageData(0, 0, FACE_SIZE, FACE_SIZE);
    const mid = (FACE_SIZE - 1) / 2;
    let reach = 0;
    for (let y = 0; y < FACE_SIZE; y += 2) {
      for (let x = 0; x < FACE_SIZE; x += 2) {
        if (data[(y * FACE_SIZE + x) * 4 + 3] > 16) reach = Math.max(reach, Math.abs(x - mid) / mid, Math.abs(y - mid) / mid);
      }
    }
    return reach;
  }

  // One still of the face as a data URL, or '' if nothing is drawn yet.
  function encodeFace(canvas) {
    if (!canvas.width || !canvas.height) return '';
    try {
      if (!faceCtx) {
        const scratch = Object.assign(document.createElement('canvas'), { width: FACE_SIZE, height: FACE_SIZE });
        faceCtx = scratch.getContext('2d', { willReadFrequently: true });
      }
      const draw = (part) => {
        const w = canvas.width * part;
        const h = canvas.height * part;
        faceCtx.clearRect(0, 0, FACE_SIZE, FACE_SIZE);
        faceCtx.drawImage(canvas, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h, 0, 0, FACE_SIZE, FACE_SIZE);
      };
      draw(1);
      const reach = reachOf(faceCtx);
      if (!reach) return '';
      // Crop the empty margin so the face fills the dot. The crop eases back in after a
      // wide pose, in steps, so it doesn't pump along with every frame.
      faceReach = Math.max(reach, faceReach * 0.995);
      const part = faceReach < FACE_FILLS ? Math.ceil(faceReach * 1.12 * 20) / 20 : 1;
      if (part < 1) draw(part);
      const webp = faceCtx.canvas.toDataURL('image/webp', 0.85);
      return webp.startsWith('data:image/webp;base64,') ? webp : faceCtx.canvas.toDataURL('image/png');
    } catch {
      return ''; // a canvas the page isn't allowed to read back
    }
  }

  function stopFaceLoop() {
    if (!faceTimer) return;
    clearInterval(faceTimer);
    faceTimer = null;
  }

  function sampleFaceOnce(canvas) {
    if (!canvas || !canvas.isConnected) return false;
    const url = encodeFace(canvas);
    if (!url || url === lastFaceUrl) return false;
    lastFaceUrl = url;
    sentInitialFace = true;
    report('avatar', { kind: 'frame', url });
    return true;
  }

  // page-world.js keeps a hidden page's animation running fast enough while we copy it.
  let pumping = false;
  function pumpFrames(on) {
    if (on === pumping) return;
    pumping = on;
    window.dispatchEvent(new Event(on ? 'bot-bubble:frames-on' : 'bot-bubble:frames-off'));
  }

  function syncFaceLoop() {
    if (faceCanvas && !faceCanvas.isConnected) faceCanvas = null;
    const run = Boolean(faceCanvas) && wantFrames;
    pumpFrames(run);
    if (!run) {
      stopFaceLoop();
      if (faceCanvas && !sentInitialFace) sampleFaceOnce(faceCanvas);
      return;
    }
    if (faceTimer) return;
    sampleFaceOnce(faceCanvas);
    faceTimer = setInterval(() => {
      if (faceCanvas?.isConnected) sampleFaceOnce(faceCanvas);
      else syncFaceLoop();
    }, FACE_INTERVAL);
  }

  async function scanAvatar() {
    // Skip the full search while the avatar we found is still attached and unchanged.
    if (faceCanvas?.isConnected) {
      syncFaceLoop();
      if (sentInitialFace) scheduleAvatarScan(15000);
      return;
    }
    // Looked for every time: a face often shows up after the page's round images.
    const face = findFace();
    if (face) {
      sawFace = true;
      faceCanvas = face;
      faceReach = 0;
      syncFaceLoop();
      if (sentInitialFace) scheduleAvatarScan(15000); // until then it hasn't drawn anything yet
      return;
    }
    if (sawFace) return;
    if (trackedAvatarEl && trackedAvatarEl.isConnected) {
      if (trackedKind === 'media') {
        const cur = trackedAvatarEl.currentSrc || trackedAvatarEl.src;
        if (cur && cur === avatarSrc) return;
      } else if (trackedKind === 'sprite') {
        return;
      }
    }

    const el = findAvatar();
    const src = el && (el.currentSrc || el.src);
    if (!el) {
      if (await scanSprite()) scheduleAvatarScan(15000);
      return;
    }
    trackedAvatarEl = el;
    trackedKind = 'media';
    scheduleAvatarScan(15000);
    if (!src || src === avatarSrc) return;
    avatarSrc = src;
    const kind = el.tagName === 'VIDEO' ? 'video' : 'img';
    try {
      const blob = await (await fetch(src)).blob();
      if (blob.size <= MAX_AVATAR) report('avatar', { kind, mime: blob.type, data: new Uint8Array(await blob.arrayBuffer()) });
    } catch {
      if (/^https?:/.test(src)) report('avatar', { kind, url: src }); // cross-origin: let the dot load it
    }
  }

  let avatarPollMs = 3000;
  function scheduleAvatarScan(ms) {
    if (ms === avatarPollMs && avatarTimer) return;
    avatarPollMs = ms;
    clearInterval(avatarTimer);
    avatarTimer = setInterval(scanAvatar, avatarPollMs);
  }

  // ---------- controller API (used by Electron preload + tests) ----------

  function setVisible(visible) {
    const next = Boolean(visible);
    if (next === hostVisible) return;
    hostVisible = next;
    cancelPending();
    resetBurst();
    if (warm) takeBaseline();
  }

  function setWantFrames(want) {
    const next = Boolean(want);
    if (next === wantFrames) return;
    wantFrames = next;
    syncFaceLoop();
  }

  function notifyResume() {
    if (warm) enterRebaseline(WAKE_SETTLE);
  }

  function destroy() {
    observer?.disconnect();
    clearTimeout(settleTimer);
    clearTimeout(confirmTimer);
    clearTimeout(warmupTimer);
    clearTimeout(rebaselineTimer);
    clearInterval(avatarTimer);
    stopFaceLoop();
    pumpFrames(false);
    clearInterval(heartbeatTimer);
    for (const ev of ['pointerdown', 'keydown', 'input', 'paste', 'wheel', 'submit']) {
      document.removeEventListener(ev, noteUserAction, true);
    }
    window.removeEventListener('popstate', onRouteEvent);
    window.removeEventListener('hashchange', onRouteEvent);
    window.removeEventListener('focus', onVisibilityFlip);
    window.removeEventListener('blur', onVisibilityFlip);
    window.removeEventListener('bot-bubble:wide-restore', onWideRestore);
    window.removeEventListener('bot-bubble:notify', onNotify);
    document.removeEventListener('visibilitychange', onVisibilityFlip);
  }

  const onRouteEvent = () => { checkRoute(); };
  const onWideRestore = () => { if (warm) enterRebaseline(2000); };
  const onNotify = () => report('activity');
  const onVisibilityFlip = () => {
    if (!hasHostVisibility) {
      if (warm) {
        cancelPending();
        resetBurst();
        takeBaseline();
      }
    }
  };

  const start = () => {
    if (!document.body) return;
    startedAt = Date.now();
    lastMutAt = startedAt;
    lastRoute = `${location.pathname}${location.search}`;
    observer = new MutationObserver(onMutations);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    for (const ev of ['pointerdown', 'keydown', 'input', 'paste', 'wheel', 'submit']) {
      document.addEventListener(ev, noteUserAction, true);
    }
    window.addEventListener('popstate', onRouteEvent);
    window.addEventListener('hashchange', onRouteEvent);
    window.addEventListener('focus', onVisibilityFlip);
    window.addEventListener('blur', onVisibilityFlip);
    window.addEventListener('bot-bubble:wide-restore', onWideRestore);
    window.addEventListener('bot-bubble:notify', onNotify);
    document.addEventListener('visibilitychange', onVisibilityFlip);

    // Wall-clock jump detector: catches system sleep/suspend even in real-browser mode.
    lastHeartbeat = Date.now();
    heartbeatTimer = setInterval(() => {
      const now = Date.now();
      if (now - lastHeartbeat > 35000) notifyResume();
      lastHeartbeat = now;
    }, 15000);

    scheduleWarmupCheck();
    scanAvatar();
    scheduleAvatarScan(3000);
  };

  if (options.startNow || document.readyState === 'complete') start();
  else window.addEventListener('load', start, { once: true });

  return { setVisible, setWantFrames, notifyResume, destroy, hasFace: () => sawFace };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports.botBubbleWatch = botBubbleWatch;
}
