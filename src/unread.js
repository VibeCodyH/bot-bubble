// Unread state tracker for all bots. Prevents ghost alerts from disabled bots,
// title counters that stay flat or decrease (or equal 0), and initial page loads.

function parseTitleCount(title) {
  const m = String(title || '').match(/^\((\d+)\)/);
  return m ? Number(m[1]) : 0;
}

function createUnreadTracker() {
  const flags = {};            // provider id -> true
  const titleCounts = new Map(); // provider id -> last seen leading (N) count
  const titleReady = new Set();  // provider ids that finished initial load

  function mark(id, { enabled = true, visible = false } = {}) {
    if (!id || !enabled || visible || flags[id]) return false;
    flags[id] = true;
    return true;
  }

  function clear(id) {
    if (!flags[id]) return false;
    delete flags[id];
    return true;
  }

  function clearAll() {
    const keys = Object.keys(flags);
    if (!keys.length) return false;
    for (const k of keys) delete flags[k];
    return true;
  }

  function resetView(id) {
    titleCounts.delete(id);
    titleReady.delete(id);
  }

  function markTitleReady(id, initialTitle = '') {
    titleCounts.set(id, parseTitleCount(initialTitle));
    titleReady.add(id);
  }

  // Only count a leading "(N)" title badge when the count strictly increases
  // above what we've already seen after load — never on "(0)", never on a
  // stale "(1)" present at load, and never when a count drops from (2) to (1).
  function onTitleUpdate(id, title, { enabled = true, visible = false } = {}) {
    const count = parseTitleCount(title);
    if (!titleReady.has(id)) {
      titleCounts.set(id, count);
      return false;
    }
    const prev = titleCounts.get(id) ?? 0;
    titleCounts.set(id, count);
    if (count > 0 && count > prev) return mark(id, { enabled, visible });
    return false;
  }

  // Drop unread flags for bots that were removed OR disabled in Settings.
  function prune(enabledIds) {
    const keep = new Set(enabledIds);
    let changed = false;
    for (const id of Object.keys(flags)) {
      if (!keep.has(id)) {
        delete flags[id];
        changed = true;
      }
    }
    for (const id of [...titleCounts.keys()]) {
      if (!keep.has(id)) resetView(id);
    }
    return changed;
  }

  function snapshot(enabledIds) {
    const out = {};
    for (const id of enabledIds) if (flags[id]) out[id] = true;
    return out;
  }

  function unreadList(enabledProviders) {
    return enabledProviders.filter((p) => Boolean(flags[p.id]));
  }

  return {
    mark,
    clear,
    clearAll,
    resetView,
    markTitleReady,
    onTitleUpdate,
    prune,
    snapshot,
    unreadList,
    any: (enabledIds) => enabledIds.some((id) => Boolean(flags[id])),
    isUnread: (id) => Boolean(flags[id]),
  };
}

module.exports = { createUnreadTracker, parseTitleCount };
