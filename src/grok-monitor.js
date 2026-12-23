// Grok Bot avatar look & activity monitor.
// Grok Bot draws its mark in code, so we read the active agent's body shape and
// color from its local persistence folder and estimate whether it's busy without
// blocking the main thread.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const GROK_BUSY = {
  pollMs: 2000,
  idleScanMs: 10000, // back off /proc discovery when grok-bot isn't running
  share: 0.06,
  holdMs: 6000,
  chatHoldMs: 8000,
};

const isGrokBot = (p) => p?.type === 'app' && path.basename(p.command?.[0] || '') === 'grok-bot';

// A Grok Bot on grok.com: /bot/<agent id>, or '' for /bot (whichever Bot you open).
// Its page has no avatar image to mirror, only your profile photo.
const grokWebAgent = (p) => {
  const m = p?.type === 'web' && (p.url || '').match(/^https:\/\/grok\.com\/bot(?:\/([\w-]+))?\/?$/i);
  return m ? m[1] || '' : null;
};

const drawsGrok = (p) => isGrokBot(p) || grokWebAgent(p) !== null;

function base32(s) {
  const abc = 'abcdefghijklmnopqrstuvwxyz234567';
  const out = [];
  let bits = 0;
  let val = 0;
  for (const c of s) {
    const i = abc.indexOf(c);
    if (i < 0) return '';
    val = ((val << 5) | i) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((val >> bits) & 0xff);
    }
  }
  return Buffer.from(out).toString('utf8');
}

function readGrokLook(storeDir) {
  const slices = new Map(); // account prefix -> { roster, agent, mtime }
  let files = [];
  try { files = fs.readdirSync(storeDir); } catch { return null; }
  for (const f of files) {
    const m = base32(f.replace(/\.blob$/, '')).match(/^(.*)\.(roster\.last-roster|selection\.last-agent)$/);
    if (!m) continue;
    const file = path.join(storeDir, f);
    const s = slices.get(m[1]) || {};
    s[m[2] === 'roster.last-roster' ? 'roster' : 'agent'] = file;
    if (m[2] === 'roster.last-roster') {
      try { s.mtime = fs.statSync(file).mtimeMs; } catch { /* gone mid-read */ }
    }
    slices.set(m[1], s);
  }
  // Several accounts can be cached; the one whose roster changed last is in use.
  const s = [...slices.values()].filter((x) => x.roster).sort((a, b) => (b.mtime || 0) - (a.mtime || 0))[0];
  if (!s) return null;
  try {
    const rows = JSON.parse(fs.readFileSync(s.roster, 'utf8')).value?.rows || [];
    let id = null;
    try { id = JSON.parse(fs.readFileSync(s.agent, 'utf8')).value?.agentId; } catch { /* no agent opened yet */ }
    const look = (r) => ({ shape: String(r.avatarShape || ''), color: String(r.avatarColor || '') });
    const row = rows.find((r) => r.id === id) || rows[0];
    return row
      ? { ...look(row), agent: String(row.id), looks: Object.fromEntries(rows.map((r) => [String(r.id), look(r)])) }
      : null;
  } catch { return null; }
}

// Async /proc scan: pre-filters with the tiny /proc/<pid>/comm file first so we
// only open cmdline for actual grok-bot processes instead of every PID on Linux.
async function findGrokRenderers() {
  let entries;
  try { entries = await fsp.readdir('/proc'); } catch { return []; }
  const pids = [];
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    let comm = '';
    try { comm = (await fsp.readFile(`/proc/${pid}/comm`, 'utf8')).trim(); } catch { continue; }
    if (comm !== 'grok-bot') continue;
    let cmd = '';
    try { cmd = await fsp.readFile(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
    if (path.basename(cmd.split('\0')[0].split(' --')[0]) === 'grok-bot' && cmd.includes('--type=renderer')) {
      pids.push(pid);
    }
  }
  return pids;
}

async function readCpuTicks(pid) {
  const stat = await fsp.readFile(`/proc/${pid}/stat`, 'utf8');
  // utime and stime, fields 14 and 15; the name before them can hold spaces.
  const f = stat.split(')').pop().trim().split(' ');
  return Number(f[11]) + Number(f[12]);
}

function createGrokMonitor({ storeDir, isActive, onLookChange, onWorkingChange }) {
  let look = readGrokLook(storeDir);
  let working = false;
  let cpuAt = 0;
  let chatAt = 0;
  let pids = [];
  let lastSample = null;
  let lastScanAt = 0;
  let polling = false;
  let stopped = false;
  let pollTimer = null;
  let rosterTimer = null;
  let watcher = null;

  function refreshWorking() {
    const now = Date.now();
    const next = now - cpuAt < GROK_BUSY.holdMs || now - chatAt < GROK_BUSY.chatHoldMs;
    if (next !== working) {
      working = next;
      onWorkingChange?.(working);
    }
  }

  async function tick() {
    if (stopped || polling) return;
    if (!isActive()) {
      if (working) {
        cpuAt = 0;
        chatAt = 0;
        refreshWorking();
      }
      pids = [];
      lastSample = null;
      return;
    }
    polling = true;
    try {
      if (process.platform === 'linux') {
        const now = Date.now();
        if (!pids.length && now - lastScanAt >= GROK_BUSY.idleScanMs) {
          lastScanAt = now;
          pids = await findGrokRenderers();
        }
        if (pids.length) {
          let ticks = 0;
          try {
            for (const pid of pids) ticks += await readCpuTicks(pid);
          } catch {
            // A renderer exited; rediscover on a later pass.
            pids = [];
            lastSample = null;
            lastScanAt = 0;
          }
          if (pids.length) {
            const sampleAt = Date.now();
            if (lastSample && ticks - lastSample.ticks > GROK_BUSY.share * 100 * ((sampleAt - lastSample.at) / 1000)) {
              cpuAt = sampleAt;
            }
            lastSample = { ticks, at: sampleAt };
          }
        }
      }
      refreshWorking();
    } finally {
      polling = false;
    }
  }

  function start() {
    pollTimer = setInterval(tick, GROK_BUSY.pollMs);
    pollTimer.unref?.();

    const updateRoster = () => {
      if (stopped) return;
      const next = readGrokLook(storeDir);
      if (JSON.stringify(next) === JSON.stringify(look)) return;
      look = next;
      onLookChange?.(look);
    };

    try {
      let pickedAt = 0;
      watcher = fs.watch(storeDir, (_e, f) => {
        const name = f ? base32(f.replace(/\.blob.*$/, '')) : '';
        if (name.endsWith('.selection.last-agent')) {
          pickedAt = Date.now();
        } else if (look?.agent && name.includes(`.transcript.replicas.${look.agent}`) && Date.now() - pickedAt > 3000) {
          chatAt = Date.now();
          lastScanAt = 0; // grok-bot is clearly running; pick up its renderers promptly
          refreshWorking();
        }
        clearTimeout(rosterTimer);
        rosterTimer = setTimeout(updateRoster, 500);
      });
    } catch { /* Grok Bot isn't installed or hasn't run yet */ }
  }

  function nudgeScan() {
    lastScanAt = 0;
  }

  function stop() {
    stopped = true;
    clearInterval(pollTimer);
    clearTimeout(rosterTimer);
    try { watcher?.close(); } catch { /* ignore */ }
    pollTimer = null;
    rosterTimer = null;
    watcher = null;
  }

  return {
    start,
    stop,
    nudgeScan,
    get look() { return look; },
    get working() { return working; },
  };
}

module.exports = {
  GROK_BUSY,
  isGrokBot,
  grokWebAgent,
  drawsGrok,
  base32,
  readGrokLook,
  createGrokMonitor,
};
