const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAvatarStore } = require('../src/avatars');
const { base32, isGrokBot, grokWebAgent, drawsGrok } = require('../src/grok-monitor');

test('createAvatarStore deduplicates identical media bytes and clears disk files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-av-'));
  try {
    const store = createAvatarStore(dir);
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const r1 = store.save('muse', { kind: 'video', data: bytes });
    assert.equal(r1.changed, true);

    // Saving identical bytes again (e.g. rotated signed CDN URL) must be a no-op.
    const r2 = store.save('muse', { kind: 'video', data: bytes });
    assert.equal(r2.changed, false);

    // Live frame accepts webp and png, rejects bad schemes.
    const bad = store.save('duet', { kind: 'frame', url: 'javascript:alert(1)' });
    assert.equal(bad.changed, false);
    const ok = store.save('duet', { kind: 'frame', url: 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=' });
    assert.equal(ok.changed, true);

    store.clear('muse');
    assert.equal(store.has('muse'), false);
    assert.equal(fs.readdirSync(path.join(dir, 'avatars')).some((f) => f.startsWith('muse.')), false);
    store.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('grok-monitor helpers identify grok providers and decode base32 slice names', () => {
  assert.equal(base32('mzxw6ytboi'), 'foobar');
  assert.equal(isGrokBot({ type: 'app', command: ['/usr/bin/grok-bot'] }), true);
  assert.equal(isGrokBot({ type: 'web', url: 'https://grok.com/bot' }), false);
  assert.equal(grokWebAgent({ type: 'web', url: 'https://grok.com/bot' }), '');
  assert.equal(grokWebAgent({ type: 'web', url: 'https://grok.com/bot/abc-123' }), 'abc-123');
  assert.equal(grokWebAgent({ type: 'web', url: 'https://grok.com' }), null);
  assert.equal(drawsGrok({ type: 'web', url: 'https://grok.com/bot/abc-123' }), true);
});
