const test = require('node:test');
const assert = require('node:assert/strict');
const { DOT, EXP_W, EXP_H, BIG_W, BIG_H, HEADER, PAD, inside, computeAnchor, computeLayout, monitorUnder } = require('../src/layout');

test('inside checks half-open bounding boxes', () => {
  const b = { x: 100, y: 200, width: 500, height: 400 };
  assert.equal(inside({ x: 100, y: 200 }, b), true);
  assert.equal(inside({ x: 599, y: 599 }, b), true);
  assert.equal(inside({ x: 600, y: 300 }, b), false);
  assert.equal(inside({ x: 99, y: 300 }, b), false);
});

test('computeAnchor chooses roomier side and floors fractional HiDPI rooms', () => {
  const mon = { x: 0, y: 0, width: 2560 / 1.5, height: 1440 / 1.5 }; // fractional width
  const a = computeAnchor({ x: 1500, y: 800 }, mon);
  assert.equal(a.h, 'right');
  assert.equal(a.v, 'bottom');
  assert.equal(Number.isInteger(a.room), true);
  assert.equal(Number.isInteger(a.roomX), true);
});

test('computeLayout collapsed returns exact DOT box with rounded coordinates', () => {
  const l = computeLayout({
    pos: { x: 100.4, y: 200.6 },
    expanded: false,
    anchor: { h: 'right', v: 'bottom', room: 900, roomX: 1200 },
    large: false,
    showTabs: true,
    outside: false,
  });
  assert.deepEqual(l.win, { x: 100, y: 201, width: DOT, height: DOT });
  assert.deepEqual(l.dot, { x: 0, y: 0, size: DOT });
});

test('computeLayout expanded keeps dot anchored and clamps large mode to screen room', () => {
  const pos = { x: 700, y: 650 };
  const anchor = { h: 'right', v: 'bottom', room: 722, roomX: 772 };
  const l = computeLayout({ pos, expanded: true, anchor, large: true, showTabs: true, outside: false });

  // Clamped width to roomX (772 < BIG_W) and all dimensions integer.
  assert.equal(l.win.width, 772);
  assert.equal(l.win.x + l.dot.x, pos.x);
  assert.equal(l.win.y + l.dot.y, pos.y);
  for (const k of ['x', 'y', 'width', 'height']) {
    assert.equal(Number.isInteger(l.win[k]), true);
    assert.equal(Number.isInteger(l.card[k]), true);
  }
  assert.ok(l.card.height <= BIG_H);
});

test('computeLayout external compact stops window at pill and exports browser bounds', () => {
  const pos = { x: 20, y: 20 };
  const anchor = { h: 'left', v: 'top', room: 1000, roomX: 1900 };
  const l = computeLayout({ pos, expanded: true, anchor, large: false, showTabs: true, outside: true });

  assert.equal(l.compact, true);
  assert.equal(l.card, null);
  assert.equal(l.win.width, EXP_W);
  assert.equal(l.win.height, DOT + HEADER);
  assert.equal(l.dot.x, 0);
  assert.equal(l.dot.y, 0);
  assert.equal(l.browser.width, EXP_W - 2 * PAD);
  assert.equal(l.browser.height, EXP_H - DOT - HEADER - PAD);
  assert.equal(l.browser.right, false);
  assert.equal(l.browser.bottom, false);
});

test('a dot dropped partly over an edge stays put; only one nobody can see is lost', () => {
  const left = { x: 0, y: 0, width: 1920, height: 1080 };
  const right = { x: 1920, y: 0, width: 1920, height: 1080 };
  assert.equal(monitorUnder({ x: 1800, y: 500 }, [left, right]), left);
  assert.equal(monitorUnder({ x: 2000, y: 500 }, [left, right]), right);
  assert.equal(monitorUnder({ x: 500, y: 1050 }, [left, right]), left, 'center below the bottom edge');
  assert.equal(monitorUnder({ x: 2000, y: 500 }, [left]), undefined, 'its monitor was unplugged');
  // macOS and Windows: the usable area stops at the dock or taskbar, the screen does not.
  const docked = { x: 0, y: 0, width: 1920, height: 990, screen: left };
  assert.equal(monitorUnder({ x: 500, y: 1000 }, [docked]), docked, 'dropped on the dock');
});
