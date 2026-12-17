'use strict';

/**
 * Timeline orientation — Daniel's spec:
 *   - Desktop/laptop (wide viewport): HORIZONTAL, past on the LEFT,
 *     future on the RIGHT.
 *   - Mobile (narrow or portrait viewport): VERTICAL, past at the TOP,
 *     future at the BOTTOM.
 *
 * Breakpoint (keep in sync with the #timeline media query in
 * public/css/style.css): vertical when the viewport is at most 768px
 * wide, or at most 1024px wide in portrait; horizontal otherwise.
 * The decision is a pure function of viewport size so it can be unit
 * tested headlessly (test/timeline.test.js).
 */
const ORIENTATION_MEDIA_QUERY =
  '(max-width: 768px), (max-width: 1024px) and (orientation: portrait)';

function orientationForViewport(width, height) {
  if (width <= 768) return 'vertical';
  if (width <= 1024 && height >= width) return 'vertical';
  return 'horizontal';
}

/**
 * CashTimeline — the MyCashDot signature view.
 *
 * A "you are here" dot is fixed at the CENTER of the timeline's main
 * axis. The day road scrolls underneath it (drag / wheel / touch /
 * arrow keys); the dot rides the balance curve, and onSelect fires
 * with the row of whatever day sits under the dot.
 *
 * All drawing goes through one mapping, so both orientations share a
 * single renderer:
 *   _main(indexFloat)  date     -> main-axis position  (x horiz / y vert)
 *   _cross(balance)    balance  -> cross-axis position (y horiz / x vert)
 *   _point(i, balance) -> [x, y]
 * centerPos is a float day index — orientation-independent — so
 * flipping orientation (resize / rotate) never loses the selected day.
 */
class CashTimeline {
  constructor(canvas, onSelect) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelect = onSelect || (() => {});
    this.rows = [];
    this.byDate = new Map();
    this.centerPos = 0; // float index of the day under the dot
    this.pxPerDay = 28; // widened with the dot stage (was 18) so the curves breathe
    this.lowPoint = null;
    this.todayISO = null;
    this.orientation = 'horizontal';
    this.dragging = false;
    this.lastMain = 0;
    this._bind();
    this._resize();
    this._pulse();
  }

  get vertical() {
    return this.orientation === 'vertical';
  }

  setData(rows, { lowPoint = null, todayISO = null, centerDate = null } = {}) {
    this.rows = rows || [];
    this.byDate = new Map(this.rows.map((r, i) => [r.date, i]));
    this.lowPoint = lowPoint;
    this.todayISO = todayISO;
    /* Scale defaults until the first draw fits it to the visible
       window (see _fitScale). Fitting to ALL rows flattened the line:
       balances months away (paychecks accumulating) stretched the
       scale until the weeks on screen were a sliver at the edge. */
    this.minBal = 0;
    this.maxBal = 1;
    const target = centerDate || todayISO;
    this.centerPos = target && this.byDate.has(target) ? this.byDate.get(target) : 0;
    this._emit();
    this.draw();
  }

  centerOn(dateISO) {
    if (this.byDate.has(dateISO)) {
      this.centerPos = this.byDate.get(dateISO);
      this._emit();
      this.draw();
    }
  }

  selectedRow() {
    if (!this.rows.length) return null;
    const i = Math.min(this.rows.length - 1, Math.max(0, Math.round(this.centerPos)));
    return this.rows[i];
  }

  _emit() {
    const row = this.selectedRow();
    if (row) this.onSelect(row);
  }

  _bind() {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.lastMain = this.vertical ? e.clientY : e.clientX;
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      const cur = this.vertical ? e.clientY : e.clientX;
      const delta = cur - this.lastMain;
      this.lastMain = cur;
      this._setCenter(this.centerPos - delta / this.pxPerDay, false);
    });
    const endDrag = () => {
      if (!this.dragging) return;
      this.dragging = false;
      this._setCenter(Math.round(this.centerPos), true);
    };
    c.addEventListener('pointerup', endDrag);
    c.addEventListener('pointercancel', endDrag);
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const factor = 1 - e.deltaY * 0.002;
        this.pxPerDay = Math.min(64, Math.max(4, this.pxPerDay * factor));
        this.draw();
      } else {
        // Vertical: the wheel's Y axis is the time axis. Horizontal:
        // whichever wheel axis moves more drives the scrub.
        const raw = this.vertical
          ? e.deltaY
          : Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        const delta = raw / this.pxPerDay;
        this._setCenter(this.centerPos + delta, false);
        clearTimeout(this._wheelSnap);
        this._wheelSnap = setTimeout(() => this._setCenter(Math.round(this.centerPos), true), 140);
      }
    }, { passive: false });
    c.addEventListener('keydown', (e) => {
      // Left/Up move toward the past, Right/Down toward the future —
      // both pairs work in both orientations.
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { this._setCenter(Math.round(this.centerPos) - 1, true); e.preventDefault(); }
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { this._setCenter(Math.round(this.centerPos) + 1, true); e.preventDefault(); }
    });
    window.addEventListener('resize', () => this._resize());
    window.addEventListener('orientationchange', () => this._resize());
    if (window.matchMedia) {
      const mql = window.matchMedia(ORIENTATION_MEDIA_QUERY);
      const onFlip = () => this._resize();
      if (mql.addEventListener) mql.addEventListener('change', onFlip);
      else if (mql.addListener) mql.addListener(onFlip); // older Safari
    }
  }

  _setCenter(pos, snap) {
    const max = Math.max(0, this.rows.length - 1);
    this.centerPos = Math.min(max, Math.max(0, pos));
    if (snap) this._emit();
    this.draw();
  }

  _syncOrientation() {
    this.orientation = orientationForViewport(window.innerWidth || 0, window.innerHeight || 0);
  }

  _resize() {
    this._syncOrientation();
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.clientWidth || 800;
    const h = this.canvas.clientHeight || 300;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.width = w;
    this.height = h;
    this.draw();
  }

  /* ---------------- the one mapping: date/balance -> pixels -------- */

  _mainLen() {
    return this.vertical ? this.height : this.width;
  }

  /** Date (float day index) -> main-axis pixel. */
  _main(indexFloat) {
    return this._mainLen() / 2 + (indexFloat - this.centerPos) * this.pxPerDay;
  }

  /** Cross-axis pixel range of the plot area: [floor, ceiling]. */
  _crossRange() {
    if (this.vertical) {
      const left = 14;
      const right = Math.max(left + 40, this.width - 66); // room for day labels on the right
      return [left, right];
    }
    const top = 34;
    const bottom = this.height - 44; // room for day labels along the bottom
    return [bottom, top];
  }

  /** Balance -> cross-axis pixel. */
  _cross(balance) {
    const [floor, ceiling] = this._crossRange();
    const t = (balance - this.minBal) / (this.maxBal - this.minBal);
    return floor + t * (ceiling - floor);
  }

  /** Pixel direction of increasing balance along the cross axis. */
  _crossDir() {
    return this.vertical ? 1 : -1;
  }

  /** (day index, balance) -> [x, y]. */
  _point(indexFloat, balance) {
    const m = this._main(indexFloat);
    const c = this._cross(balance);
    return this.vertical ? [c, m] : [m, c];
  }

  /** (day index, raw cross-axis pixel) -> [x, y]. */
  _pointRaw(indexFloat, crossPx) {
    const m = this._main(indexFloat);
    return this.vertical ? [crossPx, m] : [m, crossPx];
  }

  /** Fit the balance scale to the days currently in view (plus a few
     days of margin, and the low point when it is on screen), so the
     line fills the chart. Recomputed on every draw — panning and
     zooming re-fit around the visible window. */
  _fitScale() {
    if (!this.rows.length) return;
    const half = this._mainLen() / 2 / this.pxPerDay;
    const i0 = Math.max(0, Math.floor(this.centerPos - half) - 3);
    const i1 = Math.min(this.rows.length - 1, Math.ceil(this.centerPos + half) + 3);
    let min = Infinity;
    let max = -Infinity;
    for (let i = i0; i <= i1; i++) {
      const b = this.rows[i].balance;
      if (b < min) min = b;
      if (b > max) max = b;
    }
    if (this.lowPoint && this.lowPoint.date) {
      const li = this.byDate.get(this.lowPoint.date);
      if (li !== undefined && li >= i0 && li <= i1) {
        if (this.lowPoint.amount < min) min = this.lowPoint.amount;
        if (this.lowPoint.amount > max) max = this.lowPoint.amount;
      }
    }
    if (!Number.isFinite(min)) { min = 0; max = 1; }
    if (max - min < 100) { max += 50; min -= 50; }
    const pad = (max - min) * 0.15;
    this.minBal = min - pad;
    this.maxBal = max + pad;
  }

  _balanceAt(pos) {
    if (!this.rows.length) return 0;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    const a = this.rows[Math.max(0, Math.min(this.rows.length - 1, lo))].balance;
    const b = this.rows[Math.max(0, Math.min(this.rows.length - 1, hi))].balance;
    return a + (b - a) * (pos - lo);
  }

  _pulse() {
    const loop = (t) => {
      this.pulsePhase = (t % 1800) / 1800;
      this.draw();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  draw() {
    const { ctx, width: w, height: h } = this;
    if (!w) return;
    ctx.clearRect(0, 0, w, h);
    if (!this.rows.length) {
      ctx.fillStyle = '#64748b';
      ctx.font = '14px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Nothing here yet — add some bills to get started.', w / 2, h / 2);
      return;
    }
    this._fitScale();

    const V = this.vertical;
    const mainLen = this._mainLen();
    const cd = this._crossDir();
    // Shift a point along the cross axis; positive d = toward higher balance.
    const shift = (x, y, d) => (V ? [x + d * cd, y] : [x, y + d * cd]);

    const startIdx = Math.floor(this.centerPos - mainLen / 2 / this.pxPerDay) - 1;
    const endIdx = Math.ceil(this.centerPos + mainLen / 2 / this.pxPerDay) + 1;
    const i0 = Math.max(0, startIdx);
    const i1 = Math.min(this.rows.length - 1, endIdx);

    // Balance area curve, filled down to the cross-axis floor
    const [crossFloor] = this._crossRange();
    ctx.beginPath();
    for (let i = i0; i <= i1; i++) {
      const [x, y] = this._point(i, this.rows[i].balance);
      if (i === i0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#2563eb';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    {
      const [ax, ay] = this._pointRaw(i1, crossFloor);
      const [bx, by] = this._pointRaw(i0, crossFloor);
      ctx.lineTo(ax, ay);
      ctx.lineTo(bx, by);
    }
    ctx.closePath();
    ctx.fillStyle = 'rgba(37, 99, 235, 0.08)';
    ctx.fill();

    // Zero line, if in range
    if (this.minBal < 0 && this.maxBal > 0) {
      const z = this._cross(0);
      ctx.beginPath();
      ctx.setLineDash([4, 4]);
      if (V) { ctx.moveTo(z, 0); ctx.lineTo(z, h); }
      else { ctx.moveTo(0, z); ctx.lineTo(w, z); }
      ctx.strokeStyle = '#b91c1c';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Day ticks + labels along the road (bottom edge horizontally,
    // right edge vertically)
    const steps = [1, 2, 3, 7, 14, 30, 61, 91];
    const labelStep = steps.find((s) => s * this.pxPerDay >= 64) || 91;
    ctx.font = '12px system-ui, sans-serif';
    for (let i = i0; i <= i1; i++) {
      const m = this._main(i);
      ctx.beginPath();
      if (V) { ctx.moveTo(w - 60, m); ctx.lineTo(w - 48, m); }
      else { ctx.moveTo(m, h - 40); ctx.lineTo(m, h - 30); }
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = 1;
      ctx.stroke();
      if (i % labelStep === 0) {
        ctx.fillStyle = '#64748b';
        if (V) {
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(shortDate(this.rows[i].date), w - 44, m);
          ctx.textBaseline = 'alphabetic';
        } else {
          ctx.textAlign = 'center';
          ctx.fillText(shortDate(this.rows[i].date), m, h - 14);
        }
      }
    }
    // The road line
    ctx.beginPath();
    if (V) { ctx.moveTo(w - 54, 0); ctx.lineTo(w - 54, h); }
    else { ctx.moveTo(0, h - 40); ctx.lineTo(w, h - 40); }
    ctx.strokeStyle = '#cbd5e1';
    ctx.stroke();

    // Markers: one small dot on the curve for every bill or
    // paycheck that actually lands that day — green toward the
    // high-balance side for money in, red away from it for money
    // out — with the bill's name in tiny text beside it when the
    // days are spread out enough that names don't pile up. A day
    // with several items stacks its dots a step further out.
    // Skipped occurrences show as a faint grey dot; one-time
    // entries get a small neutral dot on the curve and no name.
    ctx.font = '12px system-ui, sans-serif';
    const lastLabelEnd = { in: -Infinity, out: -Infinity };
    for (let i = i0; i <= i1; i++) {
      const r = this.rows[i];
      if (!r.due || !r.due.length) continue;
      const [x, y] = this._point(i, r.balance);
      let up = 0;
      let down = 0;
      for (const d of r.due) {
        const isIn = d.kind === 'income';
        const isBill = d.kind === 'bill';
        let mx;
        let my;
        if (isIn) { [mx, my] = shift(x, y, 12 + up * 9); up++; }
        else if (isBill) { [mx, my] = shift(x, y, -(12 + down * 9)); down++; }
        else { [mx, my] = [x, y]; }
        ctx.beginPath();
        ctx.arc(mx, my, isIn || isBill ? 3.5 : 2.6, 0, Math.PI * 2);
        ctx.fillStyle = d.skipped
          ? 'rgba(100, 116, 139, 0.45)'
          : isIn ? 'rgba(21, 128, 61, 0.9)'
            : isBill ? 'rgba(224, 82, 82, 0.88)'
              : 'rgba(100, 116, 139, 0.7)';
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.stroke();
        // The name, when this day has the room for it.
        if (!d.billId || d.skipped || this.pxPerDay < 9) continue;
        const side = isIn ? 'in' : 'out';
        const name = d.name.length > 16 ? `${d.name.slice(0, 15)}…` : d.name;
        const tw = ctx.measureText(name).width;
        ctx.fillStyle = 'rgba(23, 35, 59, 0.62)';
        if (V) {
          const start = my + 9;
          if (start < lastLabelEnd[side] + 4) continue;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(name, Math.min(Math.max(mx, 36), w - 72), start + 5);
          ctx.textBaseline = 'alphabetic';
          lastLabelEnd[side] = start + 11;
        } else {
          const rightSide = mx + 6 + tw > w - 4; // flip before the name runs off the edge
          const start = rightSide ? mx - 6 - tw : mx + 6;
          if (start < lastLabelEnd[side] + 4) continue;
          ctx.textAlign = rightSide ? 'right' : 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(name, rightSide ? mx - 6 : mx + 6, my);
          ctx.textBaseline = 'alphabetic';
          lastLabelEnd[side] = start + tw;
        }
      }
    }

    // Low-point flag
    if (this.lowPoint && this.byDate.has(this.lowPoint.date)) {
      const i = this.byDate.get(this.lowPoint.date);
      const m = this._main(i);
      if (m > -40 && m < mainLen + 40) {
        const [px, py] = this._point(i, this.lowPoint.amount);
        ctx.beginPath();
        ctx.setLineDash([3, 4]);
        if (V) { ctx.moveTo(2, m); ctx.lineTo(px, m); }
        else { ctx.moveTo(m, 26); ctx.lineTo(m, py); }
        ctx.strokeStyle = '#b91c1c';
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#b91c1c';
        ctx.font = 'bold 12px system-ui, sans-serif';
        if (V) {
          ctx.textAlign = 'left';
          ctx.fillText('LOW', 6, m - 6);
        } else {
          ctx.textAlign = m > w - 70 ? 'right' : 'left';
          ctx.fillText('LOW', m + (m > w - 70 ? -4 : 4), 22);
        }
      }
    }

    // Today marker (when it isn't the centered day)
    if (this.todayISO && this.byDate.has(this.todayISO)) {
      const i = this.byDate.get(this.todayISO);
      const m = this._main(i);
      if (Math.abs(m - mainLen / 2) > 2 && m > 0 && m < mainLen) {
        ctx.beginPath();
        if (V) { ctx.moveTo(0, m); ctx.lineTo(w, m); }
        else { ctx.moveTo(m, 30); ctx.lineTo(m, h - 40); }
        ctx.strokeStyle = 'rgba(100, 116, 139, 0.35)';
        ctx.stroke();
        ctx.fillStyle = '#64748b';
        ctx.font = '12px system-ui, sans-serif';
        if (V) {
          ctx.textAlign = 'left';
          ctx.fillText('today', 6, m - 5);
        } else {
          ctx.textAlign = 'center';
          ctx.fillText('today', m, 22);
        }
      }
    }

    // Center guide + the "you are here" dot riding the curve
    const cm = mainLen / 2;
    const [cx, cy] = this._point(this.centerPos, this._balanceAt(this.centerPos));
    ctx.beginPath();
    if (V) { ctx.moveTo(0, cm); ctx.lineTo(w, cm); }
    else { ctx.moveTo(cm, 14); ctx.lineTo(cm, h - 40); }
    ctx.strokeStyle = 'rgba(37, 99, 235, 0.25)';
    ctx.lineWidth = 1;
    ctx.stroke();

    const phase = this.pulsePhase || 0;
    ctx.beginPath();
    ctx.arc(cx, cy, 10 + phase * 16, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(37, 99, 235, ${0.5 * (1 - phase)})`;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, 9, 0, Math.PI * 2);
    ctx.fillStyle = '#2563eb';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function shortDate(iso) {
  const [, m, d] = iso.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}`;
}

if (typeof window !== 'undefined') window.CashTimeline = CashTimeline;
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { CashTimeline, orientationForViewport, ORIENTATION_MEDIA_QUERY };
}
