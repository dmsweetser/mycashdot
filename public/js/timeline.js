'use strict';

/**
 * CashTimeline — the MyCash signature view.
 *
 * A "you are here" dot is fixed at the horizontal center of the canvas.
 * The day road scrolls underneath it (drag / wheel / touch / arrow keys);
 * the dot rides the balance curve, and onSelect fires with the row of
 * whatever day sits under the dot.
 */
class CashTimeline {
  constructor(canvas, onSelect) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelect = onSelect || (() => {});
    this.rows = [];
    this.byDate = new Map();
    this.centerPos = 0; // float index of the day under the dot
    this.pxPerDay = 18;
    this.lowPoint = null;
    this.todayISO = null;
    this.dragging = false;
    this.lastX = 0;
    this._bind();
    this._resize();
    this._pulse();
  }

  setData(rows, { lowPoint = null, todayISO = null, centerDate = null } = {}) {
    this.rows = rows || [];
    this.byDate = new Map(this.rows.map((r, i) => [r.date, i]));
    this.lowPoint = lowPoint;
    this.todayISO = todayISO;
    let min = Infinity;
    let max = -Infinity;
    for (const r of this.rows) {
      if (r.balance < min) min = r.balance;
      if (r.balance > max) max = r.balance;
    }
    if (!Number.isFinite(min)) { min = 0; max = 1; }
    if (max - min < 100) { max += 50; min -= 50; }
    const pad = (max - min) * 0.15;
    this.minBal = min - pad;
    this.maxBal = max + pad;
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
      this.lastX = e.clientX;
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.lastX;
      this.lastX = e.clientX;
      this._setCenter(this.centerPos - dx / this.pxPerDay, false);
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
        const delta = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) / this.pxPerDay;
        this._setCenter(this.centerPos + delta, false);
        clearTimeout(this._wheelSnap);
        this._wheelSnap = setTimeout(() => this._setCenter(Math.round(this.centerPos), true), 140);
      }
    }, { passive: false });
    c.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') { this._setCenter(Math.round(this.centerPos) - 1, true); e.preventDefault(); }
      if (e.key === 'ArrowRight') { this._setCenter(Math.round(this.centerPos) + 1, true); e.preventDefault(); }
    });
    window.addEventListener('resize', () => this._resize());
  }

  _setCenter(pos, snap) {
    const max = Math.max(0, this.rows.length - 1);
    this.centerPos = Math.min(max, Math.max(0, pos));
    if (snap) this._emit();
    this.draw();
  }

  _resize() {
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

  _x(indexFloat) {
    return this.width / 2 + (indexFloat - this.centerPos) * this.pxPerDay;
  }

  _y(balance) {
    const top = 34;
    const bottom = this.height - 44;
    const t = (balance - this.minBal) / (this.maxBal - this.minBal);
    return bottom - t * (bottom - top);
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
      ctx.fillText('No projection yet — add bills or load the sample data.', w / 2, h / 2);
      return;
    }

    const startIdx = Math.floor(this.centerPos - w / 2 / this.pxPerDay) - 1;
    const endIdx = Math.ceil(this.centerPos + w / 2 / this.pxPerDay) + 1;

    // Balance area curve
    ctx.beginPath();
    let first = true;
    for (let i = Math.max(0, startIdx); i <= Math.min(this.rows.length - 1, endIdx); i++) {
      const x = this._x(i);
      const y = this._y(this.rows[i].balance);
      if (first) { ctx.moveTo(x, y); first = false; } else { ctx.lineTo(x, y); }
    }
    ctx.strokeStyle = '#2563eb';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.lineTo(this._x(Math.min(this.rows.length - 1, endIdx)), h - 44);
    ctx.lineTo(this._x(Math.max(0, startIdx)), h - 44);
    ctx.closePath();
    ctx.fillStyle = 'rgba(37, 99, 235, 0.08)';
    ctx.fill();

    // Zero line, if in range
    if (this.minBal < 0 && this.maxBal > 0) {
      const zy = this._y(0);
      ctx.beginPath();
      ctx.setLineDash([4, 4]);
      ctx.moveTo(0, zy);
      ctx.lineTo(w, zy);
      ctx.strokeStyle = '#b91c1c';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Day ticks + labels along the road
    const steps = [1, 2, 3, 7, 14, 30, 61, 91];
    const labelStep = steps.find((s) => s * this.pxPerDay >= 64) || 91;
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    for (let i = Math.max(0, startIdx); i <= Math.min(this.rows.length - 1, endIdx); i++) {
      const x = this._x(i);
      ctx.beginPath();
      ctx.moveTo(x, h - 40);
      ctx.lineTo(x, h - 30);
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = 1;
      ctx.stroke();
      if (i % labelStep === 0) {
        ctx.fillStyle = '#64748b';
        ctx.fillText(shortDate(this.rows[i].date), x, h - 14);
      }
    }
    // The road line
    ctx.beginPath();
    ctx.moveTo(0, h - 40);
    ctx.lineTo(w, h - 40);
    ctx.strokeStyle = '#cbd5e1';
    ctx.stroke();

    // Markers: income (dot above the curve), bills (tick below the curve)
    for (let i = Math.max(0, startIdx); i <= Math.min(this.rows.length - 1, endIdx); i++) {
      const r = this.rows[i];
      const x = this._x(i);
      const y = this._y(r.balance);
      if (r.incomeIn > 0) {
        ctx.beginPath();
        ctx.arc(x, y - 10, 4, 0, Math.PI * 2);
        ctx.fillStyle = '#15803d';
        ctx.fill();
      }
      if (r.billsOut > 0) {
        ctx.beginPath();
        ctx.moveTo(x, y + 5);
        ctx.lineTo(x, y + 13);
        ctx.strokeStyle = '#b91c1c';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }

    // Low-point flag
    if (this.lowPoint && this.byDate.has(this.lowPoint.date)) {
      const i = this.byDate.get(this.lowPoint.date);
      const x = this._x(i);
      if (x > -40 && x < w + 40) {
        const y = this._y(this.lowPoint.amount);
        ctx.beginPath();
        ctx.setLineDash([3, 4]);
        ctx.moveTo(x, 26);
        ctx.lineTo(x, y);
        ctx.strokeStyle = '#b91c1c';
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#b91c1c';
        ctx.font = 'bold 11px system-ui, sans-serif';
        ctx.textAlign = x > w - 70 ? 'right' : 'left';
        ctx.fillText('LOW', x + (x > w - 70 ? -4 : 4), 22);
      }
    }

    // Today marker (when it isn't the centered day)
    if (this.todayISO && this.byDate.has(this.todayISO)) {
      const i = this.byDate.get(this.todayISO);
      const x = this._x(i);
      if (Math.abs(x - w / 2) > 2 && x > 0 && x < w) {
        ctx.beginPath();
        ctx.moveTo(x, 30);
        ctx.lineTo(x, h - 40);
        ctx.strokeStyle = 'rgba(100, 116, 139, 0.35)';
        ctx.stroke();
        ctx.fillStyle = '#64748b';
        ctx.font = '11px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('today', x, 22);
      }
    }

    // Center guide + the "you are here" dot riding the curve
    const cx = w / 2;
    const cy = this._y(this._balanceAt(this.centerPos));
    ctx.beginPath();
    ctx.moveTo(cx, 14);
    ctx.lineTo(cx, h - 40);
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

window.CashTimeline = CashTimeline;
