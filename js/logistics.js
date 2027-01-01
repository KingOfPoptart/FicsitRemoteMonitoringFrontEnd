// Belts tab and Pipes tab: one builder, two tabs. Each shows its networks (worked out by server.py from what every
// piece is plugged into) and the storage on that side - item storage (containers, boxes, Dimensional Depot
// uploaders, crates) with the belts, fluid buffers with the pipes - linked: picking a network lights up its storage
// and picking a storage lights up the networks into it. Beside one map, with pieces by tier and, for pipes, pumps.
// The Pipes tab also shows head lift: pipes higher than whatever pushes the fluid can reach.
"use strict";

function makeNetTab(kind) {
  const BELT = kind === "belt", P = BELT ? "bt" : "pp", tabName = BELT ? "belts" : "pipes";
  const root = $("tab-" + tabName), id = s => P + s;   // element ids: btNets, ppNets…
  const ui = (() => { const d = { open: [], fill: [], hl: [] };
    try { return { ...d, ...JSON.parse(localStorage.getItem(P + ".ui") || "{}") }; } catch { return d; } })();
  const saveUi = () => { try { localStorage.setItem(P + ".ui", JSON.stringify(ui)); } catch {} };
  for (const k of ["open", "fill", "hl"]) if (!Array.isArray(ui[k])) ui[k] = [];
  let table, stTable, map, inited = false;

  const net = nid => Logistics.byId?.get(nid);
  const myNets = () => Logistics.networks.filter(n => n.kind === kind);
  const mySegs = () => BELT ? Logistics.belts : Logistics.pipes;
  const COLOR = BELT ? BELT_COLOR : PIPE_COLOR, TIERS = BELT ? [1, 2, 3, 4, 5, 6] : [1, 2];
  const noun = BELT ? "belt" : "pipe";
  const feeds = n => n.p && n.w ? "both" : n.p ? "production" : n.w ? "power" : "other";
  const FEEDS = { production: ["Production", "var(--s1)"], power: ["Power", "var(--s4)"], both: ["Both", "var(--s3)", "Feeds production machines and generators"], other: ["Other", "var(--muted)"] };
  const passes = n => !table || table.passes(n);   // the Networks table's column filters (the map follows them too)
  const km = m => m >= 1000 ? `${fmtNum(m / 1000, 1)} km` : `${fmtNum(m)} m`;
  const capText = n => n.cap ? `${fmtNum(n.cap)}${BELT ? "" : " m³"}/min` : "None";
  // a cell's lines: the first three, then how many more (the rest are in its popup)
  const lines = l => l.slice(0, 3).join("<br>") + (l.length > 3 ? `<br><span class="muted sub">+${l.length - 3} more</span>` : "");
  const tierName = t => `<i class="sw-line" style="background:${COLOR[t]}"></i> Mk.${t}`, tiers = n => Object.entries(n.tiers).sort();

  // pipes: the fluid in each network (most of its pieces), worked out again when /logistics updates
  let fluidSrc = null, fluidOf = new Map();
  const fluid = n => {
    if (fluidSrc !== Logistics.pipes) {
      fluidSrc = Logistics.pipes; const cnt = new Map();
      for (const s of fluidSrc) if (s.fl) { const m = cnt.get(s.n) || cnt.set(s.n, new Map()).get(s.n); m.set(s.fl, (m.get(s.fl) || 0) + 1); }
      fluidOf = new Map([...cnt].map(([k, m]) => [k, [...m].sort((a, b) => b[1] - a[1])[0][0]]));
    }
    return fluidOf.get(n.id) || "";
  };
  // what a network carries: a pipe's fluid, or the items the buildings feeding a belt put on it (worked out by the server)
  const carries = n => BELT ? n.items || [] : [fluid(n)].filter(Boolean), NOTHING = BELT ? "Unknown" : "Empty";
  // its Production and Consumption columns: what is put on it and taken off it, with what its producers make of that and
  // its consumers take, now and at most (a belt's items that only storage or a station puts on it have no rate)
  const UNIT = BELT ? "items/min" : "m³/min", SIDE = { prod: ["Production", "Producers"], cons: ["Consumption", "Consumers"] };
  const flows = (n, side) => { const f = netSide(n, side); return side === "prod" ? [...f, ...carries(n).filter(i => !f.some(x => x.item === i)).map(item => ({ item }))] : f; };
  const total = (n, side, i) => netSide(n, side).reduce((a, f) => a + f.v[i], 0);   // i: 0 = now, 1 = max
  // nothing on that side has a rate: the storage, stations or sinks things come from or go to, if any (in full: by name)
  const none = (n, side, full) => side === "prod" && !carries(n).length && !BELT ? "empty" : netEnds(n, side, full) || (side === "cons" ? "no consumers" : carries(n).length ? "no producers" : "unknown");
  // ⚠ marks: consumers that take more than the producers make (netShort), and the network's worst piece that carries less
  // than the producers before it can make (mk; a pipe: than has to get through it) or the consumers after it can take (tk)
  const RATE = BELT ? BELT_IPM : PIPE_M3, W = { now: "⚠ Over production now", max: "⚠ Over max production", cap: `⚠ Over ${noun} capacity` };
  let slowSrc = null, slowOf = new Map();
  const warnOf = new WeakMap(), warns = n => {
    if (slowSrc !== mySegs()) { slowSrc = mySegs(); slowOf = new Map();
      for (const s of BELT ? [...slowSrc, ...Logistics.lifts] : slowSrc) for (const k of ["mk", "tk", "fs"]) if (s[k]) { const o = slowOf.get(s.n) || slowOf.set(s.n, {}).get(s.n), gap = x => k === "fs" ? -x.t : x[k] - RATE[x.t];
        if (!o[k] || gap(o[k]) < gap(s)) o[k] = s; } }
    return warnOf.get(n) || warnOf.set(n, { ...netShort(n), ...slowOf.get(n.id) }).get(n); };
  const slow = (n, side) => warns(n)[BELT && side === "cons" ? "tk" : "mk"];
  const flags = (n, side) => { const w = warns(n); return side === "prod" ? w.mk ? [W.cap] : [] : [w.now.length && W.now, w.max.length && W.max, (w.mk || w.tk) && W.cap].filter(Boolean); };
  // the Bottleneck filter: what its bottlenecks are slower than (those too slow for the machines first)
  const SLOWER = `Slower than other ${noun}s`, BN_VALUES = ["Slower than machines", SLOWER, "None"], bnOf = n => { const w = warns(n); return BN_VALUES[w.mk || w.tk ? 0 : n.cap ? 1 : 2]; };
  const flagged = () => !!table?.f.cons?.length && table.f.cons.every(v => v[0] === "⚠");   // the Consumption filter lists the marked networks (the tile)
  const itemLabel = v => v[0] === "⚠" ? `<span class="warn-text">${v}</span>` : v === NOTHING || v === "None" ? v : icon(v, "icon sm") + esc(v);
  const flowCell = (n, side) => { const f = flows(n, side), max = total(n, side, 1), w = warns(n), c = side === "cons";   // two lines whatever it carries: every icon, the names as far as they fit, and the rate now; then the max
    return (f.length ? `<span class="with-icon cut">${f.slice(0, 3).map(x => icon(x.item, "icon sm")).join("")}${c && w.now.length ? WARN : ""}<span>${esc(f.map(x => x.item).join(", "))}</span>${max ? fmtRate(total(n, side, 0)) + (BELT ? "" : " m³") : ""}</span>` : `<span class="muted">–</span><br>`) +
      `<span class="muted sub">${max ? `${slow(n, side) || c && w.max.length ? WARN + " " : ""}max ${fmtRate(max)}${BELT ? "" : " m³"}/min` : none(n, side)}</span>`; };
  // the popups over those cells and over Bottleneck: each kind of producer or consumer, with what it makes or takes
  const sidePop = (n, side) => { const f = netSide(n, side), rows = f.flatMap(x => x.kinds.map(([k, v]) => [x.item, k, v])).sort((a, b) => b[2][1] - a[2][1]);
    return Pop.sec(SIDE[side][1] + (rows.length ? NOW_MAX : "")) + (rows.slice(0, 6).map(([item, k, v]) => Pop.row(`${esc(k)} <small>×${v[2]}</small>`, `${icon(item, "icon sm")} ${rateText(v, UNIT)}`)).join("") +
      (rows.length > 6 ? Pop.note(`+${rows.length - 6} more`) : "") || Pop.note(none(n, side, true))); };
  const slowNote = (s, i) => s ? Pop.note(`⚠ A ${noun}'s ${slowWhy(s, BELT)[i]}`, "warn-text") : "";   // i: which of its reasons
  const flowTip = (n, side) => { const f = flows(n, side);   // the names in full, each kind of producer or consumer, then the items nothing on it makes
    return Pop.head(SIDE[side][0], { sub: n[side] && f.map(x => esc(x.item)).join(", ") }) + (side === "cons" ? shortNotes(n) : "") + slowNote(slow(n, side), BELT && side === "cons" ? 1 : 0) + (f.length ? (n[side] ? sidePop(n, side) : "") + f.filter(x => !x.v).map(x => Pop.item(x.item, `<span class="muted">${none(n, side, true)}</span>`)).join("")
      : Pop.note(none(n, side, true) + (BELT && side === "prod" ? ": nothing feeding it says what it gives" : ""))); };
  const speed = t => `Mk.${t}${Pop.unit(`${fmtNum(RATE[t])} ${UNIT}`)}`;
  const capTip = n => { const w = warns(n), t = Object.keys(n.tiers).map(Number), slow = Math.min(...t), cap = t.find(x => RATE[x] === n.cap);
    return Pop.head("Bottleneck", { sub: n.cap ? "bottlenecks are dashed yellow on the map" : "none on this network" }) + slowNote(w.mk, 0) + slowNote(w.tk, 1) + slowNote(w.fs, 2) +
      (cap > slow ? Pop.row("Slowest bottleneck", speed(cap)) : "") +   // the slowest one may be fine: a manifold's belts into its machines
      Pop.row(`Slowest ${noun} on the network`, speed(slow)) + Pop.row(`Fastest ${noun} on the network`, speed(Math.max(...t))) +
      sidePop(n, "prod") + sidePop(n, "cons"); };
  // pipes: the pumps on each network (valves aside), worked out again when /logistics updates
  let pumpSrc = null, pumpsOf = new Map();
  const netPumps = n => {
    if (pumpSrc !== Logistics.headlift) {
      pumpSrc = Logistics.headlift; pumpsOf = new Map();
      for (const p of pumpSrc?.pumps || []) if (!p.valve && p.n) (pumpsOf.get(p.n) || pumpsOf.set(p.n, []).get(p.n)).push(p);
    }
    return pumpsOf.get(n.id) || [];
  };
  const pumpName = p => esc(p.name.replace("Pipeline Pump ", "Pump ")), PUMP_HINT = "head lift now / design · flow";
  const pumpTier = p => p.name.match(/Mk\.\d/)?.[0] || (p.design > 20 ? "Mk.2" : "Mk.1"), pumpTiers = n => [...new Set(netPumps(n).map(pumpTier))].sort();
  const pumpVal = p => `<b>${p.on ? fmtNum(p.hl, 1) : "off"}</b> <span class="muted">/ ${fmtNum(p.design)} m · ${fmtRate(p.flow || 0)} m³/min</span>`;
  // pipes: head lift per network (server.py): its worst pipe run or pump
  const HL_VALUES = ["Too high", "Near limit", "OK"], HL_PROBLEMS = ["Too high", "Near limit"];
  const hlOf = n => HL_TEXT[n.hl] || "OK";

  // storage on this side
  const mine = s => BELT ? s.kind !== "fluid" : s.kind === "fluid";
  const myStorage = () => Storage.list.filter(mine);
  const FILLS = ["Empty", "Partly full", "Full"];
  const FILL_COLOR = { Empty: "var(--muted)", "Partly full": "var(--s1)", Full: "var(--warn)" };
  // an uploader always holds a stack or so; it's only stuck (full) when the depot can't take any more of its item
  const depotFull = s => { const i = s.items[0], c = i && Storage.cloud.find(x => x.name === i.name); return !!(c?.limit && c.amount >= c.limit); };
  const fillOf = s => !s.items.length ? "Empty" : s.kind === "crate" ? "Partly full" : (s.kind === "depot" ? depotFull(s) : s.frac >= (s.kind === "fluid" ? 0.98 : 0.999)) ? "Full" : "Partly full";
  const FLOWS = ["Filling", "Draining", "Idle"];
  const flowOf = s => s.fill - s.drain > 0.05 ? "Filling" : s.drain - s.fill > 0.05 ? "Draining" : "Idle";
  const stIcon = (s, cls) => icon(STORAGE_TYPES[s.cls]?.[3] || s.type, cls);
  const stPasses = s => !stTable || stTable.passes(s);
  const STORAGE_TYPES_HERE = () => STORAGE_ORDER.filter(t => (storageKind(t) === "fluid") !== BELT);

  // the links: storage id -> this tab's networks into it (rebuilt when /logistics updates)
  let linkSrc = null, stNets = new Map();
  const netsOf = sid => {
    if (linkSrc !== Logistics.networks) {
      linkSrc = Logistics.networks; stNets = new Map();
      for (const n of linkSrc) if (n.kind === kind) for (const x of n.st || []) (stNets.get(x) || stNets.set(x, []).get(x)).push(n);
    }
    return stNets.get(sid) || [];
  };
  const linkText = s => { const c = netsOf(s.id).length; return c ? `${c} ${noun}${c > 1 ? "s" : ""}` : ""; };
  // the one selection of this tab: { kind: "net" | "st" | "pump", id } or null. The tables, the map's rings, the networks
  // it draws on top and what it fades all follow it.
  let sel = null, onNet = new Set(), onBuildings = new Set();   // the storage, and every building, the selected network reaches
  const isSel = (k, x) => sel?.kind === k && sel.id === x;
  const pumpOf = pid => Logistics.headlift?.pumps.find(p => p.id === pid);
  const buildingLayers = new Set(["machines", "gens", "hub", "elevator", "sinks"]);   // map markers for things a network can end at
  const stationOnNet = s => s && (onBuildings.has(String(s.ID)) || (s.CargoInventory || []).some(p => onBuildings.has(String(p.ID))));
  const netsAt = x => { const p = pumpOf(x); return p ? [p.n] : netsOf(x).map(n => n.id); };   // the networks a storage or a pump is on
  const selNets = () => new Set(!sel ? [] : sel.kind === "net" ? [sel.id] : netsAt(sel.id));

  // what's on a network: its storage and, on a pipe network, its pumps and valves
  const onto = n => new Map([...net(n)?.st || [], ...(BELT ? [] : Logistics.headlift?.pumps.filter(p => p.n === n).map(p => p.id) || [])].map(x => [x, "var(--related)"]));
  // under the mouse, in a table or on the map, shown as selecting it would but faintly: a network (what's on it is ringed), a
  // storage or a pump (its networks light up)
  let hoverNet = null, hoverAt = null;
  function emphasize() {   // on the map: the selected storage or pump is ringed. A network is drawn on top, what's on it is ringed as what goes with it and the rest of the storage fades
    onNet = new Set(sel?.kind === "net" ? net(sel.id)?.st || [] : []);
    onBuildings = new Set(sel?.kind === "net" ? net(sel.id)?.buildings || [] : []);
    map.setEmphasis(!sel ? null : sel.kind === "net" ? onto(sel.id) : new Map([[sel.id, "#fa9549"]]), hoverNet && !isSel("net", hoverNet) && onto(hoverNet));
    map.setNetFocus(!sel ? null : sel.kind === "net" ? { networks: [sel.id] }
      : sel.kind === "st" ? NetFocus.buildings([sel.id])
      : { buildings: [sel.id], networks: [...selNets()].filter(id => id != null) });
  }
  function setPreview(n, at = hoverAt) { n = net(n)?.kind === kind ? n : null; if (n !== hoverNet || at !== hoverAt) { hoverNet = n; hoverAt = at; emphasize(); } }
  function select(k, x) {
    sel = k && { kind: k, id: x };
    // the other table lists what goes with it: the storage a network reaches, the networks into a storage (or a pump's)
    const n = k === "net" && net(x), s = k === "st" && myStorage().find(r => r.id === x), p = k === "pump" && pumpOf(x), item = n && carries(n)[0];
    if (n) stTable.relate({ test: r => !!net(x)?.st?.includes(r.id), html: `${item ? icon(item, "icon sm") : ""}<b>${esc(item || NOTHING)}</b> ${noun} network` });
    else if (s) table.relate({ test: r => netsOf(x).some(o => o.id === r.id), html: `${stIcon(s, "icon sm")}<b>${esc(s.type)}</b>${s.items[0] ? ` <span class="muted">${esc(s.items[0].name)}</span>` : ""}` });
    else if (p) table.relate({ test: r => r.id === pumpOf(x)?.n, html: `${icon(p.fluid || p.name, "icon sm")}<b>${pumpName(p)}</b>` });
    else if (!k) { table.relate(); stTable.relate(); }
    emphasize(); render();
  }
  function pick(k, x, fromMap = false, proxy = false) {
    tap(k + x, { on: () => isSel(k, x), clear: () => { if (!proxy) select(null); },
      pick: () => { select(k, x); if (!fromMap) return;
        if (k === "pump") $(id("Side")).querySelector(".hb.on")?.scrollIntoView({ block: "nearest" }); else (k === "net" ? table : stTable).reveal(r => r.id === x); },
      frame: () => { const n = k === "net" && net(x); if (n) map.fitBox([worldToImg(n.box[0], n.box[1]), worldToImg(n.box[2], n.box[3])], 60, true); else map.locate(x); } });
  }

  function tiles(nets, list) {
    const c = Logistics.counts || {}, segs = mySegs();
    const len = nets.reduce((a, n) => a + n.len, 0), open = nets.reduce((a, n) => a + n.open, 0);
    const full = list.filter(s => fillOf(s) === "Full").length, fullOn = ui.fill.length === 1 && ui.fill[0] === "Full";
    const openTile = `<div class="tile click${ui.open.length ? " on" : ""}" data-open data-tip="Show only networks with an end that isn't connected to anything"><div class="t-label">Unconnected ends</div><div class="t-val">${fmtNum(open)}</div>
        <div class="t-sub">in ${nets.filter(n => n.open).length} networks · click to list them</div></div>`;
    const w = nets.map(warns), cnt = f => w.filter(f).length, marked = cnt(x => x.now.length || x.max.length || x.mk || x.tk), over = `over ${noun} capacity`;
    const warnTile = `<div class="tile click${flagged() ? " on" : ""}${marked ? " warn" : ""}" data-warn data-tip="Networks with a ⚠ in Production or Consumption
now: its consumers consume over a quarter more than its producers produce (less doesn't count: the rates are averages that lag)
max: its consumers can consume more than its producers can produce
${over}: a ${noun} carries less than ${BELT ? "the producers before it can produce or the consumers after it can consume" : "has to get through it"}
Click to list them"><div class="t-label">${marked ? `<span class="warn-text">⚠</span> ` : ""}Supply warnings</div><div class="t-val">${fmtNum(marked)}</div>
        <div class="t-sub">${cnt(x => x.now.length)} now · ${cnt(x => x.max.length)} max<br>${cnt(x => x.mk || x.tk)} ${over}</div></div>`;
    const fullTile = (label, what) => `<div class="tile click${fullOn ? " on" : ""}" data-fill="Full" data-tip="Show only ${what}"><div class="t-label">${label}</div><div class="t-val">${fmtNum(full)}</div><div class="t-sub">click to list them</div></div>`;
    if (BELT) {
      const boxes = list.filter(s => s.kind === "items" || s.kind === "box");
      const slots = boxes.reduce((a, s) => a + s.slots, 0), used = boxes.reduce((a, s) => a + s.used, 0);
      return `
      <div class="tile"><div class="t-label">Conveyor belts</div><div class="t-val">${fmtNum(segs.length)}</div><div class="t-sub">${km(len)} in ${nets.length} networks</div></div>
      <div class="tile"><div class="t-label">Lifts, splitters &amp; mergers</div><div class="t-val">${fmtNum(Logistics.lifts.length)} <small>lifts</small></div><div class="t-sub">${fmtNum(c.splitters || 0)} splitters · ${fmtNum(c.mergers || 0)} mergers</div></div>
      ${warnTile}
      ${openTile}
      <div class="tile"><div class="t-label">Storage containers &amp; boxes</div><div class="t-val">${fmtNum(boxes.length)}</div><div class="t-sub">${fmtNum(used)} of ${fmtNum(slots)} slots used${slots ? ` · ${Math.round(used / slots * 100)}%` : ""}</div></div>
      ${fullTile("Full storage", "storage with every slot used")}`;
    }
    const hl = Logistics.headlift, runs = (hl?.runs || []).filter(r => r.sev !== "ok"), badPumps = (hl?.pumps || []).filter(p => p.sev !== "ok");
    const pumps = (hl?.pumps || []).filter(p => !p.valve), problems = runs.length + badPumps.length;
    const hlOn = ui.hl.length && ui.hl.every(v => HL_PROBLEMS.includes(v)), bad = runs.filter(r => r.sev === "bad").length + badPumps.length;
    const m3 = list.reduce((a, s) => a + s.content, 0), cap = list.reduce((a, s) => a + s.cap, 0);
    return `
      <div class="tile"><div class="t-label">Pipes</div><div class="t-val">${fmtNum(segs.length)}</div><div class="t-sub">${km(len)} in ${nets.length} networks · ${fmtNum(c.junctions || 0)} junctions</div></div>
      <div class="tile"><div class="t-label">Pumps &amp; valves</div><div class="t-val">${fmtNum(c.pumps || 0)} <small>pumps</small></div>
        <div class="t-sub">${fmtNum(c.valves || 0)} valves${hl ? ` · ${fmtNum(pumps.filter(p => p.flow > 0.5).length)} pumping · ${fmtNum(pumps.reduce((a, p) => a + p.mw, 0))} MW` : ""}</div></div>
      <div class="tile click${hlOn ? " on" : ""}${bad ? " bad" : problems ? " warn" : ""}" data-hl data-tip="Pipes higher than their pump, extractor, machine or buffer can push the fluid — click to list those networks">
        <div class="t-label">Head lift problems</div><div class="t-val">${hl ? fmtNum(problems) : "–"}</div>
        <div class="t-sub">${!hl ? "needs the newer FRM build" : problems ? [runs.filter(r => r.sev === "bad").length && `${runs.filter(r => r.sev === "bad").length} too high`, runs.filter(r => r.sev === "warn").length && `${runs.filter(r => r.sev === "warn").length} near limit`, badPumps.length && `${badPumps.length} pump${badPumps.length > 1 ? "s" : ""} without power`].filter(Boolean).join(" · ") + " · click to list" : "every pipe within reach"}</div></div>
      ${warnTile}
      ${openTile}
      <div class="tile"><div class="t-label">Fluid buffers</div><div class="t-val">${fmtNum(list.length)}</div><div class="t-sub">${Storage.hasBuffers ? `${fmtNum(m3)} of ${fmtNum(cap)} m³ stored` : "needs the newer FRM build"}</div></div>
      ${fullTile("Full buffers", "fluid buffers that are full")}`;
  }

  function under() {
    const segs = mySegs();
    const rows = TIERS.filter(t => segs.some(b => b.t === t)).map(t => { const n = segs.filter(b => b.t === t).length;
      return { label: `<span class="with-icon"><i class="sw-line" style="background:${COLOR[t]}"></i>Mk.${t} ${noun}s</span>`, value: n, text: `<b>${fmtNum(n)}</b>`, color: COLOR[t] }; });
    if (BELT) for (const t of TIERS) { const n = Logistics.lifts.filter(l => l.t === t).length;
      if (n) rows.push({ value: n, text: `<b>${fmtNum(n)}</b>`, color: BELT_COLOR[t], label: `<span class="with-icon"><i class="sw-lift" style="background:${BELT_COLOR[t]}"></i>Mk.${t} lifts</span>` }); }
    hbars($(id("Tiers")), rows);
    if (BELT) return;
    // pumps: each one's head-lift gauge (how hard it's pushing, of where its flow stops) and flow
    const picked = sel?.kind === "net";
    const pumps = (Logistics.headlift?.pumps || []).filter(p => !p.valve && (!picked || p.n === sel.id))
      .sort((a, b) => (b.hl || 0) / (b.max || 1) - (a.hl || 0) / (a.max || 1) || b.flow - a.flow);
    setRows($(id("Side")), pumps.length ? pumps.map(p => { const f = p.max ? Math.min(1, (p.hl || 0) / p.max) : 0;
      const col = !p.on ? "var(--bad)" : PIPE_COLOR[1];   // past its design isn't a warning: a full, backed-up line reads its max too
      return { key: p.id, html: `<div class="hb click${isSel("pump", p.id) ? " on" : ""}" data-pump="${esc(p.id)}" title="${esc(p.name)} · ${p.on ? `pushing ${fmtNum(p.hl, 1)} m of ${fmtNum(p.design)} m design (flow stops at ${fmtNum(p.max)} m)` : "no power"} · click to select, double-click to go to it, triple-click to zoom">
        <div class="hb-label"><span class="with-icon">${icon(p.fluid || p.name, "icon sm")}${pumpName(p)}</span></div>
        <div class="hb-track"><i style="width:${f * 100}%;background:${col}"></i></div>
        <div class="hb-val">${pumpVal(p)}</div></div>` }; })
      : [{ key: "none", html: `<div class="muted">${Logistics.headlift ? (picked ? "No pumps on this network." : "No pumps.") : "Pumps need the newer FRM build."}</div>` }]);
    $(id("SideHint")).textContent = pumps.length ? PUMP_HINT : "";
  }

  // the tiles' and statuses' filters (see goTo)
  const FILTERS = {
    open: () => table.setFilter("open", ui.open.length ? [] : ["Has open ends"]),
    warn: () => table.setFilter("cons", flagged() ? [] : Object.values(W)),
    hl: () => table.setFilter("hl", ui.hl.length ? [] : HL_PROBLEMS),
    fill: () => stTable.toggleFilter("fill", ["Full"]),
    cap: () => table.toggleFilter("cons", [W.cap]), slow: () => table.toggleFilter("cap", [SLOWER]),
  };
  function render() {
    if (!inited) return;
    const nets = myNets(), list = myStorage();
    const tl = $(id("Tiles")), html = tiles(nets, list);
    if (tl.html !== html) tl.innerHTML = tl.html = html;   // only when they change: rebuilt tiles swallow a click that is under way
    under();
    const on = nets.filter(passes).length + list.filter(stPasses).length;
    map.noteHidden(on, nets.length + list.length, BELT ? "belt networks and storage" : "pipe networks and fluid buffers", "the tables'", () => { table.clearFilters(); stTable.clearFilters(); });
    if (nets.length) table.render(nets);
    if (Storage.loaded) stTable.render(list);
    $(id("Clear")).disabled = !table.hasFilters();
    $(id("Count")).textContent = `${table.shown.length} of ${nets.length}` + (sel?.kind === "st" && !table.rel ? ` · ${selNets().size} into the selected storage` : "");
    $(id("StClear")).disabled = !stTable.hasFilters();
    $(id("StCount")).textContent = `${stTable.shown.length} of ${list.length}` + (sel?.kind === "net" && !stTable.rel ? ` · ${onNet.size} on the selected network` : "");
    const open = nets.reduce((a, n) => a + n.open, 0), full = list.filter(s => fillOf(s) === "Full").length;
    const hl = !BELT && Logistics.headlift, probs = hl ? hl.runs.filter(r => r.sev !== "ok").length + hl.pumps.filter(p => p.sev !== "ok").length : 0;
    const hlBad = hl && (hl.runs.some(r => r.sev === "bad") || hl.pumps.some(p => p.sev === "bad"));
    $(BELT ? "statsBelts" : "statsPipes").innerHTML = (nets.length ? `<span class="stat"><b>${km(nets.reduce((a, n) => a + n.len, 0))}</b>of ${noun}s</span>` : "") +
      (Storage.loaded ? `<span class="stat"><b>${fmtNum(list.length)}</b>${BELT ? "storage" : "fluid buffers"}</span>` : "") +
      (probs ? `<span class="stat" style="color:var(--${hlBad ? "bad" : "warn"})"${goStat(tabName, "hl")}><b>${probs}</b>head lift problems</span>` : "") +
      (open ? `<span class="stat" style="color:var(--warn)"${goStat(tabName, "open")}><b>${open}</b>unconnected ends</span>` : "") +
      (full ? `<span class="stat" style="color:var(--warn)"${goStat(tabName, "fill")}><b>${full}</b>full ${BELT ? "storage" : "buffers"}</span>` : "");
    map.renderButtons(); map.draw();
  }

  function init() {
    root.classList.add("lg-tab");
    root.innerHTML = `<div class="mt-left">
      <div class="tiles compact" id="${id("Tiles")}"></div>
      <div class="pgrid">
        <div class="pcol">
          <section class="card lg-nets"><div class="card-head"><h2>${BELT ? "Belt" : "Pipe"} networks</h2><span class="hint" id="${id("Count")}"></span>
            <button class="b clear" id="${id("Clear")}">Clear filters</button></div>
            <div class="table-wrap dtw tall" id="${id("Nets")}"></div></section>
          <section class="card lg-store"><div class="card-head"><h2>${BELT ? "Storage" : "Fluid buffers"}</h2><span class="hint" id="${id("StCount")}"></span>
            <button class="b clear" id="${id("StClear")}">Clear filters</button></div>
            <div class="table-wrap dtw tall" id="${id("Store")}"></div></section>
          <div class="lg-row">
            <section class="card lg-tiers"><div class="card-head"><h2>By tier</h2><span class="hint">${BELT ? "pieces" : "pipe pieces"}</span></div><div class="card-body hbars" id="${id("Tiers")}"></div></section>
            ${BELT ? "" : `<section class="card lg-side"><div class="card-head"><h2>Pumps</h2><span class="hint" id="${id("SideHint")}"></span></div><div class="card-body hbars" id="${id("Side")}"></div></section>`}
          </div>
        </div>
      </div></div>
      <section class="card map-panel lg-map"><div id="${id("Map")}"></div></section>`;
    const cols = [
      { key: "prod", label: "Production", num: true, minW: BELT ? 120 : 150, val: r => total(r, "prod", 0), cell: r => flowCell(r, "prod"), tip: r => flowTip(r, "prod"),
        title: `${BELT ? "What is put on this network (belts don't report what is on them, so it is what the buildings feeding it give)" : "The fluid in this network"}, and how much of it its producers produce per minute right now; underneath, the max they could produce, running non-stop at the clock speeds they are set to. That is not what the ${noun}s can carry: see Tiers and Bottleneck. ${BELT ? "An item that only storage or a station puts on it has no rate. " : ""}Hover a row for each kind of producer; make the column wider for the names in full`,
        filter: { value: r => [...(carries(r).length ? carries(r) : [NOTHING]), ...flags(r, "prod")], noun: BELT ? "items" : "fluids", label: itemLabel } },
      { key: "cons", label: "Consumption", num: true, minW: BELT ? 120 : 150, val: r => total(r, "cons", 0), cell: r => flowCell(r, "cons"), tip: r => flowTip(r, "cons"),
        title: `What the consumers ${BELT ? "this network feeds" : "on this network"} consume of ${BELT ? "its items" : "its fluid"} per minute right now; underneath, the max they could consume, running non-stop at the clock speeds they are set to. ${BELT ? "Storage, stations and sinks have" : "A fluid buffer has"} no rate. Hover a row for each kind of consumer; make the column wider for the names in full`,
        filter: { value: r => [...(flows(r, "cons").length ? flows(r, "cons").map(x => x.item) : ["None"]), ...flags(r, "cons")], noun: BELT ? "items" : "fluids", label: itemLabel } },
      { key: "feeds", label: "Feeds", minW: 102, val: r => feeds(r),
        filter: { value: r => feeds(r), noun: "feeds", all: () => Object.entries(FEEDS).map(([k, [l, c]]) => ({ value: k, label: `<i class="sw" style="background:${c}"></i> ${l}` })) }, cell: r => { const [l, c] = FEEDS[feeds(r)]; return `<span class="pill" style="color:${c};background:color-mix(in srgb, ${c} 14%, transparent)">${l}</span>`; },
        tip: r => FEEDS[feeds(r)][2] && Pop.note(FEEDS[feeds(r)][2], "") },
      { key: "touches", label: "Connects", minW: 120, title: "Buildings at the ends of this network, storage included",
        filter: { value: r => Object.keys(r.touches), noun: "buildings", label: v => icon(v, "icon sm") + esc(v) }, val: r => Object.keys(r.touches)[0] || "",
        cell: r => lines(Object.entries(r.touches).map(([k, n]) => `${icon(k, "icon sm")}${n} × ${esc(k)}`)) || `<span class="muted">nothing found</span>`,
        tip: r => Object.entries(r.touches).map(([k, n]) => Pop.row(icon(k, "icon sm") + esc(k), `×${n}`)).join("") },
      { key: "tiers", label: "Tiers", minW: BELT ? 108 : 100, title: `The ${noun}s on this network by tier. Hover a row for what each tier carries`, filter: { value: r => Object.keys(r.tiers), noun: "tiers", all: () => TIERS.map(t => ({ value: String(t), label: `${tierName(t)} ${noun}s` })) },
        val: r => Math.min(...Object.keys(r.tiers).map(Number)), cell: r => lines(tiers(r).map(([t, c], i, a) => tierName(t) + (a.length > 1 ? ` ×${fmtNum(c)}` : ""))), tip: r => Pop.head("Tiers", { sub: "pieces · each carries" }) + tiers(r).map(([t, c]) => Pop.row(tierName(t), `×${fmtNum(c)} · ${fmtNum(RATE[t])}${Pop.unit(UNIT)}`)).join("") },
      { key: "cap", label: "Bottleneck", num: true, minW: 100, filter: { value: bnOf, noun: "", all: () => BN_VALUES.map((value, ord) => ({ value, ord })) }, tip: capTip,
        title: `What its slowest piece that is too slow carries. A piece is too slow if it is slower than one before or after it whose whole load it carries${BELT ? ", or carries less than the producers before it can produce or the consumers after it can consume. Belts may get slower after a splitter and faster after a merger, so a manifold's slow belts into its machines don't count unless a machine consumes more than its belt carries" : ", or carries less than has to get through it from the producers at one side to the consumers at the other. A slow pipe off a junction into a machine doesn't count"}. Hover a row for more`,
        val: r => r.cap || 0, cell: r => r.cap ? capText(r) : `<span class="muted">none</span>` },
      { key: "open", label: "Open\nends", num: true, fitContent: true,
        filter: { value: r => r.open ? "Has open ends" : "None", noun: "", get: () => ui.open, set: v => { ui.open = v; saveUi(); },
                  all: () => [{ value: "Has open ends" }, { value: "None" }] }, title: "Ends not connected to anything", val: r => r.open, cell: r => r.open ? `<span class="warn-text">${r.open}</span>` : `<span class="muted">0</span>` },
      ...(BELT ? [] : [{ key: "pumps", label: "Pumps", num: true, fitContent: true, title: "Pipeline pumps on this network, by tier (valves aside)", val: r => netPumps(r).length,
        filter: { value: r => netPumps(r).length ? pumpTiers(r) : "None", noun: "", all: () => [{ value: "Mk.1" }, { value: "Mk.2" }, { value: "None" }], ord: true },
        cell: r => { const p = netPumps(r);
          return !Logistics.headlift ? `<span class="muted">?</span>` : p.length ? pumpTiers(r).map(t => { const of = p.filter(x => pumpTier(x) === t), off = of.filter(x => !x.on).length;
            return `${off ? `<small class="bad-text">${off} off</small> ` : ""}${t} ×${of.length}`; }).join("<br>") : `<span class="muted">none</span>`; },
        tip: r => { const p = netPumps(r);
          return p.length && Pop.head("Pumps", { sub: PUMP_HINT }) + p.slice(0, 8).map(x => Pop.row(pumpName(x), pumpVal(x))).join("") + (p.length > 8 ? Pop.note(`+${p.length - 8} more`) : ""); } },
      { key: "hl", label: "Head\nlift", fitContent: true, title: "Can the pumps, extractors, machines and buffers push the fluid up to every pipe? (hover the map's ⚠ for details)",
        val: r => ({ bad: 2, warn: 1 }[r.hl] || 0),
        filter: { value: hlOf, noun: "", get: () => ui.hl, set: v => { ui.hl = v; saveUi(); },
                  all: () => HL_VALUES.map(v => ({ value: v, label: `<i class="sw" style="background:${{ "Too high": "var(--bad)", "Near limit": "var(--warn)", OK: "var(--ok)" }[v]}"></i> ${v}` })), ord: true },
        cell: r => !Logistics.headlift ? `<span class="muted">?</span>` : r.hl === "bad" ? `<span class="bad-text">Too high</span>` : r.hl === "warn" ? `<span class="warn-text">Near limit</span>` : `<span class="muted">OK</span>` }]),
    ];
    table = new DataTable($(id("Nets")), cols, { sortKey: "prod", dir: -1, storeKey: P + ".sort", onFilter: () => render(),
         isSel: r => isSel("net", r.id), rowAttrs: r => `data-net="${esc(r.id)}" class="${isSel("net", r.id) ? "sel" : ""}"` });
    stTable = new DataTable($(id("Store")), [
      { key: "type", label: BELT ? "Storage" : "Buffer", minW: 150, val: r => STORAGE_ORDER.indexOf(r.type) + 1 || 99,
        filter: { value: r => r.type, noun: "types", label: v => icon(STORAGE_TYPES[Object.keys(STORAGE_TYPES).find(k => STORAGE_TYPES[k][0] === v)]?.[3] || v, "icon sm") + esc(v),
                  all: () => [...STORAGE_TYPES_HERE(), ...new Set(myStorage().map(s => s.type).filter(t => !STORAGE_ORDER.includes(t)))].map(v => ({ value: v })), ord: true },
        cell: r => `<span class="with-icon">${stIcon(r)}${esc(r.type)}</span>` },
      { key: "items", label: "Contents", minW: 170, val: r => r.items[0]?.name || "~",
        filter: { value: r => r.items.map(i => i.name), noun: BELT ? "items" : "fluids", label: v => icon(v, "icon sm") + esc(v) },
        cell: r => r.items.length ? r.items.slice(0, 3).map(i => `<span class="with-icon">${icon(i.name, "icon sm")}${fmtNum(i.amount, i.fluid ? 1 : 0)}${i.fluid ? " m³" : ""} ${esc(i.name)}</span>`).join("<br>") +
                   (r.items.length > 3 ? `<br><span class="muted sub">+${r.items.length - 3} more</span>` : "") : `<span class="muted">empty</span>` },
      { key: "fill", label: "Fill", num: true, fitContent: true, minW: 104, title: BELT ? "Slots used" : "How much of the tank is full", val: r => r.kind === "crate" ? -1 : r.frac,
        filter: { value: fillOf, noun: "", get: () => ui.fill, set: v => { ui.fill = v; saveUi(); },
                  all: () => FILLS.map(v => ({ value: v, label: `<i class="sw" style="background:${FILL_COLOR[v]}"></i> ${v}` })), ord: true },
        cell: r => r.kind === "crate" ? `<span class="muted">–</span>` : `<span class="cell-split">${bar(r.frac, fillOf(r) === "Full" ? "var(--warn)" : "var(--s1)")}<span>${Math.round(r.frac * 100)}%</span></span>` },
      { key: "stored", label: "Stored", num: true, minW: 120, val: r => BELT ? r.used : r.content,
        filter: { text: r => storageFill(r), placeholder: BELT ? "e.g. slots" : "e.g. m³" }, cell: r => storageFill(r) },
      ...(BELT ? [] : [{ key: "flow", label: "Flow", num: true, minW: 120, title: "Filling / draining, m³ per minute", val: r => r.fill - r.drain,
        filter: { value: flowOf, noun: "", all: () => FLOWS.map(v => ({ value: v })), ord: true },
        cell: r => r.fill < 0.05 && r.drain < 0.05 ? `<span class="muted">idle</span>`
          : `<span class="nowrap"><span style="color:var(--ok)">+${fmtRate(r.fill)}</span> <span class="muted">/</span> <span style="color:var(--warn)">−${fmtRate(r.drain)}</span></span>` }]),
      { key: "links", label: BELT ? "Belts" : "Pipes", minW: 90, title: `${BELT ? "Belt" : "Pipe"} networks into or out of it`, val: r => netsOf(r.id).length,
        filter: { value: r => netsOf(r.id).length ? "Connected" : "Not connected", noun: "", all: () => ["Connected", "Not connected"].map(v => ({ value: v })), ord: true },
        cell: r => linkText(r) || `<span class="muted">none found</span>` },
    ], { sortKey: "type", dir: 1, storeKey: P + ".st", empty: BELT ? "No storage found." : "No fluid buffers found.",
         onFilter: () => { Storage.push(map); render(); },   // storage points are pushed to the map, not drawn live
         isSel: r => isSel("st", r.id), rowAttrs: r => `data-st="${esc(r.id)}" class="${isSel("st", r.id) ? "sel" : ""}"` });
    map = new MapView($(id("Map")), {
      storeKey: P + ".map2", layerMenu: true, layers: [],
      // on to start with: this tab's belts or pipes, the storage on its side, and what they run between: the machines,
      // generators and stations, and for belts the sinks, the Space Elevator and the drone ports (the rest is in the Layers menu)
      world: { on: l => l.group === (BELT ? "Belts" : "Pipes") || (l.key.startsWith("st:") && (storageKind(l.label) === "fluid") !== BELT) ||
        ["machines", "gens", "truckStations", "trainStations", ...(BELT ? ["elevator", "sinks", "dronePorts"] : [])].includes(l.key) },
      logistics: b => { const n = net(b.n); return !n || n.kind !== kind || passes(n); },   // the map follows both tables' filters
      storage: s => !mine(s) || stPasses(s),
      highlight: () => sel?.kind === "net" ? [sel.id] : [],
      // the networks a selected storage or pump is on, and a hovered one's: lit as if hovered, they aren't what's selected
      lit: () => [...new Set([...sel && sel.kind !== "net" ? selNets() : [], ...hoverAt ? netsAt(hoverAt) : []])],
      // a network is selected: buildings, stations, storage, pumps and head lift warnings that aren't on it fade
      fade: p => sel?.kind === "net" && (p.storage ? !onNet.has(p.storage) : p.station ? !stationOnNet(p.station) : buildingLayers.has(p.layer) ? !onBuildings.has(String(p.id)) : p.pump ? p.pump.n !== sel.id : !!p.net && p.net !== sel.id),
      onNetClick: nid => pick("net", nid, true),
      onClick: p => { if (!p) { if (sel) select(null); }   // empty map
        else if (p.storage && stTable.rows?.some(r => r.id === p.storage)) pick("st", p.storage, true);
        else if (p.pump && !BELT) pick("pump", p.pump.id, true);
        else if (net(p.net)?.kind === kind) pick("net", p.net, true, p.layer === "headlift");   // a warning marker isn't the network itself
        else return false;
        return true; },
      onNetHover: nid => { table.highlight(nid && (r => r.id === nid)); setPreview(nid); },   // map hover -> its row lights up
      onHover: p => { stTable.highlight(p?.storage && (r => r.id === p.storage)); setPreview(hoverNet, p?.storage || !BELT && p?.pump?.id || null);
        for (const b of root.querySelectorAll("[data-pump]")) b.classList.toggle("hl", b.dataset.pump === p?.id); },
      // Fit frames what the two tables show
      fitTo: () => [...myNets().filter(n => passes(n)).flatMap(n => [worldToImg(n.box[0], n.box[1]), worldToImg(n.box[2], n.box[3])]),
                    ...myStorage().filter(stPasses).map(s => worldToImg(s.loc.x, s.loc.y))],
    });

    root.addEventListener("click", e => {
      if (e.target.closest("#" + id("Clear"))) { table.clearFilters(); return; }
      if (e.target.closest("#" + id("StClear"))) { stTable.clearFilters(); return; }
      for (const f in FILTERS) if (e.target.closest(`[data-${f}]`)) return FILTERS[f]();
    });
    const ROWS = "tr[data-net], tr[data-st], [data-pump]";
    onPick(root, ROWS, ({ dataset: d }) => d.net ? pick("net", d.net) : d.st ? pick("st", d.st) : pick("pump", d.pump));
    for (const el of [table.el, stTable.el, $(id("Side"))]) if (el) {   // hovering a row picks it out on the map
      el.addEventListener("mousemove", e => { const d = e.target.closest(ROWS)?.dataset; map.highlight(d?.st || d?.pump || null, d?.net || null); setPreview(d?.net, d?.st || d?.pump || null); });
      onLeave(el, () => { map.highlight(null); setPreview(null, null); });
    }
    Logistics.listeners.add(() => { if (activeTab === tabName) { emphasize(); render(); } });   // a network's storage list can change
    let shown = "";
    Storage.listeners.add(() => {   // only what this tab lists: the other one's tanks change every second
      const now = activeTab === tabName && JSON.stringify(myStorage().map(s => [s, depotFull(s)]));
      if (now && now !== shown) { shown = now; emphasize(); render(); }
    });
    inited = true;
  }

  const link = { map: () => map, filter: f => FILTERS[f](),
    reset() { table.clearFilters(); stTable.clearFilters(); select(null); },
    ready: f => Logistics.networks.length && (f !== "fill" || Storage.loaded),
    // the networks (or full storage) listed, on the layers of their tiers; head lift: with what marks its problems
    target: f => f === "fill" ? myStorage().filter(stPasses).map(s => ({ ...worldToImg(s.loc.x, s.loc.y), layer: storageKey(s.type) }))
      : myNets().filter(passes).flatMap(({ box: b, tiers }) => [...Object.keys(tiers).map(t => kind + t), ...(f === "hl" ? ["headlift", "pumps"] : [])]
          .flatMap(layer => [{ ...worldToImg(b[0], b[1]), layer }, { ...worldToImg(b[2], b[3]), layer }])) };
  return {
    link,
    show() { if (!inited) init(); Logistics.start(); Storage.start(); emphasize(); render(); },   // the connection dot follows the data fetches (getJSON)
    hide() {},
  };
}
const BeltsTab = makeNetTab("belt"), PipesTab = makeNetTab("pipe");
