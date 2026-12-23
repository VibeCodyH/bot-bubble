// Pure window & bubble geometry calculations (global logical px).
// Collapsed, the window is just the dot. Expanded, the dot stays put and the
// bubble opens toward the roomier side of its monitor.
const DOT = 72;
const EXP_W = 440;
const EXP_H = 700;
// Large bubble for chats that need room; still shrinks to fit the screen.
const BIG_W = 1000;
const BIG_H = 1600;
const HEADER = 48;
const PAD = 8;

const inside = (pt, b) => pt.x >= b.x && pt.x < b.x + b.width && pt.y >= b.y && pt.y < b.y + b.height;

// The monitor a dot at pos is on, or undefined when no part of it is on any. The center
// decides; a dot dropped half over an edge, or on a dock or taskbar, still counts.
// A monitor is its usable area, plus `screen`, the whole of it, where the two differ.
function monitorUnder(pos, monitors) {
  const touches = (b) => pos.x < b.x + b.width && pos.x + DOT > b.x && pos.y < b.y + b.height && pos.y + DOT > b.y;
  return monitors.find((b) => inside({ x: pos.x + DOT / 2, y: pos.y + DOT / 2 }, b))
    || monitors.find((b) => touches(b.screen || b));
}

function computeAnchor(pos, monitor) {
  const h = pos.x + DOT / 2 > monitor.x + monitor.width / 2 ? 'right' : 'left';
  const v = pos.y + DOT / 2 > monitor.y + monitor.height / 2 ? 'bottom' : 'top';
  // The half the dot is in is the roomier side, but a dot near the middle can
  // still lack room for the whole bubble; the card shortens/narrows to fit.
  const room = Math.floor(v === 'bottom' ? pos.y + DOT - monitor.y : monitor.y + monitor.height - pos.y);
  const roomX = Math.floor(h === 'right' ? pos.x + DOT - monitor.x : monitor.x + monitor.width - pos.x);
  return { h, v, room, roomX };
}

function computeLayout({ pos, expanded, anchor, large, showTabs, outside }) {
  const { h, v } = anchor;
  if (!expanded) {
    return {
      win: { x: Math.round(pos.x), y: Math.round(pos.y), width: DOT, height: DOT },
      dot: { x: 0, y: 0, size: DOT },
    };
  }
  // Stacked outward from the dot: dot, bot bar (optional), gap, chat card.
  // An external bot's card is its own parked window, so ours stops at the bar.
  const tabs = showTabs !== false;
  const bar = tabs ? HEADER : 0;
  const W = Math.round(Math.max(DOT, Math.min(large ? BIG_W : EXP_W, anchor.roomX ?? Infinity)));
  const H = large ? BIG_H : EXP_H;
  const cardH = Math.round(Math.max(0, Math.min(H - DOT - HEADER - PAD, (anchor.room ?? Infinity) - DOT - bar - PAD)));
  const height = DOT + bar + (outside ? 0 : PAD + cardH);
  const x = Math.round(h === 'right' ? pos.x + DOT - W : pos.x);
  const y = Math.round(v === 'bottom' ? pos.y + DOT - height : pos.y);
  const dotY = v === 'bottom' ? height - DOT : 0;
  const barY = v === 'bottom' ? dotY - bar : DOT;
  const card = {
    x: PAD,
    y: v === 'bottom' ? barY - PAD - cardH : barY + bar + PAD,
    width: Math.max(0, W - 2 * PAD),
    height: cardH,
  };
  return {
    compact: outside,
    tabs,
    win: { x, y, width: W, height },
    dot: { x: h === 'right' ? W - DOT : 0, y: dotY, size: DOT },
    pill: tabs ? { x: 0, y: barY, width: W, height: HEADER } : null,
    card: outside ? null : card,
    browser: outside ? { x: x + card.x, y: y + card.y, width: card.width, height: card.height, right: h === 'right', bottom: v === 'bottom' } : null,
  };
}

module.exports = {
  DOT,
  EXP_W,
  EXP_H,
  BIG_W,
  BIG_H,
  HEADER,
  PAD,
  inside,
  monitorUnder,
  computeAnchor,
  computeLayout,
};
