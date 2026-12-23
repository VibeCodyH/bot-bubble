// Follows the cursor anywhere on screen, for avatars that turn toward it.
// center(): the dot's center while its avatar wants the cursor, or null to rest.
const MOVING_MS = 100;
const STILL_MS = 350; // it hasn't moved for a while, so ask less often
const STILL_AFTER_MS = 2000;

function createCursorWatch({ cursor, center, onMove }) {
  let loop = null; // the current run; one that was stopped mid-question sees it changed
  let last = null;
  let movedAt = 0;

  function schedule(run, ms) {
    run.timer = setTimeout(() => poll(run), ms);
    run.timer.unref?.();
  }

  async function poll(run) {
    const c = await cursor().catch(() => null);
    if (loop !== run) return;
    const at = center(); // the dot may have moved, or changed bots, while we asked
    if (!at) { loop = null; return; }
    if (c) {
      const dx = Math.round(c.x - at.x);
      const dy = Math.round(c.y - at.y);
      if (!last || dx !== last.dx || dy !== last.dy) {
        last = { dx, dy };
        movedAt = Date.now();
        onMove(last);
      }
    }
    schedule(run, Date.now() - movedAt < STILL_AFTER_MS ? MOVING_MS : STILL_MS);
  }

  function stop() {
    clearTimeout(loop?.timer);
    loop = null;
  }

  // Call whenever what's on the dot may have changed.
  function update() {
    if (!center()) stop();
    else if (!loop) schedule(loop = {}, MOVING_MS);
  }

  return { update, stop };
}

module.exports = { createCursorWatch };
