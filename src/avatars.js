// Avatar storage, hashing, and provider avatar resolution.
// Skips redundant disk writes when a mirrored media's SHA-1 hash is unchanged,
// and throttles startup still writes for live canvas faces.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { isGrokBot, grokWebAgent, drawsGrok } = require('./grok-monitor');

const AVATAR_KINDS = new Set(['video', 'img', 'sprite', 'frame']);
const MAX_FRAME = 512 * 1024;
const FRAME_SAVE_MS = 30000;
const FRAME_DATA_URL = /^data:image\/(png|webp);base64,/;

function hashOf(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12);
}

function createAvatarStore(dataDir) {
  const avatarDir = path.join(dataDir, 'avatars');
  const botAvatars = new Map();  // provider id -> { kind, url, meta?, hash? }
  const savedHashes = new Map(); // provider id -> last written disk hash
  const frameSaves = new Map();  // provider id -> timer

  for (const f of fs.existsSync(avatarDir) ? fs.readdirSync(avatarDir) : []) {
    const m = f.match(/^(.+)\.(video|img|sprite)\.([0-9a-f]{12})$/);
    if (!m) continue;
    let meta;
    if (m[2] === 'sprite') {
      try { meta = JSON.parse(fs.readFileSync(path.join(avatarDir, `${f}.json`), 'utf8')); } catch { continue; }
    }
    botAvatars.set(m[1], { kind: m[2], url: pathToFileURL(path.join(avatarDir, f)).href, meta, hash: m[3] });
    savedHashes.set(m[1], m[3]);
  }

  function writeBinary(id, kind, buf, meta) {
    const hash = hashOf(buf);
    const name = `${id}.${kind}.${hash}`;
    const file = path.join(avatarDir, name);
    const existing = botAvatars.get(id);
    if (existing && existing.kind === kind && existing.hash === hash && fs.existsSync(file)) {
      if (kind !== 'sprite' || JSON.stringify(existing.meta) === JSON.stringify(meta)) {
        return false; // byte-for-byte identical, skip disk I/O
      }
    }
    fs.mkdirSync(avatarDir, { recursive: true });
    for (const f of fs.readdirSync(avatarDir)) {
      if (f.startsWith(`${id}.`) && f !== name && f !== `${name}.json`) {
        fs.rmSync(path.join(avatarDir, f), { force: true });
      }
    }
    if (!fs.existsSync(file)) fs.writeFileSync(file, buf);
    if (kind === 'sprite') fs.writeFileSync(`${file}.json`, JSON.stringify(meta));
    savedHashes.set(id, hash);
    if (kind !== 'frame') {
      botAvatars.set(id, { kind, url: pathToFileURL(file).href, meta, hash });
    }
    return true;
  }

  function flushFrame(id) {
    const current = botAvatars.get(id);
    if (!current || current.kind !== 'frame') return;
    const b64 = current.url.split(',')[1] || '';
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) return;
    const hash = hashOf(buf);
    if (savedHashes.get(id) === hash) return;
    const name = `${id}.img.${hash}`;
    fs.mkdirSync(avatarDir, { recursive: true });
    for (const f of fs.readdirSync(avatarDir)) {
      if (f.startsWith(`${id}.`) && f !== name) fs.rmSync(path.join(avatarDir, f), { force: true });
    }
    fs.writeFileSync(path.join(avatarDir, name), buf);
    savedHashes.set(id, hash);
  }

  // Returns { changed, kind, prevKind, url } so main can route frames vs full broadcasts.
  function save(id, { kind, data, url, meta }) {
    if (!AVATAR_KINDS.has(kind)) return { changed: false };
    const before = botAvatars.get(id);

    // Live face frame: keep latest in memory; persist a startup still lazily.
    if (kind === 'frame') {
      if (typeof url !== 'string' || url.length > MAX_FRAME || !FRAME_DATA_URL.test(url)) return { changed: false };
      if (before?.kind === 'frame' && before.url === url) return { changed: false };
      botAvatars.set(id, { kind, url });
      if (!frameSaves.has(id)) {
        const delay = savedHashes.has(id) ? FRAME_SAVE_MS : 2000;
        const timer = setTimeout(() => {
          frameSaves.delete(id);
          flushFrame(id);
        }, delay);
        timer.unref?.();
        frameSaves.set(id, timer);
      }
      return { changed: true, kind, prevKind: before?.kind, url };
    }

    if (url) {
      if (!/^https:\/\//.test(url) || kind === 'sprite') return { changed: false };
      if (before?.kind === kind && before.url === url) return { changed: false };
      botAvatars.set(id, { kind, url });
      return { changed: true, kind, prevKind: before?.kind, url };
    }

    if (!data || (kind === 'sprite' && !meta)) return { changed: false };
    const buf = Buffer.from(data);
    const wrote = writeBinary(id, kind, buf, meta);
    const now = botAvatars.get(id);
    return { changed: wrote || now?.url !== before?.url, kind, prevKind: before?.kind, url: now?.url };
  }

  function clear(id) {
    const timer = frameSaves.get(id);
    if (timer) {
      clearTimeout(timer);
      frameSaves.delete(id);
    }
    botAvatars.delete(id);
    savedHashes.delete(id);
    if (fs.existsSync(avatarDir)) {
      for (const f of fs.readdirSync(avatarDir)) {
        if (f.startsWith(`${id}.`)) fs.rmSync(path.join(avatarDir, f), { force: true });
      }
    }
  }

  function avatarUrl(p) {
    for (const c of [].concat(p.avatar || [])) {
      for (const f of [c, `/run/host${c}`]) if (fs.existsSync(f)) return pathToFileURL(f).href;
    }
    return '';
  }

  function forProvider(p, { grokLook = null, grokWorking = false } = {}) {
    if (!p) return null;
    const mode = p.avatarMode || (p.type === 'web' || isGrokBot(p) ? 'bot' : 'custom');
    if (mode === 'bot' && isGrokBot(p)) {
      return { kind: 'grok', shape: grokLook?.shape, color: grokLook?.color, working: grokWorking };
    }
    if (mode === 'bot' && drawsGrok(p)) {
      const id = grokWebAgent(p);
      const look = id ? grokLook?.looks[id] : grokLook;
      return { kind: 'grok', shape: look?.shape, color: look?.color, working: false };
    }
    if (mode === 'bot' && botAvatars.has(p.id)) {
      const av = botAvatars.get(p.id);
      return av.meta ? { kind: av.kind, url: av.url, meta: av.meta } : { kind: av.kind, url: av.url };
    }
    const url = avatarUrl(p);
    return url ? { kind: 'img', url } : null;
  }

  function stop() {
    for (const [id, timer] of frameSaves) {
      clearTimeout(timer);
      flushFrame(id);
    }
    frameSaves.clear();
  }

  return {
    save,
    clear,
    forProvider,
    stop,
    get: (id) => botAvatars.get(id),
    has: (id) => botAvatars.has(id),
  };
}

module.exports = { createAvatarStore };
