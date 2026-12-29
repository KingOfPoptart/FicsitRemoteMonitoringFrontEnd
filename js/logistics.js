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
  const capText = n => n.cap ? `${fmtNum(n.cap)}${BELT ? "" : " m³"}/min` : "–";
  const tierText = n => Object.entries(n.tiers).sort().map(([t, c]) => `Mk.${t}${Object.keys(n.tiers).length > 1 ? ` ×${c}` : ""}`).join(" · ");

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
  const stIcon = s => icon(STORAGE_TYPES[s.cls]?.[3] || s.type);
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
  let sel = null, onNet = new Set();   // onNet: the storage the selected network reaches
  const isSel = (k, x) => sel?.kind === k && sel.id === x;
  const pumpOf = pid => Logistics.headlift?.pumps.find(p => p.id === pid);
  const selNets = () => new Set(!sel ? [] : sel.kind === "net" ? [sel.id] : sel.kind === "st" ? netsOf(sel.id).map(n => n.id) : [pumpOf(sel.id)?.n].filter(Boolean));

  function emphasize() {   // on the map: the selected storage or pump is ringed (a network is drawn on top; storage it doesn't reach fades)
    onNet = new Set(sel?.kind === "net" ? net(sel.id)?.st || [] : []);
    map.setEmphasis(sel && sel.kind !== "net" ? new Map([[sel.id, "#fa9549"]]) : null);
  }
  function select(k, x) {
    sel = k && { kind: k, id: x };
    emphasize(); render();
  }
  function pick(k, x, fromMap = false) {
    tap(k + x, { on: () => isSel(k, x), clear: () => select(null),
      pick: () => { select(k, x); if (!fromMap) return;
        if (k === "pump") $(id("Side")).querySelector(".hb.on")?.scrollIntoView({ block: "nearest" }); else (k === "net" ? table : stTable).reveal(r => r.id === x); },
      frame: () => { const n = k === "net" && net(x); if (n) map.fitBox([worldToImg(n.box[0], n.box[1]), worldToImg(n.box[2], n.box[3])], 60, true); else map.locate(x); } });
  }

  function tiles(nets, list) {
    const c = Logistics.counts || {}, segs = mySegs();
    const len = nets.reduce((a, n) => a + n.len, 0), open = nets.reduce((a, n) => a + n.open, 0);
    const full = list.filter(s => fillOf(s) === "Full").length, fullOn = ui.fill.length === 1 && ui.fill[0] === "Full";
    const openTile = `<div class="tile click${ui.open.length ? " on" : ""}" data-open title="Show only networks with an end that isn't connected to anything"><div class="t-label">Unconnected ends</div><div class="t-val">${fmtNum(open)}</div>
        <div class="t-sub">in ${nets.filter(n => n.open).length} networks · click to list them</div></div>`;
    const fullTile = (label, what) => `<div class="tile click${fullOn ? " on" : ""}" data-fill="Full" title="Show only ${what}"><div class="t-label">${label}</div><div class="t-val">${fmtNum(full)}</div><div class="t-sub">click to list them</div></div>`;
    if (BELT) {
      const boxes = list.filter(s => s.kind === "items" || s.kind === "box");
      const slots = boxes.reduce((a, s) => a + s.slots, 0), used = boxes.reduce((a, s) => a + s.used, 0);
      return `
      <div class="tile"><div class="t-label">Conveyor belts</div><div class="t-val">${fmtNum(segs.length)}</div><div class="t-sub">${km(len)} in ${nets.length} networks</div></div>
      <div class="tile"><div class="t-label">Lifts, splitters &amp; mergers</div><div class="t-val">${fmtNum(Logistics.lifts.length)} <small>lifts</small></div><div class="t-sub">${fmtNum(c.splitters || 0)} splitters · ${fmtNum(c.mergers || 0)} mergers</div></div>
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
      <div class="tile click${hlOn ? " on" : ""}${bad ? " bad" : problems ? " warn" : ""}" data-hl title="Pipes higher than their pump, extractor, machine or buffer can push the fluid — click to list those networks">
        <div class="t-label">Head lift problems</div><div class="t-val">${hl ? fmtNum(problems) : "–"}</div>
        <div class="t-sub">${!hl ? "needs the newer FRM build" : problems ? [runs.filter(r => r.sev === "bad").length && `${runs.filter(r => r.sev === "bad").length} too high`, runs.filter(r => r.sev === "warn").length && `${runs.filter(r => r.sev === "warn").length} near limit`, badPumps.length && `${badPumps.length} pump${badPumps.length > 1 ? "s" : ""} without power`].filter(Boolean).join(" · ") + " · click to list" : "every pipe within reach"}</div></div>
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
        <div class="hb-label"><span class="with-icon">${icon(p.fluid || p.name, "icon sm")}${esc(p.name.replace("Pipeline Pump ", "Pump "))}</span></div>
        <div class="hb-track"><i style="width:${f * 100}%;background:${col}"></i></div>
        <div class="hb-val"><b>${p.on ? fmtNum(p.hl, 1) : "off"}</b> <span class="muted">/ ${fmtNum(p.design)} m · ${fmtRate(p.flow || 0)} m³/min</span></div></div>` }; })
      : [{ key: "none", html: `<div class="muted">${Logistics.headlift ? (picked ? "No pumps on this network." : "No pumps.") : "Pumps need the newer FRM build."}</div>` }]);
    $(id("SideHint")).textContent = pumps.length ? "head lift now / design · flow" : "";
  }

  function render() {
    if (!inited) return;
    const nets = myNets(), list = myStorage();
    $(id("Tiles")).innerHTML = tiles(nets, list);
    under();
    if (nets.length) table.render(nets);
    if (Storage.loaded) stTable.render(list);
    $(id("Clear")).disabled = !table.hasFilters();
    $(id("Count")).textContent = `${table.filtered.length} of ${nets.length}` + (sel?.kind === "st" ? ` · ${selNets().size} into the selected storage` : "");
    $(id("StClear")).disabled = !stTable.hasFilters();
    $(id("StCount")).textContent = `${stTable.filtered.length} of ${list.length}` + (sel?.kind === "net" ? ` · ${onNet.size} on the selected network` : "");
    const open = nets.reduce((a, n) => a + n.open, 0), full = list.filter(s => fillOf(s) === "Full").length;
    const hl = !BELT && Logistics.headlift, probs = hl ? hl.runs.filter(r => r.sev !== "ok").length + hl.pumps.filter(p => p.sev !== "ok").length : 0;
    const hlBad = hl && (hl.runs.some(r => r.sev === "bad") || hl.pumps.some(p => p.sev === "bad"));
    $(BELT ? "statsBelts" : "statsPipes").innerHTML = (nets.length ? `<span class="stat"><b>${km(nets.reduce((a, n) => a + n.len, 0))}</b>of ${noun}s</span>` : "") +
      (Storage.loaded ? `<span class="stat"><b>${fmtNum(list.length)}</b>${BELT ? "storage" : "fluid buffers"}</span>` : "") +
      (probs ? `<span class="stat" style="color:var(--${hlBad ? "bad" : "warn"})"><b>${probs}</b>head lift problems</span>` : "") +
      (open ? `<span class="stat" style="color:var(--warn)"><b>${open}</b>unconnected ends</span>` : "") +
      (full ? `<span class="stat" style="color:var(--warn)"><b>${full}</b>full ${BELT ? "storage" : "buffers"}</span>` : "");
    map.renderButtons(); map.draw();
  }

  function init() {
    root.classList.add("lg-tab");
    root.innerHTML = `<div class="mt-left">
      <div class="tiles compact" id="${id("Tiles")}"></div>
      <div class="pgrid">
        <div class="pcol">
          <section class="card lg-nets"><div class="card-head"><h2>${BELT ? "Belt" : "Pipe"} networks</h2><span class="hint" id="${id("Count")}"></span>
            <button class="b" id="${id("Clear")}">Clear filters</button></div>
            <div class="table-wrap dtw tall" id="${id("Nets")}"></div></section>
          <section class="card lg-store"><div class="card-head"><h2>${BELT ? "Storage" : "Fluid buffers"}</h2><span class="hint" id="${id("StCount")}"></span>
            <button class="b" id="${id("StClear")}">Clear filters</button></div>
            <div class="table-wrap dtw tall" id="${id("Store")}"></div></section>
          <div class="lg-row">
            <section class="card lg-tiers"><div class="card-head"><h2>By tier</h2><span class="hint">${BELT ? "pieces" : "pipe pieces"}</span></div><div class="card-body hbars" id="${id("Tiers")}"></div></section>
            ${BELT ? "" : `<section class="card lg-side"><div class="card-head"><h2>Pumps</h2><span class="hint" id="${id("SideHint")}"></span></div><div class="card-body hbars" id="${id("Side")}"></div></section>`}
          </div>
        </div>
      </div></div>
      <section class="card map-panel lg-map"><div id="${id("Map")}"></div></section>`;
    const cols = [
      ...(BELT ? [] : [{ key: "fluid", label: "Fluid", minW: 104, val: r => fluid(r) || "~",
        filter: { value: r => fluid(r) || "Empty", noun: "fluids", label: v => v === "Empty" ? v : icon(v, "icon sm") + esc(v) },
        cell: r => fluid(r) ? `<span class="with-icon">${icon(fluid(r), "icon sm")}${esc(fluid(r))}</span>` : `<span class="muted">empty</span>` }]),
      { key: "feeds", label: "Feeds", minW: 90, val: r => feeds(r),
        filter: { value: r => feeds(r), noun: "feeds", all: () => Object.entries(FEEDS).map(([k, [l, c]]) => ({ value: k, label: `<i class="sw" style="background:${c}"></i> ${l}` })) }, cell: r => { const [l, c, t] = FEEDS[feeds(r)]; return `<span class="pill" style="color:${c};background:color-mix(in srgb, ${c} 14%, transparent)"${t ? ` title="${t}"` : ""}>${l}</span>`; } },
      { key: "touches", label: "Connects", minW: BELT ? 140 : 120, title: "Buildings at the ends of this network, storage included",
        filter: { value: r => Object.keys(r.touches), noun: "buildings", label: v => icon(v, "icon sm") + esc(v) }, val: r => Object.keys(r.touches)[0] || "",
        cell: r => { const e = Object.entries(r.touches); return e.length ? e.slice(0, 3).map(([k, n]) => `${n} × ${esc(k)}`).join("<br>") + (e.length > 3 ? `<br><span class="muted sub">+${e.length - 3} more</span>` : "") : `<span class="muted">nothing found</span>`; } },
      { key: "len", label: "Length", num: true, minW: 74, val: r => r.len, cell: r => km(r.len) },
      { key: "segs", label: "Pieces", num: true, minW: 60, title: `${BELT ? "Belt" : "Pipe"} segments`, val: r => r.segs, cell: r => fmtNum(r.segs) },
      ...(BELT ? [{ key: "lifts", label: "Lifts", num: true, minW: 54, title: "Conveyor lifts in this network (belt pieces that go up or down)", val: r => r.lifts || 0,
        filter: { value: r => r.lifts ? "Has lifts" : "None", noun: "", all: () => [{ value: "Has lifts" }, { value: "None" }], ord: true },
        cell: r => r.lifts ? fmtNum(r.lifts) : `<span class="muted">0</span>` }] : []),
      { key: "tiers", label: "Tiers", minW: BELT ? 90 : 80, filter: { value: r => Object.keys(r.tiers), noun: "tiers", all: () => TIERS.map(t => ({ value: String(t), label: `<i class="sw-line" style="background:${COLOR[t]}"></i> Mk.${t} ${noun}s` })) },
        val: r => Math.min(...Object.keys(r.tiers).map(Number)), cell: r => esc(tierText(r)) },
      { key: "cap", label: "Bottleneck", num: true, minW: 96, filter: { value: r => capText(r), noun: "" }, title: "Most this network can carry: its slowest tier", val: r => r.cap || 0, cell: r => capText(r) },
      { key: "open", label: "Open ends", num: true, minW: BELT ? 80 : 72,
        filter: { value: r => r.open ? "Has open ends" : "None", noun: "", get: () => ui.open, set: v => { ui.open = v; saveUi(); },
                  all: () => [{ value: "Has open ends" }, { value: "None" }] }, title: "Ends not connected to anything", val: r => r.open, cell: r => r.open ? `<span class="warn-text">${r.open}</span>` : `<span class="muted">0</span>` },
      ...(BELT ? [] : [{ key: "hl", label: "Head lift", minW: 84, title: "Can the pumps, extractors, machines and buffers push the fluid up to every pipe? (hover the map's ⚠ for details)",
        val: r => ({ bad: 2, warn: 1 }[r.hl] || 0),
        filter: { value: hlOf, noun: "", get: () => ui.hl, set: v => { ui.hl = v; saveUi(); },
                  all: () => HL_VALUES.map(v => ({ value: v, label: `<i class="sw" style="background:${{ "Too high": "var(--bad)", "Near limit": "var(--warn)", OK: "var(--ok)" }[v]}"></i> ${v}` })), ord: true },
        cell: r => !Logistics.headlift ? `<span class="muted">?</span>` : r.hl === "bad" ? `<span class="bad-text">Too high</span>` : r.hl === "warn" ? `<span class="warn-text">Near limit</span>` : `<span class="muted">OK</span>` }]),
    ];
    table = new DataTable($(id("Nets")), cols, { sortKey: "len", dir: -1, storeKey: P + ".sort", onFilter: () => render(),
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
      storeKey: P + ".map", layerMenu: true, layers: [],
      // on to start with: this tab's belts or pipes and the storage on its side (the rest is in the Layers menu)
      world: { on: l => l.group === (BELT ? "Belts" : "Pipes") || (l.key.startsWith("st:") && (storageKind(l.label) === "fluid") !== BELT) },
      logistics: b => { const n = net(b.n); return !n || n.kind !== kind || passes(n); },   // the map follows both tables' filters
      storage: s => !mine(s) || stPasses(s),
      highlight: () => sel?.kind === "net" ? [sel.id] : [],
      lit: () => sel && sel.kind !== "net" ? [...selNets()] : [],   // the networks a selected storage or pump is on: lit as if hovered, they aren't what's selected
      // a network is selected: storage, pumps and head lift warnings that aren't on it fade
      fade: p => sel?.kind === "net" && (p.storage ? !onNet.has(p.storage) : p.pump ? p.pump.n !== sel.id : !!p.net && p.net !== sel.id),
      onNetClick: nid => pick("net", nid, true),
      onClick: p => { if (!p) { if (sel) select(null); }   // empty map
        else if (p.storage && stTable.rows?.some(r => r.id === p.storage)) pick("st", p.storage, true);
        else if (p.pump && !BELT) pick("pump", p.pump.id, true); else if (net(p.net)?.kind === kind) pick("net", p.net, true); else return false;
        return true; },
      onNetHover: nid => table.highlight(nid && (r => r.id === nid)),   // map hover -> its row lights up
      onHover: p => { stTable.highlight(p?.storage && (r => r.id === p.storage));
        for (const b of root.querySelectorAll("[data-pump]")) b.classList.toggle("hl", b.dataset.pump === p?.id); },
      // Fit frames what the two tables show
      fitTo: () => [...myNets().filter(n => passes(n)).flatMap(n => [worldToImg(n.box[0], n.box[1]), worldToImg(n.box[2], n.box[3])]),
                    ...myStorage().filter(stPasses).map(s => worldToImg(s.loc.x, s.loc.y))],
    });

    root.addEventListener("click", e => {
      if (e.target.closest("#" + id("Clear"))) { table.clearFilters(); return; }
      if (e.target.closest("#" + id("StClear"))) { stTable.clearFilters(); return; }
      if (e.target.closest("[data-open]")) { table.setFilter("open", ui.open.length ? [] : ["Has open ends"]); return; }
      if (e.target.closest("[data-hl]")) { table.setFilter("hl", ui.hl.length ? [] : HL_PROBLEMS); return; }
      const f = e.target.closest("[data-fill]"); if (f) { const want = f.dataset.fill; stTable.setFilter("fill", ui.fill.length === 1 && ui.fill[0] === want ? [] : [want]); return; }
    });
    const ROWS = "tr[data-net], tr[data-st], [data-pump]";
    onPick(root, ROWS, ({ dataset: d }) => d.net ? pick("net", d.net) : d.st ? pick("st", d.st) : pick("pump", d.pump));
    for (const el of [table.el, stTable.el, $(id("Side"))]) if (el) {   // hovering a row picks it out on the map
      el.addEventListener("mousemove", e => { const d = e.target.closest(ROWS)?.dataset; map.highlight(d?.st || d?.pump || null, d?.net || null); });
      onLeave(el, () => map.highlight(null));
    }
    Logistics.listeners.add(() => { if (activeTab === tabName) { emphasize(); render(); } });   // a network's storage list can change
    Storage.listeners.add(() => { if (activeTab === tabName) { emphasize(); render(); } });
    inited = true;
  }

  return {
    show() { if (!inited) init(); Logistics.start(); Storage.start(); emphasize(); render(); },   // the connection dot follows the data fetches (getJSON)
    hide() {},
  };
}
const BeltsTab = makeNetTab("belt"), PipesTab = makeNetTab("pipe");
