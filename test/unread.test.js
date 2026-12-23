const test = require('node:test');
const assert = require('node:assert/strict');
const { createUnreadTracker, parseTitleCount } = require('../src/unread');

test('parseTitleCount extracts leading numeric badges only', () => {
  assert.equal(parseTitleCount('(3) Muse'), 3);
  assert.equal(parseTitleCount('(0) Dots'), 0);
  assert.equal(parseTitleCount('ChatGPT (2)'), 0);
  assert.equal(parseTitleCount(''), 0);
});

test('mark ignores disabled or currently visible bots', () => {
  const u = createUnreadTracker();
  assert.equal(u.mark('grok', { enabled: false, visible: false }), false);
  assert.equal(u.mark('muse', { enabled: true, visible: true }), false);
  assert.equal(u.mark('muse', { enabled: true, visible: false }), true);
  assert.equal(u.mark('muse', { enabled: true, visible: false }), false); // idempotent
  assert.equal(u.isUnread('muse'), true);
});

test('prune removes unread badges when a bot is disabled (prevents permanent ghost alert)', () => {
  const u = createUnreadTracker();
  u.mark('dots', { enabled: true, visible: false });
  u.mark('muse', { enabled: true, visible: false });
  assert.equal(u.any(['dots', 'muse']), true);

  // User disables "dots" in Settings.
  assert.equal(u.prune(['muse']), true);
  assert.equal(u.isUnread('dots'), false);
  assert.deepEqual(u.snapshot(['muse']), { muse: true });

  // User disables "muse" too -> no ghost badge left behind.
  assert.equal(u.prune([]), true);
  assert.equal(u.any(['dots', 'muse']), false);
});

test('onTitleUpdate ignores initial load badges, (0), and decreasing counts, but catches increases', () => {
  const u = createUnreadTracker();

  // Before did-finish-load, title badges must not fire ghost alerts.
  assert.equal(u.onTitleUpdate('muse', '(2) Muse', { enabled: true, visible: false }), false);
  assert.equal(u.isUnread('muse'), false);

  // Load finishes with "(2) Muse" already present -> recorded as baseline, not unread.
  u.markTitleReady('muse', '(2) Muse');
  assert.equal(u.onTitleUpdate('muse', '(2) Muse', { enabled: true, visible: false }), false);

  // Count drops to (1) (read on phone) -> NOT a new reply.
  assert.equal(u.onTitleUpdate('muse', '(1) Muse', { enabled: true, visible: false }), false);

  // Count drops to (0) -> NOT a new reply.
  assert.equal(u.onTitleUpdate('muse', '(0) Muse', { enabled: true, visible: false }), false);

  // Count rises to (1) -> genuine new reply!
  assert.equal(u.onTitleUpdate('muse', '(1) Muse', { enabled: true, visible: false }), true);
  assert.equal(u.isUnread('muse'), true);

  // Clear after viewing, then count rises (1) -> (2) -> genuine new reply!
  u.clear('muse');
  assert.equal(u.onTitleUpdate('muse', '(2) Muse', { enabled: true, visible: false }), true);
});

test('resetView suppresses stale title badges across page reloads', () => {
  const u = createUnreadTracker();
  u.markTitleReady('duet', 'Claude Duet');
  u.resetView('duet');
  assert.equal(u.onTitleUpdate('duet', '(1) Claude Duet', { enabled: true, visible: false }), false);
  u.markTitleReady('duet', '(1) Claude Duet');
  assert.equal(u.onTitleUpdate('duet', '(1) Claude Duet', { enabled: true, visible: false }), false);
  assert.equal(u.onTitleUpdate('duet', '(2) Claude Duet', { enabled: true, visible: false }), true);
});
