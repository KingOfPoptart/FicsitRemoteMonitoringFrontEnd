// Small SVG charts shared by the Production and Power tabs: a time-series line chart with a crosshair
// tooltip, and horizontal bar rows. No library; colours come from the CSS custom properties.
"use strict";

const cssColor = (() => {   // canvas and SVG attributes need real colours: resolve "var(--x)" once
  const cache = new Map();
  return c => {
    if (!c || !c.startsWith("var(")) return c;
    if (!cache.has(c)) cache.set(c, getComputedStyle(document.documentElement).getPropertyValue(c.slice(4, -1)).trim() || "#888");
    return cache.get(c);
  };
})();

// Column widths for a fixed-layout table: when they add up to less than the panel, the spare room is shared out
// over the columns here (in proportion to their widths), except the one being dragged. Leaving it to the browser
// spreads it over every column, including the dragged one, which makes that column jump when a drag starts.
function settleWidths(ws, avail, dragIndex = -1) {
  const out = [...ws], spare = avail - out.reduce((a, b) => a + b, 0);
  if (spare <= 0 || !out.length) return out;
  const idx = out.map((_, i) => i).filter(i => i !== dragIndex);
  const base = idx.reduce((a, i) => a + out[i], 0) || 1;
  let given = 0;
  idx.forEach((i, n) => { const add = n === idx.length - 1 ? spare - given : Math.floor(spare * out[i] / base); out[i] += add; given += add; });
  return out;
}

// Segmented control (one choice per group, like radio buttons). opts = [{ v, label, n?, dot?, title? }];
// each button carries data-g=group and data-v=value for the tab's click handler.
const segControl = (group, opts, isOn) => `<div class="seg" role="radiogroup">${opts.map(o =>
  `<button role="radio" aria-checked="${isOn(o)}" class="${isOn(o) ? "on" : ""}" data-g="${group}" data-v="${esc(o.v)}"${o.title ? ` data-tip="${esc(o.title)}"` : ""}>` +
  `${o.dot ? `<i class="sw" style="background:${o.dot}"></i>` : ""}${o.label}${o.n != null ? ` <span class="n">${typeof o.n === "number" ? fmtNum(o.n) : o.n}</span>` : ""}</button>`).join("")}</div>`;

// Bring a table row into view inside its scrolling box, centred. (scrollIntoView "nearest" can leave the row
// hidden under the table's sticky header when it scrolls up.) Only scrolls if the row isn't already clearly visible.
function scrollRowIntoView(tr) {
  const box = tr && tr.closest(".table-wrap"); if (!box) return;
  const head = box.querySelector("thead")?.offsetHeight || 0;
  const top = tr.offsetTop, bottom = top + tr.offsetHeight;
  if (top >= box.scrollTop + head && bottom <= box.scrollTop + box.clientHeight) return;
  box.scrollTop = Math.max(0, top - head - (box.clientHeight - head - tr.offsetHeight) / 2);
}

// Fill el with rows [{ key, html (one element), row? }], keeping the element of every row that is still there and
// replacing only the cells that changed: a refresh doesn't disturb a press, hover, highlight or image that's in progress.
function setRows(el, rows) {
  const old = new Map();
  for (const n of [...el.childNodes]) if (n.rowKey == null) n.remove(); else old.set(n.rowKey, n);
  const nodes = new Map(), changed = [];
  for (const r of rows) {
    let k = String(r.key); while (nodes.has(k)) k += "'";   // two rows with one key: tell them apart
    const n = old.get(k); old.delete(k);
    nodes.set(k, n);
    if (n) n.row = r.row;
    if (n?.rowHtml !== r.html) changed.push([k, r]);
  }
  for (const n of old.values()) n.remove();   // before anything is put in order, so the rest needn't move
  if (changed.length) {
    const t = document.createElement("template"); t.innerHTML = changed.map(([, r]) => r.html.trim()).join("");
    const fresh = [...t.content.children];
    changed.forEach(([k, r], i) => {
      const was = nodes.get(k), now = fresh[i];
      let n = now;
      if (was && was.children.length === now.children.length) {
        n = was;
        for (const a of [...n.attributes]) if (!now.hasAttribute(a.name)) n.removeAttribute(a.name);
        for (const a of now.attributes) if (n.getAttribute(a.name) !== a.value) n.setAttribute(a.name, a.value);
        [...now.children].forEach((c, j) => { if (!n.children[j].isEqualNode(c)) n.children[j].replaceWith(c); });
      } else was?.remove();
      n.rowKey = k; n.rowHtml = r.html; n.row = r.row; nodes.set(k, n);
    });
  }
  let at = el.firstChild;
  for (const n of nodes.values()) if (n === at) at = at.nextSibling; else el.insertBefore(n, at);
}

// Presses on things a refresh may rebuild or move: what was pressed counts, wherever it is by the time the button is
// let go. Not for a drag, nor for a button, link or box inside it. fn gets the pressed element, and the event.
function onPick(el, sel, fn) {
  let down = null;
  const hit = e => { const h = e.target.closest(sel), own = e.target.closest("button, a, input, label"); return h && (!own || own === h || !h.contains(own)) ? h : null; };
  el.addEventListener("pointerdown", e => { const h = e.button === 0 && hit(e); down = h ? { h, x: e.clientX, y: e.clientY } : null; });
  el.addEventListener("pointercancel", () => { down = null; });
  el.addEventListener("pointerup", e => { const d = down; down = null; if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6) fn(d.h, e); });
  el.addEventListener("mousedown", e => { if (e.detail > 1 && hit(e)) e.preventDefault(); });   // a double click isn't for selecting text
  el.addEventListener("click", e => { const h = !e.detail && hit(e); if (h) fn(h, e); });   // keyboard
}

// What hovering in el lit up goes dark when the pointer leaves, and when it clicks or scrolls, until it next moves: a finger's tap
// leaves the "mouse" on the row it tapped, the wheel brings another row under it, and neither row is being hovered. html.still
// takes the tint off rows and bars for as long, whatever :hover says, and for a finger: it never hovers, as on the map.
const onLeave = (el, fn) => { for (const t of ["mouseleave", "click", "wheel"]) el.addEventListener(t, fn, { passive: true }); };
const still = on => document.documentElement.classList.toggle("still", on);
for (const t of ["click", "wheel"]) addEventListener(t, () => still(true), { capture: true, passive: true });
addEventListener("pointerdown", e => { if (e.pointerType === "touch") still(true); }, true);
addEventListener("pointermove", e => still(e.pointerType === "touch"), true);

// One click selects, a double click also centres the map on it, a triple click zooms to it as well: the same everywhere. Clicking
// what's selected clears it, but only once it's clear that no second click is coming. key: what was clicked; on(): is it selected now?
// The clicks are timed by when they were made, not by when they're handled: the first one's redraw can hold up the second.
// tap.stay: the click was made on another tab's map and came here with what it's on (MapView.jump): it selects, it doesn't clear.
// tap.n: which click frame() is for. The second: the map goes there as zoomed as it is; the third: it zooms too, to NEAR at most
// (MapView.fitBox, locate, followAt).
const DBL_MS = 500, CLEAR_MS = 300, tapped = { key: null, at: 0, timer: 0, n: 0 };
let pressAt = 0;
for (const t of ["pointerup", "keydown", "contextmenu"]) addEventListener(t, e => { pressAt = e.timeStamp; }, true);   // (a right click's menu can come before its pointerup)
const tapping = key => tapped.key === key && pressAt - tapped.at < DBL_MS;   // would a click on it now be the next one of a double or triple click?
function tap(key, h) {
  const { on, pick, clear, frame } = h, n = tapping(key) ? tapped.n + 1 : 1;
  clearTimeout(tapped.timer);
  tapped.n = n; tapped.key = n < 3 ? key : null; tapped.at = pressAt; tapped.h = h;
  if (!on()) pick();   // also the second click of a slow double click, after the first one cleared it
  else if (n === 1 && !tap.stay) tapped.timer = setTimeout(clear, CLEAR_MS);
  if (n > 1 && frame) { tap.n = n; try { frame(); } finally { tap.n = 0; } MapView.reveal(); }
}
// the next click of a double or triple click, on the spot where the first one hit something that has moved on since: it still counts
const tapAgain = () => tap(tapped.key, tapped.h);

// Put a segmented control into el. If it already holds the same buttons, they're updated in place (text,
// highlight) instead of replaced, so a click that lands while the page refreshes isn't lost.
function setSeg(el, html) {
  const t = document.createElement("template"); t.innerHTML = html.trim();
  const fresh = t.content.querySelectorAll("button"), old = el.querySelectorAll("button");
  const key = list => [...list].map(b => b.dataset.g + ":" + b.dataset.v).join("|");
  if (!old.length || key(old) !== key(fresh)) el.innerHTML = html;
  else fresh.forEach((b, i) => {
    const o = old[i];
    if (o.className !== b.className) o.className = b.className;
    o.setAttribute("aria-checked", b.getAttribute("aria-checked"));
    if (o.dataset.tip !== b.dataset.tip) o.dataset.tip = b.dataset.tip || "";
    if (o.innerHTML !== b.innerHTML) o.innerHTML = b.innerHTML;
  });
  segArrow(el.querySelector(".seg"));
}
// A seg control with more than fits scrolls sideways (the Power tab's grids). When that leaves the chosen one out of sight, an arrow at
// that edge points to it, as the maps' edge arrows do for what's off the map, and a click on the arrow brings it to the middle
// (as far as the control scrolls). Returns where the control would scroll to for that.
function segArrow(seg) {
  const box = seg?.parentNode, on = seg?.querySelector("button.on"); if (!box || box.children.length > 1) return 0;   // (the arrow is drawn on what holds the control alone)
  const s = seg.getBoundingClientRect(), b = on?.getBoundingClientRect(), mid = b ? b.left + b.width / 2 : s.left;
  box.classList.toggle("seg-left", s.width > 0 && mid < s.left); box.classList.toggle("seg-right", s.width > 0 && mid > s.right);
  return seg.scrollLeft + mid - (s.left + s.width / 2);
}
document.addEventListener("scroll", e => { if (e.target.classList?.contains("seg")) segArrow(e.target); }, true);
addEventListener("resize", () => document.querySelectorAll(".seg").forEach(segArrow));
document.addEventListener("click", e => { if (e.target.matches?.(".seg-left, .seg-right")) { const seg = e.target.firstElementChild; seg.scrollTo({ left: segArrow(seg), behavior: "smooth" }); } });

// Place a dropdown panel under its button, or above it when there isn't room below; the list scrolls if neither fits.
function placePopover(pop, btn) {
  const r = btn.getBoundingClientRect(), list = pop.querySelector(".pop-list");
  if (list) list.style.maxHeight = "";
  const below = innerHeight - r.bottom - 12, above = r.top - 12;
  let h = pop.offsetHeight;
  const up = h > below && above > below;
  const room = up ? above : below;
  if (h > room && list) { list.style.maxHeight = Math.max(80, list.clientHeight - (h - room)) + "px"; h = pop.offsetHeight; }
  pop.style.left = Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8)) + "px";
  pop.style.top = (up ? Math.max(8, r.top - h - 4) : r.bottom + 4) + "px";
}

const SVGNS = "http://www.w3.org/2000/svg";
const svgEl = (tag, attrs = {}, parent) => {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
};

// clean axis ticks: 0, 1,000, 2,000 … (≈4-6 of them)
function niceTicks(max, count = 5) {
  if (!(max > 0)) return [0, 1];
  const raw = max / count, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
  const ticks = [];
  for (let v = 0; v <= max + step * 0.001; v += step) ticks.push(+v.toFixed(6));
  if (ticks[ticks.length - 1] < max) ticks.push(+(ticks[ticks.length - 1] + step).toFixed(6));
  return ticks;
}
const fmtNum = (v, digits = 0) => v == null || isNaN(v) ? "–" : v.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: 0 });
// adaptive precision for rates: 1,234 · 56.7 · 0.25
const fmtRate = v => v == null || isNaN(v) ? "–" : Math.abs(v) >= 100 ? fmtNum(v, 0) : Math.abs(v) >= 10 ? fmtNum(v, 1) : fmtNum(v, 2);
const fmtTime = (t, withDate) => new Date(t * 1000).toLocaleTimeString([], withDate ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit" });
function coverageIndex(spans, t) {
  let lo = 0, hi = spans.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (spans[mid][0] <= t) lo = mid + 1; else hi = mid; }
  return lo && t <= spans[lo - 1][1] ? lo - 1 : -1;
}

/**
 * Line chart over time. One instance per container; call .update(data) with new data.
 * data = { t: [unix s], interval: s, series: [{ key, name, color, values: [..], dash?, area? }], unit, yMax?, tMin?, tMax?, coverage?, host? }
 * coverage = [[from, to], ...] there are samples for (the rest is hatched); host = the same for when the server was running
 * Gaps: null values, or a time jump > 3 intervals, break the line.
 */
let chartPatternId = 0;
class LineChart {
  // fill: take the height of the panel it sits in (one-screen layouts) instead of a fixed height
  constructor(el, { height = 230, unit = "", fmt = fmtRate, empty = "No history yet — the server records it while it runs.", fill = false } = {}) {
    this.el = el; this.height = height; this.unit = unit; this.fmt = fmt; this.emptyText = empty; this.fill = fill;
    el.classList.add("lc"); if (fill) el.classList.add("lc-fill");
    this.legend = document.createElement("div"); this.legend.className = "lc-legend"; el.appendChild(this.legend);
    this.box = document.createElement("div"); this.box.className = "lc-box"; el.appendChild(this.box);
    this.svg = svgEl("svg", { height, role: "img" }, this.box);
    this.tip = document.createElement("div"); this.tip.className = "lc-tip"; this.box.appendChild(this.tip);
    this.data = null; this.hoverI = null; this.hoverTime = null;
    new ResizeObserver(() => this.render()).observe(this.box);
    this.svg.addEventListener("pointermove", e => this.hover(e));
    this.svg.addEventListener("pointerleave", () => { this.hoverI = null; this.hoverTime = null; this.tip.style.display = "none"; this.drawCursor(); });
  }
  update(data) { this.data = data; this.render(); }
  render() {
    const svg = this.svg, d = this.data, W = this.box.clientWidth;
    if (!W) return;
    if (this.fill && this.box.clientHeight > 40) this.height = this.box.clientHeight;
    svg.setAttribute("height", this.height);
    svg.setAttribute("width", W); svg.setAttribute("viewBox", `0 0 ${W} ${this.height}`);
    svg.replaceChildren();
    this.legend.replaceChildren(...(d ? d.series : []).map(s => {
      const span = document.createElement("span"), key = document.createElement("i");
      key.style.background = s.color; if (s.dash) key.className = "dash";
      span.append(key, document.createTextNode(s.name)); return span;
    }));
    const n = d ? d.t.length : 0;
    if (n < 2 && !d?.coverage) {
      svgEl("text", { x: W / 2, y: this.height / 2, "text-anchor": "middle", class: "lc-empty" }, svg).textContent = this.emptyText;
      return;
    }
    let max = d.yMax || 0;
    for (const s of d.series) for (const v of s.values) if (v > max) max = v;
    // about one gridline per 30 px of plot height, so short charts don't stack their labels
    const nTicks = Math.max(1, Math.min(5, Math.floor((this.height - 34) / 30)));
    const ticks = niceTicks(d.yMax && max <= d.yMax ? d.yMax : max * 1.05, nTicks), yTop = ticks[ticks.length - 1];
    // left margin fits the widest tick label
    const pad = { l: 12 + Math.max(...ticks.map(v => this.fmtTick(v).length)) * 7, r: 14, t: 10, b: 24 };
    const t0 = d.tMin ?? d.t[0], t1 = d.tMax ?? d.t[n - 1], span = Math.max(1, t1 - t0);
    const x = t => pad.l + (t - t0) / span * (W - pad.l - pad.r);
    const y = v => this.height - pad.b - v / yTop * (this.height - pad.t - pad.b);
    Object.assign(this, { x, y, pad, W, t0, t1 });
    this.missing = [];
    if (d.coverage) {
      let end = t0;
      for (const [a, b] of d.coverage) {
        if (b < t0 || a > t1) continue;
        if (a > end) this.missing.push([end, Math.min(a, t1)]);
        end = Math.max(end, b);
      }
      if (end < t1) this.missing.push([end, t1]);
      if (this.missing.length) {
        const id = `lc-missing-${++chartPatternId}`, defs = svgEl("defs", {}, svg);
        const pattern = svgEl("pattern", { id, width: 12, height: 12, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" }, defs);
        svgEl("line", { x1: 0, y1: 0, x2: 0, y2: 12, stroke: "#9ca3af", "stroke-opacity": 0.3, "stroke-width": 2 }, pattern);
        for (const [a, b] of this.missing)
          svgEl("rect", { x: x(a), y: pad.t, width: x(b) - x(a), height: this.height - pad.t - pad.b, fill: `url(#${id})` }, svg);
      }
    }
    const grid = svgEl("g", { class: "lc-grid" }, svg);
    for (const v of ticks) {
      svgEl("line", { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: v === 0 ? "base" : "" }, grid);
      svgEl("text", { x: pad.l - 6, y: y(v) + 4, "text-anchor": "end" }, grid).textContent = this.fmtTick(v);
    }
    // ~5 time labels on round minutes
    const withDate = span > 20 * 3600;
    const stepS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600].find(s => span / s <= 6) || 21600;
    for (let t = Math.ceil(t0 / stepS) * stepS; t <= t1; t += stepS)
      svgEl("text", { x: x(t), y: this.height - 6, "text-anchor": "middle" }, grid).textContent = fmtTime(t, withDate && t % 86400 === 0);
    const gapS = (d.interval || 5) * 3.5;
    for (const s of d.series) {
      let path = "", area = "", seg = [];
      const flush = () => {
        if (seg.length > 1 && s.area) area += `M${seg[0][0]},${y(0)}` + seg.map(p => `L${p[0]},${p[1]}`).join("") + `L${seg[seg.length - 1][0]},${y(0)}Z`;
        seg = [];
      };
      s.values.forEach((v, i) => {
        if (v == null || (i && (d.t[i] - d.t[i - 1] > gapS ||
            (d.coverage && (coverageIndex(d.coverage, d.t[i]) < 0 ||
              coverageIndex(d.coverage, d.t[i]) !== coverageIndex(d.coverage, d.t[i - 1])))))) flush();
        if (v == null) return;
        const p = [x(d.t[i]).toFixed(1), y(v).toFixed(1)];
        path += (seg.length ? "L" : "M") + p[0] + "," + p[1]; seg.push(p);
      });
      flush();
      if (area) svgEl("path", { d: area, fill: cssColor(s.color), "fill-opacity": 0.1, stroke: "none" }, svg);
      svgEl("path", { d: path, fill: "none", stroke: cssColor(s.color), "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round",
                      ...(s.dash ? { "stroke-dasharray": "5 4" } : {}) }, svg);
    }
    if (n < 2) svgEl("text", { x: W / 2, y: this.height / 2, "text-anchor": "middle", class: "lc-empty" }, svg).textContent = this.emptyText;
    this.cursor = svgEl("g", {}, svg);
    this.drawCursor();
  }
  fmtTick(v) { return v >= 10000 ? fmtNum(v / 1000, 1) + "k" : fmtNum(v, v < 10 ? 2 : 0); }
  hover(e) {
    const d = this.data; if (!d || (!d.coverage && d.t.length < 2) || !this.x) return;
    const r = this.svg.getBoundingClientRect(), mx = e.clientX - r.left;
    if (d.coverage && (mx < this.pad.l || mx > this.W - this.pad.r)) { this.hoverI = null; this.hoverTime = null; this.tip.style.display = "none"; this.drawCursor(); return; }
    const time = this.t0 + (mx - this.pad.l) / (this.W - this.pad.l - this.pad.r) * (this.t1 - this.t0);
    if (d.coverage && coverageIndex(d.coverage, time) < 0) {
      this.hoverI = null; this.hoverTime = time; this.drawCursor();
      this.tip.classList.add("lc-gap-tip");
      this.tip.replaceChildren();
      const head = document.createElement("div"); head.className = "lc-tip-head";
      head.textContent = new Date(time * 1000).toLocaleString();
      const note = document.createElement("div");
      note.textContent = d.host && coverageIndex(d.host, time) >= 0 ? "The web host (server.py) was running, but it could not get valid power data from FRM." :
        "The web host (server.py) was not running during this interval.";
      this.tip.append(head, note); this.tip.style.display = "block";
      const tw = this.tip.offsetWidth;
      this.tip.style.left = (mx + 14 + tw > this.W ? Math.max(0, mx - tw - 14) : mx + 14) + "px";
      return;
    }
    if (!d.t.length) return;
    this.hoverTime = null;
    this.tip.classList.remove("lc-gap-tip");
    let best = 0, bd = Infinity;
    d.t.forEach((t, i) => { const dd = Math.abs(this.x(t) - mx); if (dd < bd) { bd = dd; best = i; } });
    this.hoverI = best; this.drawCursor();
    // values lead, names follow; line keys
    this.tip.replaceChildren();
    const head = document.createElement("div"); head.className = "lc-tip-head";
    head.textContent = new Date(d.t[best] * 1000).toLocaleString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", month: "short", day: "numeric" });
    this.tip.appendChild(head);
    for (const s of d.series) {
      const row = document.createElement("div"), key = document.createElement("i"), b = document.createElement("b"), name = document.createElement("span");
      key.style.background = s.color; b.textContent = s.values[best] == null ? "–" : this.fmt(s.values[best]) + (this.unit ? " " + this.unit : "");
      name.textContent = s.name; row.append(key, b, name); this.tip.appendChild(row);
    }
    this.tip.style.display = "block";
    const tw = this.tip.offsetWidth, px = this.x(d.t[best]);
    this.tip.style.left = (px + 14 + tw > this.W ? px - tw - 14 : px + 14) + "px";
  }
  drawCursor() {
    if (!this.cursor) return;
    this.cursor.replaceChildren();
    const d = this.data, i = this.hoverI;
    if (!d || (this.hoverTime == null && (i == null || i >= d.t.length))) return;
    const px = this.x(this.hoverTime ?? d.t[i]);
    svgEl("line", { x1: px, x2: px, y1: this.pad.t, y2: this.height - this.pad.b, class: "lc-cross" }, this.cursor);
    if (this.hoverTime != null) return;
    for (const s of d.series) if (s.values[i] != null)
      svgEl("circle", { cx: px, cy: this.y(s.values[i]), r: 4, fill: cssColor(s.color), class: "lc-dot" }, this.cursor);
  }
}

/**
 * Horizontal bar rows (HTML): label | track with fill (+ optional lighter "cap" segment) | value text.
 * rows = [{ label (html), value, cap?, text, title?, key?, cls? }]; scale = max of value/cap across rows.
 */
function hbars(el, rows, { color = "var(--s1)", capColor = "var(--s1-dim)" } = {}) {
  const max = Math.max(1e-9, ...rows.map(r => Math.max(r.value, r.cap || 0)));
  setRows(el, rows.length ? rows.map((r, i) => ({ key: r.key ?? "#" + i, html: `<div class="hb${r.cls ? " " + r.cls : ""}"${r.title ? ` title="${esc(r.title)}"` : ""}${r.key ? ` data-key="${esc(r.key)}"` : ""}>
      <div class="hb-label">${r.label}</div>
      <div class="hb-track">${r.cap ? `<i class="cap" style="width:${r.cap / max * 100}%;background:${capColor}"></i>` : ""}<i style="width:${r.value / max * 100}%;background:${r.color || color}"></i></div>
      <div class="hb-val">${r.text}</div></div>` })) : [{ key: "none", html: `<div class="muted">Nothing here.</div>` }]);
}

// ---- shared small helpers for the new tabs ----------------------------------------------------
const iconSlug = name => String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const WARN = `<b class="warn-text">⚠</b>`;   // the mark on what needs a look
const icon = (name, cls = "icon") => name ? `<img class="${cls}" src="/img/icons/${iconSlug(name)}.png?v=2" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : "";
const pct = v => v == null || isNaN(v) ? "–" : `${Math.round(v)}%`;
const bar = (frac, color) => `<span class="fill"><i style="width:${Math.max(0, Math.min(1, frac)) * 100}%;background:${color || "var(--accent)"}"></i></span>`;

// a search box's ×: shown while something is typed in it, emptying it on a click (index.html)
const CLEAR_X = `<button class="x" aria-label="Clear this search" data-tip="Clear this search"></button>`;

// sortable table with resizable columns, used by every tab.
// cols = [{ key, label, title?, num?, val(row) -> sort value, cell(row) -> html, cls?, minW?, fitContent?,
//           tip?(row) -> html, hide?(rows) -> bool, filter? }] — title and tip show in the hover popup, over the header
// and over a cell; a column with hide() is left out while that's true (one the game doesn't report yet, say).
// A filter row under the headers:
//   filter: { text: row => string, placeholder? }                         search box (all words must match)
//   filter: { value: row => string | string[], all?: () => [{ value, label?, group? }], label?: value => html, noun? }
//           multi-select dropdown; `all` lists every possible value (ones no row has are greyed out), otherwise the
//           values present are listed
//   modes: "Route includes"   for rows with several values: the dropdown offers any / all of what's picked, after these words
//   get?/set?: keep the filter's state outside the table (e.g. shared with tiles or toolbar buttons)
// Options are counted against the other columns' filters. onFilter() is called after a filter changes.
// Widths: measured from the content on first render, then fixed; drag a header edge to resize, double-click it
// to fit the content. fitContent columns don't share spare width and follow their current contents unless resized.
// Sort and widths are remembered under storeKey.
// virtual: only the rows in (and near) view are in the page, with spacers for the rest — for tables of thousands of
// rows. Rows that aren't shown can't be found with querySelector: use reveal() to scroll to one.
// key(row): what makes it the same row after a refresh. isSel(row): the selected one, which keeps its place on screen
// when a refresh moves rows around it. highlight(pred) lights rows up (hovering the map) until the next call.
// filtered: the rows the column filters leave (what the maps show). shown: those the table lists (see relate).
class DataTable {
  constructor(el, cols, { sortKey, dir = 1, rowAttrs = () => "", empty = "Nothing to show.", storeKey, onFilter, virtual = false, key = r => r.id, isSel = () => false } = {}) {
    Object.assign(this, { el, cols, all: cols, rowAttrs, empty, storeKey, onFilter, virtual, key, isSel });
    if (virtual) el.addEventListener("scroll", () => {
      if (!this.vRaf) this.vRaf = requestAnimationFrame(() => { this.vRaf = 0; this.renderWindow(false); });
    }, { passive: true });
    const load = k => { try { return k && JSON.parse(localStorage.getItem(k)); } catch { return null; } };
    const saved = load(storeKey);
    this.sort = saved && cols.some(c => c.key === saved.key) ? saved : { key: sortKey || cols[0].key, dir };
    this.widths = load(storeKey && storeKey + ".w") || {};
    this.auto = {}; this.measured = false; this.justResized = false;
    el.innerHTML = `<table class="dt"><colgroup></colgroup><thead><tr class="sort-row"></tr></thead><tbody></tbody></table>`;
    this.table = el.querySelector("table"); this.colgroup = el.querySelector("colgroup"); this.table.dt = this;
    this.head = el.querySelector("thead tr"); this.body = el.querySelector("tbody");
    this.f = load(storeKey && storeKey + ".f") || {};   // column filters: key -> text or [values]
    if (cols.some(c => c.filter)) this.buildFilters();
    this.head.addEventListener("click", e => {
      const th = e.target.closest("th[data-key]"); if (!th || this.justResized || e.target.closest(".rz")) return;
      const k = th.dataset.key;
      this.sort = { key: k, dir: this.sort.key === k ? -this.sort.dir : (this.cols.find(c => c.key === k).num ? -1 : 1) };
      try { storeKey && localStorage.setItem(storeKey, JSON.stringify(this.sort)); } catch {}
      this.render(this.rows, false);
    });
    this.head.addEventListener("mousedown", e => {
      const h = e.target.closest(".rz"); if (!h) return;
      e.preventDefault(); e.stopPropagation();
      const key = h.dataset.rz, startX = e.clientX, startW = h.parentElement.getBoundingClientRect().width;
      this.dragKey = key; h.classList.add("dragging"); document.body.classList.add("resizing");
      const move = ev => { this.widths[key] = Math.max(48, Math.round(startW + ev.clientX - startX)); this.applyWidths(); };
      const up = () => {
        removeEventListener("mousemove", move); removeEventListener("mouseup", up);
        document.body.classList.remove("resizing"); this.dragKey = null; this.applyWidths(); this.saveWidths();
        this.justResized = true; setTimeout(() => this.justResized = false, 0);   // swallow the click that follows
      };
      addEventListener("mousemove", move); addEventListener("mouseup", up);
    });
    this.head.addEventListener("dblclick", e => { const h = e.target.closest(".rz"); if (h) this.fitColumn(h.dataset.rz); });
    new ResizeObserver(() => { if (this.late && this.el.clientWidth) this.render(this.rows, this.late === 1); else if (this.measured && this.el.clientWidth) this.applyWidths(); }).observe(el);
  }
  // the filter row is built once (not on every refresh), so typing and clicking in it is never interrupted
  buildFilters() {
    const tr = document.createElement("tr"); tr.className = "filter-row"; this.head.after(tr); this.filterRow = tr;
    this.pickers = [];
    for (const c of this.cols) {
      const th = document.createElement("th"); tr.appendChild(th);
      if (!c.filter) continue;
      if (c.filter.text) {
        const inp = document.createElement("input"); inp.className = "f-input"; inp.placeholder = c.filter.placeholder || "search";
        inp.value = this.fget(c) || ""; th.appendChild(inp); th.insertAdjacentHTML("beforeend", CLEAR_X);
        inp.addEventListener("input", () => { this.fset(c, inp.value); this.filtersChanged(); });
        c._input = inp;
      } else {
        const btn = document.createElement("button"); btn.className = "f-multi"; th.appendChild(btn);
        const vals = r => { const v = c.filter.value(r); return Array.isArray(v) ? v : [v]; };
        this.pickers.push(new MultiSelect(btn, { noun: c.filter.noun ?? "values", search: "Search…",
          options: () => {
            const rows = (this.rows || []).filter(r => this.passes(r, c.key)), n = new Map();
            for (const r of rows) for (const v of vals(r)) if (v != null && v !== "") n.set(v, (n.get(v) || 0) + 1);
            const all = c.filter.all ? c.filter.all() : [...n.keys()].map(value => ({ value }));
            return all.map(o => ({ value: o.value, label: o.label || (c.filter.label ? c.filter.label(o.value) : esc(o.value)), group: o.group, ord: o.ord,
                                   n: n.get(o.value) || "", empty: !n.get(o.value) }));
          },
          modes: c.filter.modes, mode: () => this.f[c.key + "Mode"], setMode: m => { this.f[c.key + "Mode"] = m; this.filtersChanged(); },
          selected: () => this.fget(c) || [], onChange: v => { this.fset(c, v); this.filtersChanged(); } }));
      }
    }
  }
  fget(c) { return c.filter.get ? c.filter.get() : this.f[c.key]; }
  fset(c, v) { if (c.filter.set) c.filter.set(v); else this.f[c.key] = v; }
  // set a column's filter from outside (a tile, a toolbar button…)
  setFilter(key, v) { const c = this.cols.find(x => x.key === key); this.fset(c, v); if (c._input) c._input.value = v || ""; this.filtersChanged(); }
  // a dropdown filter set to just these values, or off if it is already (a tile, a status): the list from its top
  toggleFilter(key, want) {
    const now = this.fget(this.all.find(c => c.key === key)) || [];
    this.setFilter(key, now.length === want.length && want.every(v => now.includes(v)) ? [] : want); this.el.scrollTop = 0;
  }
  filtersChanged(hold = false) {
    try { this.storeKey && localStorage.setItem(this.storeKey + ".f", JSON.stringify(this.f)); } catch {}
    if (!this.rows) return;   // no data yet: its first rows come filtered
    this.render(this.rows, hold); this.onFilter && this.onFilter();
  }
  // does a row pass every column filter (except `skip`, used to count a dropdown's own options)?
  // The selected row always does: what's selected has its row, whatever the filters
  passes(r, skip) { return !skip && this.isSel(r) || this.cols.every(c => c.key === skip || this.passesCol(r, c)); }
  passesCol(r, c) {
    const f = c.filter && this.fget(c); if (!f || !f.length) return true;
    if (c.filter.text) return f.toLowerCase().split(/\s+/).filter(Boolean).every(w => String(c.filter.text(r)).toLowerCase().includes(w));
    const v = c.filter.value(r), vs = Array.isArray(v) ? v : [v];
    return this.f[c.key + "Mode"] === "all" ? f.every(x => vs.includes(x)) : f.some(x => vs.includes(x));
  }
  get filtered() { return (this.rows || []).filter(r => this.passes(r)); }
  // The selection filter: what's selected elsewhere on the tab (in its other table, say) lists only the rows that go with it
  // here. relate({ html, test(row) }) sets it (null: none) and the card's head names it: html (an icon and a name), with
  // an × that drops it, as Clear filters does (the selected row keeping its place). It's the tab's to set when the selection changes, so it stays while a row
  // of this table is picked: the rows don't jump away from under a click. The maps don't follow it (see filtered).
  relate(rel) {
    if (rel && !this.rows?.some(r => this.isSel(r))) this.el.scrollTop = 0;   // a new list: from its top
    this.rel = rel || null;
    const head = this.el.closest(".card")?.querySelector(".card-head"); if (!head) return;
    if (!this.chip) {
      this.chip = head.insertBefore(Object.assign(document.createElement("span"), { className: "rel-chip" }), head.querySelector(".b"));
      this.chip.addEventListener("click", e => { if (e.target.closest(".x")) { this.rel = null; this.filtersChanged(true); } });   // (the selected row stays where it is as the rest come back)
    }
    this.chipped();
  }
  chipped() {   // (its text may count rows, so it's kept up to date)
    const html = this.rel ? `<span class="rel-name">${typeof this.rel.html === "function" ? this.rel.html() : this.rel.html}</span><button class="x" aria-label="Remove this filter" data-tip="Show all rows again"></button>` : "";
    if (this.chip && this.chip.html !== html) this.chip.innerHTML = this.chip.html = html;
  }
  listed(r) { return this.passes(r) && (!this.rel || this.isSel(r) || !!this.rel.test(r)); }
  get shown() { return (this.rows || []).filter(r => this.listed(r)); }   // the rows in the table: filtered, and the selection filter
  hasFilters() { return !!this.rel || this.cols.some(c => { if (!c.filter) return false; const v = this.fget(c); return Array.isArray(v) ? v.length : v; }); }
  clearFilters() {
    for (const c of this.cols) if (c.filter) { this.fset(c, c.filter.text ? "" : []); delete this.f[c.key + "Mode"]; if (c._input) c._input.value = ""; }
    const listed = !!this.rel; this.rel = null;
    this.filtersChanged(listed);
  }
  saveWidths() { try { this.storeKey && localStorage.setItem(this.storeKey + ".w", JSON.stringify(this.widths)); } catch {} }
  // natural (unwrapped) header+content widths, measured once there are rows and the table is visible
  measure() {
    const t = this.table;
    t.classList.remove("fixed"); t.style.width = "auto"; this.colgroup.innerHTML = "";
    [...this.head.children].forEach(th => { this.auto[th.dataset.key] = Math.min(360, Math.max(56, Math.ceil(th.getBoundingClientRect().width))); });
    // too wide for the panel: shrink the columns the user hasn't sized, wide ones most, none below ~its header
    const keys = this.cols.map(c => c.key).filter(k => !this.widths[k]);
    const total = () => this.cols.reduce((a, c) => a + (this.widths[c.key] || this.auto[c.key]), 0);
    const min = k => Math.min(this.auto[k], this.cols.find(c => c.key === k).minW || (k === this.cols[0].key ? 130 : 80));
    for (let pass = 0, over = total() - (this.el.clientWidth - 2); over > 1 && pass < 4; pass++, over = total() - (this.el.clientWidth - 2)) {
      const room = keys.map(k => this.auto[k] - min(k)), sum = room.reduce((a, b) => a + b, 0);
      if (sum <= 0) break;
      keys.forEach((k, i) => { this.auto[k] -= Math.ceil(Math.min(room[i], over * room[i] / sum)); });
    }
    this.measured = true;
  }
  applyWidths() {
    const ws = this.cols.map(c => this.widths[c.key] || (c.fitContent && this.fitWidths?.[c.key]) || this.auto[c.key] || 100);
    // a fitContent column that grew: the columns that share the width (and weren't resized) make room, down to their minW
    const over = ws.reduce((a, b) => a + b, 0) - (this.el.clientWidth - 2);
    if (over > 0) {
      const room = this.cols.map((c, i) => c.fitContent || this.widths[c.key] || c.key === this.dragKey ? 0 : Math.max(0, ws[i] - (c.minW || (i ? 80 : 130))));
      const sum = room.reduce((a, b) => a + b, 0);
      if (sum > 0) room.forEach((r, i) => { ws[i] -= Math.min(r, Math.ceil(over * r / sum)); });
    }
    const flexible = this.cols.map((c, i) => c.fitContent ? -1 : i).filter(i => i >= 0);
    const available = this.el.clientWidth - 2 - ws.reduce((sum, w, i) => sum + (flexible.includes(i) ? 0 : w), 0);
    const settled = settleWidths(flexible.map(i => ws[i]), available, flexible.findIndex(i => this.cols[i].key === this.dragKey));
    flexible.forEach((i, j) => { ws[i] = settled[j]; });
    this.colgroup.innerHTML = ws.map(w => `<col style="width:${w}px">`).join("");
    this.table.style.width = ws.reduce((a, b) => a + b, 0) + "px";
    this.table.classList.add("fixed");
  }
  fitColumn(key) {   // double-click a header edge: size to the widest cell
    const i = this.cols.findIndex(c => c.key === key); if (i < 0) return;
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap;display:inline-block;font:14px 'Segoe UI',system-ui,sans-serif";
    this.el.appendChild(probe);
    probe.innerHTML = this.head.children[i].innerHTML; let w = probe.offsetWidth + 30;
    for (const tr of this.body.children) if (tr.children[i]) { probe.innerHTML = tr.children[i].innerHTML; w = Math.max(w, probe.offsetWidth + 22); }
    probe.remove();
    this.widths[key] = Math.max(48, Math.ceil(w)); this.applyWidths(); this.saveWidths();
  }
  render(rows, hold = true) {   // hold: keep the selected row where it is on screen (not when sorting or filtering)
    this.rows = rows;
    const cols = this.all.filter(c => !c.hide?.(rows));
    if (cols.length !== this.cols.length) {   // a column came or went
      this.cols = cols; this.measured = false;
      [...this.filterRow?.children || []].forEach((th, i) => { th.hidden = !cols.includes(this.all[i]); });
    }
    // not on screen (its tab isn't shown): it keeps what it shows, and its place, until it is again (see the ResizeObserver)
    if (this.sorted && !this.el.getClientRects().length) return void (this.late = hold ? this.late || 1 : 2);
    this.late = 0;
    const was = hold && [...this.body.children].find(tr => tr.row && this.isSel(tr.row) && this.inView(tr));
    const heldAt = was && was.offsetTop - this.el.scrollTop, heldKey = was && this.key(was.row);
    const headHtml = this.cols.map(c => `<th data-key="${c.key}" class="${c.num ? "num" : ""}${this.sort.key === c.key ? " sorted" : ""}">${c.label}${this.sort.key === c.key ? `<span class="arrow">${this.sort.dir > 0 ? "▲" : "▼"}</span>` : ""}<span class="rz" data-rz="${c.key}" title="Drag to resize · double-click to fit"></span></th>`).join("");
    if (this.headHtml !== headHtml) { this.head.innerHTML = headHtml; this.headHtml = headHtml; }   // only when it changes: a rebuilt header swallows sort clicks
    const col = this.cols.find(c => c.key === this.sort.key) || this.cols[0];
    this.chipped();
    const sorted = rows.filter(r => this.listed(r)).sort((a, b) => {
      const va = col.val(a), vb = col.val(b);
      const r = typeof va === "number" && typeof vb === "number" ? va - vb : String(va).localeCompare(String(vb), undefined, { numeric: true });
      return r * this.sort.dir || String(a.id ?? "").localeCompare(String(b.id ?? ""), undefined, { numeric: true });
    });
    this.sorted = sorted;
    if (this.virtual && sorted.length > 150) {
      const i = was ? sorted.findIndex(r => this.key(r) === heldKey) : -1;
      this.renderWindow(true, i >= 0 ? { i, y: heldAt } : hold ? this.topRow() : null);
    } else {
      this.vRange = null;
      setRows(this.body, sorted.length ? sorted.map(r => this.keyed(r)) : [{ key: "\0none", html: `<tr><td colspan="${this.cols.length}" class="muted">${this.rel && rows.some(r => this.passes(r)) ? "Nothing here goes with what's selected." : this.empty}</td></tr>` }]);
    }
    this.highlight(this.lit);
    if (!this.measured && rows.length && this.el.clientWidth) this.measure();
    if (this.measured && this.el.clientWidth && this.cols.some(c => c.fitContent && !this.widths[c.key])) {
      const { scrollTop, scrollLeft } = this.el;   // rows are shorter while nothing wraps, which would move the scroll position
      this.table.classList.remove("fixed"); this.table.style.width = "max-content"; this.colgroup.innerHTML = "";
      this.fitWidths = {};
      [...this.head.children].forEach((th, i) => {
        if (this.cols[i].fitContent) this.fitWidths[this.cols[i].key] = Math.ceil(th.getBoundingClientRect().width);
      });
      this.applyWidths();
      this.el.scrollTop = scrollTop; this.el.scrollLeft = scrollLeft;
    } else if (this.measured) this.applyWidths();
    const now = was && [...this.body.children].find(tr => tr.row && this.key(tr.row) === heldKey);
    if (now) this.el.scrollTop = now.offsetTop - heldAt;
    if (this.pickers) for (const p of this.pickers) p.refresh();
  }
  inView(tr) { const y = tr.offsetTop - this.el.scrollTop; return y + tr.offsetHeight > this.table.tHead.offsetHeight && y < this.el.clientHeight; }
  keyed(r) { return { key: this.key(r), html: this.rowHtml(r), row: r }; }
  highlight(pred) {
    this.lit = pred;
    for (const tr of this.body.children) tr.classList.toggle("hl", !!(pred && tr.row && pred(tr.row)));
  }
}

DataTable.prototype.rowHtml = function (r) {
  return `<tr ${this.rowAttrs(r)}>${this.cols.map(c => `<td class="${c.num ? "num" : ""} ${c.cls || ""}">${c.cell(r)}</td>`).join("")}</tr>`;
};
// virtual tables: the first row in view, { i: its place in the list, y: where it is on screen }
DataTable.prototype.topRow = function () {
  const n = this.vRange ? [...this.body.querySelectorAll("tr:not(.vpad)")].findIndex(tr => this.inView(tr)) : -1;
  return n < 0 ? null : { i: this.vRange[0] + n, y: this.body.querySelectorAll("tr:not(.vpad)")[n].offsetTop - this.el.scrollTop };
};
// virtual tables: put the rows around the scroll position in the page (force: even if they're already there).
// at: { i, y } keeps row i at y; heights of rows that aren't in the page are a guess, so the scroll position alone can't
DataTable.prototype.renderWindow = function (force, at) {
  if (!this.vRange && !force) return;
  const rows = this.sorted, h = this.rowH || 40, head = this.table.tHead.offsetHeight, bottom = this.el.scrollTop + this.el.clientHeight;
  if (!force) {
    const trs = this.body.querySelectorAll("tr:not(.vpad)"), z = trs[trs.length - 1];
    if ((!this.vRange[0] || trs[0].offsetTop <= this.el.scrollTop + head) && (this.vRange[1] >= rows.length || z.offsetTop + z.offsetHeight >= bottom)) return;   // what's in view is already there
    at = this.topRow();
  }
  const top = at ? at.i * h - (at.y - head) : this.el.scrollTop - head;
  const first = Math.min(rows.length, Math.max(0, Math.floor(top / h))), last = Math.min(rows.length, Math.ceil((top + this.el.clientHeight) / h) + 1);
  const a = Math.max(0, first - 30), b = Math.min(rows.length, last + 30);   // extra either side: small scrolls don't re-render
  const pad = (key, px) => px > 0 ? [{ key, html: `<tr class="vpad"><td colspan="${this.cols.length}" style="height:${Math.round(px)}px;padding:0;border:0"></td></tr>` }] : [];
  setRows(this.body, [...pad("\0top", a * h), ...rows.slice(a, b).map(r => this.keyed(r)), ...pad("\0end", (rows.length - b) * h)]);
  this.highlight(this.lit);
  this.vRange = [a, b];
  const trs = this.body.querySelectorAll("tr:not(.vpad)");   // rows wrap, so learn their average height from these
  if (at && trs[at.i - a]) this.el.scrollTop = trs[at.i - a].offsetTop - at.y;
  if (trs.length > 10) {
    const z = trs[trs.length - 1], avg = (z.offsetTop + z.offsetHeight - trs[0].offsetTop) / trs.length;
    if (avg > 0 && Math.abs(avg - h) > 0.5) this.rowH = avg;
  }
};
// scroll to the first row matching pred (rendering it first in a virtual table); returns its <tr>
DataTable.prototype.reveal = function (pred) {
  const i = (this.sorted || []).findIndex(pred); if (i < 0) return null;
  if (this.vRange && (i < this.vRange[0] || i >= this.vRange[1])) this.renderWindow(true, { i, y: this.el.clientHeight / 2 });   // by the row, not by a scroll position worked out from row heights that are a guess
  const tr = this.body.querySelectorAll("tr:not(.vpad)")[i - (this.vRange ? this.vRange[0] : 0)];
  scrollRowIntoView(tr);
  return tr;
};

/**
 * Searchable multi-select dropdown (.f-multi button + .popover).
 * options() -> [{ value, label (html), n?, empty? (greyed out), group? }]; selected() -> array; onChange(array)
 */
class MultiSelect {
  constructor(btn, { noun, search = "Search…", options, selected, onChange, modes, mode, setMode }) {
    Object.assign(this, { btn, noun, search, options, selected, onChange, modes, mode, q: "" });
    this.pop = document.createElement("div"); this.pop.className = "popover"; document.body.appendChild(this.pop);
    btn.addEventListener("click", e => { e.stopPropagation(); this.pop.classList.contains("open") ? this.close() : this.open(); });
    document.addEventListener("mousedown", e => { if (!this.pop.contains(e.target) && e.target !== btn && !btn.contains(e.target)) this.close(); });
    addEventListener("resize", () => this.close());
    this.pop.addEventListener("input", e => { if (e.target.classList.contains("pop-search")) { this.q = e.target.value; this.renderList(); } });
    this.pop.addEventListener("change", e => {
      if (e.target.type === "radio") { setMode(e.target.value); return; }
      const v = e.target.value, cur = new Set(this.selected());
      e.target.checked ? cur.add(v) : cur.delete(v);
      this.onChange([...cur]); this.refresh();
    });
    this.pop.addEventListener("click", e => {
      if (e.target.dataset.act === "clear") { this.onChange([]); this.refresh(); this.renderList(); }
      if (e.target.dataset.act === "done") this.close();
    });
    this.refresh();
  }
  refresh() {
    const n = this.selected().length;
    // noun "" (a column whose values aren't things, e.g. ranges): "All" / "2 selected", or the one value itself
    const one = n === 1 && !this.noun ? this.options().find(o => o.value === this.selected()[0]) : null;
    this.btn.innerHTML = `<span>${!this.noun ? (n ? (one ? one.label.replace(/<[^>]+>/g, "").trim() : `${n} selected`) : "All")
      : n ? `${n} ${n === 1 ? this.noun.replace(/ies$|ses$|s$/, e => ({ ies: "y", ses: "s" })[e] || "") : this.noun}` : `All ${this.noun}`}</span>`;
    this.btn.classList.toggle("f-active", n > 0);
    if (this.pop.classList.contains("open")) this.renderList();
  }
  open() {
    this.q = "";
    this.pop.innerHTML = `<input class="f-input pop-search" placeholder="${esc(this.search)}">${CLEAR_X}${this.modes ? `<div class="pop-mode">${this.modes}
      ${["any", "all"].map(m => `<label><input type="radio" name="pm" value="${m}"${(this.mode() || "any") === m ? " checked" : ""}>${m}</label>`).join("")} selected</div>` : ""}<div class="pop-list"></div>
      <div class="pop-foot"><button data-act="clear">Clear</button><button data-act="done">Done</button></div>`;
    this.pop.classList.add("open");
    this.renderList();
    placePopover(this.pop, this.btn);   // after the list is filled in, so its real height is known
    this.pop.querySelector(".pop-search").focus({ preventScroll: true });
  }
  close() { this.pop.classList.remove("open"); }
  renderList() {
    const sel = new Set(this.selected()), q = this.q.trim().toLowerCase();
    // existing ones first, greyed-out ones after; selected always shown
    const opts = this.options().filter(o => !q || o.value.toLowerCase().includes(q) || sel.has(o.value))
      .sort((a, b) => (a.empty - b.empty) || String(a.group || "").localeCompare(String(b.group || ""))
        || (a.ord != null && b.ord != null ? a.ord - b.ord : a.value.localeCompare(b.value)));   // ord: keep the list's own order
    let html = "", lastGroup = null, greyed = false;
    for (const o of opts) {
      if (o.empty && !greyed) { greyed = true; html += `<div class="pop-group">Not in your factory</div>`; lastGroup = null; }
      else if (!o.empty && o.group && o.group !== lastGroup) { html += `<div class="pop-group">${esc(o.group)}</div>`; lastGroup = o.group; }
      html += `<label class="${o.empty ? "empty" : ""}"><input type="checkbox" value="${esc(o.value)}"${sel.has(o.value) ? " checked" : ""}>${o.label}<span class="n">${o.n ?? ""}</span></label>`;
    }
    html = html || `<div class="muted" style="padding:6px 8px">No matches</div>`;
    // while it's open the page keeps refreshing: update the existing rows in place when the same options are listed,
    // so a click that lands mid-refresh isn't lost (and the list doesn't scroll back)
    const list = this.pop.querySelector(".pop-list"), t = document.createElement("template"); t.innerHTML = html;
    const key = el => [...el.children].map(c => c.tagName + (c.querySelector("input")?.value || c.textContent)).join("|");
    if (list.children.length && key(list) === key(t.content)) {
      [...t.content.children].forEach((c, i) => {
        const o = list.children[i];
        if (o.className !== c.className) o.className = c.className;
        const n = o.querySelector(".n"), cn = c.querySelector(".n"); if (n && cn && n.textContent !== cn.textContent) n.textContent = cn.textContent;
        const inp = o.querySelector("input"), ci = c.querySelector("input"); if (inp && ci) inp.checked = ci.checked;
      });
    } else list.innerHTML = html;
  }
}
