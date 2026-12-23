const $ = (id) => document.getElementById(id);
const api = window.dot;
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
let state = null;
const pendingByProvider = new Map(); // provider id -> attachment paths for next cli message
let shownMessages = '';
let renderedTabsKey = '';
let wasExpanded = false;

const pendingFiles = (id = state?.provider) => {
  if (!id) return [];
  if (!pendingByProvider.has(id)) pendingByProvider.set(id, []);
  return pendingByProvider.get(id);
};

function render(s) {
  const justOpened = !wasExpanded && s.expanded;
  wasExpanded = s.expanded;
  state = s;
  const { layout } = s;

  document.body.className = [
    `h-${s.anchor.h}`,
    `v-${s.anchor.v}`,
    `t-${s.type}`,
    s.expanded ? 'expanded' : '',
    layout.compact ? 'compact' : '',
    layout.tabs ? 'tabs' : '',
  ].filter(Boolean).join(' ');

  const inset = (layout.dot.size - 56) / 2;
  Object.assign($('dot').style, { left: `${layout.dot.x + inset}px`, top: `${layout.dot.y + inset}px` });
  $('dot').title = s.unreadNames?.length
    ? `${s.dot.label} · Unread: ${s.unreadNames.join(', ')}`
    : s.dot.label;
  $('glyph').style.display = renderAvatar($('dot'), s.dot.avatar) ? 'none' : '';
  $('badge').hidden = !s.unread;
  $('locked').hidden = !s.locked;

  const box = (el, r) => {
    const wasHidden = el.hidden;
    el.hidden = !r;
    if (r) {
      Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px` });
      if (justOpened || wasHidden) {
        // Restart CSS open bloom cleanly even when re-opening mid-close.
        el.classList.remove('bloom');
        void el.offsetWidth;
        el.classList.add('bloom');
      }
    } else {
      el.classList.remove('bloom');
    }
  };
  box($('card'), s.expanded && layout.card);
  box($('pill'), s.expanded && layout.pill);
  if (!s.expanded) return;

  if (layout.pill) {
    renderTabs(s);
    $('reload').hidden = s.type !== 'web' || layout.compact;
    $('size-grow').hidden = s.large;
    $('size-shrink').hidden = !s.large;
    $('size').title = s.large ? 'Make the window smaller' : 'Make the window bigger';
  }
  if (s.type === 'web') $('web-hint').textContent = s.hint;
  if (s.type === 'app') {
    const av = s.avatar;
    $('app-avatar').hidden = !av || av.kind !== 'img';
    if (av?.kind === 'img') $('app-avatar').src = av.url;
    $('app-name').textContent = s.label;
    $('app-name2').textContent = s.label;
  }
  if (s.type === 'cli') {
    renderChat(s);
    renderPending();
  }
}

// Diff tabs in place so state broadcasts never destroy buttons mid-click or kill CSS transitions.
function renderTabs(s) {
  const tabsEl = $('tabs');
  const key = s.providers.map((p) => `${p.id}:${p.label}`).join('\0');
  if (key !== renderedTabsKey) {
    renderedTabsKey = key;
    tabsEl.replaceChildren(...s.providers.map((p) => {
      const b = document.createElement('button');
      b.dataset.id = p.id;
      b.textContent = p.label;
      b.title = p.label;
      b.onclick = () => api.setProvider(p.id);
      return b;
    }));
  }
  let activeBtn = null;
  for (const b of tabsEl.children) {
    const on = b.dataset.id === s.provider;
    b.classList.toggle('on', on);
    b.classList.toggle('unread', Boolean(s.unreadBy[b.dataset.id]));
    if (on) activeBtn = b;
  }
  activeBtn?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
}

// ---------- cli chat ----------

const esc = (t) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const inline = (t) => t
  .replace(/`([^`]+)`/g, '<code>$1</code>')
  .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
  .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '$1 ($2)');

// Small, safe markdown: everything is escaped first, then a few constructs are re-allowed.
function markdown(text) {
  const out = [];
  esc(text).split(/```[^\n]*\n?([\s\S]*?)```/g).forEach((chunk, i) => {
    if (i % 2) { out.push(`<pre><code>${chunk}</code></pre>`); return; }
    for (const block of chunk.split(/\n{2,}/)) {
      const ls = block.split('\n').filter((l) => l.trim());
      if (!ls.length) continue;
      if (ls.every((l) => /^\s*([-*]|\d+\.)\s/.test(l))) {
        out.push(`<ul>${ls.map((l) => `<li>${inline(l.replace(/^\s*([-*]|\d+\.)\s/, ''))}</li>`).join('')}</ul>`);
      } else {
        out.push(`<p>${ls.map(inline).join('<br>')}</p>`);
      }
    }
  });
  return out.join('');
}

function chip(file, onRemove) {
  const c = document.createElement('span');
  c.className = 'chip';
  if (IMAGE.test(file)) {
    const img = document.createElement('img');
    // Windows paths too: C:\a\b.png -> file:///C:/a/b.png
    img.src = `file://${file.startsWith('/') ? '' : '/'}${encodeURI(file.replace(/\\/g, '/')).replace(/[?#]/g, encodeURIComponent)}`;
    c.append(img);
  }
  c.append(file.split(/[\\/]/).pop());
  if (onRemove) {
    const x = document.createElement('button');
    x.type = 'button';
    x.textContent = '×';
    x.onclick = onRemove;
    c.append(x);
  }
  return c;
}

function renderChat(s) {
  $('chat-title').textContent = s.label;
  $('new-chat').disabled = s.busy;
  $('input').placeholder = `Message ${s.label}`;
  $('send').disabled = s.busy || (s.busyAny && !s.busy);
  const lastTs = s.messages.length ? s.messages[s.messages.length - 1].ts : 0;
  const key = `${s.provider}:${s.messages.length}:${lastTs}:${s.busy}`;
  if (key === shownMessages) return;
  shownMessages = key;

  const items = s.messages.map((m) => {
    const li = document.createElement('li');
    li.className = m.role;
    if (m.role === 'assistant') li.innerHTML = markdown(m.text);
    else li.textContent = m.text;
    if (m.attachments?.length) {
      const chips = document.createElement('div');
      chips.className = 'chips';
      chips.append(...m.attachments.map((f) => chip(f)));
      li.append(chips);
    }
    return li;
  });
  if (s.busy) {
    const li = document.createElement('li');
    li.className = 'assistant typing';
    li.innerHTML = '<span></span><span></span><span></span><a>stop</a>';
    li.querySelector('a').onclick = () => api.cancel();
    items.push(li);
  }
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'system';
    li.textContent = `New thread with ${s.label}. It can't change anything on this computer.`;
    items.push(li);
  }
  $('messages').replaceChildren(...items);
  $('messages').scrollTop = $('messages').scrollHeight;
}

function renderPending() {
  const list = pendingFiles();
  $('pending').replaceChildren(...list.map((f, i) => chip(f, () => { list.splice(i, 1); renderPending(); })));
}

function addFiles(paths) {
  const list = pendingFiles();
  for (const p of paths) if (p && !list.includes(p)) list.push(p);
  renderPending();
}

function grow() {
  const t = $('input');
  t.style.height = 'auto';
  t.style.height = `${Math.min(t.scrollHeight, 108)}px`;
}

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('input').value.trim();
  const list = pendingFiles();
  if (state.busyAny || !(text || list.length)) return;
  api.send(text, [...list]);
  $('input').value = '';
  list.length = 0;
  renderPending();
  grow();
});
$('input').addEventListener('input', grow);
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});
$('attach').onclick = async () => addFiles(await api.pickFiles());
$('chat').addEventListener('dragover', (e) => e.preventDefault());
$('chat').addEventListener('drop', (e) => {
  e.preventDefault();
  addFiles([...e.dataTransfer.files].map((f) => api.pathForFile(f)));
});
$('input').addEventListener('paste', (e) => {
  const files = [...e.clipboardData.files].map((f) => api.pathForFile(f)).filter(Boolean);
  if (files.length) { e.preventDefault(); addFiles(files); }
});

// ---------- dot: click toggles the bubble; press-and-move drags (unless locked) ----------

let press = null;
const dotEl = $('dot');

dotEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  dotEl.setPointerCapture(e.pointerId);
  press = { x: e.clientX, y: e.clientY, dragging: false };
});
dotEl.addEventListener('pointermove', (e) => {
  // Local 60fps hover tracking for hover-only avatars (Grok Bot) — zero IPC!
  const r = dotEl.getBoundingClientRect();
  avatarHover(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2));

  if (!press || press.dragging || state?.locked) return;
  if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 6) {
    press.dragging = true;
    api.dragStart();
  }
});
dotEl.addEventListener('pointerleave', () => {
  avatarHover(null, null);
});
dotEl.addEventListener('pointerup', () => {
  if (!press) return;
  if (press.dragging) api.dragEnd();
  else api.toggle();
  press = null;
});
// The button-up can go missing (capture lost, pointer cancelled); a drag must still end.
// A plain click is left alone: capture can drop before its button-up (focus moving
// from a bot's page to the dot), and clearing it there would swallow the click.
const endPress = () => {
  if (!press?.dragging) return;
  api.dragEnd();
  press = null;
};
dotEl.addEventListener('pointercancel', endPress);
dotEl.addEventListener('lostpointercapture', endPress);
dotEl.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  api.menu();
});

// ---------- header ----------

$('reload').onclick = () => api.reload();
$('new-chat').onclick = () => { api.newThread(); $('input').focus(); };
$('size').onclick = () => api.setLarge(!state.large);
$('settings').onclick = () => api.openSettings();
$('close').onclick = () => api.collapse();
$('open-app').onclick = () => api.openApp();
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') api.collapse(); });

api.getState().then(render);
api.onState(render);
api.onLook(({ dx, dy }) => avatarLook(dx, dy));
api.onClosing(() => {
  wasExpanded = false;
  document.body.classList.add('closing');
});
// A live face's next frame (main sends these only for the dot's own bot).
api.onFrame((url) => {
  const img = dotEl.dataset.avatar?.startsWith('frame|') && dotEl.querySelector('img.av');
  if (img) img.src = url;
});
