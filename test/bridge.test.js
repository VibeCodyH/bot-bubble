const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { startBridge } = require('../src/bridge');

function post(port, urlPath, headers, body = '{}') {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: 'POST', headers }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve(res.statusCode === 200 ? JSON.parse(text) : res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('bridge enforces token auth, handles bad encoding, and dispatches valid reports', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-bridge-'));
  const seen = [];
  const bridge = await startBridge(dir, {
    activity: (id) => seen.push(['activity', id]),
    avatar: (id, payload) => seen.push(['avatar', id, payload]),
    status: (id) => ({ frames: id === 'dots' }),
  });
  try {
    // Reject missing/wrong token
    assert.equal(await post(bridge.port, '/activity/dots', {}), 404);
    assert.equal(await post(bridge.port, '/activity/dots', { 'x-bot-bubble': 'wrong' }), 404);

    // Reject malformed percent-encoding cleanly (400 instead of throwing)
    assert.equal(await post(bridge.port, '/activity/%E0%A4%A', { 'x-bot-bubble': bridge.token }), 400);

    // Accept valid reports, and answer each with that bot's status
    assert.deepEqual(await post(bridge.port, '/activity/dots', { 'x-bot-bubble': bridge.token }), { frames: true });
    assert.deepEqual(
      await post(bridge.port, '/avatar/dots', { 'x-bot-bubble': bridge.token }, JSON.stringify({ kind: 'img', url: 'https://example.com/a.png' })),
      { frames: true },
    );
    assert.deepEqual(await post(bridge.port, '/status/muse', { 'x-bot-bubble': bridge.token }), { frames: false });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(seen, [
      ['activity', 'dots'],
      ['avatar', 'dots', { kind: 'img', url: 'https://example.com/a.png' }],
    ]);
  } finally {
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
