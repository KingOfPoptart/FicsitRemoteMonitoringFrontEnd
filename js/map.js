// The world map used by every tab: the in-game map image, pan/zoom, toggleable layers, hover tooltips,
// "locate" (fly to a point) and the X/Y cursor readout. Point layers are drawn here; a tab can draw
// anything else (vehicle paths, rails, moving markers) through the draw() hook. Uses the page's WORLD/IMG/worldToImg/mapImg.
"use strict";

// ---- hover popups: one look on every map -----------------------------------------------------------
// A title (name + short ID), a sub line with a coloured status pill, then labelled rows in sections. Every marker's
// tip() builds its popup from these, so they all read the same way as the machine one.
const Pop = {
  head(title, { id, sub, status, color, iconName } = {}) {
    return `<div class="mp-head"><div class="mp-title">${iconName ? icon(iconName, "icon sm") + " " : ""}${esc(title)}${id ? ` <span class="muted">${esc(id)}</span>` : ""}</div>` +
      (sub || status ? `<div class="mp-sub"><span>${sub || ""}</span>${status ? Pop.pill(status, color) : ""}</div>` : "") + `</div>`;
  },
  pill: (label, color = "var(--muted)") => `<span class="pill" style="background:color-mix(in srgb, ${color} 22%, transparent);color:${color}">${esc(label)}</span>`,
  row: (k, v, cls = "") => `<div class="row${cls ? " " + cls : ""}"><span>${k}</span><b>${v}</b></div>`,
  note: (text, cls = "muted") => `<div class="row ${cls}"><span>${text}</span></div>`,
  sec: title => popSection(title),
  unit: u => ` <small>${u}</small>`,
  item: (name, v) => Pop.row(`${icon(name, "icon sm")}${esc(name)}`, v),
  // inventory list: biggest first, "+N more" past max. FRM sends one entry per item with the amount summed over
  // the slots it takes and MaxAmount = one stack (its stack size), so the room for that item is slots * MaxAmount
  // when the caller knows the container's slot count (a 48-slot freight platform holds 4,800 of a 100-per-stack
  // ore). An item can bring its own slot count instead (a train's cargo: the freight cars holding it, 32 slots each);
  // without one the amount is shown alone. Fluids are in m³ and show / tankM3 when the tank's size is known (a
  // fluid freight car 2,400 m³, a fluid platform or truck station 3,200 m³); a one-slot fuel buffer holds one
  // fluid stack, so its slots * MaxAmount is its tank, and otherwise the m³ is shown alone.
  items(inv, { max = 8, empty = "empty", slots = 0, tankM3 = 0 } = {}) {
    const amt = i => i.Amount ?? i.amount;
    const list = (inv || []).filter(i => amt(i) > 0).sort((a, b) => amt(b) - amt(a));
    if (!list.length) return Pop.note(empty);
    return list.slice(0, max).map(i => { const name = i.Name ?? i.name, n = amt(i), stack = i.MaxAmount ?? i.stack, fit = i.slots ?? slots, cap = fit && stack >= 1 ? fit * stack : 0;
      if (fluidSet.has(name) || i.unit) { const tank = i.tankM3 || tankM3 || (fit === 1 && stack >= 1 ? stack : 0);
        return Pop.item(name, `${fmtNum(n, n < 10 ? 1 : 0)}${tank ? Pop.unit(`/ ${fmtNum(tank)} m³`) : Pop.unit("m³")}`); }
      return Pop.item(name, `${fmtNum(n)}${cap ? Pop.unit("/ " + fmtNum(cap)) : ""}`); }).join("") +
      (list.length > max ? Pop.note(`+${list.length - max} more`) : "");
  },
  // where it is: height and map position (metres, like the game's map)
  where: l => !l ? "" : Pop.row("Height", `${fmtNum(l.z / 100)}${Pop.unit("m")}`) + Pop.row("Position", `X ${fmtNum(l.x / 100)} · Y ${fmtNum(l.y / 100)}${Pop.unit("m")}`),
  compass: deg => ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"][Math.round(((deg % 360) + 360) % 360 / 45) % 8],
  mw: (now, max) => `${fmtNum(now, now < 10 ? 1 : 0)}${max != null ? Pop.unit(`of ${fmtNum(max, max < 10 ? 1 : 0)} MW`) : Pop.unit("MW")}`,
  // the one-line "what's wrong" box right under the title of anything with a problem
  why: (cls, html) => `<div class="mp-why ${cls}">${html}</div>`,
  // how far short of the full rate: "−15/min (33%)"
  short: (cur, max, unit = "/min") => max > 0 ? ` <small>−${fmtRate(Math.max(0, max - cur))}${unit.startsWith("/") ? "" : " "}${unit.trim()} (${pct(Math.max(0, max - cur) / max * 100)})</small>` : "",
  // powerFree: the No Power game rule is on, so what isn't wired up works too. FRM doesn't report the rule, but a machine that
  // runs on no circuit gives it away (set by Production.snapshot)
  powerFree: false,
  // no power: not wired up, or the grid's fuse blew (with what the grid wants vs what it can make), or (dead) the caller knows nothing reaches it
  powerWhy(pi, dead) {
    if (!pi) return "";
    if (pi.CircuitID == null || pi.CircuitID < 0) return Pop.powerFree ? "" : Pop.why("bad", "No power: not connected");
    const g = PowerNet.gridOf(pi.CircuitID);
    if (!pi.FuseTriggered && !g?.FuseTriggered) return dead ? Pop.why("bad", "No power: nothing is reaching it from its grid") : "";
    const need = g?.PowerMaxConsumed || 0, cap = g?.PowerCapacity || g?.PowerProduction || 0;
    return Pop.why("bad", `Fuse tripped${need && cap ? `: needs ${fmtNum(need)} of ${fmtNum(cap)} MW${need > cap ? ` <small>(+${pct((need - cap) / cap * 100)})</small>` : ""}` : ""}`);
  },
  // the power grid a circuit belongs to (from the shared PowerNet poll)
  grid(circuit) {
    const g = PowerNet.gridOf(circuit);
    if (!g) return circuit == null || circuit < 0 ? Pop.row("Grid", `<span class="bad-text">not connected</span>`) : "";
    return Pop.row("Grid", g.FuseTriggered ? `<span class="bad-text">fuse tripped</span>` : `${fmtNum(g.PowerConsumed)}${Pop.unit(`of ${fmtNum(g.PowerCapacity || g.PowerProduction)} MW used`)}`);
  },
  // end of a power item's map tip: on the Power tab a named Grid section after the position, elsewhere the one Grid line
  gridWhere: (circuit, loc) => activeTab === "power" ? Pop.where(loc) + Pop.gridDetail(circuit) : Pop.grid(circuit) + Pop.where(loc),
  gridDetail(circuit) {
    if (circuit == null || circuit < 0) return Pop.sec("Grid") + Pop.row("Name", `<span class="bad-text">not connected</span>`);
    const g = PowerNet.gridOf(circuit);
    if (!g) return "";
    const name = (typeof Power !== "undefined" && Power.gridLabel) ? Power.gridLabel(g) : `Group ${g.CircuitGroupID}`;
    return Pop.sec("Grid") +
      Pop.row("Name", g.FuseTriggered ? `<span class="bad-text">${esc(name)} · fuse tripped</span>` : esc(name)) +
      Pop.row("Consumption", `${fmtNum(g.PowerConsumed)}${Pop.unit("MW")}`) +
      Pop.row("Production", `${fmtNum(g.PowerProduction)}${Pop.unit("MW")}`);
  },
};

/**
 * new MapView(container, {
 *   layers: [{ key, label, color, on, shape: "dot"|"square"|"diamond"|"ring", size, swatch?: css for the button key,
 *              count?: () => n (for layers drawn by the tab instead of points) }],
 *   storeKey,                       localStorage key for which layers are on
 *   tooltip(point) -> html, onHover(point|null),
 *   onClick(point, event) -> bool   a click on a marker: true if the tab selected something for it (else the map itself picks the marker);
 *                                   onClick(null): an empty spot was clicked: the tab's selection goes
 *   draw(ctx, now, mapView)         extra drawing between the map image and the point layers
 *   animate() -> bool               repaint continuously (~30 fps) while it says something on the map is moving
 *   fitTo() -> [image points], fitLabel   what the Fit button frames (default: the visible point layers)
 *   onSpot(mx, my) -> bool          a click on something the tab draws itself (not a point); true if it used the click
 *   extraTip(mx, my) -> html        hover popup for something drawn by draw() (canvas px), when no marker / belt is under the cursor
 *   dim                             darkening over the map image (0-1)
 * })
 * setPoints(layerKey, [{ id, x, y, color?, label?, ... }]) — world coordinates (Unreal cm)
 * A layer with glide: ms (players, vehicles) eases its markers to each new position over that long instead of jumping.
 * locate(id, true) also keeps the map centred on the point (even while it glides) until the user drags the map or goes to something else.
 */
// Players on any map: MapView({ players: true }) adds this layer, and one shared poll keeps every such map updated.
const PLAYER_COLOR = "#22d3ee";   // cyan: nothing else on the maps uses it
const playerLayer = () => ({ key: "players", group: "People", label: "Players", color: PLAYER_COLOR, size: 6, shape: "player", top: true, glide: LIVE_MS });   // glide: the poll interval
// Every map can show everything (one Layers menu with every kind of thing); each kind comes from a shared source that
// fetches only while it's needed: a tab that uses its data is open (src.need() from that tab), or a map on the open
// tab has one of its layers switched on (see every() in poll.js). Switching a layer on fetches it at once.
const wanted = src => src.tabs.has(activeTab) || [...src.maps].some(mv => mv.tab === activeTab && mv.layers.some(l => l.on && !l.own && !l.always && src.owns(l.key)));   // (always: see logisticsLayers; it shows nothing on its own)
// start a source's timer (if it isn't running) and fetch now if it's wanted and has nothing yet
function runSource(src, ms) {
  if (!src.timer) src.timer = every(() => src.poll(), ms, () => wanted(src), true);
  // checked a tick later: the Vehicles map is built while the page is still starting up (before it knows the open tab)
  setTimeout(() => { if (wanted(src) && !src.loaded && !src.busy) { src.busy = true; Promise.resolve(src.timer.run()).finally(() => { src.busy = false; }); } });
}
const SOURCES = [];
// FRM 1.5.5+ getPlayer pitch = where the player is looking (-90 down .. 90 up); older FRM always sent 0
const lookLabel = p => typeof p !== "number" || p === 0 ? "" : Math.abs(p) < 5 ? " · looking ahead" : ` · looking ${p > 0 ? "up" : "down"} ${Math.round(Math.abs(p))}°`;
// Gliding markers: a point on a glide layer carries gl = { fx, fy, tx, ty, frot, trot, t0, ms } (image px, canvas degrees) and
// is drawn at glideAt(gl, now): linear from where it was last drawn to where the latest update put it.
const GLIDE_SNAP_CM = 50000;   // a jump this long (respawn, teleport) is not driving: the marker snaps instead of sliding across the map
const turnBy = d => ((d % 360) + 540) % 360 - 180;   // the shortest way round, -180..180
// view glides (Fit, Whole map, and the move onto something the map starts following): duration and ease-out cubic, as goTo
const VIEW_GLIDE_MS = 350;
const ARROWS = ["players", "veh"];   // the layers whose markers move: a double click follows one
const NEAR = 1;   // the zoom a triple click goes to (further out, if what was clicked is several things that don't fit)
const viewGlideEase = u => 1 - (1 - u) ** 3;
function glideAt(g, now) {
  const t = Math.min(1, Math.max(0, (now - g.t0) / g.ms));
  return { x: g.fx + (g.tx - g.fx) * t, y: g.fy + (g.ty - g.fy) * t, rot: g.frot == null || g.trot == null ? g.trot : g.frot + turnBy(g.trot - g.frot) * t };
}
// point q (just built, at its new position) takes over from o, the same thing in the previous update: it starts where o is drawn now
function glideFrom(q, o, ms, now) {
  if (!o) return;   // new on the map: appears where it is
  const f = o.gl ? glideAt(o.gl, now) : { x: o.ip.x, y: o.ip.y, rot: o.rot ?? null };
  const dx = q.ip.x - f.x, dy = q.ip.y - f.y;
  if (Math.hypot(dx, dy) * (WORLD.x1 - WORLD.x0) / IMG > GLIDE_SNAP_CM) return;
  const trot = typeof q.rot === "number" ? q.rot : null, moves = Math.abs(dx) + Math.abs(dy) > 0.01 || (f.rot != null && trot != null && Math.abs(turnBy(trot - f.rot)) > 0.1);
  if (!moves) return;
  q.gl = { fx: f.x, fy: f.y, tx: q.ip.x, ty: q.ip.y, frot: f.rot, trot, t0: now, ms, moves };
  q.ip = { x: f.x, y: f.y }; if (f.rot != null && trot != null) q.rot = f.rot;
}
const Players = {
  list: [], maps: new Set(), tabs: new Set(), timer: null, loaded: false, owns: k => k === "players",
  attach(mv) { this.maps.add(mv); this.push(mv); runSource(this, LIVE_MS); },
  need() { this.tabs.add(activeTab); runSource(this, LIVE_MS); },
  async poll() {
    try { this.list = await getJSON("getPlayer"); this.loaded = true; } catch { return; }
    for (const mv of this.maps) this.push(mv);
  },
  push(mv) {   // online: solid orange + name; offline: grey, dashed outline, "(offline)"
    mv.setPoints("players", this.list.filter(p => p.location).map(p => ({ id: p.ID, x: p.location.x, y: p.location.y, z: p.location.z, tip: () => playerTip(this.list.find(x => x.ID === p.ID) || p),
      label: `${p.Name}${p.Online ? " · online" + lookLabel(p.location.pitch) : " · offline"}`, name: p.Online ? p.Name : `${p.Name} (offline)`,
      rot: typeof p.location.rotation === "number" ? p.location.rotation - 90 : null,   // FRM: compass, 0 = north
      offline: !p.Online, color: p.Online ? PLAYER_COLOR : "#8c94a1" })));
    mv.playerButton();
  },
  // who the map's player button steps through: online players first, then offline ones (last seen spot), each A-Z
  order() {
    return this.list.filter(p => p.location).sort((a, b) => (b.Online ? 1 : 0) - (a.Online ? 1 : 0) ||
      String(a.Name).localeCompare(String(b.Name), undefined, { sensitivity: "base" }));
  },
};

function playerTip(p) {
  const l = p.location, dead = p.Dead || p.PlayerHP <= 0, inv = p.Inventory || [];
  return Pop.head(p.Name, { sub: p.Online ? `facing ${Pop.compass(l.rotation || 0)}` : "last seen here", status: dead ? "Dead" : p.Online ? "Online" : "Offline",
                            color: dead ? "var(--bad)" : p.Online ? PLAYER_COLOR : "var(--muted)" }) +
    Pop.sec("Player") + Pop.row("Health", `${fmtNum(p.PlayerHP)}${Pop.unit("/ 100")}`) +
    (p.Online ? Pop.row("Speed", `${fmtNum(p.Speed || 0)}${Pop.unit("km/h")}`) : "") +
    (p.Online && typeof l.pitch === "number" && l.pitch !== 0 ? Pop.row("Looking", Math.abs(l.pitch) < 5 ? "ahead" : `${l.pitch > 0 ? "up" : "down"} ${fmtNum(Math.abs(l.pitch))}°`) : "") +
    Pop.where(l) +
    (inv.length ? Pop.sec(`Carrying · ${inv.length} kind${inv.length === 1 ? "" : "s"} of item`) + Pop.items(inv, { max: 6 }) : "");
}

// Belts and pipes on any map: MapView({ logistics: seg => bool }) adds a layer per belt tier (Mk.1-Mk.6) and pipe
// tier (Mk.1-Mk.2) and draws the segments the filter keeps (all, production lines, power lines). One shared fetch
// of /logistics (the server works out the networks). opts.highlight() -> network id(s) outlines those networks on top.
const BELT_COLOR = { 1: "#4d6a85", 2: "#5d89b3", 3: "#6fa6dc", 4: "#8fc0f1", 5: "#b6d6f7", 6: "#dfecfb" };   // faster = brighter
const PIPE_COLOR = { 1: "#2dd4bf", 2: "#99f6e4" };   // teal, drawn as hollow tubes; belts are solid blue lines
const BN_SWATCH = "background:repeating-linear-gradient(90deg,#f2c14e 0 5px,transparent 5px 8px)";   // the bottlenecks' yellow dashes
// (always: a layer that's on to start with on every map. The bottlenecks' dashes go on the tiers that show, on(key), so they come with the belts and pipes wherever those are switched on)
const logisticsLayers = (keep, on) => [
  ...[1, 2, 3, 4, 5, 6].map(t => ({ key: "belt" + t, group: "Belts", label: `Mk.${t} belts`, swatch: `background:${BELT_COLOR[t]}`,
    count: () => Logistics.belts.filter(b => b.t === t && keep(b)).length })),
  { key: "lifts", group: "Belts", label: "Conveyor lifts", swatch: `background:${BELT_COLOR[4]};height:10px;width:10px;border-radius:2px;outline:1px solid #0d1013`,
    count: () => Logistics.lifts.filter(keep).length },
  { key: "beltbn", group: "Belts", label: "Bottlenecks", swatch: BN_SWATCH, always: true, count: () => Logistics.belts.filter(b => b.bn && keep(b) && on("belt" + b.t)).length + Logistics.lifts.filter(b => b.bn && keep(b) && on("lifts")).length },
  ...[1, 2].map(t => ({ key: "pipe" + t, group: "Pipes", label: `Mk.${t} pipes`,
    swatch: `background:linear-gradient(${PIPE_COLOR[t]} 0 30%, #0d1013 30% 70%, ${PIPE_COLOR[t]} 70%);height:6px`,
    count: () => Logistics.pipes.filter(b => b.t === t && keep(b)).length })),
  { key: "pumps", group: "Pipes", label: "Pumps & valves", color: PIPE_COLOR[1], shape: "pump", size: 4.5 },
  { key: "pipebn", group: "Pipes", label: "Bottlenecks", swatch: BN_SWATCH, always: true, count: () => Logistics.pipes.filter(b => b.bn && keep(b) && on("pipe" + b.t)).length },
  { key: "headlift", group: "Pipes", label: "Head lift problems", color: "var(--bad)", shape: "alert", size: 6, top: true,
    title: "Pipes higher than their pump, extractor or machine can push the fluid (they stay empty or flow slowly) and pumps working past their head lift" },
];
// head lift (server.py works it out): pipes are split at pumps into runs, each with a ceiling = its best source's height + head lift
const HL_COLOR = { bad: "var(--bad)", warn: "var(--warn)" };
const HL_TEXT = { bad: "Too high", warn: "Near limit", ok: "OK" };
const hlRunOf = id => Logistics.headlift?.runs?.find(r => r.id === id);
// how sure we are, from what's in those pipes right now
const HL_LIVE = { starved: "the rest of the run has fluid, these pieces stay empty", empty: "nothing in this run yet, so it can't be seen working",
                  partly: "partly filled: probably a slow trickle", full: "they're full anyway, so something else lifts it" };
function runTip(r) {
  const s = r.src, col = HL_COLOR[r.sev] || "var(--ok)";
  return Pop.head(r.sev === "bad" ? "Pipe too high for its head lift" : "Pipe near its head-lift limit", { sub: `${r.fluid ? esc(r.fluid) + " · " : ""}${fmtNum(r.flagged?.length || 0)} of ${fmtNum(r.pipes)} pieces in this run`,
                  status: HL_TEXT[r.sev], color: col, iconName: r.fluid || undefined }) +
    (s && !s.on ? Pop.why("bad", "Pump has no power: 0 m head lift") : Pop.why(r.sev === "bad" ? "bad" : "serious",
      `Too high: pipe at ${fmtNum(r.top.z, 1)} m, fluid reaches ${fmtNum(r.ceil, 1)} m <small>(−${fmtNum(r.over, 1)} m)</small>`)) +
    Pop.sec("Head lift") +
    (s ? Pop.row("Pushed by", `${esc(s.name)}${s.kind === "building" ? Pop.unit("fluid output") : ""}`) + Pop.row("Source height", `${fmtNum(s.z, 1)}${Pop.unit("m")}`) +
         Pop.row("Head lift", s.on ? `${fmtNum(s.lift[0])}${Pop.unit(s.lift[2] > s.lift[0] ? `m · flow stops past ${fmtNum(s.lift[2])} m` : "m")}` : `<span class="bad-text">0 m · pump has no power</span>`) +
         Pop.row("Fluid reaches", `${fmtNum(r.ceil, 1)}${Pop.unit("m high")}`) : "") +
    Pop.row("Highest pipe", `${fmtNum(r.top.z, 1)}${Pop.unit("m")}`) +
    Pop.row("Needs", `<span style="color:${col}">${fmtNum(r.need, 1)} m</span>${Pop.unit(`${fmtNum(r.over, 1)} m over`)}`) +
    (r.fill != null ? Pop.sec("Right now") + Pop.row("Those pieces", `${Math.round(r.fill * 100)}%${Pop.unit("full")}`) +
       (r.fed != null ? Pop.row("Rest of the run", `${Math.round(r.fed * 100)}%${Pop.unit("full")}`) : "") +
       (r.live ? Pop.note(HL_LIVE[r.live]) : "") : "") +
    Pop.where({ x: r.top.x, y: r.top.y, z: r.top.z * 100 });
}
function pumpTip(p) {
  const col = p.sev === "bad" ? "var(--bad)" : p.sev === "warn" ? "var(--warn)" : !p.on ? "var(--bad)" : "var(--ok)";
  const status = p.valve ? (p.limit >= 0 ? `Limit ${fmtNum(p.limit)} m³/min` : "Open") : !p.on ? "No power" : p.sev === "bad" ? "At max head lift" : p.sev === "warn" ? "Over design head lift" : p.flow ? "Pumping" : "Idle";
  const pct = p.design ? Math.min(1, (p.hl || 0) / p.max) : 0;
  return Pop.head(p.name || (p.valve ? "Valve" : "Pipeline Pump"), { id: shortId(p.id), sub: p.fluid ? esc(p.fluid) : "empty", status, color: col, iconName: p.name }) +
    (p.valve ? "" : !p.on ? Pop.why("bad", "No power: pumps nothing") : p.sev !== "ok" && p.hl != null ? Pop.why(p.sev === "bad" ? "bad" : "serious",
      `${p.sev === "bad" ? "At max head lift" : "Past design head lift"}: ${fmtNum(p.hl, 1)} of ${fmtNum(p.sev === "bad" ? p.max : p.design)} m <small>(+${Math.round(Math.max(0, p.hl - p.design) / p.design * 100)}%)</small>`) : "") +
    (p.valve ? "" : Pop.sec("Head lift") + Pop.row("Pushing now", `${p.hl == null ? "–" : fmtNum(p.hl, 1)}${Pop.unit(`m of ${fmtNum(p.design)} m design`)}`) +
       Pop.row("Gauge", `<span class="nowrap">${bar(pct, col)} ${Math.round(pct * 100)}%</span>`) +
       Pop.row("Flow stops at", `${fmtNum(p.max)}${Pop.unit("m")}`) +
       "") +
    Pop.sec("Flow") + Pop.row("Now", `${p.flow == null ? "–" : fmtRate(p.flow)}${Pop.unit("m³/min")}`) +
    (p.limit != null && p.limit >= 0 ? Pop.row("Limited to", `${fmtNum(p.limit)}${Pop.unit("m³/min")}`) : "") +
    (!p.valve ? Pop.sec("Power") + Pop.row("Using", Pop.mw(p.mw)) : "") +
    Pop.where({ x: p.x, y: p.y, z: p.z * 100 });
}
const LOGI_KEYS = new Set(["belt1", "belt2", "belt3", "belt4", "belt5", "belt6", "lifts", "pipe1", "pipe2", "pumps", "headlift", "beltbn", "pipebn"]);
const Logistics = {
  belts: [], lifts: [], pipes: [], networks: [], counts: {}, headlift: null, maps: new Set(), tabs: new Set(), listeners: new Set(), timer: null, loaded: false,
  owns: k => LOGI_KEYS.has(k),
  attach(mv) { this.maps.add(mv); this.push(mv); runSource(this, 60000); },
  start() { this.tabs.add(activeTab); runSource(this, 60000); },   // a tab that uses the networks (tables, Overview cards)
  async poll() {
    try {
      // ?bg=1: only a page in the background is asking, so the server works the networks out less often
      const r = await live("/logistics" + (document.hidden ? "?bg=1" : "")); if (!r.ok) throw 0;
      // an old result (nobody was looking, so the server stopped working it out): it is on it now, look again soon
      if (+r.headers.get("X-Age") > 90 && !document.hidden) setTimeout(() => this.poll(), 10000);
      Object.assign(this, await r.json());
      this.byId = new Map(this.networks.map(n => [n.id, n])); this.loaded = true;
    } catch { if (!this.belts.length) setTimeout(() => this.timer.run(), 5000); return; }   // server still working it out
    for (const mv of this.maps) { this.push(mv); mv.renderButtons(); mv.draw(); }
    for (const f of this.listeners) f();
  },
  push(mv) {   // pumps and head-lift warnings are markers (with popups); the pipes themselves are drawn by drawLogistics
    const hl = this.headlift, f = mv.opts.logistics;
    if (!f) return;
    const keep = ({ n }) => { const net = this.byId?.get(n); return f({ n, p: net?.p, w: net?.w }); };   // a map's filter takes pipe pieces
    mv.setPoints("pumps", (hl?.pumps || []).filter(p => keep({ n: p.n })).map(p => ({ id: p.id, x: p.x, y: p.y, z: p.z * 100, label: p.name, pump: p, tab: "pipes",
      color: p.sev === "bad" ? "#ef5f5f" : p.sev === "warn" ? "#f2c14e" : p.valve ? "#99f6e4" : PIPE_COLOR[1], tip: () => pumpTip(p) })));
    mv.setPoints("headlift", [...(hl?.runs || []).filter(r => r.sev !== "ok" && keep({ n: r.n })).map(r => ({ id: "hl:" + r.id, x: r.top.x, y: r.top.y, z: r.top.z * 100, net: r.n, run: r, tab: "pipes",
                                 color: r.sev === "bad" ? "#ef5f5f" : "#f2c14e", label: HL_TEXT[r.sev], tip: () => runTip(r) })),
                              ...(hl?.pumps || []).filter(p => p.sev !== "ok" && keep({ n: p.n })).map(p => ({ id: "hl:" + p.id, x: p.x, y: p.y, z: p.z * 100, net: p.n, tab: "pipes",
                                 color: p.sev === "bad" ? "#ef5f5f" : "#f2c14e", label: p.name, tip: () => pumpTip(p) }))]);
  },
};
// A network's halo, outside its own unchanged stroke: a dark outer edge, the shared orange (solid when picked,
// faint when hovered), then a 1 px dark gap so yellow wires and tier colours do not run into the orange.
// Callers repaint their original casing and interiors at their normal width afterwards.
function strokeNetworkOutline(mv, path, width, alpha = 1) {
  const ctx = mv.ctx;
  ctx.save(); ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.globalAlpha = alpha;
  ctx.strokeStyle = "rgba(13,16,19,.9)"; ctx.lineWidth = width + 8; ctx.beginPath(); path(); ctx.stroke();   // 1 px outer edge
  ctx.strokeStyle = "#fa9549"; ctx.lineWidth = width + 6; ctx.beginPath(); path(); ctx.stroke();            // 2 px orange outline
  ctx.strokeStyle = "rgba(13,16,19,.95)"; ctx.lineWidth = width + 2; ctx.beginPath(); path(); ctx.stroke();  // 1 px dark gap
  ctx.restore();
}
// how wide a belt is drawn at a zoom (a pipe is 2.2 times that), and half a lift marker's side: both stay visible zoomed out
const logiWidth = s => Math.max(1.3, Math.min(3, 1.4 * Math.sqrt(s / 0.3)));
const liftRadius = w => Math.max(3.5, Math.min(7.5, w * 2.6));
function drawLogistics(mv, keep, hi, hover) {
  hi = [].concat(hi ?? []); hover = [...new Set([].concat(hover ?? []))];   // network ids: the selected one; those under the mouse, or that what's selected is on (once each: drawn twice, a faint outline isn't faint)
  const nf = mv.netFocus, faded = id => nf ? nf.netFaded(id) : hi.length > 0 && !hi.includes(id);
  const ctx = mv.ctx, v = mv.view, w = logiWidth(v.s);
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  const path = segs => { for (const b of segs) { const ip = b.ip || (b.ip = b.pts.map(([x, y]) => worldToImg(x, y)));
    ip.forEach((q, i) => { const s = mv.toScreen(q); i ? ctx.lineTo(s.x, s.y) : ctx.moveTo(s.x, s.y); }); } };
  const paint = (kind, t, segs, dim = false) => {   // a tier's own colour, with a pipe's dark core
    if (!segs.length) return;
    const width = kind === "pipe" ? w * 2.2 : w, color = (kind === "pipe" ? PIPE_COLOR : BELT_COLOR)[t];
    ctx.globalAlpha = dim ? 0.35 : 0.95; ctx.strokeStyle = color; ctx.lineWidth = width; ctx.beginPath(); path(segs); ctx.stroke();
    if (kind === "pipe") {   // hollow tube: a dark core down the middle
      ctx.globalAlpha = dim ? 0.35 : 0.85; ctx.strokeStyle = "#0d1013"; ctx.lineWidth = Math.max(0.8, width * 0.38); ctx.beginPath(); path(segs); ctx.stroke();
    }
  };
  for (const [kind, list, colors] of [["pipe", Logistics.pipes, PIPE_COLOR], ["belt", Logistics.belts, BELT_COLOR]]) {
    for (const t of Object.keys(colors)) {
      if (!mv.isOn(kind + t)) continue;
      const segs = list.filter(b => b.t === +t && keep(b));
      paint(kind, t, segs.filter(b => faded(b.n)), true);
      paint(kind, t, segs.filter(b => !faded(b.n)));
    }
  }
  const outline = (id, alpha = 1) => {   // a whole network: a halo around each tier-coloured piece, not a line over it
    const parts = [["pipe", Logistics.pipes, PIPE_COLOR], ["belt", Logistics.belts, BELT_COLOR]]
      .map(([kind, list, colors]) => [kind, colors, list.filter(b => b.n === id && keep(b) && mv.isOn(kind + b.t))]).filter(([, , segs]) => segs.length);
    for (const [kind, , segs] of parts) strokeNetworkOutline(mv, () => path(segs), kind === "pipe" ? w * 2.2 : w, alpha);
    for (const [kind, colors, segs] of parts) for (const t of Object.keys(colors)) {
      const tier = segs.filter(b => b.t === +t);
      if (tier.length) paint(kind, t, tier);   // original width and tier colour inside the outline
    }
  };
  for (const id of hi) outline(id);                              // picked: solid orange, like every selected ring
  for (const id of hover) if (id != null && !hi.includes(id)) outline(id, 0.5);   // hovered or lit: faint orange, like a hovered ring
  // dashed: bottlenecks (pieces slower than another whose whole load they carry), and pipe pieces above their head lift;
  // each has its own layer, and shows on the tiers that are switched on (set(): also while the legend lights up just that layer)
  const set = k => mv.layers.find(l => l.key === k)?.on;
  for (const [kind, is, color, width, key] of [["belt", b => b.bn, "#f2c14e", w, "beltbn"], ["pipe", b => b.bn, "#f2c14e", w * 2.2, "pipebn"],
       ...["warn", "bad"].map(sev => ["pipe", b => b.hl === sev, sev === "bad" ? "#ef5f5f" : "#f2c14e", w * 2.2, "headlift"])]) {
    if (!mv.isOn(key)) continue;
    const all = Logistics[kind + "s"].filter(b => is(b) && keep(b) && set(kind + b.t));
    // like every other piece: faint while another network is picked, and edged faintly or solidly orange while its own is hovered or picked
    for (const [segs, edge, edgeAlpha, dim] of [
      [all.filter(b => !hi.includes(b.n) && !hover.includes(b.n) && faded(b.n)), "", 1, true],
      [all.filter(b => !hi.includes(b.n) && !hover.includes(b.n) && !faded(b.n)), "", 1, false],
      [all.filter(b => hover.includes(b.n) && !hi.includes(b.n)), "#fa9549", 0.5, false],
      [all.filter(b => hi.includes(b.n)), "#fa9549", 1, false],
    ]) {
      if (!segs.length) continue;
      ctx.globalAlpha = dim ? 0.35 : 1;
      if (edge) { ctx.globalAlpha = edgeAlpha; ctx.strokeStyle = edge; ctx.lineWidth = width + 7; ctx.beginPath(); path(segs); ctx.stroke(); ctx.globalAlpha = 1; }
      ctx.strokeStyle = "rgba(13,16,19,.9)"; ctx.lineWidth = width + 4; ctx.beginPath(); path(segs); ctx.stroke();
      ctx.strokeStyle = color; ctx.lineWidth = width + 1.5; ctx.setLineDash([6, width + 5.5]); ctx.beginPath(); path(segs); ctx.stroke(); ctx.setLineDash([]);   // 4 px between the dashes' round ends
    }
  }
  // conveyor lifts: belt pieces that go straight up, so a marker on top of the belts (belt colour by tier, ↕)
  const bnOn = mv.isOn("beltbn");
  if (set("lifts") && (mv.isOn("lifts") || bnOn)) {
    const r = liftRadius(w);
    for (const l of Logistics.lifts) {
      const bn = l.bn && bnOn;
      if (!keep(l) || !(bn || mv.isOn("lifts"))) continue;
      const q = mv.toScreen(l.ip || (l.ip = worldToImg(l.x, l.y)));
      if (q.x < -10 || q.y < -10 || q.x > mv.canvas.clientWidth + 10 || q.y > mv.canvas.clientHeight + 10) continue;
      const picked = hi.includes(l.n), on = picked || hover.includes(l.n), dim = faded(l.n) && !hover.includes(l.n) ? 0.4 : 1;
      const edge = on ? "#fa9549" : "", edgeAlpha = picked ? 1 : 0.5;
      ctx.globalAlpha = dim;
      if (edge && bn) {   // a bottleneck stays yellow inside its network's edge, like the dashed belts
        ctx.globalAlpha = edgeAlpha; ctx.strokeStyle = edge; ctx.lineWidth = 2; ctx.beginPath(); ctx.roundRect(q.x - r - 2.5, q.y - r - 2.5, r * 2 + 5, r * 2 + 5, r * 0.35 + 2.5); ctx.stroke(); ctx.globalAlpha = dim;
      }
      ctx.fillStyle = BELT_COLOR[l.t] || BELT_COLOR[1]; ctx.strokeStyle = bn ? "#f2c14e" : edge || "#0d1013"; ctx.lineWidth = on || bn ? 2.5 : 1.5;
      ctx.beginPath(); ctx.roundRect(q.x - r, q.y - r, r * 2, r * 2, r * 0.35); ctx.fill();
      ctx.globalAlpha = edge && !bn ? edgeAlpha : dim; ctx.stroke(); ctx.globalAlpha = dim;
      if (r >= 4.5) {   // ↕ arrow
        const a = r * 0.62, h = r * 0.32;
        ctx.strokeStyle = "#0d1013"; ctx.lineWidth = 1.4; ctx.beginPath();
        ctx.moveTo(q.x, q.y - a); ctx.lineTo(q.x, q.y + a);
        ctx.moveTo(q.x - h, q.y - a + h); ctx.lineTo(q.x, q.y - a); ctx.lineTo(q.x + h, q.y - a + h);
        ctx.moveTo(q.x - h, q.y + a - h); ctx.lineTo(q.x, q.y + a); ctx.lineTo(q.x + h, q.y + a - h); ctx.stroke();
      }
    }
  }
  ctx.globalAlpha = 1;
}

// tooltip for a belt / pipe: the piece itself, then its whole network
const BELT_IPM = { 1: 60, 2: 120, 3: 270, 4: 480, 5: 780, 6: 1200 }, PIPE_M3 = { 1: 300, 2: 600 };
// why a piece is a bottleneck: [mk, tk, fs] (see the server), each a line or ""
const slowWhy = (s, belt) => { const v = x => `${fmtRate(x)}${belt ? "" : " m³"}/min`, R = belt ? BELT_IPM : PIPE_M3, than = `${v(R[s.t])} is slower than`, [a, b] = s.fs || [];
  return [s.mk ? `${than} the ${v(s.mk)} ${belt ? "the producers before it can produce" : "that has to get through it"}` : "",
    s.tk ? `${than} the ${v(s.tk)} the consumers after it can consume` : "",
    a || b ? `${than} ${!belt ? `${v(R[a || b])} ${a && b ? "around" : "next to"}` : a === b ? `${v(R[a])} around` : [a && `${v(R[a])} before`, b && `${v(R[b])} after`].filter(Boolean).join(" and ")} it` : ""]; };
function netTooltip(n, seg) {
  if (!n) return "";
  const lift = seg?.h != null, belt = n.kind === "belt", t = seg?.t, unit = belt ? "items/min" : "m³/min";
  const what = n.p && n.w ? "production + power" : n.p ? "production" : n.w ? "power" : "other";
  const kinds = Object.entries(n.touches);
  const run = !belt && seg?.hl && seg.r && hlRunOf(seg.r);
  return Pop.head(`Mk.${t || "?"} ${lift ? "Conveyor Lift" : belt ? "Conveyor Belt" : "Pipeline"}`, { sub: `part of a ${n.kind} network`, status: what[0].toUpperCase() + what.slice(1),
                  color: belt ? BELT_COLOR[t] || BELT_COLOR[1] : PIPE_COLOR[t] || PIPE_COLOR[1] }) +
    (run && run.src ? !run.src.on ? Pop.why("bad", "Pump has no power: 0 m head lift")
      : Pop.why(seg.hl === "bad" ? "bad" : "serious", `Too high: piece at ${fmtNum(seg.z, 1)} m, fluid reaches ${fmtNum(run.ceil, 1)} m <small>(−${fmtNum(Math.max(0, seg.z - run.ceil), 1)} m)</small>`) : "") +
    (seg?.bn ? slowWhy(seg, belt).filter(Boolean).map(w => Pop.why("serious", `Bottleneck: ${w}`)).join("") : "") +
    Pop.sec("This piece") + Pop.row("Carries up to", belt ? `${fmtNum(BELT_IPM[t])}${Pop.unit("items/min")}` : `${fmtNum(PIPE_M3[t])}${Pop.unit("m³/min")}`) +
    (lift ? Pop.row("Lifts", `${fmtNum(seg.h, 1)}${Pop.unit("m " + (seg.up ? "up" : "down"))}`) : "") +
    (!belt && seg?.c != null ? (seg.fl ? Pop.item(seg.fl, `${Math.round(seg.c * 100)}%${Pop.unit("full")}`) : Pop.row("Holds", "empty")) +
       Pop.row("Flow", `${fmtRate(Math.abs(seg.f || 0))}${Pop.unit("m³/min")}`) : "") +
    (!belt && seg?.z != null ? Pop.row("Highest point", `${fmtNum(seg.z, 1)}${Pop.unit("m")}`) : "") +
    (!belt ? pipeHeadLift(seg) : "") +
    [["prod", "Production", belt ? "unknown" : "no producers"], ["cons", "Consumption", "no consumers"]].map(([side, title, none]) => {   // what is put on it and taken off it
      const list = sideRows(n, side, unit, side === "prod" && n.items || []);
      return Pop.sec(`${title}${n[side] ? NOW_MAX : ""}`) + (list.slice(0, 6).join("") || Pop.note(netEnds(n, side, true) || none)) + (list.length > 6 ? Pop.note(`+${list.length - 6} more`) : "") + (side === "cons" ? shortNotes(n) : ""); }).join("") +
    Pop.sec("Whole network") + Pop.row("Length", n.len >= 1000 ? `${fmtNum(n.len / 1000, 1)}${Pop.unit("km")}` : `${fmtNum(n.len)}${Pop.unit("m")}`) +
    Pop.row("Pieces", `${fmtNum(n.segs)}${n.lifts ? Pop.unit(`+ ${n.lifts} lift${n.lifts > 1 ? "s" : ""}`) : ""}`) +
    Pop.row("Bottleneck", n.cap ? `${fmtNum(n.cap)}${Pop.unit(belt ? "items/min" : "m³/min")}` : `<span class="muted">none</span>`) +
    (n.open ? Pop.row("Open ends", `<span class="warn-text">${n.open}</span>`) : "") +
    Pop.sec("Connects to") + (kinds.slice(0, 6).map(([k, c]) => {   // and what its producers and consumers make and take of what the network carries
      const r = [["prod", "producing"], ["cons", "consuming"]].map(([side, verb]) => [verb, [0, 1].map(i => Object.values(n[side] || {}).reduce((a, kinds) => a + (kinds[k]?.[i] || 0), 0))])
        .filter(([, v]) => v[1]).map(([verb, v]) => `<small>${verb}</small> ${rateText(v)}`);
      return r.length ? r.map((t, i) => Pop.row(i ? "" : `${esc(k)} <small>×${c}</small>`, t)).join("") : Pop.row(esc(k), `×${c}`); }).join("") || Pop.note("nothing found")) +
    (kinds.length > 6 ? Pop.note(`+${kinds.length - 6} more kinds`) : "");
}

// what a network's producers make (side "prod") and its consumers take ("cons") of what it carries, the most first: per item
// v = [now, if they ran non-stop at their clock speeds] per minute, and kinds = the same per kind of machine, with how many
// there are. Shown the way the Production tab shows a machine's rates: now / max
const netSide = (n, side) => Object.entries(n[side] || {}).map(([item, kinds]) => ({ item, kinds: Object.entries(kinds),
  v: [0, 1].map(i => Object.values(kinds).reduce((a, k) => a + k[i], 0)) })).sort((a, b) => b.v[1] - a.v[1]);
// ⚠ what its consumers take more of than its producers make: now (by more than a quarter, and 3% of what they can take:
// the rates are averages that lag, so less means nothing) and at most. Items no machine on the network makes are left out
const netShort = n => { const p = netSide(n, "prod"), both = netSide(n, "cons").map(c => [c, p.find(x => x.item === c.item)]).filter(x => x[1]);
  return { now: both.filter(([c, m]) => c.v[0] - m.v[0] > Math.max(0.25 * m.v[0], 0.03 * c.v[1])), max: both.filter(([c, m]) => c.v[1] > m.v[1] * 1.001) }; };
const shortNotes = n => { const s = netShort(n), per = v => `${fmtRate(v)}${n.kind === "belt" ? "" : " m³"}/min`;
  const who = c => Object.keys(n.cons).length > 1 ? `${esc(c.item)}: consumers` : "Consumers";   // which item, if it takes several
  const l = [...s.now.map(([c, m]) => `${who(c)} consume ${per(c.v[0])} now, producers produce ${per(m.v[0])}`),
             ...s.max.map(([c, m]) => `${who(c)} can consume ${per(c.v[1])}, producers can produce ${per(m.v[1])}`)];
  return l.slice(0, 4).map(t => Pop.note("⚠ " + t, "warn-text")).join("") + (l.length > 4 ? Pop.note(`+${l.length - 4} more`) : "") +
    (l.length && n.from?.length ? Pop.note(`the rest comes ${netEnds(n, "prod", true)}`) : ""); };
// a popup's rows for that: each item with its rate, then the items put on the network that nothing on it makes (out of storage or a station)
const sideRows = (n, side, unit, put = []) => { const f = netSide(n, side);
  return [...f.map(x => Pop.item(x.item, rateText(x.v, unit))), ...put.filter(i => !f.some(x => x.item === i)).map(i => Pop.item(i, `<span class="muted">${netEnds(n, side, true) || "no producers"}</span>`))]; };
// where its things come from (side "prod") or go to ("cons") when no machine makes or takes them: the kinds of storage,
// station and sink at its ends, by name (full) or in a word
const END_WORD = name => /Station|Platform/.test(name) ? "station" : /Container|Buffer/.test(name) ? "storage" : /Uploader/.test(name) ? "depot" : /Sink/.test(name) ? "sink" : /Drone Port/.test(name) ? "drone port" : name;
const netEnds = (n, side, full) => { const l = n[side === "prod" ? "from" : "to"] || [];
  return l.length ? `${side === "prod" ? "from" : "to"} ${[...new Set(l.map(full ? esc : END_WORD))].join(", ")}` : ""; };
const rateText = (v, unit = "") => `${fmtRate(v[0])} / ${fmtRate(v[1])}${unit && Pop.unit(unit)}`, NOW_MAX = " (now / max)";

// the head-lift lines of a pipe piece's popup: what pushes the fluid here, how high that reaches, and this piece
function pipeHeadLift(seg) {
  const r = seg?.r && hlRunOf(seg.r);
  if (!r) return "";
  if (r.gas) return Pop.row("Head lift", `<span class="muted">not needed for a gas</span>`);
  if (!r.src) return Pop.row("Head lift", `<span class="muted">nothing pushes into this run</span>`);
  const col = HL_COLOR[seg.hl] || "var(--ok)";
  return Pop.sec("Head lift") + Pop.row("Pushed by", `${esc(r.src.name)}${Pop.unit(`at ${fmtNum(r.src.z, 1)} m`)}`) +
    Pop.row("Reaches", r.src.on ? `${fmtNum(r.ceil, 1)}${Pop.unit(`m high (${fmtNum(r.src.lift[0])} m lift)`)}` : `<span class="bad-text">pump has no power</span>`) +
    (seg.nd != null ? Pop.row("This piece needs", `<span style="color:${col}">${fmtNum(seg.nd, 1)} m</span>${Pop.unit(HL_TEXT[seg.hl || "ok"])}`) : "") +
    "";
}

// The power network on any map: MapView({ powerNet: (circuits, switch?) => bool }) adds power lines, poles, wall outlets,
// towers, switches and power storage, keeping the ones whose circuit(s) the filter accepts (all, or one grid).
// FRM gives poles/storage/buildings a circuit ID and switches two; lines have none, so each line takes the circuit
// of whatever its ends touch. One shared poll every 30 s.
const POWER_COLOR = "#f2d64e";
const powerLayers = keep => [
  { key: "wires", group: "Power network", label: "Power lines", swatch: `background:${POWER_COLOR};height:2px`, count: () => PowerNet.wires.filter(w => keep(w.circuits)).length },
  { key: "poles", group: "Power network", label: "Power poles", color: POWER_COLOR, size: 2.5 },
  { key: "outlets", group: "Power network", label: "Wall outlets", color: POWER_COLOR, size: 3, shape: "square" },
  { key: "towers", group: "Power network", label: "Power towers", color: "#ffe9a3", size: 6, shape: "triangle" },
  { key: "switches", group: "Power network", label: "Power switches", color: POWER_COLOR, size: 5, shape: "diamond" },
  { key: "pstorage", group: "Power network", label: "Power Storage", color: "#fff1a8", size: 4.5, shape: "square" },
];
const POWER_KEYS = new Set(["wires", "poles", "outlets", "towers", "switches", "pstorage"]);
const PowerNet = {
  wires: [], poles: [], switches: [], storage: [], things: [], usage: [], generators: [], groupOf: new Map(), maps: new Set(), listeners: new Set(), timer: null,
  tabs: new Set(), loaded: false, owns: k => POWER_KEYS.has(k),
  attach(mv) { this.maps.add(mv); if (this.loaded) this.push(mv); runSource(this, 30000); },
  need() { this.tabs.add(activeTab); runSource(this, 30000); },   // the Power tab's tables use the switches and poles
  async poll() {
    const [c, p, s, u, g, w] = await Promise.allSettled(["getCables", "getPowerPoles", "getSwitches", "getPowerUsage", "getGenerators", "getPower"].map(e => getJSON(e)));
    const ok = r => r.status === "fulfilled" ? r.value : null;
    const usage = ok(u) || [], gens = ok(g) || [], poles = ok(p) || [];   // getPowerPoles needs the newer FRM build
    this.usage = ok(u) || this.usage || [];
    this.generators = ok(g) || this.generators || [];
    this.setGrids(ok(w) || this.grids || []); this.loaded = true;
    this.poles = poles.map(x => ({ ...x, kind: /Tower/i.test(x.ClassName) ? "towers" : /Wall/i.test(x.ClassName) ? "outlets" : "poles", circuits: [x.CircuitID] }));
    this.switchStatus = s.status === "fulfilled" ? "ready" : "unavailable";
    // a switch joins two circuits; keep both for map membership, but wire ends must pick one side (see sideOfSwitch)
    this.switches = (ok(s) || []).map(x => ({ ...x, isSwitch: true, circuits: [x.Primary, x.Secondary] }));
    this.storage = usage.filter(x => /PowerStorage/.test(x.ClassName || x.ID)).map(x => ({ ...x, circuits: [x.PowerInfo?.CircuitID] }));
    // everything with a circuit and a place: what a line's end can attach to
    this.things = [...this.poles, ...this.switches, ...usage.filter(x => x.location && x.PowerInfo?.CircuitID >= 0).map(x => ({ location: x.location, circuits: [x.PowerInfo.CircuitID] })),
                   ...gens.filter(x => x.location && x.PowerInfo?.CircuitID >= 0).map(x => ({ location: x.location, circuits: [x.PowerInfo.CircuitID] }))];
    const dist2 = (t, q) => (t.location.x - q.x) ** 2 + (t.location.y - q.y) ** 2 + ((t.location.z - q.z) ** 2) / 4;
    const near = q => { let best = null, bd = 2500 ** 2;   // within 25 m
      for (const t of this.things) { const d = dist2(t, q); if (d < bd) { bd = d; best = t; } }
      return best; };
    // which side of a switch a wire end is on: the circuit it shares with whatever the other end touches. FRM doesn't
    // say which connector a wire uses, and the switch's facing doesn't tell either (checked against real saves).
    const sideOfSwitch = (sw, other) => {
      const sides = sw.circuits.filter(c => c >= 0);
      const hit = sides.filter(c => other.includes(c));
      if (hit.length) return hit;
      const groups = new Set(other.map(c => this.groupOf.get(c)).filter(g => g != null));
      const byGroup = sides.filter(c => groups.has(this.groupOf.get(c)));
      return byGroup.length ? byGroup : other.some(c => c >= 0) ? [] : sides;   // [] = the other end alone decides
    };
    this.wires = (ok(c) || []).map(x => {
      const t0 = near(x.location0), t1 = near(x.location1), c0 = t0?.circuits || [], c1 = t1?.circuits || [];
      return { a: worldToImg(x.location0.x, x.location0.y), b: worldToImg(x.location1.x, x.location1.y),
        circuits: [...new Set([...(t0?.isSwitch ? sideOfSwitch(t0, c1) : c0), ...(t1?.isSwitch ? sideOfSwitch(t1, c0) : c1)])].filter(c => c >= 0) };
    });
    for (const mv of this.maps) this.push(mv);
    for (const f of this.listeners) f();
  },
  // getPower's list: also from the tabs that have it more often, so the map's tips and red wires match what they show
  setGrids(grids) { this.grids = grids; this.groupOf = new Map(grids.flatMap(gr => (gr.AssociatedCircuits || []).map(c => [c, gr.CircuitGroupID]))); },
  gridOf(circuit) { const id = this.groupOf.get(circuit); return id == null ? null : (this.grids || []).find(g => g.CircuitGroupID === id); },
  push(mv) {
    const keep = mv.opts.powerNet, pt = (o, extra) => o.location && { id: o.ID, x: o.location.x, y: o.location.y, z: o.location.z, tab: "power", ...extra };
    for (const k of ["poles", "outlets", "towers"])
      mv.setPoints(k, this.poles.filter(x => x.kind === k && keep(x.circuits)).map(x => pt(x, { circuits: x.circuits, label: `${x.Name} · ${x.Connections} of ${x.MaxConnections} wires`, tip: () => poleTip(x) })).filter(Boolean));
    mv.setPoints("switches", this.switches.filter(x => keep(x.circuits, x)).map(x => pt(x, { circuits: x.circuits, color: x.IsOn ? POWER_COLOR : "#6b7380",
      label: `${x.SwitchTag || x.Name || "Power Switch"} · ${x.IsOn ? "on" : "off"}${x.Priority >= 0 ? ` · priority ${x.Priority}` : ""}`, tip: () => switchTip(x) })).filter(Boolean));
    mv.setPoints("pstorage", this.storage.filter(x => keep(x.circuits)).map(x => pt(x, { circuits: x.circuits, label: "Power Storage", tab: null, tip: () => pstorageTip(x) })).filter(Boolean));   // (no row anywhere)
    mv.draw();
  },
};
// Direct membership of things in the networks they touch: the belt/pipe networks a building is an end of,
// the power grid(s) its circuit is on, and hypertube networks. A selected thing keeps what it touches bright
// and dims every other network; rail tracks and drone routes are matched by the Vehicles tab.
const NetFocus = {
  _logiRef: null, _logiIndex: new Map(), _powerRefs: [], _powerIndex: new Map(),
  logiIndex() {
    if (this._logiRef !== Logistics.networks) {
      const idx = new Map();
      for (const n of Logistics.networks || []) for (const id of n.buildings || []) {
        const key = String(id), set = idx.get(key) || idx.set(key, new Set()).get(key); set.add(n.id);
      }
      this._logiRef = Logistics.networks; this._logiIndex = idx;
    }
    return this._logiIndex;
  },
  powerIndex() {
    const src = [PowerNet.usage, PowerNet.generators, PowerNet.switches, PowerNet.poles, PowerNet.storage];
    if (src.some((a, i) => a !== this._powerRefs[i])) {
      const idx = new Map(), add = (id, cs) => {
        if (id == null) return;
        for (const c of [].concat(cs || [])) if (c != null && c >= 0) {
          const key = String(id), set = idx.get(key) || idx.set(key, new Set()).get(key); set.add(c);
        }
      };
      for (const x of PowerNet.usage || []) add(x.ID, x.PowerInfo?.CircuitID);
      for (const x of PowerNet.generators || []) add(x.ID, x.PowerInfo?.CircuitID);
      for (const x of PowerNet.switches || []) add(x.ID, x.circuits);
      for (const x of PowerNet.poles || []) add(x.ID, x.circuits);
      for (const x of PowerNet.storage || []) add(x.ID, x.circuits);
      this._powerRefs = src; this._powerIndex = idx;
    }
    return this._powerIndex;
  },
  // { buildings: [...] } selects the networks directly touching those buildings; { networks: [...] },
  // { circuits: [...] } and { tubes: [...] } add explicit memberships. A property present with no values
  // means every network of that kind is dimmed.
  resolve(desc) {
    if (!desc) return null;
    const hasBuildings = Object.prototype.hasOwnProperty.call(desc, "buildings");
    const nets = new Set(), circuits = new Set(), tubes = new Set();
    for (const id of desc.networks || []) if (id != null) nets.add(id);
    for (const c of desc.circuits || []) if (c != null && c >= 0) circuits.add(c);
    for (const id of desc.tubes || []) if (id != null) tubes.add(id);
    if (hasBuildings) {
      const li = this.logiIndex(), pi = this.powerIndex();
      for (const raw of desc.buildings || []) {
        const key = String(raw), ns = li.get(key); if (ns) for (const n of ns) nets.add(n);
        const cs = pi.get(key); if (cs) for (const c of cs) circuits.add(c);
      }
    }
    // Any selection dims every network type it isn't a member of: a thing with no belt/pipe, power
    // or hypertube membership leaves every network of that type dimmed, not exempt.
    const power = { circuits, groups: new Set() };
    for (const c of circuits) { const g = PowerNet.groupOf?.get(c); if (g != null) power.groups.add(g); }
    return {
      nets, tubes, power,
      netFaded: id => !nets.has(id),
      tubeFaded: id => !tubes.has(id),
      powerFaded: cs => !(cs || []).some(c => power.circuits.has(c) || (PowerNet.groupOf?.get(c) != null && power.groups.has(PowerNet.groupOf.get(c)))),
      fadesPoint(p) {
        if (POWER_KEYS.has(p.layer)) return this.powerFaded(p.circuits);
        if (p.layer === "pumps" || p.layer === "headlift") {
          const id = p.pump ? p.pump.n : p.net;
          return id != null && !nets.has(id);
        }
        if (p.layer === "hents" || p.layer === "hexits") return p.net != null && this.tubeFaded(p.net);
        return false;
      },
    };
  },
  buildings(ids = [], circuits = []) { return { buildings: [...ids], circuits: [...circuits].filter(c => c != null && c >= 0) }; },
};

function poleTip(x) {
  const full = x.Connections >= x.MaxConnections;
  return Pop.head(x.Name, { id: shortId(x.ID), sub: x.kind === "towers" ? "power tower" : x.kind === "outlets" ? "wall outlet" : "power pole",
                            status: x.CircuitID >= 0 ? "Connected" : "No grid", color: x.CircuitID >= 0 ? POWER_COLOR : "var(--bad)" }) +
    Pop.sec("Wiring") + Pop.row("Wires", `${x.Connections}${Pop.unit(`of ${x.MaxConnections}${full ? " · full" : ""}`)}`) + Pop.gridWhere(x.CircuitID, x.location);
}
function switchTip(x) {
  const side = (on, c) => { if (!on) return `<span class="muted">nothing</span>`; const g = PowerNet.gridOf(c);
    if (!g) return "–";
    const name = (typeof Power !== "undefined" && Power.gridLabel) ? Power.gridLabel(g) : null;
    const mw = `${fmtNum(g.PowerConsumed)}${Pop.unit(`of ${fmtNum(g.PowerCapacity || g.PowerProduction)} MW`)}`;
    return name ? `${esc(name)} · ${mw}` : mw; };
  return Pop.head(x.SwitchTag || x.Name || "Power Switch", { id: shortId(x.ID), sub: x.Priority >= 0 ? `priority switch · group ${x.Priority || "undefined"}` : "power switch",
                                                             status: x.IsOn ? "On" : "Off", color: x.IsOn ? POWER_COLOR : "var(--muted)" }) +
    Pop.sec("Connects") + Pop.row("Side 1", side(x.Connected0, x.Primary)) + Pop.row("Side 2", side(x.Connected1, x.Secondary)) +
    Pop.note(x.IsOn ? "both sides share power" : "the two sides are cut off from each other") + Pop.where(x.location);
}
function pstorageTip(x) {
  const pi = x.PowerInfo || {}, g = PowerNet.gridOf(pi.CircuitID), t = v => v && v !== "00:00:00";
  return Pop.head("Power Storage", { id: shortId(x.ID), sub: "battery", status: g?.BatteryPercent != null ? `${fmtNum(g.BatteryPercent)}% charged` : null, color: POWER_COLOR }) +
    (Pop.powerWhy(pi) || (g?.BatteryOutput > 0.1 ? Pop.why("serious", `Draining: −${fmtNum(g.BatteryOutput, 1)} MW${t(g.BatteryTimeEmpty) ? ` <small>· empty in ${g.BatteryTimeEmpty}</small>` : ""}`) : "")) +
    (g ? Pop.sec("Batteries on this grid") + Pop.row("Charge", `${fmtNum(g.BatteryPercent)}%`) +
      (g.BatteryCapacity ? Pop.row("Stored", `${fmtNum(g.BatteryCapacity * g.BatteryPercent / 100)}${Pop.unit(`of ${fmtNum(g.BatteryCapacity)} MWh`)}`) : "") +
      (g.BatteryInput ? Pop.row("Charging", `${fmtNum(g.BatteryInput, 1)}${Pop.unit("MW")}`) : "") + (g.BatteryOutput ? Pop.row("Supplying", `${fmtNum(g.BatteryOutput, 1)}${Pop.unit("MW")}`) : "") +
      (t(g.BatteryTimeFull) ? Pop.row("Full in", g.BatteryTimeFull) : "") + (t(g.BatteryTimeEmpty) ? Pop.row("Empty in", g.BatteryTimeEmpty) : "") : "") +
    Pop.sec("This one") + Pop.row("Drawing", Pop.mw(pi.PowerConsumed || 0, pi.MaxPowerConsumed)) + Pop.gridWhere(pi.CircuitID, x.location);
}
function drawPowerLines(mv, keep, selected, hover) {
  if (!mv.isOn("wires") || !PowerNet.wires.length) return;
  const ctx = mv.ctx, lw = Math.max(0.7, Math.min(1.8, mv.view.s * 2));
  ctx.lineWidth = lw;
  // red when the grid is off: fuse tripped, or nothing to power it (no capacity, no production, no charge in its batteries)
  const off = new Set((PowerNet.grids || []).filter(g => g.FuseTriggered ||
    !(g.PowerCapacity > 0 || g.PowerProduction > 0 || (g.BatteryCapacity > 0 && g.BatteryPercent > 0))).map(g => g.CircuitGroupID));
  const nopower = circuits => off.size > 0 && (circuits || []).some(c => off.has(PowerNet.groupOf.get(c)));
  const wirePath = list => { for (const w of list) { const a = mv.toScreen(w.a), b = mv.toScreen(w.b); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); } };
  for (const faded of [true, false]) {   // lines off the highlighted grid first, faint; then the rest on top
    for (const bad of [false, true]) {   // yellow first; unpowered/tripped red on top so it reads clearly
      ctx.strokeStyle = bad ? (faded ? "rgba(239,95,95,.22)" : "rgba(239,95,95,.7)")
                            : (faded ? "rgba(242,214,78,.12)" : "rgba(242,214,78,.7)");
      ctx.beginPath();
      for (const w of PowerNet.wires) {
        const off = !!mv.opts.fade?.(w) || !!mv.netFocus?.powerFaded(w.circuits);
        if (!keep(w.circuits) || off !== faded || nopower(w.circuits) !== bad) continue;
        const a = mv.toScreen(w.a), b = mv.toScreen(w.b); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
      }
      ctx.stroke();
    }
  }
  // Selected generator/switch grids and hovered grids: an orange halo outside the wires, then their own
  // yellow/red lines redrawn over the casing. Picking a grid in the picker does not select a network itself.
  const ids = x => [...new Set([].concat(x ?? []).filter(id => id != null).map(String))];
  const wiresOf = (wanted, skipped = []) => {
    const yes = new Set(wanted), no = new Set(skipped);
    return PowerNet.wires.filter(w => keep(w.circuits) && (w.circuits || []).some(c => yes.has(String(PowerNet.groupOf.get(c))))
      && !(w.circuits || []).some(c => no.has(String(PowerNet.groupOf.get(c)))));
  };
  const outline = (list, alpha) => {
    if (!list.length) return;
    strokeNetworkOutline(mv, () => wirePath(list), lw, alpha);
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    for (const bad of [false, true]) {
      const part = list.filter(w => nopower(w.circuits) === bad);
      if (!part.length) continue;
      ctx.globalAlpha = .95; ctx.strokeStyle = bad ? "rgba(239,95,95,.95)" : "rgba(242,214,78,.95)";
      ctx.lineWidth = lw; ctx.beginPath(); wirePath(part); ctx.stroke();
    }
    ctx.globalAlpha = 1;
  };
  const picked = ids(selected);
  outline(wiresOf(picked), 1);
  const hovered = ids(hover).filter(id => !picked.includes(id));
  outline(wiresOf(hovered, picked), 0.5);
}

// Storage on any map: MapView({ storage: s => bool }) adds a layer per kind of storage (containers, boxes, fluid
// buffers, Dimensional Depot uploaders, crates) with the ones the filter keeps. One shared poll every second of
// getStorageInv (a big one: every 10 s) + getFluidBuffer + getCrateInv + getCloudInv (the depot's contents). getFluidBuffer, the slot counts
// and the depot limits need the newer FRM build; without them buffers are missing and slots are estimated.
const STORAGE_TYPES = {   // ClassName -> [name, kind, slots (when FRM doesn't say), icon]
  Build_StorageContainerMk1_C: ["Storage Container", "items", 24],
  Build_StorageContainerMk2_C: ["Industrial Storage Container", "items", 48],
  Build_StoragePlayer_C: ["Personal Storage Box", "box", 25],
  Build_StorageIntegrated_C: ["HUB Storage Box", "box", 25, "Personal Storage Box"],   // the box built into the HUB
  Build_StorageMedkit_C: ["Medical Storage Box", "box", 25],
  Build_StorageHazard_C: ["Hazard Storage Box", "box", 25],
  Build_CentralStorage_C: ["Dimensional Depot Uploader", "depot", 1],
  Build_PipeStorageTank_C: ["Fluid Buffer", "fluid"],
  Build_IndustrialTank_C: ["Industrial Fluid Buffer", "fluid"],
};
const STORAGE_ORDER = [...Object.values(STORAGE_TYPES).map(t => t[0]), "Dismantle Crate", "Death Crate"];
const STORAGE_COLOR = { items: "#b5e550", box: "#d9f99d", fluid: "#5eead4", depot: "#b5e550", crate: "#8c94a1" };   // lime: nothing else uses it
// one layer per kind of building (shape + colour by what it holds: items, fluid, depot, crate)
const STORAGE_SHAPE = { items: ["square", 4], box: ["square", 3], fluid: ["tank", 4.5], depot: ["diamond", 4], crate: ["ring", 4] };
const storageKind = type => Object.values(STORAGE_TYPES).find(t => t[0] === type)?.[1] || (/Crate/.test(type) ? "crate" : "items");
const storageKey = type => "st:" + type;
const storageLayers = keep => STORAGE_ORDER.map(type => { const k = storageKind(type), [shape, size] = STORAGE_SHAPE[k];
  return { key: storageKey(type), group: "Storage", label: type, color: STORAGE_COLOR[k], shape, size: type.startsWith("Industrial") ? size + 1 : size }; });
const Storage = {
  list: [], cloud: [], hasBuffers: false, maps: new Set(), tabs: new Set(), listeners: new Set(), timer: null, loaded: false,
  owns: k => k.startsWith("st:"),
  attach(mv) { this.maps.add(mv); if (this.loaded) this.push(mv); runSource(this, LIVE_MS); },
  start() { this.tabs.add(activeTab); runSource(this, LIVE_MS); },
  async poll() {
    const [s, f, c, d] = await Promise.allSettled([getJSON("getStorageInv", 9), getJSON("getFluidBuffer"), getJSON("getCrateInv"), getJSON("getCloudInv")]);
    const ok = r => r.status === "fulfilled" ? r.value : null;
    if (!ok(s) && !ok(f)) return;
    const items = inv => (inv || []).map(i => ({ name: i.Name, amount: i.Amount, stack: i.MaxAmount || 1 }));
    const used = list => list.reduce((a, i) => a + Math.ceil(i.amount / i.stack), 0);   // estimate when FRM doesn't count slots
    const box = x => {
      const [type, kind, slots] = STORAGE_TYPES[x.ClassName] || [x.Name || x.ClassName, "items", 0], list = items(x.Inventory);
      const total = x.Slots ?? slots, u = x.SlotsUsed ?? used(list);
      return { id: x.ID, cls: x.ClassName, type, kind, loc: x.location, items: list, slots: total, used: u, frac: total ? Math.min(1, u / total) : 0 };
    };
    const tank = x => { const [type] = STORAGE_TYPES[x.ClassName] || [x.Name, "fluid"];
      return { id: x.ID, cls: x.ClassName, type, kind: "fluid", loc: x.location, fluid: x.Fluid || "", content: x.Content || 0, cap: x.Capacity || 0,
               fill: x.FlowFill || 0, drain: x.FlowDrain || 0, frac: x.Capacity ? Math.min(1, (x.Content || 0) / x.Capacity) : 0,
               items: x.Fluid && x.Content > 0.01 ? [{ name: x.Fluid, amount: x.Content, fluid: true }] : [] }; };
    const crate = x => { const list = items(x.Inventory);
      return { id: x.ID, cls: "crate", type: x.Type === "Death Crate" ? "Death Crate" : "Dismantle Crate", kind: "crate",
               loc: x.location ?? x.features?.geometry?.coordinates, items: list,
               slots: 0, used: used(list), frac: 0 }; };
    this.hasBuffers = !!ok(f);
    this.list = [...(ok(s) || []).map(box), ...(ok(f) || []).map(tank), ...(ok(c) || []).map(crate)].filter(x => x.loc);
    this.byId = new Map(this.list.map(x => [x.id, x]));
    this.cloud = (ok(d) || []).map(i => ({ name: i.Name, amount: i.Amount, stack: i.MaxAmount, limit: i.Limit }));
    this.loaded = true;
    for (const mv of this.maps) this.push(mv);
    for (const fn of this.listeners) fn();
  },
  push(mv) {
    const keep = mv.opts.storage, by = {};
    for (const l of storageLayers()) by[l.key] = [];
    for (const s of this.list) if (keep(s)) (by[storageKey(s.type)] || (by[storageKey(s.type)] = [])).push({ id: s.id, x: s.loc.x, y: s.loc.y, z: s.loc.z, label: s.type, storage: s.id, tab: storageKind(s.type) === "fluid" ? "pipes" : "belts", tip: () => storageTip(this.byId.get(s.id) || s) });
    for (const [k, pts] of Object.entries(by)) mv.setPoints(k, pts);
  },
};
// how full a storage is, as text: "12 / 24 slots" or "1,234 / 2,400 m³"
const storageFill = s => s.kind === "fluid" ? `${fmtNum(s.content, s.content < 10 ? 1 : 0)} / ${fmtNum(s.cap)} m³` : s.slots ? `${fmtNum(s.used)} / ${fmtNum(s.slots)} slots` : `${fmtNum(s.used)} stacks`;
// full storage; an uploader always holds a stack, so it's only stuck when the depot is at its limit for that item
function storageWhy(s) {
  if (s.cls === "Build_CentralStorage_C") {
    const full = s.items.map(i => [i, Storage.cloud.find(c => c.name === i.name)]).find(([, c]) => c?.limit && c.amount >= c.limit);
    return full ? Pop.why("bad", `Depot full: ${esc(full[0].name)} <small>${fmtNum(full[1].amount)} / ${fmtNum(full[1].limit)}</small>`) : "";
  }
  if (s.kind === "crate" || s.frac < 0.98) return "";
  return Pop.why("bad", `Full: ${storageFill(s)}${s.kind === "fluid" && s.fill > s.drain ? ` <small>· +${fmtRate(s.fill - s.drain)} m³/min in than out</small>` : ""}`);
}
function storageTip(s) {
  if (!s) return "";
  const fullCol = s.frac >= 0.98 ? "var(--bad)" : s.frac >= 0.8 ? "var(--warn)" : "#b5e550";
  return Pop.head(s.type, { id: s.id ? shortId(s.id) : "", iconName: STORAGE_TYPES[s.cls]?.[3] || s.type,
                            sub: s.kind === "fluid" ? (s.fluid ? esc(s.fluid) : "empty") : s.kind === "crate" ? "crate" : `${s.items.length} kind${s.items.length === 1 ? "" : "s"} of item`,
                            status: s.kind === "crate" ? null : `${Math.round(s.frac * 100)}% full`, color: fullCol }) +
    storageWhy(s) +
    Pop.sec("Contents") + Pop.row(s.kind === "fluid" ? "Holding" : "Slots used", storageFill(s)) +
    (s.kind === "fluid" ? Pop.row("Filling", `${fmtRate(s.fill)}${Pop.unit("m³/min")}`) + Pop.row("Draining", `${fmtRate(s.drain)}${Pop.unit("m³/min")}`) : Pop.items(s.items, { max: 10, slots: s.slots })) +
    Pop.where(s.loc);
}

// Hypertubes on any map: MapView({ hypertubes: net => bool }) adds the tubes (hollow, like glass), their entrances
// and the open ends a ride shoots out of (an arrow the way it points). One shared fetch of /hypertubes (server.py
// works out the networks) every 30 s.
const TUBE_COLOR = "#e2e8f0";   // silver-white glass
const hypertubeLayers = keep => [
  { key: "tubes", group: "Hypertubes", label: "Hypertubes", swatch: `background:linear-gradient(${TUBE_COLOR} 0 30%, #0d1013 30% 70%, ${TUBE_COLOR} 70%);height:6px`,
    count: () => Hyper.tubes.filter(t => keep(t.n)).length },
  { key: "hents", group: "Hypertubes", label: "Hypertube entrances", color: TUBE_COLOR, size: 4.5, shape: "ring" },
  { key: "hexits", group: "Hypertubes", label: "Open ends (launch points)", color: TUBE_COLOR, size: 5, shape: "arrow" },
];
const Hyper = {
  tubes: [], entrances: [], networks: [], junctions: 0, loaded: false, maps: new Set(), tabs: new Set(), listeners: new Set(), timer: null,
  owns: k => k === "tubes" || k === "hents" || k === "hexits",
  attach(mv) { this.maps.add(mv); if (this.loaded) this.push(mv); runSource(this, 30000); },
  start() { this.tabs.add(activeTab); runSource(this, 30000); },
  async poll() {
    try { const r = await live("/hypertubes"); if (!r.ok) throw 0; Object.assign(this, await r.json()); }
    catch { return; }
    this.byId = new Map(this.networks.map(n => [n.id, n]));
    this.loaded = true;
    for (const mv of this.maps) this.push(mv);
    for (const f of this.listeners) f();
  },
  push(mv) {
    const keep = mv.opts.hypertubes;
    mv.setPoints("hents", this.entrances.filter(e => keep(e.n)).map(e => ({ id: e.id, x: e.x, y: e.y, z: e.z, net: e.n,
      color: e.fuse || !e.mw && !Pop.powerFree ? "var(--bad)" : TUBE_COLOR, tip: () => entranceTip(e) })));
    mv.setPoints("hexits", this.networks.filter(n => keep(n.id)).flatMap(n => n.exits.map((x, i) => ({ id: `${n.id}:x${i}`, x: x.x, y: x.y, z: x.z, net: n.id,
      rot: x.heading - 90, tip: () => exitTip(x, n.id) }))));
  },
};
const tubeLen = m => m >= 1000 ? `${fmtNum(m / 1000, 1)} km` : `${fmtNum(m)} m`;
const launchAngle = p => p == null ? "–" : Math.abs(p) < 3 ? "level" : `${fmtNum(Math.abs(p))}° ${p > 0 ? "up" : "down"}`;
const tubeNet = id => { const n = Hyper.byId?.get(id); return !n ? "" : Pop.sec("Its network") + Pop.row("Tube length", tubeLen(n.len)) + Pop.row("Pieces", fmtNum(n.tubes)) +
  Pop.row("Entrances", fmtNum(n.ents.length)) + (n.juncs ? Pop.row("Junctions", fmtNum(n.juncs)) : "") + Pop.row("Open ends", fmtNum(n.exits.length)) +
  Pop.row("Height range", `${fmtNum(n.z0)} – ${fmtNum(n.z1)}${Pop.unit("m")}`); };
const entranceTip = e => Pop.head("Hypertube Entrance", { id: shortId(e.id), sub: "launches you into the tube", status: e.fuse ? "Fuse tripped" : e.mw || Pop.powerFree ? "Powered" : "No power",
                                                        color: e.fuse || !e.mw && !Pop.powerFree ? "var(--bad)" : TUBE_COLOR }) +
  (Pop.powerWhy({ CircuitID: e.circuit, FuseTriggered: e.fuse }) || (!e.mw && !Pop.powerFree ? Pop.why("bad", "No power") : "")) +
  Pop.sec("Entrance") + Pop.row("Power", Pop.mw(e.mw, e.max)) + Pop.grid(e.circuit) + Pop.where(e) + tubeNet(e.n);
const exitTip = (x, net) => Pop.head("Open Tube End", { sub: "rides shoot out here", status: launchAngle(x.pitch), color: TUBE_COLOR }) +
  Pop.sec("Launch") + Pop.row("Points", launchAngle(x.pitch)) + Pop.row("Facing", Pop.compass(x.heading)) + Pop.where(x) + tubeNet(net);
function drawHypertubes(mv, keep, hi, hover) {
  if (!mv.isOn("tubes") || !Hyper.tubes.length) return;
  const ctx = mv.ctx, w = Math.max(1.6, Math.min(4, 1.8 * Math.sqrt(mv.view.s / 0.3)));
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  const path = list => { for (const t of list) { const ip = t.ip || (t.ip = t.pts.map(([x, y]) => worldToImg(x, y)));
    ip.forEach((q, i) => { const s = mv.toScreen(q); i ? ctx.lineTo(s.x, s.y) : ctx.moveTo(s.x, s.y); }); } };
  const list = Hyper.tubes.filter(t => keep(t.n));
  const paint = (segs, alpha = .95) => {
    if (!segs.length) return;
    const width = w * 2.2;
    ctx.globalAlpha = alpha; ctx.strokeStyle = TUBE_COLOR; ctx.lineWidth = width; ctx.beginPath(); path(segs); ctx.stroke();
    ctx.globalAlpha = alpha; ctx.strokeStyle = "#0d1013"; ctx.lineWidth = Math.max(0.8, w * .8);
    ctx.beginPath(); path(segs); ctx.stroke(); ctx.globalAlpha = 1;
  };
  const faded = mv.netFocus ? list.filter(t => mv.netFocus.tubeFaded(t.n)) : [], bright = mv.netFocus ? list.filter(t => !mv.netFocus.tubeFaded(t.n)) : list;
  paint(faded, .25);
  paint(bright);
  const ids = x => [...new Set([].concat(x ?? []).filter(id => id != null).map(String))];
  const paintIds = new Set(ids(hi));
  const drawOne = (id, alpha) => {
    const segs = list.filter(t => String(t.n) === id);
    if (!segs.length) return;
    strokeNetworkOutline(mv, () => path(segs), w * 2.2, alpha);
    paint(segs);
  };
  for (const id of paintIds) drawOne(id, 1);
  for (const id of ids(hover)) if (!paintIds.has(id)) drawOne(id, 0.5);
}

// Right-click any map: "open this spot in another tab's map". The view (centre in image coords + zoom) waits in
// MapView.pending until that tab's map exists and has a size (tabs build their maps on first show).
const MapCtx = {
  el: null,
  open(mv, x, y) {
    if (!this.el) {
      this.el = document.createElement("div"); this.el.className = "popover map-ctx"; document.body.appendChild(this.el);
      this.el.addEventListener("click", e => { const b = e.target.closest("[data-tab]"); if (b) { this.close(); this.go(this.from, b.dataset.tab); } });
      document.addEventListener("mousedown", e => { if (this.el && !this.el.contains(e.target)) this.close(); });
      addEventListener("keydown", e => { if (e.key === "Escape") this.close(); });
      addEventListener("scroll", () => this.close(), true); addEventListener("resize", () => this.close());
    }
    this.from = mv;
    const here = mv.tab, tabs = [...document.querySelectorAll("#tabs button[data-tab]")]
      .filter(b => b.dataset.tab !== here && MAP_TABS.includes(b.dataset.tab));
    const w = mv.mouseWorld;
    this.el.innerHTML = `<div class="pop-group">Open this spot in</div>` +
      tabs.map(b => `<button class="ctx-item" data-tab="${b.dataset.tab}">${esc(b.textContent.trim())} map</button>`).join("") +
      (w ? `<div class="ctx-coords muted">X ${fmtNum(w.x / 100)} m · Y ${fmtNum(w.y / 100)} m</div>` : "");
    this.el.classList.add("open");
    const r = this.el.getBoundingClientRect();
    this.el.style.left = Math.min(x, innerWidth - r.width - 8) + "px";
    this.el.style.top = Math.min(y, innerHeight - r.height - 8) + "px";
  },
  close() { if (this.el) this.el.classList.remove("open"); },
  go(mv, tab) { showTab(tab); },   // showTab carries the open map's view over (MapView.carry)
};
// Factory buildings on any map: machines (dots by status), generators, the HUB, the Space Elevator and AWESOME Sinks.
// The Production / Power / Sink tabs draw their own richer versions instead (a map's own layer wins over a shared one).
const GEN_COLOR = "#e879f9";
const FACTORY_LAYERS = () => [
  { key: "machines", group: "Factory", label: "Machines", color: "var(--ok)", size: 2.6, legend: "machines" },
  { key: "gens", group: "Factory", label: "Generators", color: GEN_COLOR, size: 5, shape: "diamond", legend: "gensShared" },   // fuchsia when running, so they stand out from the machines
  { key: "hub", group: "Factory", label: "The HUB", color: "#fa9549", size: 6.5, shape: "square" },
  { key: "elevator", group: "Factory", label: "Space Elevator", color: "#fa9549", size: 8, shape: "triangle" },
  { key: "sinks", group: "Factory", label: "AWESOME Sinks", color: "#818cf8", size: 6, shape: "drain", legend: "sinks" },   // red = no power
];
const hubTip = o => { const t = (FactorySrc.d.getHUBTerminal || [])[0], ms = t?.HasActiveMilestone ? t.ActiveMilestone : null;
  return Pop.head(o.Name, { sub: "your base", status: `HUB upgrade ${o.HUBLevel ?? "?"}`, color: "#fa9549" }) +
    (ms ? Pop.sec(`Milestone · Tier ${ms.TechTier} ${esc(ms.Name)}`) + (ms.Cost || []).map(c => { const tot = c.TotalCost ?? c.Amount, got = tot - (c.RemainingCost ?? tot);
      return Pop.item(c.Name, `${fmtNum(got)}${Pop.unit(`of ${fmtNum(tot)}`)}`); }).join("") : Pop.sec("Milestone") + Pop.note("none selected")) +
    (t ? Pop.row("Freighter", t.ShipDock ? "docked, ready to send" : `away${t.ShipReturn ? ` · back in ${esc(t.ShipReturn)}` : ""}`) : "") + Pop.where(o.location); };
const elevatorTip = o => { const parts = o.CurrentPhase || [], done = o.FullyUpgraded;
  const se = Progression.seState(o);
  return Pop.head(o.Name, { sub: se && !done ? `phase ${se.n}${se.phase ? " · " + esc(se.phase.name) : ""}` : "Project Assembly",
                            status: done ? "Complete" : o.UpgradeReady ? "Ready to send" : `${pct((se?.frac || 0) * 100)} done`, color: done || o.UpgradeReady ? "var(--ok)" : "#fa9549" }) +
    (parts.length && !done ? Pop.sec("This phase needs") + parts.map(c => { const got = (c.TotalCost || 0) - (c.RemainingCost || 0);
      return Pop.item(c.Name, `${fmtNum(got)}${Pop.unit(`of ${fmtNum(c.TotalCost)}`)}`); }).join("") : "") + Pop.where(o.location); };
const FactorySrc = {
  prod: null, d: {}, sinks: null, maps: new Set(), tabs: new Set(), listeners: new Set(), timer: null, loaded: false,
  owns: k => ["machines", "gens", "hub", "elevator", "sinks"].includes(k),
  attach(mv) { this.maps.add(mv); if (this.loaded) this.push(mv); runSource(this, 5000); },
  need() { this.tabs.add(activeTab); runSource(this, 5000); },
  async poll() {
    const [p, tp, se, hub, sk] = await Promise.allSettled([Production.snapshot(), getJSON("getTradingPost"), getJSON("getSpaceElevator"), getJSON("getHUBTerminal"), Sink.sinks()]);
    const ok = r => r.status === "fulfilled" ? r.value : null;
    if (ok(p)) this.prod = ok(p);
    for (const [k, r] of [["getTradingPost", tp], ["getSpaceElevator", se], ["getHUBTerminal", hub]]) if (ok(r)) this.d[k] = ok(r);
    if (ok(sk)) this.sinks = ok(sk).sinks;
    this.loaded = true;
    for (const mv of this.maps) this.push(mv);
    for (const f of this.listeners) f();
  },
  push(mv) {
    const pt = (o, extra) => o.location && { id: o.ID, x: o.location.x, y: o.location.y, z: o.location.z, ...extra }, prod = this.prod;
    if (prod) {
      mv.setShared("machines", prod.machines.filter(m => m.loc).map(m => ({ id: m.id, x: m.loc.x, y: m.loc.y, z: m.loc.z, color: Production.M_STATUS[m.status].color, st: m.status,
        label: `${m.building}${m.recipe ? " · " + m.recipe : ""} · ${Production.M_STATUS[m.status].label}`, tab: "production",
        tip: () => Production.machinePop(this.prod.machines.find(x => x.id === m.id) || m) })));
      mv.setShared("gens", (prod.gens || []).map(g => pt(g, { circuits: g.PowerInfo?.CircuitID >= 0 ? [g.PowerInfo.CircuitID] : null,
        label: `${g.Name} · ${fmtNum(g.out)} MW`, color: g.status === "running" ? GEN_COLOR : Power.G_STATUS[g.status].color, st: g.status, tab: "power", tip: () => Power.genPop(g) })).filter(Boolean));
    }
    mv.setShared("hub", (this.d.getTradingPost || []).map(o => pt(o, { label: o.Name, tip: () => hubTip(o) })).filter(Boolean));
    if (this.sinks) mv.setShared("sinks", this.sinks.map(s => ({ id: s.id, x: s.x, y: s.y, z: s.z, color: s.on ? SINK_COLOR : "var(--bad)", st: s.on ? "on" : "off", tab: "sink",
      label: `AWESOME Sink · ${s.feeds.length ? `up to ${Sink.k(Sink.feedPts(s))} points/min` : "nothing traced in"}${s.on ? "" : " · no power"}`, tip: () => Sink.tip(s) })));
    mv.setShared("elevator", (this.d.getSpaceElevator || []).map(o => pt(o, { label: o.Name, tip: () => elevatorTip(o) })).filter(Boolean));
  },
};
// Vehicles on any map: one arrow per vehicle, coloured by status (the Vehicles tab draws its own, per type).
const VEH_COLOR = { moving: "#5fcf80", docking: "#5fa8ef", full: "#5fa8ef", stopped: "#c5cad3", driven: "#c39cf7", error: "#ef5f5f" };
const VehSrc = {
  list: [], maps: new Set(), tabs: new Set(), listeners: new Set(), timer: null, loaded: false, owns: k => k === "veh",
  attach(mv) { this.maps.add(mv); if (this.loaded) this.push(mv); runSource(this, LIVE_MS); },
  need() { this.tabs.add(activeTab); runSource(this, LIVE_MS); },
  async poll() {
    try {
      const [w, t, dr, ports] = await Promise.all([getJSON("getVehicles"), getJSON("getTrains").catch(() => []),
        getJSON("getDrone").catch(() => []), getJSON("getDroneStation", 2.5).catch(() => null)]);
      if (ports) Vehicles.setDronePorts(ports);
      this.list = w.map(Vehicles.fromWheeled).concat(t.map(Vehicles.fromTrain), dr.map(Vehicles.fromDrone)); this.loaded = true;
    } catch { return; }
    for (const mv of this.maps) this.push(mv);
    for (const f of this.listeners) f();
  },
  push(mv) {
    mv.setShared("veh", this.list.filter(v => v.loc).map(v => ({ id: v.id, x: v.loc.x, y: v.loc.y, z: v.loc.z, rot: v.rot, color: VEH_COLOR[v.status], st: v.status, tab: "vehicles", rail: v.rail || null,
      label: `${v.type} ${shortId(v.id)} · ${Vehicles.statusLabel(v)}${v.nextStop ? " → " + v.nextStop : ""}`, tip: () => Vehicles.vehiclePop(this.list.find(x => x.id === v.id) || v) })));
  },
};
// Resource nodes and collectibles on any map (the Progression tab draws its own, with its resource picker)
const RESOURCE_NODE_SIZE = 7;
const resourceIcons = new Map();
function resourceIcon(name) {
  if (!resourceIcons.has(name)) {
    const image = new Image();
    image.onload = () => { for (const map of MapView.all) map.draw(); };
    image.onerror = () => console.error(`Could not load resource icon: ${name}`);
    image.src = `/img/icons/${iconSlug(name)}.png?v=2`;
    resourceIcons.set(name, image);
  }
  return resourceIcons.get(name);
}
const RESOURCE_LAYERS = () => [
  { key: "sloop", group: "Collectibles", label: "Somersloops", color: "#e66767", size: 4.5, shape: "diamond" },
  { key: "sphere", group: "Collectibles", label: "Mercer Spheres", color: "#9085e9", size: 4, shape: "diamond" },
  { key: "slug", group: "Collectibles", label: "Power slugs", color: "#3987e5", size: 3 },
  { key: "harddrive", group: "Collectibles", label: "Hard Drives", color: "#f2c14e", size: 4.5, shape: "square" },
  { key: "free", group: "Resource nodes", label: "Untapped nodes", color: "#aab1bd", size: RESOURCE_NODE_SIZE, shape: "square" },
  { key: "tapped", group: "Resource nodes", label: "Tapped nodes", color: "#199e70", size: RESOURCE_NODE_SIZE, shape: "square" },
];
const ResSrc = {
  d: {}, maps: new Set(), tabs: new Set(), listeners: new Set(), timer: null, loaded: false, nodesAt: 0,
  owns: k => ["sloop", "sphere", "slug", "harddrive", "free", "tapped"].includes(k),
  attach(mv) { this.maps.add(mv); if (this.loaded) this.push(mv); runSource(this, 10000); },
  async poll() {
    // collectibles are picked up while you watch: every time; the nodes hardly change: once they're two minutes old
    const eps = [...(Date.now() - this.nodesAt < 115000 ? [] : ["getResourceNode"]), "getArtifacts", "getPowerSlug", "getDropPod"], res = await Promise.allSettled(eps.map(e => getJSON(e)));
    eps.forEach((e, i) => { if (res[i].status === "fulfilled" && (e !== "getDropPod" || validDropPods(res[i].value))) this.d[e] = res[i].value; });
    if (eps[0] === "getResourceNode" && res[0].status === "fulfilled") this.nodesAt = Date.now();
    this.loaded = true;
    for (const mv of this.maps) this.push(mv);
  },
  push(mv) {
    const pt = (a, extra) => a.location && { id: a.ID, x: a.location.x, y: a.location.y, z: a.location.z, tab: "progression", ...extra };
    const col = name => Progression.COLLECTIBLES.find(c => c.name === name)?.color, arts = this.d.getArtifacts || [], nodes = this.d.getResourceNode || [];
    const nl = n => `${n.Name} · ${n.Purity}${n.NodeType !== "Node" ? " · " + n.NodeType : ""}${n.Exploited ? " · tapped" : ""}`;
    mv.setShared("sloop", arts.filter(a => a.Name === "Somersloop").map(a => pt(a, { label: "Somersloop", tip: () => Progression.collectTip(a) })).filter(Boolean));
    mv.setShared("sphere", arts.filter(a => a.Name === "Mercer Sphere").map(a => pt(a, { label: "Mercer Sphere", tip: () => Progression.collectTip(a) })).filter(Boolean));
    mv.setShared("slug", (this.d.getPowerSlug || []).map(a => pt(a, { label: a.Name, color: col(a.Name), tip: () => Progression.collectTip(a) })).filter(Boolean));
    mv.setShared("harddrive", remainingDropPods(this.d.getDropPod).filter(a => Number.isFinite(a.location?.x) && Number.isFinite(a.location?.y)).map(a => pt(a, { label: "Hard Drive", tip: () => dropPodTip(a) })).filter(Boolean));
    mv.setShared("free", nodes.filter(n => !n.Exploited).map(n => pt(n, { iconName: n.Name, label: nl(n), color: n.Purity === "Pure" ? "#f2f2f2" : n.Purity === "Normal" ? "#aab1bd" : "#6b7380", tip: () => Progression.nodeTip(n) })).filter(Boolean));
    mv.setShared("tapped", nodes.filter(n => n.Exploited).map(n => pt(n, { iconName: n.Name, label: nl(n), tip: () => Progression.nodeTip(n) })).filter(Boolean));
  },
};

// Map legend: layers whose markers are coloured by status name a set here (layer.legend); the legend shows the set
// once, with the layer's marker shape. Every other layer that's on gets one entry with its own swatch.
const LEGEND_SETS = {
  machines:  { name: "Machines", list: () => Production.M_STATUS },
  gens:      { name: "Generators", shape: "diamond", list: () => Power.G_STATUS },
  gensShared: { name: "Generators", shape: "diamond", list: () => ({ ...Power.G_STATUS, running: { ...Power.G_STATUS.running, color: GEN_COLOR } }) },
  consumers: { name: "Consumers", list: () => ({ on: { label: "Powered", color: "#8c94a1" }, off: { label: "No power", color: "var(--bad)" } }) },
  vehicles:  { name: "Vehicles", shape: "arrow", list: () => ({ moving: { label: "Moving", color: VEH_COLOR.moving }, docking: { label: "Docking", color: VEH_COLOR.docking }, full: { label: "Output full", color: VEH_COLOR.full },
               stopped: { label: "Stopped", color: VEH_COLOR.stopped }, driven: { label: "Driven", color: VEH_COLOR.driven }, error: { label: "Problem", color: VEH_COLOR.error } }) },
  sinks:     { name: "AWESOME Sinks", shape: "drain", list: () => ({ on: { label: "Powered", color: "#818cf8" }, off: { label: "No power", color: "var(--bad)" } }) },
};

const STATION_LAYER = { truck: "truckStations", train: "trainStations", drone: "dronePorts" };

const MAP_TABS = ["overview", "vehicles", "production", "power", "belts", "pipes", "sink", "progression"];

// Caves (js/caves.js, worked out from the game's own map files by tools/caves): the ground each one covers, and a marker
// at every way in. They never change, so there is nothing to poll.
const CAVE_COLOR = "#f2c14e", BLAST_COLOR = "#ff6b4a";
const caveLayers = () => [
  { key: "caves", group: "Caves", label: "Caves", swatch: `background:color-mix(in srgb, ${CAVE_COLOR} 25%, transparent);border:1.5px solid ${CAVE_COLOR};width:9px;height:9px;box-sizing:border-box`, count: () => CAVES.length },
  { key: "caveIn", group: "Caves", label: "Cave entrances", color: CAVE_COLOR, size: 3.5, shape: "ring", fixed: true },
  { key: "caveBlast", group: "Caves", label: "Blocked by rocks (blow them up)", color: BLAST_COLOR, size: 4, shape: "ring", fixed: true },
];
// how to get from one spot to another (cm): straight-line distance over the ground, compass direction, how far up or down
function wayTo(from, to) {
  const dx = (to.x - from.x) / 100, dy = (to.y - from.y) / 100, up = Number.isFinite(to.z) && Number.isFinite(from.z) ? Math.round((to.z - from.z) / 100) : 0, d = Math.hypot(dx, dy);
  const deg = (Math.round(Math.atan2(dx, -dy) * 180 / Math.PI) + 360) % 360;   // 0 = north (-Y), clockwise
  const far = d >= 999.5 ? `${(d / 1000).toFixed(1)} km` : `${fmtNum(d)} m`, climb = Math.abs(up) >= 5 ? `${fmtNum(Math.abs(up))} m ${up > 0 ? "up" : "down"}` : "";
  return { deg, near: d < 5, text: d < 5 ? climb || "you're here" : `${far} ${Pop.compass(deg)} (${deg}°)${climb ? ` · ${climb}` : ""}` };
}
const caveTip = (c, at, title, sub, opening) => Pop.head(title, { sub }) + (opening ? Pop.row("Opening", `${fmtNum(at.w)} × ${fmtNum(at.h)}${Pop.unit("m")}`) : "") + Pop.where(at) + Pop.sec("The cave") +
  Pop.row("Entrances", fmtNum(c.entrances.length) + (c.entrances.some(e => e.blast) ? ` (${fmtNum(c.entrances.filter(e => e.blast).length)} blocked)` : "")) +
  Pop.row("Area", `${fmtNum(c.area)}${Pop.unit("m²")}`) + Pop.row("Height", `${fmtNum(c.bottom)} to ${fmtNum(c.top)}${Pop.unit("m")}`);
const caveEntrances = () => CAVES.flatMap((c, i) => c.entrances.map((e, k) => ({ e, id: `cave${i}.${k}`, x: e.x, y: e.y, z: e.z, label: e.roof ? "Cave entrance (from above)" : "Cave entrance",
  tip: () => caveTip(c, e, "Cave entrance", e.roof ? "a hole in the roof: you drop in" : "you can walk in", true) })).filter(p => !p.e.blast));
// entrances and passages closed by cracked rocks, open once they're blown up
const caveBlocked = () => CAVES.flatMap((c, i) => [
  ...c.entrances.map((e, k) => ({ e, id: `cave${i}.${k}`, x: e.x, y: e.y, z: e.z, label: "Blocked cave entrance", tip: () => caveTip(c, e, "Blocked cave entrance", "rocks in the way: blow them up with a Nobelisk", true) })).filter(p => p.e.blast),
  ...(c.plugs || []).map((e, k) => ({ id: `cave${i}.p${k}`, x: e.x, y: e.y, z: e.z, label: "Blocked passage", tip: () => caveTip(c, e, "Blocked passage", "rocks inside the cave: blow them up with a Nobelisk to get past", false) }))]);
function drawCaves(mv) {
  const { ctx } = mv;
  ctx.lineWidth = Math.max(0.8, 1.2 * Math.sqrt(mv.view.s / 0.3)); ctx.strokeStyle = CAVE_COLOR; ctx.fillStyle = "rgba(242,193,78,.12)"; ctx.lineJoin = "round";
  for (const c of CAVES) {
    const loops = c.ip || (c.ip = c.outlines.map(o => o.map(([x, y]) => worldToImg(x, y))));
    ctx.beginPath();
    for (const o of loops) { o.forEach((p, i) => { const s = mv.toScreen(p); i ? ctx.lineTo(s.x, s.y) : ctx.moveTo(s.x, s.y); }); ctx.closePath(); }
    ctx.fill("evenodd"); ctx.stroke();   // later loops are pillars inside the first
  }
}

class MapView {
  static all = []; static pending = null; static last = null;
  // following: what the maps are following ({ id, layer }), the same on every tab like picked. Each map shows it on its own
  // map (this.following: its live follow), and switching tabs carries it over: the map being shown picks it up (resumeFollow)
  static follow = null;
  // the legend is on or off for every map at once (Legend button, saved)
  // the Directions button: over every player who's on, how to get to whatever the cursor is on (every map at once, saved)
  static waysOn = (() => { try { return localStorage.getItem("ft.ways") !== "0"; } catch { return true; } })();
  static toggleWays() {
    MapView.waysOn = !MapView.waysOn;
    try { localStorage.setItem("ft.ways", MapView.waysOn ? "1" : "0"); } catch {}
    for (const m of MapView.all) { m.renderWays(); m.draw(); }
  }
  static legendOn = (() => { try { return localStorage.getItem("ft.legend") !== "0"; } catch { return true; } })();
  static toggleLegend() {
    MapView.legendOn = !MapView.legendOn;
    try { localStorage.setItem("ft.legend", MapView.legendOn ? "1" : "0"); } catch {}
    for (const m of MapView.all) m.renderLegend();
  }
  // a double click framed something (tap): the map comes into view too, if the page had scrolled it away
  static reveal() { MapView.all.find(m => m.tab === activeTab)?.canvas.scrollIntoView({ block: "nearest", behavior: "smooth" }); }
  // changing tabs: the next tab's map opens on the same spot at the same zoom as the map you were looking at (or the
  // last map you saw, when coming from a tab without one), so the map doesn't seem to jump. Called by showTab before it switches.
  static trail = new Map();
  static carry(tab) {
    for (const m of MapView.all) m.wanted = m.held = null;
    const cur = MapView.all.find(m => m.tab === activeTab && m.canvas.clientWidth);
    if (cur) MapView.last = cur.centre();
    if (tab !== activeTab) MapView.pending = MapView.last && MAP_TABS.includes(tab) ? { tab, ...MapView.last } : null;
  }
  // A click on something that belongs to another tab opens that tab with it selected, as a click on it there would. The map
  // doesn't move: it stays where it was on the screen (the page scrolls for that) and shows the same spot, pixel for pixel, so
  // the pointer is still on what was clicked, and a click on what was selected before leads straight back
  static jump(w, from) {
    const was = from.canvas.getBoundingClientRect(), v = { ...from.view }, full = from.canvas.closest(".xp-on"), e = w.e;
    const sel = from.sole(), on = () => from.sole()?.id === sel.id;   // what's selected here, if it wasn't a click on this map that did it
    if (sel && !MapView.trail.get(from.tab)?.on()) from.tread(sel, from.layers.find(x => x.key === sel.layer), null, on);
    from.canvas.dispatchEvent(new MouseEvent("mouseout"));   // the pointer isn't on a map that's gone
    showTab(w.p.tab);
    const to = MapView.all.find(m => m.tab === w.p.tab); if (!to) return;
    if (full) { setExpanded(to.canvas.closest(".card")); to.resize(); }   // a map opened to full screen stays so
    to.goTo(v);
    to.held = { x: was.left, y: was.top }; to.handedAt = performance.now(); to.hold();
    for (const t of ["wheel", "touchmove", "keydown"]) addEventListener(t, () => { to.held = null; }, { once: true, passive: true });   // the user scrolls: the page is theirs
    const r = to.canvas.getBoundingClientRect();
    to.wanted = w; to.take();
    to.clickAt = tapped.key ? { x: e.clientX - r.left, y: e.clientY - r.top, key: tapped.key } : null;   // a second click here makes it a double click
    if (e.pointerType !== "touch") to.canvas.dispatchEvent(new PointerEvent("pointermove", e));   // and the pointer is on this one
  }
  // after a jump the map stays where it was on the screen, also while the new tab's layout settles (until the user scrolls): the
  // page scrolls along with it, and what that can't make up for (no room to scroll, a map that sits a little higher) the view does
  keep() {
    const h = this.held; let r = this.canvas.getBoundingClientRect(); if (!r.width || r.left === h.x && r.top === h.y) return;
    scrollBy({ top: r.top - h.y, behavior: "instant" }); r = this.canvas.getBoundingClientRect();
    this.view.ox -= r.left - h.x; this.view.oy -= r.top - h.y; h.x = r.left; h.y = r.top; this.draw();
  }
  hold() { if (this.held && this.since(this.handedAt) < 3000) { this.keep(); requestAnimationFrame(() => this.hold()); } else this.held = null; }
  // ms since t, or since this tab's data got here if that was later: a tab opened for the first time may take a while to load
  // (not counted while it still is, for up to 30 s), and settles only then
  since(t) { const now = performance.now(); return now - Math.max(t, now - t < 30000 ? this.readyAt ?? now : 0); }
  // what a jump came for: selected by the tab as a click on it here would, as soon as it's here: the tab may still be loading.
  // What's selected here already just stays (tap.stay)
  take() {
    const w = this.wanted; if (!w) return;
    const own = w.p.id != null && this.find(w.p.id), p = own || w.p, h = tapped.h;
    this.wanted = null; tap.stay = true;
    try {
      if (p.id == null) this.opts.onNetClick?.(p.net);
      else if ((own || this.readyAt || !this.ownKeys.has(p.layer)) && this.opts.onClick?.(p, w.e)) ;   // once the tab has its data: on its map or not (a filter hides it)
      else return void (this.wanted = this.since(w.e.timeStamp) < 5000 ? w : null);   // not here yet
      this.tread(p, this.layers.find(x => x.key === p.layer) || w.l, h, w.station ? null : tapped.h?.on);   // (a station isn't a marker: no trail on the other maps)
      for (let n = w.twice || 0; n > 0; n--) tapAgain();   // it was clicked again meanwhile: a double (or triple) click
    } finally { tap.stay = false; }
  }
  // a marker was clicked: its own tab selects it (see jump); here that's the tab, if it has a row for it
  click(p, e) {
    const l = this.layers.find(x => x.key === p.layer), h = tapped.h;
    this.wanted = null;
    const back = [...MapView.trail].find(([tab, c]) => tab !== this.tab && c.p.id === p.id && c.on())?.[1];   // it's what is selected on another tab: back there
    if (back) p = back.p;
    if (p.tab && p.tab !== this.tab) return MapView.jump({ p, l, e }, this);
    if (p.id == null) { if (this.opts.onNetClick) this.opts.onNetClick(p.net); return; }
    const got = this.opts.onClick?.(p, e);
    if (!got && p.layer === "players") this.pickMark(p);   // what has no row anywhere isn't selected by a click
    const q = typeof got === "string" && this.find(got) || p;   // (the tab selected something else with it: a sink, with what feeds it)
    this.tread(q, q === p ? l : this.layers.find(x => x.key === q.layer), h);
  }
  // a station (truck, train or drone) under the cursor: it's drawn by the transport network (Vehicles.drawNetwork), not as a
  // marker, so a click on one isn't a click on anything yet. Its own tab is the Vehicles one, whose map selects it on onSpot;
  // from any other map a click opens that tab with it selected, as a click on it there would (a jump: the map stays where it is)
  clickStation(mx, my, e) {
    const st = Vehicles.stationAt(mx, my, this); if (!st) return false;
    const s = st.s, layer = STATION_LAYER[st.kind], l = this.layers.find(x => x.key === layer);
    const p = { id: s.ID, layer, tab: "vehicles", label: s.Name, x: s.location.x, y: s.location.y, z: s.location.z, ip: worldToImg(s.location.x, s.location.y) };
    MapView.jump({ p, l, e, station: true }, this);
    return true;
  }
  // The marker a click selected something with stands for it on every other tab's map for as long as that stays selected,
  // whatever layers are on there: MapView.trail, tab -> { p, l: its layer, on() }. Not the ones that move (they'd be left behind)
  tread(p, l, h, on = tapped.h?.on) { if (on && tapped.h !== h && l && !ARROWS.includes(p.layer)) MapView.trail.set(this.tab, { p: { ...p, tab: this.tab }, l, on }); }
  sole() { const id = this.emphasis?.size === 1 ? this.emphasis.keys().next().value : this.picked?.id; return id == null ? null : this.find(id); }   // the one marker that's selected
  // ... and so does what's selected here on a layer that's off: it's drawn for as long as it's selected, the layer stays off
  crumbs() {
    for (const [tab, c] of MapView.trail) if (!c.on()) MapView.trail.delete(tab);
    const shown = id => this.layers.some(l => l.on && this.points[l.key]?.some(q => q.id === id)), off = [], seen = new Set();
    if (this.emphasis || this.preview || this.picked) for (const l of [...this.layers].sort((a, b) => b.on - a.on)) for (const p of this.points[l.key] || [])
      if ((this.emphasis?.has(p.id) || this.preview?.has(p.id) || this.picked?.id === p.id) && !seen.has(p.id)) { seen.add(p.id); if (!l.on) off.push({ p, l }); }
    return [...off, ...[...MapView.trail].filter(([tab, c]) => tab !== this.tab && !shown(c.p.id)).map(([, c]) => c)];
  }
  // the view as centre (image coords) + zoom, independent of the canvas size
  centre() {
    const r = this.canvas.getBoundingClientRect(), v = this.view;
    return { cx: (r.width / 2 - v.ox) / v.s, cy: (r.height / 2 - v.oy) / v.s, s: v.s };
  }
  constructor(el, opts) {
    // every map has every layer; the filters (which belts / grids / storage a tab shows) default to everything
    opts = this.opts = { ...opts, logistics: opts.logistics || (() => true), powerNet: opts.powerNet || (() => true),
                         storage: opts.storage || (() => true), hypertubes: opts.hypertubes || (() => true) };
    const world = opts.world || {}, inOn = world.on || (() => false), replaces = new Set(world.replaces || []);
    for (const l of opts.layers) l.own = true;   // the tab's own layers: on as they say
    this.ownKeys = new Set(opts.layers.map(l => l.key));
    const shared = [...FACTORY_LAYERS(), { key: "veh", group: "Transport", label: "Vehicles", color: "#5fcf80", size: 5, shape: "arrow", legend: "vehicles", glide: LIVE_MS }, ...Vehicles.networkLayers(),
                    ...powerLayers(opts.powerNet), ...logisticsLayers(opts.logistics, k => this.layers.find(l => l.key === k)?.on), ...storageLayers(opts.storage), ...RESOURCE_LAYERS(),
                    ...hypertubeLayers(opts.hypertubes), ...caveLayers(), playerLayer()].filter(l => !this.ownKeys.has(l.key) && !replaces.has(l.key));
    for (const l of shared) l.on = l.key === "players" || !!l.always || !!inOn(l);   // shared: off unless this tab is about them (players always on)
    this.layers = [...opts.layers, ...shared];
    this.points = {}; this.hoverId = null; this.hoverPower = null; this.hoverTube = null; this.hoverRail = null; this.hoverLogi = null; this.pickGrid = null; this.fitted = false;
    this.netFocusDesc = null; this.netFocus = null;
    this.tab = el.closest("main.tab")?.id.replace(/^tab-/, ""); MapView.all.push(this);
    // remembered on/off per map (".v3": the defaults changed when every map got every layer, so start over once)
    this.storeKey = opts.storeKey + ".v3";
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(this.storeKey) || "{}"); } catch {}
    for (const l of this.layers) { l.def = l.on ?? true; l.on = saved[l.key] ?? l.def; }   // def: this tab's starting state (the menu's Default button)
    this.dragging = false; this.mouseWorld = null;
    el.classList.add("mapview");
    el.innerHTML = `<div class="mv-head"><div class="btns"></div><div class="btns right"><button class="b" data-act="fit">${esc(opts.fitLabel || "Fit")}</button><button class="b" data-act="world">Whole map</button><button class="b mv-pl" data-act="player" disabled></button><button class="b mv-ways" data-act="ways">Directions</button><button class="b mv-lgb" data-act="legend" title="Show / hide the legend (all maps)">Legend</button></div></div>
      <div class="mv-box"><canvas></canvas><div class="mv-top"><div class="mv-note" hidden></div><div class="mv-lg" hidden></div></div></div>`;
    this.btns = el.querySelector(".mv-head .btns");
    this.plBtn = el.querySelector(".mv-pl");
    this.waysBtn = el.querySelector(".mv-ways");
    this.lgBtn = el.querySelector(".mv-lgb"); this.lgEl = el.querySelector(".mv-lg");
    this.lgEl.addEventListener("mouseover", e => this.legendHover(e));
    this.lgEl.addEventListener("mouseleave", e => this.legendHover(e));
    el.querySelector("canvas").addEventListener("mouseleave", () => this.markLegend(null));
    this.plBtn.addEventListener("contextmenu", e => { e.preventDefault(); this.nextPlayer(-1); });   // right-click: previous player
    addEventListener("keydown", e => { if (e.key === "Escape" && (this.following || MapView.follow)) this.stopFollow(); });
    this.playerButton();
    this.canvas = el.querySelector("canvas"); this.ctx = this.canvas.getContext("2d");
    this.view = { s: 0.1, ox: 0, oy: 0 };
    el.querySelector(".mv-head").addEventListener("click", e => {
      const b = e.target.closest("button"); if (!b) return;
      if (b.dataset.act === "fit") this.fit();
      else if (b.dataset.act === "world") this.fitWorld(true);
      else if (b.dataset.act === "player") { this.nextPlayer(1); return; }
      else if (b.dataset.act === "ways") { MapView.toggleWays(); return; }
      else if (b.dataset.act === "legend") { MapView.toggleLegend(); return; }
      else if (b.dataset.act === "layers") { this.menu.classList.contains("open") ? this.closeMenu() : this.openMenu(b); return; }
      else if (b.dataset.layer) this.setLayers({ [b.dataset.layer]: !this.isOn(b.dataset.layer) });
      this.draw();
    });
    // layerMenu: the layers are checkboxes in a dropdown instead of a row of toggle buttons (same .popover look as filters)
    if (opts.layerMenu) {
      this.menu = document.createElement("div"); this.menu.className = "popover mv-menu"; document.body.appendChild(this.menu);
      this.menu.addEventListener("change", e => { if (e.target.dataset.layer) this.setLayers({ [e.target.dataset.layer]: e.target.checked }); });
      this.menu.addEventListener("click", e => {
        const a = e.target.dataset.act;
        if (a === "all" || a === "none") this.setLayers(Object.fromEntries(this.layers.map(l => [l.key, a === "all"])));
        if (a === "default") this.defaultLayers();
        if (a === "done") this.closeMenu();
        const g = e.target.closest("[data-group]");
        if (g) { const ls = this.layers.filter(l => (l.group || "") === g.dataset.group), on = !ls.every(l => l.on);
                 this.setLayers(Object.fromEntries(ls.map(l => [l.key, on]))); }
      });
      document.addEventListener("mousedown", e => { if (!this.menu.contains(e.target) && !e.target.closest(".mv-layers")) this.closeMenu(); });
      addEventListener("resize", () => this.closeMenu());
    }
    new ResizeObserver(() => this.resize()).observe(this.canvas);
    // one pointer (mouse, pen or finger) drags the map, two fingers pinch it; a press that doesn't move is a click
    const down = new Map();   // the pointers that are down, where they are on the canvas
    let drag = null;
    const spot = e => { const cr = this.canvas.getBoundingClientRect(); return { x: e.clientX - cr.left, y: e.clientY - cr.top }; };
    const grip = moved => {   // where the map is held now: the pointer, or the middle of two and how far apart they are
      const [a, b = a] = [...down.values()];
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y), ...this.view, moved };
    };
    this.canvas.addEventListener("pointerdown", e => {
      if (e.button) return;   // the right button opens the menu
      this.canvas.setPointerCapture(e.pointerId);
      this.anim = null; down.set(e.pointerId, spot(e));
      if (down.size > 1) this.stopFollow();   // pinching moves the view like a drag does
      drag = grip(down.size > 1); this.dragging = true; this.canvas.classList.add("dragging");
    });
    this.canvas.addEventListener("pointermove", e => {
      if (down.has(e.pointerId)) {
        down.set(e.pointerId, spot(e));
        const g = grip(), v = this.view, slop = e.pointerType === "mouse" ? 3 : 8;
        if (!drag.moved && Math.abs(g.x - drag.x) + Math.abs(g.y - drag.y) > slop) { drag.moved = true; this.stopFollow(); if (e.pointerType === "touch") leave(); }
        if (drag.moved) {   // what was under the grip stays under it
          v.s = drag.d ? Math.min(8, Math.max(0.04, drag.s * g.d / drag.d)) : drag.s;
          v.ox = g.x - (drag.x - drag.ox) * (v.s / drag.s); v.oy = g.y - (drag.y - drag.oy) * (v.s / drag.s); this.draw();
        }
      }
      if (e.pointerType !== "touch") hover(e);
    });
    const lift = e => {
      if (!down.delete(e.pointerId)) return;
      if (down.size) { drag = grip(true); return; }   // one finger of two is still down: it drags on
      const click = !drag.moved && e.type === "pointerup";
      drag = null; this.dragging = false; this.canvas.classList.remove("dragging");
      if (click) {
        if (e.pointerType === "touch") hover(e);   // a finger doesn't hover first: what it lifts off is what it clicks
        const { x: mx, y: my } = spot(e), was = this.clickAt, t0 = tapped.at;
        const net = this.hoverNet;   // the belt or pipe lit up under the cursor: that's what is clicked
        const off = a => Math.hypot(a.x - mx, a.y - my), aim = this.aims?.filter(a => off(a) < 16).sort((a, b) => off(a) - off(b))[0];   // the selection's arrow on the edge, or the picked player's
        const pl = net ? null : this.followableAt(mx, my);   // else a player or vehicle arrow, where it's drawn right now
        const hp = net ? null : this.nearest(mx, my);   // the marker under the click, where it's drawn now
        // the second click of a double click is on what the first one hit, whatever is under it by now (it moved on, or the click changed tabs)
        const w = this.wanted, twice = (a, t) => a && pressAt - t < DBL_MS && Math.hypot(mx - a.x, my - a.y) < 6;
        if (w && twice(spot(w.e), w.e.timeStamp)) w.twice = (w.twice || 0) + 1;   // still loading: see take (one for a double click, two for a triple)
        else if (twice(was, t0) && was.key === tapped.key) tapAgain();
        else if (twice(this.aimed, this.aimed?.t)) {   // a double or triple click on an arrow on the edge does what one on the thing itself does (first: the arrow stays there while the map glides)
          const a = this.aimed, frame = a.frame || tapped.h?.on() && tapped.h.frame; a.t = pressAt; tap.n = ++a.n;
          if (a.n < 4 && frame) frame();
          tap.n = 0;
        }
        else if (aim) { this.goTo(aim.to, true); this.aimed = { x: mx, y: my, t: pressAt, n: 1, frame: aim.frame }; }   // over to what it points at
        else if (pl && (!hp || hp === pl || pl._d <= hp._d)) this.click(pl, e);   // unless another marker is nearer
        else if (hp) this.click(hp, e);
        else if (net) this.click({ net, tab: (Logistics.byId?.get(net)?.kind || "belt") + "s" }, e);
        else if (!opts.onSpot?.(mx, my) && !this.clickStation(mx, my, e)) { this.wanted = null; this.unpick(); this.stopFollow(); if (opts.onClick) opts.onClick(null); }   // empty map: nothing is picked any more
        this.clickAt = tapped.at !== t0 && tapped.key ? { x: mx, y: my, key: tapped.key } : null;   // what this click tapped, and where
      }
      if (e.pointerType === "touch") leave(true);   // a finger that's gone isn't hovering (its popup stays until the next touch)
    };
    this.canvas.addEventListener("pointerup", lift);
    this.canvas.addEventListener("pointercancel", lift);
    this.canvas.addEventListener("contextmenu", e => { e.preventDefault(); hideCargoPop(); MapCtx.open(this, e.clientX, e.clientY); });
    // the wheel zooms, and so does a pinch on a trackpad: ctrl + wheel in small steps (Chrome, Firefox) or gesture events (Safari)
    const zoom = (e, s) => {
      this.anim = null;
      if (this.following?.glide) this.following.glide.s1 = null;   // zooming by hand: following carries on, centred on the same thing at the new zoom
      const { x, y } = spot(e), v = this.view;
      s = Math.min(8, Math.max(0.04, s));
      v.ox = x - (x - v.ox) * (s / v.s); v.oy = y - (y - v.oy) * (s / v.s); v.s = s; this.draw();
    };
    this.canvas.addEventListener("wheel", e => {
      e.preventDefault();
      zoom(e, this.view.s * Math.exp(-e.deltaY * (e.ctrlKey && Math.abs(e.deltaY) < 50 ? 0.01 : 0.0015)));
    }, { passive: false });
    let pinch = 0;   // the zoom a Safari pinch started at
    for (const type of ["gesturestart", "gesturechange", "gestureend"]) this.canvas.addEventListener(type, e => {
      e.preventDefault();
      if (down.size > 1) return;   // two fingers on the map itself are pinching it already
      if (type !== "gesturechange") pinch = type === "gesturestart" ? this.view.s : 0;
      else { zoom(e, (pinch ||= this.view.s / e.scale) * e.scale); if (drag) drag = grip(drag.moved); }   // (a pointer that's down as well holds the map as zoomed)
    });
    const hover = e => {   // what's under the pointer: its popup, its ring, its legend entry
      const r = this.canvas.getBoundingClientRect(), v = this.view;
      const ix = (e.clientX - r.left - v.ox) / v.s, iy = (e.clientY - r.top - v.oy) / v.s;
      this.mouseWorld = { x: WORLD.x0 + ix / IMG * (WORLD.x1 - WORLD.x0), y: WORLD.y0 + iy / IMG * (WORLD.y1 - WORLD.y0) };
      this.tipAt = { x: e.clientX, y: e.clientY };
      this.draw();
      if (drag) return;
      // what's under the cursor: a marker if the cursor is right on it (or it's nearer than a belt/pipe), else the line
      let p = this.nearest(e.clientX - r.left, e.clientY - r.top);
      const hit = opts.logistics ? this.nearestSegment(ix, iy) : null;
      if (p && hit && p._d > 6 && hit.d < p._d) p = null;
      const mx = e.clientX - r.left, my = e.clientY - r.top;
      // (a station, drawn by the transport network, goes before a line just like a marker: most have a belt or pipe running into them)
      const st = !p && hit ? Vehicles.stationAt(mx, my, this) : null, onSt = st && (st.d <= 6 || st.d <= hit.d);
      const seg = !p && hit && !onSt ? hit.seg : null, netId = seg ? seg.n : null;
      // Every network has the same hover rule: its markers outline the network faintly, just like its picker or table row.
      const eqIds = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
      const power = p?.circuits ? [...new Set(p.circuits.map(c => PowerNet.groupOf.get(c)).filter(g => g != null))] : null;
      const tube = p?.net != null && (p.layer === "hents" || p.layer === "hexits") ? [p.net] : null;
      let logi = null;
      const logiShown = kind => (kind === "belt"
        ? ["belt1", "belt2", "belt3", "belt4", "belt5", "belt6", "lifts", "beltbn"]
        : ["pipe1", "pipe2", "pumps", "headlift", "pipebn"]).some(k => this.isOn(k));
      const keepLogi = id => { const n = Logistics.byId?.get(id); return logiShown(n?.kind || "pipe") && opts.logistics({ n: id, p: n?.p, w: n?.w }); };
      if (p?.storage != null && Logistics.networks?.length) {
        const ids = [...new Set(Logistics.networks.filter(n => (n.st || []).some(x => String(x) === String(p.storage))
          && logiShown(n.kind) && opts.logistics({ n: n.id, p: n.p, w: n.w })).map(n => n.id))];
        if (ids.length) logi = ids;
      } else if (p?.pump?.n != null) { if (keepLogi(p.pump.n)) logi = [p.pump.n]; }
      else if (p?.net != null && p.layer === "headlift") { if (keepLogi(p.net)) logi = [p.net]; }
      let rail = null;
      if (p?.rail) { if (p._rail == null) p._rail = Vehicles.railAt?.(p) ?? null; rail = p._rail; }
      else if (!p && !seg && Vehicles.railAt) { const st = Vehicles.stationAt(mx, my, this); if (st?.kind === "train") rail = Vehicles.railAt(st.s.location); }
      if (!eqIds(power, this.hoverPower)) { this.hoverPower = power?.length ? power : null; this.draw(); }
      if (!eqIds(tube, this.hoverTube)) { this.hoverTube = tube; this.draw(); }
      if (!eqIds(logi, this.hoverLogi)) { this.hoverLogi = logi; this.draw(); }
      if (rail !== this.hoverRail) { this.hoverRail = rail; this.draw(); }
      if ((p && p.id) !== this.hoverId) { this.hoverId = p ? p.id : null; opts.onHover && opts.onHover(p); this.draw(); }
      if (netId !== this.hoverNet) { this.hoverNet = netId; opts.onNetHover && opts.onNetHover(netId); this.draw(); }
      const tip = p ? (p.tip ? p.tip() : p.layer === "players" || !opts.tooltip ? p.label && `<div class="row"><span>${esc(p.label)}</span></div>` : opts.tooltip(p))
                    : seg ? netTooltip(Logistics.byId?.get(netId), seg)
                    : opts.extraTip ? opts.extraTip(mx, my)   // things the tab draws itself (stations, moving vehicles)
                    : this.stationTip(mx, my);
      this.goal = p || (seg ? this.mouseWorld : tip ? (opts.goalAt ? opts.goalAt(mx, my) : Vehicles.stationAt(mx, my, this)?.s.location) || this.mouseWorld : null);
      if (tip) { showPopAt(tip, e.clientX, e.clientY); if (this.goalNow()) this.popClear(e.clientX, e.clientY); } else hideCargoPop();
      let sel = p ? this.pointSel(p) : seg ? { key: hit.key } : this.opts.legendAt ? this.opts.legendAt(mx, my) : null;
      if (!sel && !p && !seg && !this.opts.drawsNetwork && NET_KEYS().some(k => this.isOn(k))) {
        const st = Vehicles.stationAt(mx, my, this); if (st) sel = { key: st.key };
      }
      this.markLegend(sel);
      this.canvas.style.cursor = p || seg || tip ? "pointer" : "";
    };
    const leave = keepPop => {
      if (this.hoverNet) { this.hoverNet = null; opts.onNetHover && opts.onNetHover(null); }
      this.hoverPower = this.hoverTube = this.hoverRail = this.hoverLogi = null;
      this.tipAt = null;
      this.mouseWorld = null; this.goal = null; this.draw(); if (this.hoverId) { this.hoverId = null; opts.onHover && opts.onHover(null); this.draw(); }
      if (!keepPop) hideCargoPop();
    };
    // mouseout, not mouseleave: Chrome moves a finger's touch to the nearest thing that listens for the mouse, and without this
    // one a touch on the map next to the legend would land on the legend
    this.canvas.addEventListener("mouseout", () => leave());
    mapImg.addEventListener("load", () => this.draw());
    this.renderButtons();
    for (const src of SOURCES) src.attach(this);
    this.setPoints("caveIn", caveEntrances()); this.setPoints("caveBlast", caveBlocked());
    if (opts.animate) {   // repaint while something moves (capped at ~30 fps), never while the map isn't on screen
      let last = 0, was = false;
      const loop = t => {
        requestAnimationFrame(loop);
        if (!this.canvas.clientWidth) return;
        const moving = opts.animate();
        if (moving && t - last >= 32) { last = t; this.paint(); }
        else if (!moving && was) this.paint();   // one last frame with everything where it stopped
        was = moving;
      };
      requestAnimationFrame(loop);
    }
  }
  isOn(key) {
    const l = this.layers.find(x => x.key === key), f = this.pass;
    if (!l?.on) return false;
    return !f || (f.keys ? f.keys.has(key) : l.legend === f.set);   // during the legend's redraw pass: only what's hovered there
  }
  // for things a tab draws itself with status colours (Vehicles): draw it in the legend's redraw pass?
  lgWants(set, st) { const f = this.pass; return !f || (!f.keys && f.set === set && (f.st == null || f.st === st)); }
  // a point's legend entry: its status in a status set, else its layer
  pointSel(p) {
    const l = this.layers.find(x => x.key === p.layer); if (!l) return null;
    if (!l.legend || !LEGEND_SETS[l.legend]) return { key: l.key };
    const st = p.st ?? Object.entries(LEGEND_SETS[l.legend].list() || {}).find(([, e]) => e.color === p.color)?.[0];
    return { set: l.legend, st };
  }
  // light up the legend entry for what's under the cursor on the map (null: none)
  markLegend(sel) {
    const k = sel ? JSON.stringify(sel) : "";
    if (k === this.lgSelKey) return;
    this.lgSel = sel; this.lgSelKey = k; this.applyLegendMark();
  }
  applyLegendMark() {
    const sel = this.lgSel;
    for (const e of this.lgEl?.querySelectorAll("span[data-key], span[data-st]") || [])
      e.classList.toggle("hl", !!sel && (sel.key ? e.dataset.key === sel.key : e.dataset.set === sel.set && e.dataset.st === sel.st));
  }
  // hovering the legend: that entry (or heading: its whole group) stays bright on the map, the rest dims
  legendHover(e) {
    const t = e.target.closest?.("[data-key], [data-set], [data-group]");
    // over a gap between rows (or the box's padding): keep what's lit, or the map flashes; leaving the box clears it
    if (!t && e.type !== "mouseleave") return;
    let f = null;
    if (t?.dataset.key) f = { keys: new Set([t.dataset.key]) };
    else if (t?.dataset.set) f = { set: t.dataset.set, st: t.dataset.st ?? null };
    else if (t?.dataset.group) f = { keys: new Set(this.lgGroups?.get(t.dataset.group) || []) };
    const k = f ? JSON.stringify({ ...f, keys: f.keys && [...f.keys] }) : "";
    if (k === this.lgFocusKey) return;
    this.lgFocus = f; this.lgFocusKey = k;
    this.lgEl.classList.toggle("focus", !!f);
    this.draw();
  }
  stationTip(mx, my) {   // truck / train stations and drone ports drawn by drawNetwork, on maps that don't handle them
    if (this.opts.drawsNetwork || !NET_KEYS().some(k => this.isOn(k))) return null;
    const st = Vehicles.stationAt(mx, my, this); return st ? Vehicles.stationPopHtml(st) : null;
  }
  // a shared source's points: skipped where the tab draws its own layer with that key
  setShared(key, pts) { if (!this.ownKeys.has(key) && this.layers.some(l => l.key === key)) this.setPoints(key, pts); }
  setPoints(key, pts) {
    const ms = this.layers.find(l => l.key === key)?.glide, now = performance.now();
    const old = ms && new Map((this.points[key] || []).map(p => [p.id, p]));   // gliding layers: each marker carries on from where it's drawn now
    this.points[key] = pts.map(p => { const q = { ...p, layer: key, ip: worldToImg(p.x, p.y) }; if (ms) glideFrom(q, old.get(p.id), ms, now); return q; });
    if (pts.length && (this.ownKeys.has(key) || !this.ownKeys.size)) this.readyAt ??= now;   // the tab has its data (see since)
    this.renderButtons();
    // (a view carried over from another tab is framed by applyPending instead: not the tab's own framing)
    if (!this.fitted && MapView.pending?.tab !== this.tab && this.canvas.clientWidth && this.framePoints().length) this.fit();
    this.draw();
  }
  // the belt / pipe under the cursor (image coords), among the ones this map shows; null if none within ~7 px.
  // What's drawn on top goes first where it's drawn: a visible bottleneck's dashes and the lifts' markers, before the other
  // lines. Distance decides between those, and where the cursor is only near things: a line right under it isn't lost to a
  // bottleneck beside it.
  nearestSegment(ix, iy) {
    const s = this.view.s, tol = 7 / s, keep = this.opts.logistics, w = logiWidth(s), r = (liftRadius(w) + 1) / s;
    let best = null, bd = tol, bestKey = null, bestRank = 2;
    const take = (d, rank, b, key) => {
      if (d >= tol || rank > bestRank || rank === bestRank && (b.pts ? d >= bd : d > bd)) return;   // (a lift right on the end of a belt: the lift)
      bd = d; best = b; bestKey = key; bestRank = rank;
    };
    for (const [kind, list] of [["belt", Logistics.belts], ["pipe", Logistics.pipes]]) {
      const bnOn = this.isOn(kind + "bn"), dashes = ((kind === "pipe" ? w * 2.2 : w) / 2 + 3) / s;   // half the dashes' width with their dark edge, and 1 px
      for (const b of list) {
        if (!this.isOn(kind + b.t) || !keep(b)) continue;
        const ip = b.ip || (b.ip = b.pts.map(([x, y]) => worldToImg(x, y)));
        const bx = b.bx || (b.bx = ip.reduce((a, q) => [Math.min(a[0], q.x), Math.min(a[1], q.y), Math.max(a[2], q.x), Math.max(a[3], q.y)], [1e9, 1e9, -1e9, -1e9]));
        if (ix < bx[0] - tol || ix > bx[2] + tol || iy < bx[1] - tol || iy > bx[3] + tol) continue;
        for (let i = 1; i < ip.length; i++) {
          const a = ip[i - 1], c = ip[i], dx = c.x - a.x, dy = c.y - a.y, L = dx * dx + dy * dy;
          const t = L ? Math.max(0, Math.min(1, ((ix - a.x) * dx + (iy - a.y) * dy) / L)) : 0;
          const d = Math.hypot(ix - (a.x + t * dx), iy - (a.y + t * dy));
          take(d, b.bn && bnOn && d <= dashes ? 1 : 2, b, kind + b.t);
        }
      }
    }
    if (this.isOn("lifts")) {   // a lift marker wins over the belt under it
      const bnOn = this.isOn("beltbn");
      for (const l of Logistics.lifts) {
        if (!keep(l)) continue;
        const q = l.ip || (l.ip = worldToImg(l.x, l.y)), on = Math.max(Math.abs(ix - q.x), Math.abs(iy - q.y)) <= r;
        take(Math.hypot(ix - q.x, iy - q.y) * 0.5, !on ? 2 : l.bn && bnOn ? 0 : 1, l, "lifts");
      }
    }
    return best && { seg: best, d: bd * this.view.s, key: bestKey };   // distance in screen px
  }
  // what "Fit" frames: visible points, not counting top layers (players) and fixed ones (caves), who arrive first and don't say where the factory is
  framePoints() { return this.layers.filter(l => l.on && !l.top && !l.fixed).flatMap(l => this.points[l.key] || []); }
  all(visibleOnly) { return this.layers.filter(l => !visibleOnly || l.on).flatMap(l => this.points[l.key] || []); }
  find(id) { return this.all(false).find(p => p.id === id); }
  // turn layers on/off ({ key: bool }), remember it, redraw
  defaultLayers() { this.setLayers(Object.fromEntries(this.layers.map(l => [l.key, l.def]))); }
  // every map back to its tab's starting layers ("Reset layout"); maps not built yet just forget what was saved
  static defaultAllLayers() {
    try { for (const k of Object.keys(localStorage)) if (k.endsWith(".v3")) localStorage.removeItem(k); } catch {}
    for (const m of MapView.all) m.defaultLayers();
  }
  setLayers(changes) {
    for (const l of this.layers) if (l.key in changes) l.on = changes[l.key];
    try { localStorage.setItem(this.storeKey, JSON.stringify(Object.fromEntries(this.layers.map(x => [x.key, x.on])))); } catch {}
    this.renderButtons(); this.draw();
    for (const src of SOURCES) if (src.maps.has(this)) runSource(src, src.timer?.ms || 30000);   // a layer just switched on: fetch it now
    wakePolls();   // the vehicle paths / stations polls
  }
  swatch(l) {
    if (l.swatchHtml) return l.swatchHtml;
    if (l.swatch) return `<i style="${l.swatch}"></i>`;
    const shape = { square: "", diamond: "transform:rotate(45deg) scale(.8);", ring: `background:none;border:2px solid ${l.color};border-radius:50%;`,
                    drain: `background:radial-gradient(${l.color} 0 22%, #0d1013 23% 45%, ${l.color} 46%);border-radius:50%;`,
                    arrow: "clip-path:polygon(100% 50%,0 100%,25% 50%,0 0);width:11px;", dot: "border-radius:50%;",
                    player: "clip-path:polygon(100% 50%,0 95%,25% 50%,0 5%);width:12px;",
                    triangle: "clip-path:polygon(50% 0,100% 100%,0 100%);width:11px;height:11px;",
                    pump: "border-radius:3px;box-shadow:inset 0 0 0 2.5px " + l.color + ";background:radial-gradient(#0d1013 0 30%, " + l.color + " 31%);",
                    alert: "clip-path:polygon(50% 0,100% 100%,0 100%);width:12px;height:11px;" }[l.shape || "dot"];
    return `<i style="background:${l.color};width:9px;height:9px;display:inline-block;${shape}"></i>`;
  }
  layerCount(l) {
    // a shared layer whose data hasn't been fetched yet (it's off): "–", not 0, so it doesn't look empty
    const src = !l.own && SOURCES.find(x => x.owns(l.key));
    if (src && !src.loaded) return "–";
    if (!l.own && NET_KEYS().includes(l.key) && !Vehicles.hasNetworkData()) return "–";
    return l.count ? l.count(this) : (this.points[l.key] || []).length;
  }
  // what the markers on this map mean: status colours of the status-coloured layers that are on, then a key for the
  // other layers that are on and have something to show. Only rebuilt when it changes.
  renderLegend() {
    if (!this.lgEl) return;
    const on = MapView.legendOn;
    this.lgBtn.classList.toggle("on", on);
    const sets = [], plain = [];
    for (const l of on ? this.layers : []) {
      const n = this.layerCount(l);
      if (!l.on || !(n > 0)) continue;
      if (l.legend && LEGEND_SETS[l.legend]) { if (!sets.includes(l.legend)) sets.push(l.legend); }
      else plain.push(l);
    }
    // one line per entry under a heading per status set / layer group
    const item = (attrs, sw, text) => `<span ${attrs}>${sw}${esc(text)}</span>`, head = (attrs, t) => `<b ${attrs}>${esc(t)}</b>`;
    let html = sets.map(k => {
      const s = LEGEND_SETS[k];
      return head(`data-set="${k}"`, s.name) + Object.entries(s.list() || {}).map(([st, e]) =>
        item(`data-set="${k}" data-st="${esc(st)}"`, this.swatch({ shape: s.shape, color: e.color }), e.label)).join("");
    }).join("");
    this.lgGroups = new Map();
    for (const l of plain) { const g = l.group || "Other"; if (!this.lgGroups.has(g)) this.lgGroups.set(g, []); this.lgGroups.get(g).push(l.key); }
    for (const [g, keys] of this.lgGroups)
      html += head(`data-group="${esc(g)}"`, g) + keys.map(k => this.layers.find(l => l.key === k)).map(l => item(`data-key="${esc(l.key)}"`, this.swatch(l), l.label)).join("");
    if (html !== this.lgHtml) { this.lgEl.innerHTML = html; this.lgHtml = html; this.applyLegendMark(); }
    this.lgEl.hidden = !html;
    this.layoutLegend();
  }
  // the legend is a column; when it's taller than the room on the map it flows into more columns, so nothing is cut
  // off. A heading that would end a column moves to the top of the next one, with its items.
  layoutLegend() {
    const el = this.lgEl;
    if (!el || el.hidden || !el.childElementCount) return;
    for (const sp of el.querySelectorAll("i.sp")) sp.remove();
    el.style.gridTemplateRows = "";
    const box = this.canvas.parentElement.getBoundingClientRect(), first = el.firstElementChild.getBoundingClientRect();
    if (!box.height) return;
    const cs = getComputedStyle(el), pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    const rowH = first.height + (parseFloat(cs.rowGap) || 0);
    const room = box.bottom - 10 - (el.getBoundingClientRect().top + pad);
    const rows = Math.max(4, Math.floor((room + (parseFloat(cs.rowGap) || 0)) / rowH));
    let i = 0;
    for (const c of [...el.children]) {
      if (c.tagName === "B" && i % rows === rows - 1) { const sp = document.createElement("i"); sp.className = "sp"; el.insertBefore(sp, c); i++; }
      i++;
    }
    el.style.gridTemplateRows = `repeat(${Math.min(i, rows)}, auto)`;
  }
  renderWays() {
    const players = this.isOn("players");
    this.waysBtn.classList.toggle("on", MapView.waysOn && players); this.waysBtn.disabled = !players;
    this.waysBtn.dataset.tip = players ? "Hover anything on the map: every logged-in player shows how far and which way it is from them (all maps)" : "Switch on Players in the Layers menu to use this";
  }
  // where the thing under the cursor is: { x, y, z? } in cm. A marker is looked up again, so it stays right while it moves.
  goalNow() {
    const g = this.goal; if (!g || !MapView.waysOn || !this.isOn("players")) return null;
    return g.id != null ? this.find(g.id) || g : g;
  }
  renderButtons() {
    this.renderWays();
    this.renderLegend();
    if (this.opts.layerMenu) {
      const on = this.layers.filter(l => l.on).length;
      // only when it changes: rebuilding the button on every refresh made clicks on it miss
      const html = `<button class="f-multi mv-layers${on < this.layers.length ? " f-active" : ""}" data-act="layers" title="Choose what the map shows">` +
        `<span>Layers <span class="n">${on === this.layers.length ? "all" : `${on} of ${this.layers.length}`}</span></span></button>`;
      if (this.btnsHtml !== html) { this.btns.innerHTML = html; this.btnsHtml = html; }
      if (this.menu.classList.contains("open")) this.renderMenu();
      return;
    }
    this.btns.innerHTML = this.layers.map(l => `<button class="b layer${l.on ? " on" : ""}" data-layer="${l.key}" title="${l.on ? "Hide" : "Show"} ${esc(l.label.toLowerCase())}">` +
      `${this.swatch(l)}${esc(l.label)} <span class="n">${this.layerCount(l)}</span></button>`).join("");
  }
  // layers with a group get a heading per group (in order of first appearance); clicking a heading toggles the group
  renderMenu() {
    const groups = [...new Set(this.layers.map(l => l.group || ""))];
    const row = l => `<label class="${this.layerCount(l) === 0 ? "empty" : ""}"><input type="checkbox" data-layer="${l.key}"${l.on ? " checked" : ""}>` +
      `<span class="mv-sw">${this.swatch(l)}</span>${esc(l.label)}<span class="n">${this.layerCount(l)}</span></label>`;
    const html = `<div class="pop-list">${groups.map(g => {
      const ls = this.layers.filter(l => (l.group || "") === g);
      return (g && groups.length > 1 ? `<div class="pop-group" data-group="${esc(g)}" title="Show / hide all ${esc(g.toLowerCase())}">${esc(g)}</div>` : "") + ls.map(row).join("");
    }).join("")}</div>
      <div class="pop-foot"><button data-act="all">All</button><button data-act="none">None</button><button data-act="default" title="What this tab's map shows to start with">Default</button><button data-act="done">Done</button></div>`;
    // only when something changed (counts, ticks): rebuilding the open menu every refresh swallowed clicks and scrolled it back
    if (this.menuHtml === html && this.menu.childElementCount) return;
    const list = this.menu.querySelector(".pop-list"), top = list ? list.scrollTop : 0;
    this.menu.innerHTML = html; this.menuHtml = html;
    const nl = this.menu.querySelector(".pop-list"); if (nl) nl.scrollTop = top;
  }
  openMenu(btn) {
    this.renderMenu(); this.menu.classList.add("open");
    const r = btn.getBoundingClientRect();
    this.menu.style.left = Math.max(8, Math.min(r.left, innerWidth - this.menu.offsetWidth - 8)) + "px";
    placePopover(this.menu, btn);
  }
  closeMenu() { this.menu?.classList.remove("open"); }
  // a short note over the top of the map, e.g. that the tab's filters hide some markers; its button calls onClick
  setNote(html, onClick) {
    const el = this.canvas.parentElement.querySelector(".mv-note");
    this.noteClick = onClick;
    if (el.dataset.html === html) return;   // only when it changes: rebuilding it under the mouse swallowed clicks
    el.dataset.html = html; el.innerHTML = html; el.hidden = !html;
    this.layoutLegend();   // the legend sits under the note
    if (!el.dataset.wired) { el.dataset.wired = 1; el.addEventListener("click", e => { if (e.target.closest("button")) this.noteClick?.(); }); }
  }
  // the map follows the tab's filters: say so when they hide some of what it shows (hides: which ones they are)
  noteHidden(shown, all, noun, hides, showAll) {
    this.setNote(shown < all ? `Showing ${fmtNum(shown)} of ${fmtNum(all)} ${noun}: ${hides} filters hide the rest <button class="b">Show all</button>` : "", showAll);
  }
  resize() {
    const r = this.canvas.getBoundingClientRect(), dpr = devicePixelRatio || 1;
    if (!r.width) return;
    // resetting the canvas size wipes it: only when the size really changed (showing a tab again doesn't)
    const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0); }
    this.layoutLegend();
    // size changed (window resize, panel expanded/restored): keep showing the same area, scaled to the new size
    const last = this.lastSize, v = this.view, held = this.held, handed = this.handedAt && this.since(this.handedAt) < 3000;
    if (!handed) this.anim = null;   // a tab that's still settling after it was opened doesn't stop a glide (goTo follows the size)
    if (held && handed) this.keep();   // after a jump the map stays where it was on the screen
    else if (this.fitted && last && last.w && (last.w !== r.width || last.h !== r.height)) {
      const cx = (last.w / 2 - v.ox) / v.s, cy = (last.h / 2 - v.oy) / v.s;
      // a view handed over from another tab keeps its zoom while the new tab's layout settles
      if (!handed) v.s *= Math.min(r.width / last.w, r.height / last.h);
      v.ox = r.width / 2 - cx * v.s; v.oy = r.height / 2 - cy * v.s;
    }
    this.lastSize = { w: r.width, h: r.height };
    this.applyPending();
    if (!this.fitted) this.fit();
    this.paint();   // now, not next frame: a wiped canvas must never reach the screen (it flashed when changing tabs)
  }
  fitBox(pts, pad = 40, animate = false) {
    const r = this.canvas.getBoundingClientRect(); if (!r.width || !pts.length) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
    const w = Math.max(x1 - x0, 40), h = Math.max(y1 - y0, 40);
    const fit = Math.min((r.width - pad * 2) / w, (r.height - pad * 2) / h);
    const s = tap.n === 2 ? Math.min(this.view.s, fit) : Math.min(fit, tap.n ? NEAR : 3);   // (a double click: only its centre, from further out if it wouldn't all be in view)
    this.goTo({ s, ox: r.width / 2 - (x0 + x1) / 2 * s, oy: r.height / 2 - (y0 + y1) / 2 * s }, animate);
  }
  // move the view to t = { s, ox, oy }; animate: glide there (~0.35 s, zoom eased in log scale so it feels even).
  // Any drag, scroll or resize cancels a glide in progress, and moving the view any other way stops following (except keep:
  // the view handed over from another tab, which is where the map was following on). The view object is updated in place (others hold it).
  goTo(t, animate, keep) {
    if (!keep) this.stopFollow();   // any other move of the view ends following
    const v = this.view, r = this.canvas.getBoundingClientRect();
    if (!animate || !r.width) { this.anim = null; Object.assign(v, t); this.draw(); return; }
    const W = r.width / 2, H = r.height / 2, from = { ...v }, t0 = performance.now(), D = VIEW_GLIDE_MS;
    const c0 = { x: (W - from.ox) / from.s, y: (H - from.oy) / from.s }, c1 = { x: (W - t.ox) / t.s, y: (H - t.oy) / t.s };
    const anim = this.anim = {};
    const step = now => {
      if (this.anim !== anim) return;
      const k = viewGlideEase(Math.min(1, (now - t0) / D));
      const s = Math.exp(Math.log(from.s) + (Math.log(t.s) - Math.log(from.s)) * k);
      const cx = c0.x + (c1.x - c0.x) * k, cy = c0.y + (c1.y - c0.y) * k;
      v.s = s; v.ox = this.canvas.clientWidth / 2 - cx * s; v.oy = this.canvas.clientHeight / 2 - cy * s;
      this.paint();
      if (k < 1) requestAnimationFrame(step); else this.anim = null;
    };
    requestAnimationFrame(step);
  }
  // frame the tab's chosen points (or the visible point layers); whole map until there's something to frame
  fit() {
    let pts = this.opts.fitTo ? this.opts.fitTo() : null;
    if (!pts || !pts.length) pts = this.framePoints().map(p => p.ip);
    const glide = this.fitted;   // the very first framing is instant; later ones (the Fit button, a double click) glide
    if (pts.length && this.canvas.clientWidth) { this.fitBox(pts, this.opts.fitTo ? 60 : 40, glide); this.fitted = true; } else this.fitWorld(glide);
    this.draw();
  }
  // a view handed over from another tab's map (right-click → Open this spot in…): same centre, same zoom
  applyPending() {
    const p = MapView.pending, r = this.canvas.getBoundingClientRect();
    if (!p || p.tab !== this.tab || !r.width) return false;
    MapView.pending = null;
    this.goTo({ s: p.s, ox: r.width / 2 - p.cx * p.s, oy: r.height / 2 - p.cy * p.s }, false, true);   // (keep: the map follows the same thing here)
    this.fitted = this.handedOver = true; this.handedAt = performance.now();   // and no automatic framing over it
    return true;
  }
  // a tab's one-time framing once its data has loaded: skipped if the map was opened on a spot from another tab
  autoFit(how = () => this.fit()) { this.readyAt ??= performance.now(); if (!this.handedOver) how(); }
  // where a link led (goTo): these places, [{ x, y, layer }], with the layers they're on switched on
  show(at) {
    const off = this.layers.filter(l => !l.on && at.some(p => p.layer === l.key)).map(l => [l.key, true]);
    if (off.length) this.setLayers(Object.fromEntries(off));
    this.handedAt = performance.now(); this.fitBox(at, 60, true);
  }
  fitWorld(animate = false) { this.fitBox([{ x: 0, y: 0 }, { x: IMG, y: IMG }], 6, animate); }
  // player button (right of Whole map): a click selects a player and a double click follows them, as on their arrow. Each click
  // goes on to the next one — online first, then A-Z — and from the last one to nobody; right-click goes the other way
  nextPlayer(dir) {
    const list = Players.order(), is = id => list.findIndex(p => p.ID === id);
    let i = list.findIndex(p => tapping("mark " + p.ID));   // the second click of a double click: on whoever the first one was
    if (i < 0) i = is(this.picked?.id);
    const p = this.find(list[i < 0 ? (dir > 0 ? 0 : list.length - 1) : i]?.ID), next = i < 0 ? null : this.find(list[i + dir]?.ID);
    if (p) this.pickMark(p, next);
  }
  playerButton() {
    const b = this.plBtn; if (!b) return;
    const list = Players.order(), on = list.filter(p => p.Online).length;
    const cur = list.findIndex(p => p.ID === this.picked?.id), fol = cur >= 0 && MapView.follow?.id === this.picked.id;   // who's picked; and followed? (on every tab)
    const icon = '<svg viewBox="0 0 16 16" width="13" height="13"><circle cx="8" cy="5" r="3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M2.5 15c.6-3.4 2.8-5 5.5-5s4.9 1.6 5.5 5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';
    // every label it can show is in it, one on top of the other: it stays as wide as the widest, so a change of label
    // doesn't wrap the buttons onto another line and push the map down
    const texts = [`Players <span class="n">${on ? `${on} online` : list.length ? "offline" : "–"}</span>`,
      ...list.map((p, i) => `${esc(p.Name)}${p.Online ? "" : " (offline)"} <span class="n">${i + 1}/${list.length}</span>`)];
    const html = icon + `<span class="t">${texts.map((t, i) => `<span${i === cur + 1 ? ' class="cur"' : ""}>${t}</span>`).join("")}</span>`, title = !list.length ? "No players to show" :
      (cur < 0 ? "Click: select a player (online first, then A–Z)" : `${fol ? "Following" : "Selected:"} ${list[cur].Name} · click: ${cur < list.length - 1 ? "the next player" : "nobody"}`) +
      (fol ? " · drag the map or press Esc to stop" : " · double-click: keep the map on them") + " · right-click: the other way";
    // only when it changes: rebuilding the button under the mouse made clicks miss
    if (this.plHtml !== html) { b.innerHTML = html; this.plHtml = html; }
    b.dataset.tip = title; b.disabled = !list.length; b.classList.toggle("on", fol);
  }
  // the player or vehicle arrow under (mx, my) (Vehicles draws its own vehicles): where it's drawn now, and a bit forgiving (up to 16 px)
  // for small moving arrows
  followableAt(mx, my) {
    let best = null, bd = 16;
    for (const k of ARROWS) if (this.isOn(k)) for (const p of this.points[k] || []) {
      const s = this.toScreen(p.ip), d = Math.hypot(s.x - mx, s.y - my);
      if (d < bd) { bd = d; best = p; }
    }
    if (best) best._d = bd;
    return best;
  }
  // click on a player's arrow: no tab has a row for it, the Players button shows who's picked. They're ringed like any selection, beside
  // the tab's own (so the map can stay on a player while a table picks what to show), and a double click follows them; again: neither
  // (from the Players button: next, the player after them)
  pickMark(p, next) {
    if (p.id == null) return;
    const arrow = ARROWS.includes(p.layer), pick = p => {
      this.stopFollow();
      this.setPicked({ id: p.id, layer: p.layer });   // (the tab's own selection stays: a player is who, not what)
    };
    tap("mark " + p.id, { on: () => this.picked?.id === p.id, clear: () => next ? pick(next) : this.unpick(),
      frame: () => this.locate(p.id, arrow), pick: () => pick(p) });
  }
  // nobody is picked any more, or followed
  unpick() { this.stopFollow(); if (this.picked) this.setPicked(null); }
  get picked() { return MapView.picked; }   // the same player on every map
  setPicked(p) { MapView.picked = p; for (const m of MapView.all) m.playerButton(); this.draw(); }
  // fly to a point; follow: and then stay on it as it moves (its layer is turned on if needed)
  locate(id, follow) {
    const p = this.find(id); if (!p) return;
    if (follow) this.setLayers({ [p.layer]: true });   // (what's only selected is drawn anyway: see crumbs)
    const r = this.canvas.getBoundingClientRect(), s = tap.n === 2 ? this.view.s : NEAR;
    if (follow && r.width) { this.following = this.startFollow(p, r, s); this.playerButton(); }
    else this.goTo({ s, ox: r.width / 2 - p.ip.x * s, oy: r.height / 2 - p.ip.y * s }, true);
  }
  // following: every paint puts the point at the centre of the view (stepFollow), starting with a short glide there.
  // What's followed is MapView.follow, the same on every tab: only the map on screen follows it, and the next tab's map
  // takes over from it (resumeFollow)
  startFollow(p, r, s1) {
    this.anim = null; this.fitted = true;   // (the view is placed on purpose: no automatic framing over it)
    MapView.follow = { id: p.id, layer: p.layer };
    for (const m of MapView.all) if (m !== this && m.following) { m.following = null; m.playerButton(); }
    return { id: p.id, layer: p.layer, glide: this.newGlide(r, s1) };
  }
  // a glide onto the followed thing, from wherever the view is now. Its clock counts frame-to-frame time, at most ~2 frames per frame, so a slow
  // frame right after the click (drawing the newly zoomed map) can't skip ahead and make the glide look like a jump
  newGlide(r, s1) {
    const v = this.view;
    return { prev: null, elapsed: 0, s0: v.s, s1, cx0: (r.width / 2 - v.ox) / v.s, cy0: (r.height / 2 - v.oy) / v.s };
  }
  // the Vehicles tab's own vehicles aren't map points: follow one by asking where it is drawn (image px), gliding there like a followed player
  followAt(id, pos, zoom) {
    const r = this.canvas.getBoundingClientRect(); if (!r.width) return;
    this.anim = null; this.fitted = true;
    MapView.follow = { id, layer: "veh" };
    for (const m of MapView.all) if (m !== this && m.following) { m.following = null; m.playerButton(); }
    this.following = { id, pos, glide: this.newGlide(r, zoom && tap.n !== 2 ? NEAR : null) };
    this.playerButton();
    this.draw();
  }
  // the map being shown takes over following MapView.follow from the tab that was: whatever it followed is on this map too (a
  // player, or a vehicle's arrow), so the follow goes on here, where the carried view came to and at its zoom. Not until the
  // thing is here (the tab may still be loading), and only the map on screen follows: the others keep their selection only
  resumeFollow() {
    const f = MapView.follow, r = this.canvas.getBoundingClientRect();
    if (!f || this.following?.id === f.id || !r.width) return;
    const p = f.layer && this.points[f.layer]?.find(q => q.id === f.id);
    const pos = !p && this.opts.followPos?.(f.id);   // what the tab draws itself (the Vehicles tab's own vehicles)
    if (!p && !pos) {   // its layer is off here, and nothing is fetched for one that is: on, so it can come (once: it's the user's to switch off again)
      if (this.awaits !== f) { this.awaits = f; if (this.layers.some(l => l.key === f.layer && !l.on)) this.setLayers({ [f.layer]: true }); }
      return;
    }
    if (p) {
      if (!this.layers.find(l => l.key === f.layer)?.on) this.setLayers({ [f.layer]: true });
      this.following = this.startFollow(p, r, null);
      this.playerButton();
    } else this.followAt(f.id, pos, null);
    this.draw();
  }
  // stop following what was followed, on every tab (breaking off on one map ends it everywhere, like unpicking a player):
  // drag, pinch, Esc, Fit, Whole map, a click on something else
  stopFollow() {
    if (!this.following && !MapView.follow) return;
    MapView.follow = null;
    for (const m of MapView.all) if (m.following) { m.following = null; m.playerButton(); m.draw(); }
    this.playerButton();
  }
  // a row was hovered: ring its marker (or outline its belt / pipe network), as if it were hovered here
  highlight(id, net = null) {
    if (id === this.hoverId && net === (this.hoverNet ?? null)) return;
    this.hoverId = id; this.hoverNet = net;
    const p = id != null ? this.find(id) : null;
    this.hoverPower = p?.circuits ? [...new Set(p.circuits.map(c => PowerNet.groupOf.get(c)).filter(g => g != null))] : null;
    this.hoverTube = p?.net != null && (p.layer === "hents" || p.layer === "hexits") ? [p.net] : null;
    this.draw();
  }
  // Power's horizontal grid picker: preview that grid's network in faint orange (null clears it)
  highlightGrid(id) {
    if (String(id ?? "") === String(this.pickGrid ?? "")) return;
    this.pickGrid = id ?? null; this.draw();
  }
  // rebuild the open hover popup in place (e.g. Power tab's 2s getPower refresh) without moving the mouse
  refreshHoverTip() {
    if (!this.tipAt || this.hoverId == null || cargoPop.style.display !== "block" || cargoPop.dataset.clip) return;
    const p = this.find(this.hoverId); if (!p) return;
    const tip = p.tip ? p.tip() : this.opts.tooltip ? this.opts.tooltip(p) : p.label && `<div class="row"><span>${esc(p.label)}</span></div>`;
    if (tip) { showPopAt(tip, this.tipAt.x, this.tipAt.y); if (this.goalNow()) this.popClear(this.tipAt.x, this.tipAt.y); }
  }
  // emphasis: Map id -> ring colour, for what's selected (null clears it); preview: the same for what hovering shows, ringed faintly.
  // Nothing else fades: that's opts.fade
  setEmphasis(m, preview) { this.emphasis = m && m.size ? m : null; this.preview = preview && preview.size ? preview : null; this.draw(); }
  // Selected thing's directly touching networks: these stay bright, every other network fades (see NetFocus)
  setNetFocus(desc) { this.netFocusDesc = desc || null; this.draw(); }
  // How anything on a map is picked out, a marker or something a tab draws itself: one ring around it, always this thick.
  // Faint: it's only hovered (or what hovering shows); strong: it's selected; dashed: the map is following it. Each dash is an
  // arc of its own: Safari 27 draws a path that's one arc() solid, whatever setLineDash says (bugs.webkit.org 333223)
  ring(s, rad, id, sel, color, label) {
    const ctx = this.ctx, fol = id != null && this.following?.id === id, n = fol ? Math.max(6, Math.round(rad * 0.63)) : 1, a = Math.PI * 2 / n;
    ctx.strokeStyle = cssColor(color || "#fa9549"); ctx.lineWidth = 2.5; ctx.globalAlpha = sel || fol ? 1 : 0.5; ctx.beginPath();
    for (let i = 0; i < n; i++) { ctx.moveTo(s.x + rad * Math.cos(i * a), s.y + rad * Math.sin(i * a)); ctx.arc(s.x, s.y, rad, i * a, (i + (fol ? 0.6 : 1)) * a); }
    ctx.stroke(); ctx.globalAlpha = 1;
    // for the arrows on the edge (not what's followed: it's in the middle): one for every ring, in its colour. What's ringed in a
    // colour of its own goes with the selection, so the one of them that's hovered has the hovered arrow too
    const c = ctx.strokeStyle, own = c !== "#fa9549";
    if (fol) return;
    if (own && id != null && id === this.hoverId) this.rung.push({ x: s.x, y: s.y, sel: false, color: "#fa9549", label });
    this.rung.push({ x: s.x, y: s.y, sel: !own && id != null && this.picked?.id === id ? 2 : !!sel, color: c, label });
  }
  // What's ringed but out of view: an arrow on the edge of the map points to where it is, with its name beside it, in the colour
  // of its ring and faint or strong like it. Several things: an arrow each, those of a colour that lie the same way sharing one
  // (it points at the nearest and says how many they are), so that a crowd is six arrows at most, and one of many colours about
  // twelve between them. A click on a strong one goes there
  edges(r) {
    const ctx = this.ctx, cx = r.width / 2, cy = r.height / 2, m = 2, v = this.view;   // m: its tip is right at the edge
    const d = o => Math.hypot(o.x - cx, o.y - cy), turn = (a, b) => Math.abs((a - b + 540) % 360 - 180), lg = this.covered(r), gap = 14;
    const groups = new Map();   // strength and colour -> what's out of view, the nearest first
    for (const o of this.rung) if (o.x < 0 || o.y < 0 || o.x > r.width || o.y > r.height) { const k = o.sel + o.color; groups.get(k)?.push(o) || groups.set(k, [o]); }
    // the selection's first, then what goes with it, the picked player's, and what's only hovered: each beside those before it
    const rank = g => (g[0].sel ? 0 : 4) + (g[0].sel === 2 ? 2 : g[0].color !== "#fa9549");
    const all = [...groups.values()], most = g => Math.max(2, Math.min(6, Math.floor(12 / all.filter(o => !o[0].sel === !g[0].sel).length)));   // (hovering doesn't re-bunch the selection's)
    const arrows = [], tags = []; this.aims = [];
    for (const g of all.sort((a, b) => rank(a) - rank(b))) {
      for (const o of g) o.th = Math.atan2(o.y - cy, o.x - cx) * 180 / Math.PI;
      g.sort((a, b) => d(a) - d(b));
      let bunch;
      for (let a = 5; ; a *= 2) {   // (5°: on top of each other. Wider until they're few)
        bunch = []; for (const o of g) { const c = bunch.find(c => turn(c.o.th, o.th) < a); if (c) c.n++; else bunch.push({ o, n: 1 }); }
        if (bunch.length <= most(g)) break;
      }
      for (const { o, n } of bunch) {
        const dx = o.x - cx, dy = o.y - cy, sel = o.sel;
        const k = Math.min((cx - m) / Math.abs(dx || 1e-9), (cy - m) / Math.abs(dy || 1e-9)), side = (cx - m) / Math.abs(dx || 1e-9) < (cy - m) / Math.abs(dy || 1e-9);
        let x = cx + dx * k, y = cy + dy * k;
        // behind the note or the legend it can't be seen or clicked: under the note then, and next to the legend on whichever side is nearer and has room
        y = Math.max(y, lg.top && lg.top + 2);
        if (x < lg.x + gap && y < lg.y + gap) {
          const right = lg.x + gap - x, below = lg.y + gap - y, fitsR = lg.x + 40 < r.width, fitsB = lg.y + 40 < r.height;
          if (fitsR && (right <= below || !fitsB)) x += right; else if (fitsB) y += below;
        }
        // on top of another: the same thing's (the hovered one of the selection) isn't drawn; else beside it, along the edge
        // towards the middle (the other way if that's behind the legend)
        let by, moved = false, same = false;
        for (let i = 0; i < 4 && (by = arrows.find(a => Math.hypot(a.tx - x, a.ty - y) < 26)); i++) {
          if (by.o.x === o.x && by.o.y === o.y) { same = true; break; }
          moved = true;
          if (side) y = by.ty + (by.ty < cy || x < lg.x + gap && by.ty - 26 < lg.y + gap ? 26 : -26);
          else x = by.tx + (by.tx < cx || y < lg.y + gap && by.tx - 26 < lg.x + gap ? 26 : -26);
        }
        if (same) continue;
        arrows.push({ o, n, tx: x, ty: y, dx, dy, side, moved });
        if (sel) this.aims.push({ tx: x, ty: y, x: x - dx / d(o) * 10, y: y - dy / d(o) * 10, to: { s: v.s, ox: v.ox + cx - o.x, oy: v.oy + cy - o.y }, frame: sel === 2 && (() => this.locate(this.picked?.id, true)) });
      }
    }
    for (const { o, n, tx: x, ty: y, dx, dy, side, moved } of arrows.reverse()) {   // (the selection's on top)
      ctx.save(); ctx.translate(x, y); ctx.rotate(Math.atan2(dy, dx)); ctx.globalAlpha = o.sel ? 1 : 0.5;
      ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(-21, -10); ctx.lineTo(-16, 0); ctx.lineTo(-21, 10); ctx.closePath();
      ctx.strokeStyle = "rgba(13,16,19,.9)"; ctx.lineWidth = 3; ctx.lineJoin = "round"; ctx.stroke(); ctx.fillStyle = o.color; ctx.fill(); ctx.restore();
      if (n > 1 || o.label) tags.push([n > 1 ? "×" + n : o.label, w => side ? [dx < 0 ? x + 28 : x - 28 - w, Math.max(14, Math.min(r.height - 14, y))]   // beside the arrow, inside the map
        : [Math.max(y - Math.sign(dy) * 38 < lg.y + gap ? lg.x + 4 : 4, Math.min(r.width - w - 4, x - w / 2)), y - Math.sign(dy) * (moved ? 62 : 38)], o.sel, o.color]);
    }
    const put = [];   // names don't cover each other: the selection's first
    for (const t of tags.reverse()) this.tag(...t, b => !put.some(q => b.x < q.x + q.w && q.x < b.x + b.w && b.y < q.y + q.h && q.y < b.y + b.h) && put.push(b));
  }
  // what lies over the map (canvas px): the note, all along the top down to `top`, and the legend, the top-left corner out to x, y
  covered(r) {
    const n = this.canvas.parentElement.querySelector(".mv-note").getBoundingClientRect(), b = this.lgEl.getBoundingClientRect();   // (no size when hidden)
    return { top: n.height ? n.bottom - r.top : 0, x: b.height ? b.right - r.left : -99, y: b.height ? b.bottom - r.top : -99 };
  }
  // a name in a box, edged in the colour of its ring: next to a hovered marker, or to an arrow on the edge. at(its width) -> [left, middle];
  // room(its box): false to leave it out
  tag(text, at, strong, color, room) {
    const ctx = this.ctx; ctx.font = "600 12px Segoe UI, sans-serif"; ctx.textBaseline = "middle";
    const w = ctx.measureText(text).width, [x, y] = at(w + 12);
    if (room && !room({ x, y: y - 10, w: w + 12, h: 20 })) return;
    ctx.fillStyle = "rgba(13,16,19,.92)"; ctx.fillRect(x, y - 10, w + 12, 20);
    ctx.strokeStyle = cssColor(color || "#fa9549"); ctx.globalAlpha = strong ? 1 : 0.6; ctx.lineWidth = 1; ctx.strokeRect(x + 0.5, y - 9.5, w + 11, 19); ctx.globalAlpha = 1;
    ctx.fillStyle = "#fff"; ctx.fillText(text, x + 6, y);
  }
  // the point of a belt or pipe network's lines nearest the middle of the view: it stands for the network there, as a ring does for a marker
  netSpot(id, r) {
    const v = this.view, ix = (r.width / 2 - v.ox) / v.s, iy = (r.height / 2 - v.oy) / v.s; let best = null, bd = Infinity;
    for (const b of [...Logistics.belts, ...Logistics.pipes]) if (b.n === id) {
      const ip = b.ip || (b.ip = b.pts.map(([x, y]) => worldToImg(x, y)));
      for (let i = 0; i < ip.length; i++) {
        const a = ip[i ? i - 1 : 0], c = ip[i], dx = c.x - a.x, dy = c.y - a.y, L = dx * dx + dy * dy;
        const t = L ? Math.max(0, Math.min(1, ((ix - a.x) * dx + (iy - a.y) * dy) / L)) : 0, q = { x: a.x + t * dx, y: a.y + t * dy }, d = Math.hypot(ix - q.x, iy - q.y);
        if (d < bd) { bd = d; best = q; }
      }
    }
    return best && this.toScreen(best);
  }
  // is the pointer on what's drawn at this world spot (a station: they aren't markers)? It's ringed like a hovered marker
  pointsAt(loc) { const g = this.goal; return !!g && g !== this.mouseWorld && g.x === loc.x && g.y === loc.y; }
  fitEmphasis() {
    const pts = this.all(false).filter(p => this.emphasis?.has(p.id));
    if (pts.length === 1) this.locate(pts[0].id);
    else if (pts.length) this.fitBox(pts.map(p => p.ip), 50, true);
  }
  toScreen(ip) { return { x: ip.x * this.view.s + this.view.ox, y: ip.y * this.view.s + this.view.oy }; }
  radius(l) { return (l.size || 4) * Math.max(0.55, Math.min(1.4, Math.sqrt(this.view.s / 0.5))); }
  nearest(mx, my) {
    let best = null, bd = 12;
    for (const pts of [...this.layers.filter(l => l.on).map(l => this.points[l.key] || []), this.crumbs().map(c => c.p)]) for (const p of pts) {
      const s = this.toScreen(p.ip), d = Math.hypot(s.x - mx, s.y - my);
      if (d < bd) { bd = d; best = p; }
    }
    if (best) best._d = bd;
    return best;
  }
  draw() {
    if (this.pending) return;
    this.pending = requestAnimationFrame(() => { this.pending = null; this.paint(); });
  }
  paint() {
    const ctx = this.ctx, r = this.canvas.getBoundingClientRect(), v = this.view;
    if (!r.width) { this.moving = false; return; }
    this.take();   // what a jump to this tab came for may be here by now
    this.resumeFollow();   // and the follow the last tab's map had carries on here
    const now0 = this.lastPaint = performance.now();
    const sliding = this.stepGlide(now0, r), settling = this.stepFollow(now0, r);   // markers slide to their latest spot; the view stays on what it follows
    this.moving = sliding || settling;
    ctx.clearRect(0, 0, r.width, r.height); this.rung = [];   // what gets a ring this frame (see edges)
    if (mapImg.complete && mapImg.naturalWidth) {
      ctx.imageSmoothingEnabled = v.s < 1;
      // only the part of the map image that's on screen: drawing all 8192 px scaled up fails (blank) when zoomed in
      const sx = Math.max(0, -v.ox / v.s), sy = Math.max(0, -v.oy / v.s);
      const sw = Math.min(IMG - sx, r.width / v.s - Math.max(0, v.ox / v.s)), sh = Math.min(IMG - sy, r.height / v.s - Math.max(0, v.oy / v.s));
      if (sw > 0 && sh > 0) ctx.drawImage(mapImg, sx, sy, sw, sh, v.ox + sx * v.s, v.oy + sy * v.s, sw * v.s, sh * v.s);
      ctx.fillStyle = `rgba(10,12,16,${this.opts.dim ?? 0.45})`; ctx.fillRect(0, 0, r.width, r.height);
    }
    this.netFocus = NetFocus.resolve(this.netFocusDesc);
    const under = () => {   // lines and the tab's own drawing, under the markers
      if (this.isOn("caves")) { ctx.save(); drawCaves(this); ctx.restore(); }
      if (this.opts.powerNet) { ctx.save(); drawPowerLines(this, this.opts.powerNet, this.opts.powerHighlight?.(), [...this.hoverPower || [], ...this.pickGrid != null ? [this.pickGrid] : []]); ctx.restore(); }
      if (this.opts.logistics) { ctx.save(); drawLogistics(this, this.opts.logistics, this.opts.highlight?.(), [this.hoverNet, ...this.hoverLogi || [], ...this.opts.lit?.() ?? []]); ctx.restore(); }   // under everything else
      if (this.opts.hypertubes) { ctx.save(); drawHypertubes(this, this.opts.hypertubes, null, this.hoverTube); ctx.restore(); }
      if (!this.opts.drawsNetwork && NET_KEYS().some(k => this.isOn(k))) { ctx.save(); Vehicles.drawNetwork(this, k => this.isOn(k), { railHover: this.hoverRail, fadeRail: !!this.netFocus, fadeLink: this.netFocus ? (() => true) : null, fade: (s, kind) => this.opts.fade?.({ id: s.ID, layer: STATION_LAYER[kind], station: s, circuits: s.PowerInfo?.CircuitID != null ? [s.PowerInfo.CircuitID] : null }) }); ctx.restore(); }
      if (this.opts.draw) { ctx.save(); this.opts.draw(ctx, performance.now(), this); ctx.restore(); }
    };
    under();
    // a legend entry is hovered: dim everything, then draw what it stands for again on top (this.pass makes isOn() say yes only to that)
    const lf = this.lgFocus;
    if (lf) {
      ctx.fillStyle = "rgba(10,12,16,.72)"; ctx.fillRect(0, 0, r.width, r.height);
      this.pass = lf; try { under(); } finally { this.pass = null; }
    }
    const lgHit = (p, l) => lf.keys ? lf.keys.has(l.key) : l.legend === lf.set && (lf.st == null || this.pointSel(p)?.st === lf.st);
    const fade = p => (this.opts.fade?.(p) || this.netFocus?.fadesPoint(p)) ? 0.18 : 1;
    const isSel = p => this.emphasis?.has(p.id) || this.picked?.id === p.id;
    const ringed = p => isSel(p) || this.preview?.has(p.id) || this.following?.id === p.id;
    const ring = (p, s, rad) => this.ring(s, rad + 4, p.id, isSel(p), this.emphasis?.get(p.id) || !isSel(p) && this.preview?.get(p.id), p.label || p.name);
    const bright = [], marked = [], emph = [], top = [];
    for (const l of this.layers) {
      if (!l.on) continue;
      if (l.top) { for (const p of this.points[l.key] || []) if (!lf || lgHit(p, l)) top.push([p, this.toScreen(p.ip), l, Math.max(l.size, this.radius(l))]); continue; }   // never shrink below its size
      const R = this.radius(l);
      for (const p of this.points[l.key] || []) {
        const s = this.toScreen(p.ip), rad = R * (p.big || 1);   // (big: see Progression)
        if ((s.x < -10 || s.y < -10 || s.x > r.width + 10 || s.y > r.height + 10) && !ringed(p) && p.id !== this.hoverId) continue;   // (a ring out of view: see edges)
        if (p.id === this.hoverId) { marked.push([p, s, l, rad]); continue; }
        if (lf) { if (lgHit(p, l)) bright.push([p, s, l, rad]); else this.mark(p, s, l, rad, 0.12); continue; }
        if (ringed(p)) { emph.push([p, s, l, rad]); continue; }
        this.mark(p, s, l, rad, fade(p));
      }
    }
    for (const { p, l } of this.crumbs()) {   // what's selected in the other tabs, or here on a layer that's off
      const e = [p, this.toScreen(p.ip), l, this.radius(l) * (p.big || 1)];
      if (p.id === this.hoverId) marked.push(e); else if (ringed(p)) emph.push(e); else this.mark(...e, lf ? 0.12 : 1);
    }
    for (const [p, s, l, rad] of bright) this.mark(p, s, l, rad + 0.8, 1);   // what the hovered legend entry stands for
    for (const [p, s, l, rad] of emph) { ring(p, s, rad); this.mark(p, s, l, rad, 1); }   // above the rest
    for (const [p, s, l, rad] of marked) {   // hovered: on top, with its label
      ring(p, s, rad); this.mark(p, s, l, rad, 1);
      if (p.label) this.tag(p.label, () => [s.x + rad + 10, s.y], isSel(p), this.emphasis?.get(p.id));
    }
    const placed = [];   // name labels already drawn this frame (they stack instead of overlapping)
    for (const [p, s, l, rad] of top) {   // e.g. players: above everything, full strength, name always shown
      if (ringed(p) || p.id === this.hoverId) ring(p, s, l.shape === "player" ? rad * 1.9 : rad + 2);
      if (s.x < -60 || s.y < -20 || s.x > r.width + 20 || s.y > r.height + 20) continue;
      this.mark(p, s, l, rad, fade(p));
      if (!p.name) continue;
      ctx.font = "600 12px Segoe UI, sans-serif"; ctx.textBaseline = "middle";
      const w = ctx.measureText(p.name).width, x = s.x + rad + 6;
      let y = s.y;
      const hits = b => placed.some(o => b.x < o.x + o.w && o.x < b.x + b.w && b.y < o.y + o.h && o.y < b.y + b.h);
      while (hits({ x: x - 3, y: y - 9, w: w + 8, h: 18 })) y += 19;
      placed.push({ x: x - 3, y: y - 9, w: w + 8, h: 18 });
      if (y !== s.y) {   // moved: a thin leader line back to the marker
        ctx.strokeStyle = "rgba(255,255,255,.55)"; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(s.x + rad, s.y); ctx.lineTo(x - 3, y); ctx.stroke();
      }
      ctx.fillStyle = "rgba(13,16,19,.85)"; ctx.fillRect(x - 3, y - 9, w + 8, 18);
      ctx.fillStyle = p.offline ? "#aab1bd" : "#fff"; ctx.fillText(p.name, x + 1, y);
    }
    // something is hovered: over every player who's on, how to get there from where they are
    const goal = this.goalNow();
    if (goal) for (const [p, s, l, rad] of top) if (l.key === "players" && !p.offline && p.id !== goal.id) this.drawWay(r, s, rad, wayTo(p, goal), placed);
    // a network that's selected or hovered counts as ringed (not the networks of a selected storage or pump: that's what is selected)
    if (this.opts.logistics) for (const [id, sel] of [...[].concat(this.opts.highlight?.() ?? []).map(id => [id, true]), [this.hoverNet, false]]) {
      const s = id != null && this.netSpot(id, r); if (s) this.rung.push({ ...s, sel, color: "#fa9549", label: Logistics.byId?.get(id)?.kind === "pipe" ? "Pipe network" : "Belt network" });
    }
    this.drawCoords(r);
    this.edges(r);
    this.frames();
  }
  // markers on glide layers move along their way; true while any still has somewhere to go (so the map keeps repainting)
  stepGlide(now, r) {
    let moving = false;
    for (const l of this.layers) if (l.glide) for (const p of this.points[l.key] || []) {
      const g = p.gl; if (!g) continue;
      const c = glideAt(g, now); p.ip.x = c.x; p.ip.y = c.y; p.rot = c.rot;
      if (l.on && g.moves && now - g.t0 < g.ms && !moving) {   // only worth repainting while it's in view
        const s = this.toScreen(p.ip); moving = s.x > -20 && s.y > -20 && s.x < r.width + 20 && s.y < r.height + 20;
      }
    }
    return moving;
  }
  // repaint while something glides or the view is gliding onto what it follows (~30 fps when following, else ~15 fps: the
  // markers crawl at map scale, and a busy map is slow to paint); stops by itself when all is still
  frames() {
    if (this.frameId || !this.moving) return;
    this.frameId = requestAnimationFrame(t => {
      this.frameId = null;
      if (!this.moving || !this.canvas.clientWidth) return;
      if (t - this.lastPaint < (this.following ? 30 : 60)) this.frames(); else this.paint();
    });
  }
  // keep the view centred on the followed point (where it is drawn right now); true while the first glide onto it is running
  stepFollow(now, r) {
    const f = this.following; if (!f) return false;
    let p;
    if (f.pos) { p = { ip: f.pos() }; if (!p.ip) { this.stopFollow(); return false; } }   // a vehicle the Vehicles tab draws itself
    else {
      p = this.points[f.layer]?.find(q => q.id === f.id);
      if (!p || !this.layers.find(l => l.key === f.layer)?.on) { this.stopFollow(); return false; }   // gone, or its layer was switched off
    }
    if (this.dragging) return false;
    const v = this.view, g = f.glide;
    if (g) {
      if (g.prev == null) g.prev = now;   // first frame of the glide: still where the view was
      else { g.elapsed += Math.min(34, Math.max(0, now - g.prev)); g.prev = now; }   // one frame moves the glide on by at most ~2 frames' worth (34 ms):
    }                                                                              // a slow frame (drawing the newly zoomed map) can't skip ahead
    const k = g && g.prev != null && g.elapsed > 0 ? viewGlideEase(Math.min(1, g.elapsed / VIEW_GLIDE_MS)) : g ? 0 : 1;
    if (g) {
      if (g.s1 != null) v.s = Math.exp(Math.log(g.s0) + (Math.log(g.s1) - Math.log(g.s0)) * k);   // zoom eased in log scale, like goTo
      if (g.elapsed >= VIEW_GLIDE_MS) f.glide = null;
    }
    const cx = g ? g.cx0 + (p.ip.x - g.cx0) * k : p.ip.x, cy = g ? g.cy0 + (p.ip.y - g.cy0) * k : p.ip.y;
    v.ox = r.width / 2 - cx * v.s; v.oy = r.height / 2 - cy * v.s;
    return !!f.glide;
  }
  // move the popup to the side of the cursor where it covers the least of the players' bubbles
  popClear(cx, cy) {
    const pop = $("cargoPop"), r = this.canvas.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    const keep = (this.isOn("players") ? this.points.players || [] : []).filter(p => !p.offline && p.id !== this.goal.id).map(p => this.toScreen(p.ip))
      .filter(s => s.x >= 0 && s.y >= 0 && s.x <= r.width && s.y <= r.height).map(s => ({ x0: r.left + s.x - 140, x1: r.left + s.x + 140, y0: r.top + s.y - 50, y1: r.top + s.y + 16 }));
    if (!keep.length) return;
    const fit = (v, size, max) => Math.max(8, Math.min(v, max - size - 8));
    const spots = [[cx + 16, cy + 16], [cx - w - 16, cy + 16], [cx + 16, cy - h - 16], [cx - w - 16, cy - h - 16]].map(([x, y]) => [fit(x, w, innerWidth), fit(y, h, innerHeight)]);
    const covers = ([x, y]) => keep.reduce((n, k) => n + Math.max(0, Math.min(x + w, k.x1) - Math.max(x, k.x0)) * Math.max(0, Math.min(y + h, k.y1) - Math.max(y, k.y0)), 0) +
      (cx > x && cx < x + w && cy > y && cy < y + h ? 1e6 : 0);   // never under the cursor
    const best = spots.reduce((a, b) => covers(b) < covers(a) ? b : a);
    pop.style.left = best[0] + "px"; pop.style.top = best[1] + "px";
  }
  // a speech bubble over a player's marker: an arrow pointing the way, and the directions
  drawWay(r, s, rad, way, placed) {
    if (s.x < 0 || s.y < 0 || s.x > r.width || s.y > r.height) return;
    const ctx = this.ctx, h = 24;
    ctx.font = "600 13px Segoe UI, sans-serif"; ctx.textBaseline = "middle";
    const w = ctx.measureText(way.text).width + (way.near ? 16 : 36), x = Math.max(4, Math.min(r.width - w - 4, s.x - w / 2));
    const hits = y => placed.some(o => x < o.x + o.w && o.x < x + w && y < o.y + o.h && o.y < y + h);
    let y = s.y - rad - 10 - h; while (y > 4 && hits(y)) y -= 5;
    if (y < 4) { y = s.y + rad + 14; while (hits(y)) y += 5; }   // no room above
    placed.push({ x, y, w, h });
    const edge = y < s.y ? y + h : y, tip = y < s.y ? s.y - rad - 2 : s.y + rad + 2, cx = Math.max(x + 8, Math.min(x + w - 8, s.x));
    ctx.fillStyle = "rgba(13,16,19,.95)"; ctx.strokeStyle = PLAYER_COLOR; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(cx, edge); ctx.lineTo(s.x, tip); ctx.stroke();
    ctx.beginPath(); ctx.rect(x, y, w, h); ctx.fill(); ctx.stroke();
    if (!way.near) {
      ctx.save(); ctx.translate(x + 15, y + h / 2); ctx.rotate(way.deg * Math.PI / 180); ctx.fillStyle = PLAYER_COLOR;
      ctx.beginPath(); ctx.moveTo(0, -8); ctx.lineTo(6, 6); ctx.lineTo(0, 2.5); ctx.lineTo(-6, 6); ctx.closePath(); ctx.fill(); ctx.restore();
    }
    ctx.fillStyle = "#fff"; ctx.fillText(way.text, x + (way.near ? 8 : 28), y + h / 2 + .5);
  }
  // world X/Y under the cursor, bottom-right (in metres, like the game's map)
  drawCoords(r) {
    if (!this.mouseWorld) return;
    const ctx = this.ctx, fmt = n => Math.round(n / 100).toLocaleString();
    const text = `X ${fmt(this.mouseWorld.x)} m   Y ${fmt(this.mouseWorld.y)} m`;
    ctx.font = "600 13px Consolas, 'Segoe UI', monospace"; ctx.textBaseline = "middle";
    const w = ctx.measureText(text).width, bx = r.width - w - 26, by = r.height - 36;
    ctx.fillStyle = "rgba(13,16,19,.85)"; ctx.fillRect(bx, by, w + 16, 26);
    ctx.strokeStyle = "rgba(250,149,73,.6)"; ctx.lineWidth = 1; ctx.strokeRect(bx + .5, by + .5, w + 15, 25);
    ctx.fillStyle = "#fff"; ctx.fillText(text, bx + 8, by + 13);
  }
  mark(p, s, l, rad, alpha) {
    const ctx = this.ctx;
    ctx.globalAlpha = alpha;
    ctx.fillStyle = cssColor(p.color || l.color); ctx.strokeStyle = "#0d1013"; ctx.lineWidth = 1.5;
    ctx.beginPath();
    if (l.shape === "square") ctx.rect(s.x - rad, s.y - rad, rad * 2, rad * 2);
    else if (l.shape === "diamond") { ctx.moveTo(s.x, s.y - rad * 1.3); ctx.lineTo(s.x + rad * 1.3, s.y); ctx.lineTo(s.x, s.y + rad * 1.3); ctx.lineTo(s.x - rad * 1.3, s.y); ctx.closePath(); }
    else if (l.shape === "arrow") {
      const a = (p.rot || 0) * Math.PI / 180, r = rad * 1.25, pt = (x, y) => [s.x + x * Math.cos(a) - y * Math.sin(a), s.y + x * Math.sin(a) + y * Math.cos(a)];
      ctx.moveTo(...pt(r * 1.4, 0)); ctx.lineTo(...pt(-r, r * 0.85)); ctx.lineTo(...pt(-r * 0.5, 0)); ctx.lineTo(...pt(-r, -r * 0.85)); ctx.closePath();
    }
    else if (l.shape === "triangle") {   // a tower (Space Elevator)
      ctx.moveTo(s.x, s.y - rad * 1.5); ctx.lineTo(s.x + rad * 1.15, s.y + rad * 0.9); ctx.lineTo(s.x - rad * 1.15, s.y + rad * 0.9); ctx.closePath();
    }
    else if (l.shape === "player") {   // a slim chevron pointing where they face (a dot if FRM gives no heading)
      const outline = () => {
        ctx.lineJoin = "round"; ctx.lineWidth = 4.5; ctx.strokeStyle = "#0d1013"; ctx.stroke();   // dark edge so it reads on any map colour
        ctx.lineWidth = 2; ctx.strokeStyle = "#fff"; if (p.offline) ctx.setLineDash([3, 2.5]);
        ctx.stroke(); ctx.setLineDash([]); ctx.fill(); ctx.lineJoin = "miter";
      };
      if (p.rot == null) { ctx.arc(s.x, s.y, rad, 0, Math.PI * 2); outline(); ctx.globalAlpha = 1; return; }
      const a = p.rot * Math.PI / 180, pt = (x, y) => [s.x + x * Math.cos(a) - y * Math.sin(a), s.y + x * Math.sin(a) + y * Math.cos(a)];
      ctx.moveTo(...pt(rad * 1.9, 0)); ctx.lineTo(...pt(-rad * 1.2, rad * 0.95)); ctx.lineTo(...pt(-rad * 0.45, 0)); ctx.lineTo(...pt(-rad * 1.2, -rad * 0.95)); ctx.closePath();
      outline(); ctx.globalAlpha = 1; return;
    }
    else if (l.shape === "tank") {   // fluid buffer: a filled circle with a dark core, like the pipes
      ctx.arc(s.x, s.y, rad, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = "#0d1013"; ctx.beginPath(); ctx.arc(s.x, s.y, rad * 0.4, 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = 1; return;
    }
    else if (l.shape === "drain") {   // AWESOME Sink: a dark disc with a coloured rim and centre, like a plughole
      const c = cssColor(p.color || l.color);
      ctx.fillStyle = "#0d1013"; ctx.arc(s.x, s.y, rad, 0, Math.PI * 2); ctx.fill();
      ctx.lineWidth = Math.max(1.5, rad * 0.35); ctx.strokeStyle = c; ctx.beginPath(); ctx.arc(s.x, s.y, rad * 0.8, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = c; ctx.beginPath(); ctx.arc(s.x, s.y, rad * 0.28, 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = 1; return;
    }
    else if (l.shape === "pump") {
      ctx.roundRect(s.x - rad, s.y - rad, rad * 2, rad * 2, rad * 0.45); ctx.fill(); ctx.stroke();
      ctx.strokeStyle = "#0d1013"; ctx.lineWidth = Math.max(1, rad * 0.32); ctx.beginPath(); ctx.arc(s.x, s.y, rad * 0.45, 0, Math.PI * 2); ctx.stroke(); ctx.globalAlpha = 1; return;
    }
    else if (l.shape === "alert") {   // a warning sign: triangle with a "!"
      ctx.moveTo(s.x, s.y - rad * 1.55); ctx.lineTo(s.x + rad * 1.35, s.y + rad * 0.95); ctx.lineTo(s.x - rad * 1.35, s.y + rad * 0.95); ctx.closePath();
      ctx.lineJoin = "round"; ctx.lineWidth = 2.5; ctx.stroke(); ctx.fill(); ctx.lineJoin = "miter";
      if (rad >= 3.5) { ctx.fillStyle = "#0d1013"; ctx.fillRect(s.x - rad * 0.13, s.y - rad * 0.75, rad * 0.26, rad * 0.95); ctx.beginPath(); ctx.arc(s.x, s.y + rad * 0.5, rad * 0.16, 0, Math.PI * 2); ctx.fill(); }
      ctx.globalAlpha = 1; return;
    }
    else if (l.shape === "ring") { ctx.arc(s.x, s.y, rad, 0, Math.PI * 2); ctx.globalAlpha = alpha; ctx.lineWidth = 2; ctx.strokeStyle = cssColor(p.color || l.color); ctx.stroke(); ctx.globalAlpha = 1; return; }
    else ctx.arc(s.x, s.y, rad, 0, Math.PI * 2);
    ctx.fill(); ctx.stroke();
    if (p.iconName) {
      const image = resourceIcon(p.iconName), size = rad * 2;
      if (image.complete && image.naturalWidth) ctx.drawImage(image, s.x - size / 2, s.y - size / 2, size, size);
    }
    ctx.globalAlpha = 1;
  }
}

const NET_KEYS = () => Vehicles.networkLayers().filter(l => !l.always).map(l => l.key);   // (not Problem: it shows nothing on its own)
SOURCES.push(Players, Logistics, PowerNet, Storage, Hyper, FactorySrc, VehSrc, ResSrc);
