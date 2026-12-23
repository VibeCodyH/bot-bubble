const test = require('node:test');
const assert = require('node:assert/strict');
const { logicalRect } = require('../src/hyprland');
const { createCursorWatch } = require('../src/cursor-watch');

test('a monitor turned on its side has its width and height swapped', () => {
  const m = { x: 0, y: 0, width: 2560, height: 1440, scale: 1, focused: true };
  assert.deepEqual(logicalRect({ ...m, transform: 1 }), { x: 0, y: 0, width: 1440, height: 2560, focused: true });
  assert.deepEqual(logicalRect({ ...m, transform: 2, scale: 2 }), { x: 0, y: 0, width: 1280, height: 720, focused: true });
});

test('updates while the cursor is being asked for never start a second loop', async () => {
  let asked = 0;
  const watch = createCursorWatch({
    cursor: async () => { asked++; await new Promise((r) => { setTimeout(r, 40); }); return { x: asked, y: 0 }; },
    center: () => ({ x: 0, y: 0 }),
    onMove() {},
  });
  const nagging = setInterval(() => watch.update(), 10); // every state change calls this
  await new Promise((r) => { setTimeout(r, 1200); });
  clearInterval(nagging);
  watch.stop();
  assert.ok(asked <= 9, `asked ${asked} times in 1.2 s at one question per 140 ms`);
  const before = asked;
  await new Promise((r) => { setTimeout(r, 250); });
  assert.equal(asked, before);
});
