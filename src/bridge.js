// Loopback endpoint the real-browser extension reports to. Port and token are
// kept in bridge.json so an already-running browser keeps working across restarts.
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const MAX_BODY = 8 * 1024 * 1024;
const REQ_TIMEOUT_MS = 10000;

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port); });
  });
}

// handlers: { activity(id), avatar(id, payload), escape(id), status(id) }. Every report
// is answered with status(id), since the extension can't be reached any other way.
async function startBridge(dataDir, handlers) {
  const file = path.join(dataDir, 'bridge.json');
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
  let token = saved.token || crypto.randomBytes(24).toString('hex');
  const validToken = (t) => {
    const got = Buffer.from(String(t || ''));
    const expected = Buffer.from(token);
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  };

  const server = http.createServer((req, res) => {
    req.setTimeout(REQ_TIMEOUT_MS, () => {
      if (!res.headersSent) res.writeHead(408).end();
      req.destroy();
    });
    const m = (req.url || '').match(/^\/(activity|avatar|escape|status)\/([^/?]+)$/);
    const ok = req.method === 'POST' && m && validToken(req.headers['x-bot-bubble']);
    if (!ok) { res.writeHead(404).end(); return; }
    let botId;
    try {
      botId = decodeURIComponent(m[2]);
    } catch {
      res.writeHead(400).end();
      return;
    }
    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on('data', (c) => {
      if (tooBig) return;
      size += c.length;
      if (size > MAX_BODY) {
        tooBig = true;
        if (!res.headersSent) res.writeHead(413).end();
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return;
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (m[1] !== 'status') handlers[m[1]]?.(botId, payload);
      } catch (e) { console.error(`bridge: ${e.message}`); }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(handlers.status?.(botId) || {}));
    });
  });

  let port;
  try {
    port = await listen(server, saved.port || 0);
  } catch {
    // Something else holds our old port and may have collected the token from a
    // still-running extension, so start over with a new one.
    port = await listen(server, 0);
    token = crypto.randomBytes(24).toString('hex');
  }
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ port, token }), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return {
    port,
    token,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

module.exports = { startBridge };
