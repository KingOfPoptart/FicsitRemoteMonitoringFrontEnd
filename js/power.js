// Power tab: each power grid (FRM "circuit group") with the same four numbers as the in-game power graph
// (capacity, production, consumption, max consumption), batteries, fuse state, what generates the power
// and what uses it. History comes from server.py.
"use strict";

const Power = (() => {
  const POLL_MS = LIVE_MS, DETAIL_MS = 5000;
  const RANGES = [["10m", 10], ["1h", 60], ["6h", 360], ["24h", 1440]];
  const G_STATUS = {
    fuse:    { label: "Fuse tripped", color: "var(--bad)", title: "The grid's fuse blew; reset it at a power pole or generator" },
    nofuel:  { label: "No fuel", color: "var(--bad)", title: "Out of fuel" },
    lowfuel: { label: "Low fuel", color: "var(--serious)", title: "Fuel left, but not enough to keep running (supply too slow)" },
    nowater: { label: "No water", color: "var(--serious)", title: "Has fuel but too little water to run" },
    wastefull: { label: "Waste full", color: "var(--bad)", title: "Waste output is full" },
    running: { label: "Running", color: "var(--ok)", title: "Producing power" },
    idle:    { label: "Idle", color: "var(--muted)", title: "Not producing power" },
    paused:  { label: "Paused", color: "var(--muted)", title: "Production is paused" },
  };
  let groups = [], gens = [], usage = [], machines = null, sinkValues = null, sinkStatus = "loading", hist = null;
  let timer = null, detailTimer = null, histTimer = null, sinkTimer = null, loaded = false;
  const ui = (() => { try { return { range: 60, grid: "all", gq: "", ...JSON.parse(localStorage.getItem("pw.ui2") || "{}") }; } catch { return { range: 60, grid: "all", gq: "" }; } })();
  const saveUi = () => { try { localStorage.setItem("pw.ui2", JSON.stringify(ui)); } catch {} };
  let chart, battChart, unitTable, map;
  let hideGridTip = () => {}, refreshGridTip = () => {};
  let hoverGridId = null;   // grid temporarily highlighted in the picker while the map hovers a power item
  const root = $("tab-power");
  const mw = v => `${v < 0 ? "−" : ""}${fmtNum(Math.abs(v), Math.abs(v) < 100 ? 1 : 0)} <small>MW</small>`;

  // ---- data ----------------------------------------------------------------------------------
  // the selected grid, or (All grids) every grid added together; batteries weighted by capacity
  function allGrids() {
    const sum = k => groups.reduce((a, g) => a + (g[k] || 0), 0), cap = sum("BatteryCapacity");
    const t = s => groups.map(g => g[s]).find(v => v && v !== "00:00:00") || "00:00:00";
    return { CircuitGroupID: "all", all: true, AssociatedCircuits: groups.flatMap(g => g.AssociatedCircuits || []),
      PowerProduction: sum("PowerProduction"), PowerConsumed: sum("PowerConsumed"), PowerCapacity: sum("PowerCapacity"), PowerMaxConsumed: sum("PowerMaxConsumed"),
      BatteryCapacity: cap, BatteryPercent: cap ? groups.reduce((a, g) => a + (g.BatteryPercent || 0) * (g.BatteryCapacity || 0), 0) / cap : 0,
      BatteryInput: sum("BatteryInput"), BatteryOutput: sum("BatteryOutput"), BatteryTimeEmpty: t("BatteryTimeEmpty"), BatteryTimeFull: t("BatteryTimeFull"),
      FuseTriggered: groups.some(g => g.FuseTriggered) };
  }
  const grid = () => ui.grid === "all" || groups.length <= 1 ? (groups.length === 1 ? groups[0] : allGrids())
                   : groups.find(g => String(g.CircuitGroupID) === String(ui.grid)) || allGrids();
  // A grid is named after its connected generator capacity, biggest share first; types under 10% are counted as "+N".
  // Then consumption / production: "Nuclear (200/2,000 MW)", "Nuclear + Fuel +2 (1,850/9,400 MW)".
  // No generators: "No generators · Train Station (151/151 MW)" (its most common consumer).
  const short = n => n.replace(/-Powered Generator| Generator| Power Plant| Burner$/, "");
  function genMix(g) {
    const gs = gens.filter(x => onGrid(x.pi, g)), share = new Map();
    for (const x of gs) share.set(short(x.type), (share.get(short(x.type)) || 0) + x.cap);
    const total = [...share.values()].reduce((a, b) => a + b, 0);
    const sorted = [...share].sort((a, b) => b[1] - a[1]);
    const main = sorted.filter(([, v], i) => i === 0 || (total && v / total >= 0.1)).map(([k]) => k);
    return { types: sorted.length, label: main.join(" + ") + (sorted.length > main.length ? ` +${sorted.length - main.length}` : "") };
  }
  function baseName(g) {
    const mix = genMix(g);
    if (mix.types) return mix.label;
    const top = Object.entries(usage.filter(u => onGrid(u.PowerInfo, g) && u.PowerInfo.MaxPowerConsumed > 0)
      .reduce((a, u) => (a[u.Name] = (a[u.Name] || 0) + 1, a), {})).sort((a, b) => b[1] - a[1])[0];
    return `No generators${top ? ` · ${top[0]}` : ""}`;
  }
  // a grid's capacity: FRM's capacity, or (when FRM reports 0, e.g. a no-power-cost world) its generators' capacity
  const capOf = g => g.PowerCapacity || (g.all ? groups.reduce((a, x) => a + capOf(x), 0) : gens.filter(x => onGrid(x.pi, g)).reduce((a, x) => a + x.cap, 0));
  const maxOf = g => {
    if (g.all) return groups.reduce((a, x) => a + maxOf(x), 0);
    const connected = gens.filter(x => onGrid(x.pi, g));
    const base = connected.reduce((a, x) => a + (
      /AlienPower/i.test(x.raw.ClassName || "") ? 500 : // We will compute theoretically maximum capacity instead of realtime capacity
      /GeoThermal/i.test(x.raw.ClassName || "") ? x.raw.GeoMaxPower ?? x.cap :
      x.cap), 0);
    // Theoretically assume each connected APA is fueled for a grid boost of 30%.
    const apas = connected.filter(x => /AlienPower/i.test(x.raw.ClassName || ""));
    return base * (1 + apas.length * 0.3);
  };
  const hasGens = g => gens.some(x => onGrid(x.pi, g));
  const mwPair = g => `${fmtNum(g.PowerConsumed)}/${fmtNum(capOf(g))} MW`;   // used / max
  // grids with generators first (biggest first), grids without any always last
  function sortGroups() {
    groups.sort((a, b) => (hasGens(b) - hasGens(a)) || maxOf(b) - maxOf(a) || a.CircuitGroupID - b.CircuitGroupID);
  }
  // numbered only if two grids would otherwise read exactly the same
  // grids that would share a name are numbered ("Coal #1", "Coal #2") in grid-ID order, whatever their power,
  // so the numbers don't swap as output changes; a unique name ("Nuclear") gets none
  function gridLabel(g) {
    if (g.all) return "All grids";
    if (groups.length === 0) groups = PowerNet.grids || [];
    if (usage.length === 0) usage = PowerNet.usage || [];
    if (gens.length === 0) gens = PowerNet.generators?.map(fromGen) || [];
    if (groups.length === 0) return "Grid";
    if (groups.length === 1) return "Main grid";
    const base = baseName(g), same = groups.filter(x => baseName(x) === base).sort((a, b) => a.CircuitGroupID - b.CircuitGroupID);
    return same.length > 1 ? `${base} #${same.findIndex(x => x.CircuitGroupID == g.CircuitGroupID) + 1}` : base;
  }
  const gridName = g => `${gridLabel(g)} (${mwPair(g)})`;

  const onGrid = (pi, g) => pi && g && (g.all ? pi.CircuitID >= 0 : pi.CircuitGroupID === g.CircuitGroupID);
  // a switch / pole / line belongs to the selected grid if any of its circuits is one of the grid's
  const inGrid = circuits => { const g = grid(); return !!g && (circuits || []).some(c => (g.AssociatedCircuits || []).includes(c)); };
  const energy = name => gameItems.find(i => i.name === name)?.energy;

  // % water in a generator's tank. FRM 1.5.5+ reports it as Supplement.PercentFull (with Capacity); before that
  // PercentFull followed the burn cycle instead, so read the water stack in FuelInventory.
  function waterPct(g) {
    const s = g.Supplement;
    if (!s || !s.Name || s.Name === "N/A") return null;
    if (s.Capacity > 0) return s.PercentFull;
    const w = (g.FuelInventory || []).find(f => f.Name === s.Name);
    return w && w.MaxAmount > 0 ? w.Amount / w.MaxAmount * 100 : null;
  }

  // Geothermal's fluctuating production is base power, not regulated dynamic production.
  const genOutput = g => g.IsPaused || g.PowerInfo?.FuseTriggered ? 0
    : /GeoThermal/i.test(g.ClassName || "") ? g.ProductionCapacity || 0 : g.RegulatedDemandProd || 0;
  function genStatus(g) {
    if (g.IsPaused) return "paused";
    if (g.PowerInfo?.FuseTriggered) return "fuse";
    if (genOutput(g) > 0) return "running";
    if (g.NuclearWarning === "Waste Full") return "wastefull";
    if (g.FuelResource === "None" || /AlienPower|GeoThermal/i.test(g.ClassName || "")) return "idle";
    const fuel = (g.FuelInventory || []).filter(f => f.Amount > 0 && energy(f.Name));
    if (!fuel.length) return "nofuel";
    const water = waterPct(g);
    // Nuclear (and coal) need enough water in-tank to start a burn — ~20% / 10 m³ of a 50 m³ tank
    if (water != null && water < 20) return "nowater";
    return (g.DynamicProdCapacity || 0) > 0 ? "idle" : "lowfuel";
  }
  let fuelOf = g => null;   // Production.fuelPicker over the last getGenerators answer
  let fuelScale = new Map();   // fuel -> averaged / right-now generator burn, from Production.snapshot
  function fromGen(g) {
    const fuel = (g.FuelInventory || []).find(f => energy(f.Name)) || null, burning = fuelOf(g), out = genOutput(g);
    const burn = burning && out ? out * 60 / energy(burning.Name) : 0;
    return { id: g.ID, type: g.Name, status: genStatus(g), out, cap: g.ProductionCapacity || 0,
      load: g.LoadPercentage || 0, clock: g.CurrentPotential ?? 100, shards: g.PowerShards || 0, fuel: fuel || burning, burning, burn,
      sup: g.Supplement && g.Supplement.Name !== "N/A" ? g.Supplement : null, water: waterPct(g), pi: g.PowerInfo, raw: g };
  }

  async function poll() {
    try {
      groups = await getJSON("getPower");
      sortGroups();
      PowerNet.setGrids(groups);
      loaded = true; setConn(true); render();
    } catch (e) { setConn(false, e.message); }
  }
  // Hoverpacks use grid power but aren't buildings, so getPowerUsage leaves them out. Newer FRM lists what each player
  // has equipped (getPlayer Equipment), with the circuit and draw of a Hoverpack; older FRM doesn't, and then there are no rows.
  const hoverpackUsage = players => (Array.isArray(players) ? players : []).filter(p => p.Online && Array.isArray(p.Equipment)).flatMap(p =>
    p.Equipment.filter(e => /HoverPack/i.test(e?.ClassName || "") && e.PowerInfo?.CircuitID >= 0)
      .map(e => ({ ID: `Hoverpack_${p.ID}`, Name: "Hoverpack", ClassName: e.ClassName, PlayerName: p.Name, location: p.location, PowerInfo: e.PowerInfo })));
  async function pollDetail() {
    const [g, u, p, pl] = await Promise.allSettled([getJSON("getGenerators"), getJSON("getPowerUsage"), Production.snapshot(20), getJSON("getPlayer")]);
    if (p.status === "fulfilled") { fuelScale = p.value.items.fuelScale || new Map(); machines = p.value.machines; }
    else machines = null;
    if (g.status === "fulfilled") { fuelOf = Production.fuelPicker(g.value); gens = g.value.map(fromGen); }
    if (u.status === "fulfilled") usage = u.value.concat(hoverpackUsage(pl.value));
    sortGroups(); render(); refreshGridTip();
  }
  async function pollSinkValues() {
    try {
      const list = await getJSON("getSinkList", 300);
      sinkValues = new Map(list.map(x => [x.Name, x.Points]));
      sinkStatus = "ready";
    } catch (e) { sinkValues = null; sinkStatus = "unavailable"; }
    refreshGridTip();
  }

  // ---- power switches: what's on each side --------------------------------------------------
  // Each switch joins two circuits. Its sides are what each circuit can reach through the OTHER switches that are on
  // (so a switch that's off still shows what it would connect). The side with generators is where power comes from;
  // the other side is what the switch controls. Priority switches: 0 = "Undefined" (shed first), then 8 … 1.
  const SIDE_COLOR = { feed: "var(--produce)", ctrl: "var(--consume)" };   // ring colours on the map: the supply side as what produces, the controlled side as what consumes
  const prioLabel = p => p < 0 ? "–" : p === 0 ? "Undefined" : String(p);
  const shedRank = p => p < 0 ? 99 : p === 0 ? 0 : 9 - p;   // order a short grid turns priority switches off in
  function sideOf(start, skip) {
    const seen = new Set([start]), queue = [start];
    while (queue.length) {
      const c = queue.shift();
      for (const s of PowerNet.switches) {
        if (s === skip || !s.IsOn || !s.circuits.includes(c)) continue;
        for (const o of s.circuits) if (o >= 0 && !seen.has(o)) { seen.add(o); queue.push(o); }
      }
    }
    return seen;
  }
  function sideInfo(circuits) {
    const on = x => circuits.has((x.pi || x.PowerInfo)?.CircuitID);
    const g = gens.filter(on), u = usage.filter(x => on(x) && (x.PowerInfo?.MaxPowerConsumed > 0) && !/Generator|Burner|Power Plant/.test(x.Name));
    const names = {}; u.forEach(x => names[x.Name] = (names[x.Name] || 0) + 1);
    return { circuits, gens: g, cap: g.reduce((a, x) => a + x.cap, 0), out: g.reduce((a, x) => a + x.out, 0),
      users: u, use: u.reduce((a, x) => a + (x.PowerInfo.PowerConsumed || 0), 0), max: u.reduce((a, x) => a + (x.PowerInfo.MaxPowerConsumed || 0), 0),
      names: Object.entries(names).sort((a, b) => b[1] - a[1]) };
  }
  function switchRows() {
    return PowerNet.switches.map(s => {
      const a = sideInfo(sideOf(s.Primary, s)), b = sideInfo(sideOf(s.Secondary, s));
      const loop = [...a.circuits].some(c => b.circuits.has(c));   // both sides reach each other another way
      const [feed, ctrl] = a.cap >= b.cap ? [a, b] : [b, a];
      const grid = groups.find(gr => (gr.AssociatedCircuits || []).some(c => s.circuits.includes(c)));
      return { id: s.ID, s, name: s.SwitchTag || s.Name || "Power Switch", priority: s.Priority, feed, ctrl, loop, grid,
               bothFed: a.cap > 0 && b.cap > 0 };
    });
  }
  const sideText = side => {
    const parts = [];
    if (side.gens.length) parts.push(`${side.gens.length} generator${side.gens.length === 1 ? "" : "s"} · ${fmtNum(side.out)} MW`);
    parts.push(...side.names.slice(0, 2).map(([k, n]) => `${n} × ${k}`));
    if (side.names.length > 2) parts.push(`+${side.names.length - 2} more types`);
    return parts.length ? parts.map(esc).join("<br>") : `<span class="muted">nothing but wires</span>`;
  };
  // the one selection of this tab and, while the mouse is on something, a preview of what selecting that would ring:
  // { kind: "gen" | "sw" (id), "lay" (type, circuit) or "bar" (gen, name) }, or null
  let sel = null, preview = null, offSides = null;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const swRow = id => switchRows().find(r => r.id === id);
  const selCircuits = s => {   // the circuit(s) a selected generator, switch or Grid layout chip belongs to
    if (s?.kind === "gen") {
      const x = gens.find(x => String(x.id) === String(s.id));
      return [x?.raw?.PowerInfo?.CircuitID ?? x?.pi?.CircuitID];
    }
    if (s?.kind === "sw") {
      const r = switchRows().find(r => String(r.id) === String(s.id));
      return [r?.s?.Primary, r?.s?.Secondary];
    }
    return s?.kind === "lay" ? [s.circuit] : null;
  };
  const RING = { gen: s => new Map([[s.id, "#fa9549"]]), sw: s => sides(swRow(s.id)), lay: ringLayout, bar: ringBreakdown };
  // what's ringed on the map: the selection and, faintly, the preview
  function emphasize() {
    const side = sel?.kind === "sw" && swRow(sel.id);
    // a selected switch fades what's on neither side, except with All grids showing: then nothing fades
    offSides = side && !grid().all && new Set([...side.feed.circuits, ...side.ctrl.circuits]);
    const em = sel && RING[sel.kind](sel);
    map.setEmphasis(em, preview && !same(preview, sel) && RING[preview.kind](preview));
    let focus = null;
    if (sel) {
      if (sel.kind === "gen" || sel.kind === "sw") focus = NetFocus.buildings([sel.id], selCircuits(sel) || []);
      else if (sel.kind === "lay") focus = NetFocus.buildings([...(em?.keys() || [])], [sel.circuit]);
      else if (sel.kind === "bar") focus = NetFocus.buildings([...(em?.keys() || [])]);
    } else if (ui.grid !== "all") {
      const g = grid();
      if (g?.AssociatedCircuits) focus = NetFocus.buildings([], g.AssociatedCircuits);
    }
    map.setNetFocus(focus);
  }
  function setPreview(s) { if (!same(s, preview)) { preview = s; emphasize(); } }
  function select(s) {
    sel = s; preview = null;
    // a Generation bar or a Grid layout chip of generators: the table lists them (a generator or a switch is a row of it already)
    const name = s?.name || s?.type, test = name && (r => r.kind === "gen" && r.type === name && (s.kind === "bar" ? s.gen : r.pi?.CircuitID === s.circuit));
    if (!s || name) unitTable.relate(name && unitTable.rows?.some(test) && { test, html: `${icon(name, "icon sm")}<b>${esc(name)}</b>` });
    render();
  }
  let led = false;   // the grid shown came from a generator or switch clicked on the map; clearing that row returns to All grids
  function pick(s, fromMap = false, gid = null) {
    tap("power " + JSON.stringify(s), { on: () => same(sel, s), clear: () => { select(null); if (led) selectGrid("all"); },
      pick: () => { if (gid != null && String(ui.grid) !== String(gid)) { selectGrid(String(gid)); led = true; } select(s); if (fromMap) unitTable.reveal(r => r.id === s.id); },
      frame: () => { if (s.kind === "sw") map.locate(s.id); else { preview = null; emphasize(); map.fitEmphasis(); } } });   // a switch itself, not all it feeds
  }
  // a switch, ringed like anything selected, and its two sides
  function sides(row) {
    const em = new Map();
    if (!row) return em;
    for (const p of map.all(true)) if (p.circuits) {
      if (p.circuits.some(c => row.ctrl.circuits.has(c))) em.set(p.id, SIDE_COLOR.ctrl);
      else if (p.circuits.some(c => row.feed.circuits.has(c))) em.set(p.id, SIDE_COLOR.feed);
    }
    em.set(row.id, "#fa9549");
    return em;
  }
  // a Grid layout chip: the matching buildings, or poles, on its circuit
  function ringLayout({ type, circuit }) {
    const ids = type === "__poles__" ? PowerNet.poles.filter(p => p.CircuitID === circuit).map(p => p.ID)
      : [...gens.filter(x => x.pi?.CircuitID === circuit && x.type === type).map(x => x.id), ...usage.filter(u => u.PowerInfo?.CircuitID === circuit && u.Name === type).map(u => u.ID)];
    return new Map(ids.map(id => [id, "#fa9549"]));
  }
  // a Generation / Consumption bar: every matching building on the selected grid
  function ringBreakdown({ gen, name }) {
    const g = grid();
    const ids = gen ? gens.filter(x => onGrid(x.pi, g) && x.type === name).map(x => x.id) : usage.filter(u => onGrid(u.PowerInfo, g) && u.Name === name).map(u => u.ID);
    return new Map(ids.map(id => [id, "#fa9549"]));
  }
  function switchPop(r) {
    const list = side => side.names.slice(0, 6).map(([k, n]) => Pop.row(esc(k), `×${n}`)).join("") || Pop.note("nothing but wires");
    return Pop.head(r.name, { id: shortId(r.id), sub: r.priority >= 0 ? `priority switch · group ${prioLabel(r.priority)}` : "power switch",
                              status: r.s.IsOn ? "On" : "Off", color: r.s.IsOn ? POWER_COLOR : "var(--muted)" }) +
      Pop.sec("Fed from (blue on the map)") + Pop.row("Generators", `${r.feed.gens.length}${Pop.unit(`· ${fmtNum(r.feed.out)} MW`)}`) + list(r.feed) +
      Pop.sec("Controls (orange on the map)") + Pop.row("Using", `${fmtNum(r.ctrl.use)}${Pop.unit(`of ${fmtNum(r.ctrl.max)} MW max`)}`) + list(r.ctrl) +
      (r.loop ? Pop.note("both sides are also connected another way", "warn-text") : "") + Pop.where(r.s.location);
  }
  // why a generator isn't making power: fuse, fuel, water, or backed-up waste
  function genWhy(g) {
    if (g.status === "fuse") return Pop.powerWhy({ ...g.pi, FuseTriggered: true });
    if (g.status === "wastefull") {
      const waste = (g.raw.WasteInventory || []).filter(w => w.Amount > 0);
      return Pop.why("bad", `Waste full${waste.length ? `: ${waste.map(w => `${esc(w.Name)} ${fmtNum(w.Amount)}${w.MaxAmount > 0 ? ` / ${fmtNum(w.MaxAmount)}` : ""}`).join(", ")}` : ""}`);
    }
    // what it burns at full output (only when there's one obvious fuel: a burner takes lots of kinds)
    const opts = g.raw.AvailableFuel || [], fuelName = g.fuel?.Name || (opts.length <= 3 ? opts[0]?.Name : null), e = fuelName && energy(fuelName);
    const need = e ? `${esc(fuelName)} ${fmtRate(g.cap * 60 / e)}${fluidSet.has(fuelName) ? " m³" : ""}/min` : "", have = g.fuel?.Amount || 0;
    if (g.status === "nofuel") return Pop.why("bad", `No fuel${need ? `: needs ${need}` : ""}`);
    if (g.status === "lowfuel") return Pop.why("serious", `Low fuel: ${fmtNum(have, have < 10 ? 1 : 0)}${fuelName && fluidSet.has(fuelName) ? " m³" : ""} left${need ? ` <small>· needs ${need}</small>` : ""}`);
    if (g.status === "nowater" && g.sup) return Pop.why("serious", `Starved: ${esc(g.sup.Name)}${Pop.short(g.sup.CurrentConsumed || 0, g.sup.MaxConsumed || 0, " m³/min")}${g.water != null ? ` <small>· tank ${pct(g.water)}</small>` : ""}`);
    return "";
  }
  // a generator's popup (also used by the Overview map, from the raw FRM reading)
  function genPop(raw) {
    const g = fromGen(raw), st = G_STATUS[g.status], fuelLeft = g.fuel && g.burn > 0 ? g.fuel.Amount / g.burn : null;
    const grid = groups.find(x => x.CircuitGroupID === g.pi?.CircuitGroupID);
    const fuelFluid = g.fuel && fluidSet.has(g.fuel.Name), fuelAmt = g.fuel ? fmtNum(g.fuel.Amount, fuelFluid ? 1 : 0) : "";
    const sup = g.sup && (raw.FuelInventory || []).find(f => f.Name === g.sup.Name);
    const supAmt = g.sup ? (g.sup.Capacity > 0 ? g.sup.Amount : sup?.Amount) : null;
    const supCap = g.sup ? (g.sup.Capacity > 0 ? g.sup.Capacity : sup?.MaxAmount) : null;
    const supTank = g.water != null ? (supAmt != null && supCap ? `${fmtNum(supAmt, supAmt < 10 ? 1 : 0)}${Pop.unit(`/ ${fmtNum(supCap)} m³`)} <small>(${pct(g.water)})</small>` : pct(g.water)) : "";
    return Pop.head(g.type, { id: shortId(g.id), sub: grid ? `on ${esc(gridName(grid))}` : "generator", status: st.label, color: st.color }) + genWhy(g) +
      Pop.sec("Output") + Pop.row("Making", `${fmtNum(g.out, g.out < 10 ? 1 : 0)}${Pop.unit(`of ${fmtNum(g.cap)} MW`)}`) +
      Pop.row("Load", pct(g.cap ? g.out / g.cap * 100 : 0)) +
      Pop.row("Clock", `${pct(g.clock)}${g.shards ? Pop.unit(`· ${g.shards} shard${g.shards > 1 ? "s" : ""}`) : ""}`) +
      (g.fuel ? Pop.sec("Fuel") + Pop.item(g.fuel.Name, `${fuelAmt}${g.fuel.MaxAmount ? Pop.unit(`/ ${fmtNum(g.fuel.MaxAmount)}${fuelFluid ? " m³" : ""}`) : fuelFluid ? Pop.unit("m³") : ""}`) +
        Pop.row("Burning", `${fmtRate(g.burn)}${Pop.unit("/min")}`) + (fuelLeft != null ? Pop.row("Lasts", fuelLeft < 90 ? `${fmtNum(fuelLeft)}${Pop.unit("min")}` : `${fmtNum(fuelLeft / 60, 1)}${Pop.unit("h")}`) : "") : "") +
      (g.sup ? Pop.sec(g.sup.Name) + Pop.row("Using", `${fmtRate(g.sup.CurrentConsumed || 0)}${Pop.unit(`of ${fmtRate(g.sup.MaxConsumed || 0)} m³/min`)}`) +
        (g.water != null ? Pop.row("Tank", supTank) : "") : "") +
      (/GeneratorNuclear/i.test(raw.ClassName || "") ? Pop.sec("Waste") +
        (Array.isArray(raw.WasteInventory) ? Pop.items(raw.WasteInventory, { slots: 1 }) : Pop.note("not reported by FRM")) : "") +
      Pop.gridWhere(g.pi?.CircuitID, raw.location);
  }
  // anything else that uses power
  const noPower = pi => {
    const g = PowerNet.gridOf(pi?.CircuitID) || (PowerNet.grids || []).find(x => x.CircuitGroupID === pi?.CircuitGroupID);
    return !!((pi?.CircuitID < 0 && !Pop.powerFree) || pi?.FuseTriggered || g?.FuseTriggered ||
      (g && pi.MaxPowerConsumed > 0 && pi.PowerConsumed === 0 && !g.PowerProduction && !g.PowerCapacity));
  };
  const usePop = u => { const pi = u.PowerInfo || {}, off = noPower(pi), on = pi.PowerConsumed > 0.11;
    return Pop.head(u.Name, { id: shortId(u.ID), sub: u.PlayerName ? `worn by ${esc(u.PlayerName)}` : "uses power", status: off ? "No power" : on ? "Drawing power" : "Idle",
                              color: off ? "var(--bad)" : on ? POWER_COLOR : "var(--muted)" }) + Pop.powerWhy(pi, off) +
      Pop.sec("Power") + Pop.row("Drawing", Pop.mw(pi.PowerConsumed || 0, pi.MaxPowerConsumed)) + Pop.gridWhere(pi.CircuitID, u.location); };

  async function pollHistory() {
    try {
      const range = ui.range, h = await (await live(`/hist/power?mins=${range}`)).json();
      if (range === ui.range) { hist = h; renderCharts(); }   // ignore a reply for a range that's no longer selected
    } catch {}
  }

  // ---- render ----------------------------------------------------------------------------------
  const pill = s => `<span class="pill" style="color:${G_STATUS[s].color};background:color-mix(in srgb, ${G_STATUS[s].color} 14%, transparent)" title="${G_STATUS[s].title}">${G_STATUS[s].label}</span>`;

  // FRM reports 0 capacity while power still flows (seen with the "no power cost" sandbox setting): treat it as
  // unknown, not as an overload
  // unknown only if neither FRM nor the generators give a capacity (e.g. a grid with no generators in such a world)
  const capUnknown = g => !capOf(g) && g.PowerProduction > 0 && !g.FuseTriggered;
  function renderTiles(g) {
    const unk = capUnknown(g), cap = capOf(g), max = maxOf(g);
    const load = cap ? g.PowerConsumed / cap : 0;
    const loadColor = load > 1 ? "var(--bad)" : load > 0.9 ? "var(--warn)" : "var(--ok)";
    const maxLoad = max ? g.PowerMaxConsumed / max : g.PowerMaxConsumed > 0 ? Infinity : 0;   // an empty grid isn't over anything
    const maxLoadColor = maxLoad > 1 ? "var(--bad)" : maxLoad > 0.9 ? "var(--warn)" : "var(--ok)";
    const headroom = unk ? null : cap - g.PowerConsumed;
    const maxOver = !unk && g.PowerMaxConsumed > cap;
    const hasBatt = g.BatteryCapacity > 0;
    const flow = g.BatteryInput - g.BatteryOutput;
    const consumptionTip = unk ? "Capacity not reported" : `${pct(load * 100)} of present capacity`;
    const capacityTip = unk ? "No generators, and FRM reports 0" : g.PowerCapacity ? "Present capacity if every fuelled generator ran flat out" : "The generators' own capacity (FRM reports 0)";
    const headroomTip = headroom == null ? "Unknown without capacity" : headroom >= 0 ? "Present capacity − present consumption" : hasBatt && g.BatteryPercent > 0 ? "⚠ over present capacity — batteries are covering it" : "⚠ over present capacity";
    const maxTip = `${maxLoad === Infinity ? "over" : `${pct(maxLoad * 100)} of`} max capacity${maxOver ? `\n⚠ ${fmtNum(g.PowerMaxConsumed - cap)} MW over present capacity if everything runs at once` : " if every machine ran at once"}`;
    const batteryTip = !hasBatt ? "No Power Storage on this grid" : `${fmtNum(g.BatteryPercent / 100 * g.BatteryCapacity, 1)} MWh of ${fmtNum(g.BatteryCapacity)} MWh (${flow < -0.05 ? `draining ${fmtNum(-flow, 1)} MW · empty in ${g.BatteryTimeEmpty ?? ""}` : g.BatteryPercent >= 99.95 ? "full" : flow < 0.05 ? "idle" : flow > 0 ? `charging ${fmtNum(flow, 1)} MW · full in ${g.BatteryTimeFull ?? ""}` : `draining ${fmtNum(-flow, 1)} MW · empty in ${g.BatteryTimeEmpty ?? ""}`})`;
    $("wTiles").innerHTML = `
      <div class="tile click" data-jump="wUseCard" data-tip="${esc(consumptionTip)}\nClick to show what's using the power"><div class="t-label">Consumption</div><div class="t-val">${mw(g.PowerConsumed)}</div>
        ${unk ? "" : `<div class="t-sub">${bar(load, loadColor)}</div>`}</div>
      <div class="tile click" data-jump="wGenCard" data-tip="What generators put out now\nClick to show what's generating the power"><div class="t-label">Production</div><div class="t-val">${mw(g.PowerProduction)}</div></div>
      <div class="tile click" data-jump="wGensCard" data-tip="${esc(capacityTip)}\nClick to show every generator, with fuel and status"><div class="t-label">Capacity</div><div class="t-val">${unk ? `<span class="muted">–</span>` : mw(cap)}</div></div>
      <div class="tile click${headroom < 0 ? " bad" : ""}" data-jump="wChartCard" data-tip="${esc(headroomTip)}\nClick to show power over time"><div class="t-label">${headroom < 0 ? `<span class="bad-text">⚠</span> ` : ""}Headroom</div><div class="t-val">${headroom == null ? `<span class="muted">–</span>` : mw(headroom)}</div></div>
      <div class="tile click${maxOver ? " warn" : ""}" data-jump="wUseCard" data-tip="${esc(maxTip)}\nClick to show max consumption by building type (lighter bars)"><div class="t-label">${maxOver ? `<span class="warn-text">⚠</span> ` : ""}Max consumption</div><div class="t-val">${mw(g.PowerMaxConsumed)}</div>
        <div class="t-sub">${bar(maxLoad, maxLoadColor)}</div></div>
      <div class="tile click" data-jump="wGensCard" data-tip="Theoretical maximum capacity of every connected generator\nClick to show every generator, with fuel and status"><div class="t-label">Max capacity</div><div class="t-val">${mw(max)}</div></div>
      <div class="tile click" data-jump="wChartCard" data-tip="${esc(batteryTip)}\nClick to show battery charge over time"><div class="t-label">Batteries</div>${hasBatt ? `<div class="t-val">${pct(g.BatteryPercent)}</div>
        <div class="t-sub">${bar(g.BatteryPercent / 100, "var(--s3)")}</div>` : `<div class="t-val muted">none</div>`}</div>`;
    const tot = k => groups.reduce((a, x) => a + x[k], 0);
    $("statsPower").innerHTML = `<span class="stat"><b>${fmtNum(tot("PowerConsumed"))}</b>MW used</span><span class="stat"><b>${fmtNum(tot("PowerCapacity"))}</b>MW capacity</span>` +
      (groups.length > 1 ? `<span class="stat"><b>${groups.length}</b>grids</span>` : "") +
      (groups.some(x => x.FuseTriggered) ? `<span class="stat" style="color:var(--bad)" data-fuse-cycle role="button" title="Click to show the next tripped grid"><b>⚠</b>fuse tripped</span>` : "");
    $("wFuse").style.display = g.FuseTriggered ? "block" : "none";
    $("wFuse").textContent = `⚠ ${g.all ? groups.filter(x => x.FuseTriggered).map(gridName).join(", ") : gridName(g)}: the fuse has tripped — everything on it is off. Reset it at any power pole or generator (and fix the overload first: consumption ${fmtNum(g.PowerConsumed)} MW vs present capacity ${fmtNum(g.PowerCapacity)} MW).`;
  }

  function paintGridPickerHover() {
    for (const b of $("wGrids")?.querySelectorAll('button[data-g="grid"]') || [])
      b.classList.toggle("hl", hoverGridId != null && b.dataset.v === String(hoverGridId));
  }
  function highlightGridPicker(p) {
    let gid = null;
    for (const c of p?.circuits || []) { const g = PowerNet.gridOf(c); if (g) { gid = g.CircuitGroupID; break; } }
    if (gid === hoverGridId) return;
    hoverGridId = gid;
    paintGridPickerHover();
  }
  // scroll the selected grid's chip into view inside the horizontally scrolling seg control (avoid scrolling the page)
  function showGridChip() {
    const seg = $("wGrids")?.querySelector(".seg"), b = seg?.querySelector("button.on");
    if (!seg || !b) return;
    // getBoundingClientRect: button offsetParent may be .mt-left, not .seg
    const br = b.getBoundingClientRect(), sr = seg.getBoundingClientRect();
    if (br.left < sr.left + 12) seg.scrollBy({ left: br.left - sr.left - 12, behavior: "smooth" });
    else if (br.right > sr.right - 12) seg.scrollBy({ left: br.right - sr.right + 12, behavior: "smooth" });
  }

  function renderGrids() {
    $("wGridGroup").style.display = groups.length > 1 ? "" : "none";   // one grid: nothing to choose
    const all = allGrids();
    setSeg($("wGrids"), segControl("grid", [{ v: "all", label: `All grids <span class="n">(${mwPair(all)})</span>` },
      ...groups.map(g => ({ v: String(g.CircuitGroupID), label: `${g.FuseTriggered ? "⚠ " : ""}${esc(gridName(g))}` }))],
      o => o.v === String(grid().CircuitGroupID)));
    for (const b of $("wGrids").querySelectorAll("button")) b.setAttribute("aria-describedby", "wGridTip");
    const seg = $("wGrids").querySelector(".seg");   // a selector that's new on screen starts with the chosen grid in the middle, as far as it scrolls
    if (seg?.offsetParent && !seg.centred) { seg.centred = true; seg.scrollLeft = segArrow(seg); }
    paintGridPickerHover();   // setSeg rewrites classes; keep the map-hover highlight
  }

  function gridPop(g) {
    const list = (entries, render) => entries.slice(0, 3).map(render).join("") +
      (entries.length > 3 ? Pop.note(`${fmtNum(entries.length - 3)} more...`) : "");
    const section = (title, entries, status = "ready") => status === "ready" && !entries.length ? "" : Pop.sec(title) +
      (status !== "ready" ? Pop.note(status === "loading" ? "Loading…" : "Unavailable") :
        list(entries, e => Pop.note(icon(e.type, "icon sm") + esc(e.name), "")));
    const stations = (list, type) => list.filter(s => s.Name && s.Name !== "None" && onGrid(s.PowerInfo, g))
      .map(s => ({ name: s.Name, type })).sort((a, b) => a.name.localeCompare(b.name));
    const switches = PowerNet.switches.filter(s => (s.circuits || []).some(c => c >= 0 && (g.AssociatedCircuits || []).includes(c)))
      .map(s => ({ name: s.SwitchTag || s.Name, type: s.Priority >= 0 ? "Priority Power Switch" : "Power Switch" }))
      .filter(s => s.name && s.name !== "None" && !["Power Switch", "Priority Power Switch"].includes(s.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    const names = new Set();
    if (machines) for (const m of machines) if (onGrid({ CircuitID: m.circuitId, CircuitGroupID: m.circuit }, g))
      for (const o of m.outputs) if (o.name && o.name !== "N/A") names.add(o.name);
    const items = [...names].sort((a, b) => (sinkValues?.get(b) ?? -1) - (sinkValues?.get(a) ?? -1) || a.localeCompare(b));
    const itemList = !machines ? Pop.sec("Produced items") + Pop.note("Unavailable") : !items.length ? "" :
      Pop.sec("Produced items") +
      (sinkStatus !== "ready" ? Pop.note(sinkStatus === "loading" ? "Item ranking loading…" : "Item ranking unavailable; showing alphabetical order") : "") +
      list(items, n => Pop.note(icon(n, "icon sm") + esc(n), ""));
    const cap = capOf(g), max = maxOf(g);
    return Pop.head(gridLabel(g)) +
      Pop.row("Presently:", `${fmtNum(g.PowerConsumed)}/${fmtNum(cap)} MW`, g.PowerConsumed > cap ? "warn-text" : "") +
      Pop.row("Maximum:", `${fmtNum(g.PowerMaxConsumed)}/${fmtNum(max)} MW`, g.PowerMaxConsumed > max ? "warn-text" : "") +
      section("Truck stations", stations(Vehicles.truckStations, "Truck Station"), Vehicles.stationStatus.truck) +
      section("Train stations", stations(Vehicles.trainStations, "Train Station"), Vehicles.stationStatus.train) +
      section("Drone ports", stations(Vehicles.dronePorts, "Drone Port"), Vehicles.stationStatus.drone) +
      section("Power switches", switches, PowerNet.switchStatus || "loading") + itemList;
  }

  // ---- grid layout: start at the circuit with the generators and follow the switches outward
  let layoutShown = null;   // only touch the page when it changes: a rebuild drops the hover and swallows clicks
  const setLayout = html => { if (html !== layoutShown) $("wLayout").innerHTML = layoutShown = html; };
  function renderLayout(g) {
    if (g.all) {   // each grid with its own layout, under its name
      const parts = groups.map(x => [x, layoutHtml(x)]).filter(([, h]) => h);
      $("wLayoutCard").style.display = parts.length ? "" : "none";
      setLayout(parts.map(([x, h]) => `<h3>${esc(gridName(x))}</h3>${h}`).join(""));
      $("wLayoutHint").textContent = `${groups.length} grids · starting from the generators`;
      return;
    }
    const html = layoutHtml(g);
    $("wLayoutCard").style.display = html ? "" : "none";
    if (!html) return;
    setLayout(html);
    const circuits = g.AssociatedCircuits || [], sw = PowerNet.switches.filter(s => s.circuits.some(c => circuits.includes(c)));
    $("wLayoutHint").textContent = `${circuits.length} section${circuits.length === 1 ? "" : "s"} joined by ${sw.length} switch${sw.length === 1 ? "" : "es"} · starting from the generators`;
  }
  function layoutHtml(g) {
    const circuits = g.AssociatedCircuits || [];
    const sw = PowerNet.switches.filter(s => s.circuits.some(c => circuits.includes(c)));
    if (!(circuits.length > 1 || sw.length) && groups.length <= 1) return "";   // a single plain circuit: nothing to show
    const on = c => x => (x.pi || x.PowerInfo)?.CircuitID === c;
    const contents = c => {
      const n = {}; gens.filter(on(c)).forEach(x => n[x.type] = (n[x.type] || 0) + 1);
      usage.filter(u => on(c)(u) && !/Generator|Burner|Power Plant/.test(u.Name)).forEach(u => n[u.Name] = (n[u.Name] || 0) + 1);
      const poles = PowerNet.poles.filter(p => p.CircuitID === c).length;
      // data-lay: rings the matching map markers (circuit + type, or poles)
      const hit = (k, cls, label) => `<span class="${cls}${same(sel, { kind: "lay", type: k, circuit: c }) ? " on" : ""}" data-lay data-c="${c}" data-k="${esc(k)}">${label}</span>`;
      const items = Object.entries(n).sort((a, b) => b[1] - a[1]).map(([k, v]) => hit(k, "with-icon lay-hit", `${icon(k, "icon sm")}${v} × ${esc(k)}`));
      return items.join("") + (poles ? hit("__poles__", "muted lay-hit", `${poles} pole${poles === 1 ? "" : "s"}`) : "");
    };
    const genMW = c => gens.filter(on(c)).reduce((a, x) => a + x.cap, 0);
    const node = c => { const body = contents(c); return body ? `<div class="lay-node"><div class="lay-items">${body}</div></div>` : ""; };
    const switchEl = s => {
      const name = s.SwitchTag || s.Name || "Power Switch";
      const swType = s.Priority >= 0 ? "Priority Power Switch" : "Power Switch";
      return `<div class="lay-switch lay-hit${sel?.id === s.ID ? " on" : ""}" data-lay data-k="__switch__" data-id="${esc(s.ID)}">${icon(swType, "icon sm")}<span class="pill" style="color:${s.IsOn ? "var(--ok)" : "var(--bad)"};background:color-mix(in srgb, ${s.IsOn ? "var(--ok)" : "var(--bad)"} 14%, transparent)">${s.IsOn ? "on" : "off"}</span>
        <b>${esc(name)}</b>${s.Priority >= 0 ? ` <span class="muted">priority switch · ${s.Priority === 0 ? "Undefined (turns off first)" : `group ${s.Priority}`}</span>` : ` <span class="muted">switch</span>`}</div>`;
    };
    // circuits reachable from c by walking switch Primary/Secondary edges
    const markReachable = (c, into) => {
      if (into.has(c)) return;
      into.add(c);
      for (const s of sw.filter(s => s.circuits.includes(c))) {
        const other = s.circuits.find(x => x !== c);
        if (other >= 0) markReachable(other, into);   // -1: nothing wired to that side
      }
    };
    const seen = new Set();
    const branchSwitches = c => {
      let html = "";
      for (const s of sw.filter(s => s.circuits.includes(c))) {
        const other = s.circuits.find(x => x !== c);
        if (other == null || seen.has(other)) continue;
        html += `<div class="lay-branch">${switchEl(s)}<div class="lay-nest">${other >= 0 ? branch(other) : ""}</div></div>`;
      }
      return html;
    };
    const branch = c => { seen.add(c); return node(c) + branchSwitches(c); };

    const order = [...circuits].sort((a, b) => genMW(b) - genMW(a));
    if (!order.length) return "";
    // each disconnected component of the switch graph (within this grid) is a root
    const roots = [], reach = new Set();
    for (const c of order) {
      if (reach.has(c)) continue;
      roots.push(c);
      markReachable(c, reach);
    }
    const primary = roots[0];
    // orphans: in AssociatedCircuits but no switch touches them
    const hasSwitch = c => sw.some(s => s.circuits.includes(c));
    const orphans = roots.slice(1).filter(c => !hasSwitch(c));
    const trailing = roots.slice(1).filter(hasSwitch);

    seen.add(primary);
    let tree = node(primary) + branchSwitches(primary);
    for (const c of trailing) if (!seen.has(c)) tree += branch(c);
    let html = tree && `<div class="lay-tree">${tree}</div>`;   // "" when the grid is nothing but wires
    // outside the spine so they don't look like children of the last switch (skip empty wire-only nodes)
    const extra = orphans.filter(c => !seen.has(c)).map(c => node(c)).filter(Boolean);
    if (extra.length) html += `<div class="lay-extra">${extra.join("")}</div>`;
    return html;
  }

  function renderBreakdowns(g) {
    // generation by generator type: output now vs capacity (lighter track)
    const byType = new Map();
    for (const x of gens.filter(x => onGrid(x.pi, g))) {
      const t = byType.get(x.type) || { type: x.type, n: 0, on: 0, out: 0, cap: 0, fuels: new Map() };
      t.n++; if (x.status === "running") t.on++; t.out += x.out; t.cap += x.cap;
      // averaged like the Production tab: a generator short on fuel stalls on and off (x.burn is right now)
      if (x.burn) t.fuels.set(x.burning.Name, (t.fuels.get(x.burning.Name) || 0) + x.burn * (fuelScale.get(x.burning.Name) ?? 1));
      byType.set(x.type, t);
    }
    hbars($("wGen"), [...byType.values()].sort((a, b) => b.cap - a.cap).map(t => ({
      key: t.type, cls: same(sel, { kind: "bar", gen: true, name: t.type }) ? "on" : "",
      label: `<span class="with-icon">${icon(t.type, "icon sm")}<span>${esc(t.type)}<br><span class="muted sub">${t.on} of ${t.n} running${[...t.fuels].map(([f, r]) => ` · ${fmtRate(r)} ${esc(f)}/min`).join("")}</span></span></span>`,
      value: t.out, cap: t.cap, text: `<b>${fmtNum(t.out)}</b> <span class="muted">/ ${fmtNum(t.cap)} MW</span>`,
      title: `${t.type}: ${fmtNum(t.out, 1)} MW now of ${fmtNum(t.cap, 1)} MW capacity · click to select, double-click to go to them, triple-click to zoom`,
    })), { color: "var(--produce)", capColor: "var(--track)" });

    // consumption by building type (top 10 and Hoverpacks, rest folded into Other)
    const byB = new Map();
    for (const u of usage) {
      if (!onGrid(u.PowerInfo, g) || !(u.PowerInfo.MaxPowerConsumed > 0)) continue;
      const b = byB.get(u.Name) || { name: u.Name, n: 0, cur: 0, max: 0, players: [] };
      b.n++; b.cur += u.PowerInfo.PowerConsumed || 0; b.max += u.PowerInfo.MaxPowerConsumed || 0; if (u.PlayerName) b.players.push(u.PlayerName); byB.set(u.Name, b);
    }
    let rows = [...byB.values()].sort((a, b) => b.cur - a.cur || b.max - a.max);
    if (rows.length > 11) {
      const rest = rows.slice(10).filter(r => !r.players.length), worn = rows.slice(10).filter(r => r.players.length);   // Hoverpacks always get their own row
      rows = rows.slice(0, 10).concat(worn, { name: `Other (${rest.length} types)`, other: true, n: rest.reduce((a, r) => a + r.n, 0),
        cur: rest.reduce((a, r) => a + r.cur, 0), max: rest.reduce((a, r) => a + r.max, 0) });
    }
    hbars($("wUse"), rows.map(b => ({
      key: b.other ? undefined : b.name, cls: same(sel, { kind: "bar", gen: false, name: b.name }) ? "on" : "",
      label: `<span class="with-icon">${b.other ? `<span class="icon sm"></span>` : icon(b.name, "icon sm")}<span>${esc(b.name)}<br><span class="muted sub">${b.players?.length ? b.players.map(esc).join(", ") : `${b.n} building${b.n === 1 ? "" : "s"}`}</span></span></span>`,
      value: b.cur, cap: b.max, text: `<b>${fmtNum(b.cur, b.cur < 10 ? 1 : 0)}</b> <span class="muted">/ ${fmtNum(b.max, b.max < 10 ? 1 : 0)} MW</span>`,
      title: `${b.name}: ${fmtNum(b.cur, 1)} MW now, ${fmtNum(b.max, 1)} MW if all ran at once${b.other ? "" : " · click to select, double-click to go to them, triple-click to zoom"}`,
    })), { color: "var(--consume)", capColor: "var(--track)" });
    const unpowered = usage.filter(u => u.PowerInfo && u.PowerInfo.CircuitID === -1 && /Build_(Constructor|Smelter|Assembler|Foundry|Manufacturer|Refinery|Packager|Blender|HadronCollider|Converter|QuantumEncoder|Miner|WaterPump|OilPump)/.test(u.ClassName || u.ID)).length;
    $("wUnpowered").textContent = unpowered && !Pop.powerFree ? `⚠ ${unpowered} production building${unpowered === 1 ? " is" : "s are"} not connected to any grid.` : "";

    renderUnits(g);
    const made = new Set((machines || []).map(m => m.id));   // what the Production tab has a row for
    map.setPoints("use", usage.filter(u => u.PowerInfo?.MaxPowerConsumed > 0).map(u => {
      const off = noPower(u.PowerInfo);
      return pt(u, { circuits: [u.PowerInfo.CircuitID], color: off ? "var(--bad)" : null, st: off ? "off" : "on", tab: made.has(u.ID) ? "production" : /ResourceSink_C/.test(u.ClassName || u.ID) ? "sink" : null,
        label: `${u.Name} · ${fmtNum(u.PowerInfo.PowerConsumed, 1)} MW (max ${fmtNum(u.PowerInfo.MaxPowerConsumed, 1)})`, tip: () => usePop(u) });
    }).filter(Boolean));
  }

  function renderCharts() {
    const g = grid(); if (!chart || !g || !hist) return;
    let h = hist.groups[String(g.CircuitGroupID)];
    if (g.all) {   // add the grids up point by point (a grid missing at a point counts as 0 there)
      const hs = Object.values(hist.groups), n = hist.t.length;
      if (hs.length) {
        h = {};
        for (const k of ["prod", "cons", "cap", "max"]) h[k] = Array.from({ length: n }, (_, i) => hs.some(x => x[k][i] != null) ? hs.reduce((a, x) => a + (x[k][i] || 0), 0) : null);
      }
    }
    // stored charge, MWh: each grid's battery % × its Power Storage capacity at that time (the server records it;
    // older samples without it use today's capacity), added up
    const capOf = id => groups.find(x => String(x.CircuitGroupID) === String(id))?.BatteryCapacity || 0;
    const ids = g.all ? Object.keys(hist.groups) : [String(g.CircuitGroupID)];
    const stored = Array.from({ length: hist.t.length }, (_, i) => { let any = false, sum = 0;
      for (const id of ids) { const x = hist.groups[id], v = x?.batt?.[i], c = x?.battCap?.[i] ?? capOf(id);
        if (v != null && c) { any = true; sum += v / 100 * c; } }
      return any ? sum : null; });
    const tMax = Date.now() / 1000, tMin = tMax - ui.range * 60;
    const host = hist.coverage?.host;
    const coverage = hist.coverage ? (g.all ? hist.coverage.all : hist.coverage.groups[String(g.CircuitGroupID)] || []) : undefined;
    const s = (key, name, color, extra) => ({ key, name, color, values: h ? h[key] : [], ...extra });
    chart.update({ t: hist.t, tMin, tMax, coverage, host, interval: hist.interval, series: [
      s("cap", "Capacity", "var(--s3)"), s("prod", "Production", "var(--s1)"),
      s("cons", "Consumption", "var(--s2)", { area: true }), s("max", "Max consumption", "var(--s4)", { dash: true }),
    ] });
    $("wBatt").style.display = g.BatteryCapacity > 0 ? "" : "none";
    if (g.BatteryCapacity > 0) battChart.update({ t: hist.t, tMin, tMax, coverage, host, interval: hist.interval, yMax: g.BatteryCapacity,
      series: [{ key: "stored", name: `Stored charge (of ${fmtNum(g.BatteryCapacity)} MWh)`, color: "var(--s3)", values: stored, area: true }] });
  }

  // FRM's battery times are "HH:MM:SS" ("00:00:00" when not filling / draining)
  const hms = t => { const [h, m, sec] = String(t || "0:0:0").split(":").map(Number); const v = (h || 0) * 3600 + (m || 0) * 60 + (sec || 0);
    return v ? fmtDur(v / 60) : "–"; };
  // the battery readout beside the graphs, like the in-game Power Storage panel: gauge, time until full / empty,
  // stored charge and charge rate
  function renderBattery(g) {
    const el = $("wBattPanel"), has = g.BatteryCapacity > 0;
    el.style.display = has ? "" : "none";
    if (!has) return;
    const pctV = Math.max(0, Math.min(100, g.BatteryPercent || 0)), rate = (g.BatteryInput || 0) - (g.BatteryOutput || 0);
    const draining = rate < -0.05, lit = Math.ceil(pctV / 20 - 1e-9);   // 5 segments, like the game
    const segs = [4, 3, 2, 1, 0].map(i => `<i class="${i < lit ? "on" : ""}${draining ? " drain" : ""}"></i>`).join("");
    el.innerHTML = `
      <div class="bp-gauge" title="${fmtNum(pctV, 1)}% charged">${segs}<b>${Math.round(pctV)}%</b></div>
      <div class="bp-stats">
        <div><span>${draining ? "Time until empty" : "Time until full"}</span><b>${draining ? hms(g.BatteryTimeEmpty) : rate > 0.05 ? hms(g.BatteryTimeFull) : "–"}</b></div>
        <div><span>Stored charge</span><b>${fmtNum(pctV / 100 * g.BatteryCapacity, 1)} <small>/ ${fmtNum(g.BatteryCapacity)} MWh</small></b></div>
        <div><span>Charge rate</span><b class="${draining ? "bad-text" : rate > 0.05 ? "ok-text" : ""}">${rate > 0.05 ? "+" : ""}${draining ? "−" : ""}${fmtNum(Math.abs(rate), Math.abs(rate) < 100 ? 1 : 0)} <small>MW</small></b></div>
      </div>`;
  }

  function render() {
    if (!loaded || !groups.length) {
      if (loaded) { $("wTiles").innerHTML = `<p class="muted">No power grids in this world yet.</p>`; }
      return;
    }
    const g = grid();
    renderGrids(); renderTiles(g); renderBattery(g); renderBreakdowns(g); renderLayout(g); emphasize();
    if (!chart.data) renderCharts();
    setSeg($("wRange"), segControl("range", RANGES.map(([l, v]) => ({ v, label: l })), o => ui.range === o.v));
    map?.refreshHoverTip?.();   // Grid section in the map popup uses live getPower numbers
  }


  // ---- one table for generators and switches ----------------------------------------------------
  // Filters: Type (every generator type in the game + both switch kinds; ones you don't have are greyed), Status,
  // and a search box; the grid picker at the top applies too.
  const GEN_TYPES = ["Biomass Burner", "Coal-Powered Generator", "Fuel-Powered Generator", "Geothermal Generator", "Nuclear Power Plant", "Alien Power Augmenter"];
  const SW_TYPES = ["Power Switch", "Priority Power Switch"];
  const SW_STATUS = { on: { label: "On", color: "var(--ok)", title: "Switch is on" }, off: { label: "Off", color: "var(--bad)", title: "Switch is off" } };
  const unitStatus = r => r.kind === "gen" ? G_STATUS[r.status] : SW_STATUS[r.status];
  function unitRows() {
    return [...gens.map(x => ({ ...x, kind: "gen", name: x.type, gridG: groups.find(gr => onGrid(x.pi, gr)) })),
            ...switchRows().map(r => ({ ...r, kind: "sw", type: r.priority >= 0 ? "Priority Power Switch" : "Power Switch", status: r.s.IsOn ? "on" : "off", gridG: r.grid }))];
  }
  const pt = (u, extra) => u.location && { id: u.ID || u.id, x: u.location.x, y: u.location.y, z: u.location.z, ...extra };
  let hidden = new Set();   // the generators and switches the table's filters hide, of every grid: the map leaves them out too
  function renderUnits(g) {
    const all = unitRows();
    unitTable.render(all.filter(r => g.all || r.gridG === g));
    unitCount();
    const was = hidden; hidden = new Set(all.filter(r => !unitTable.passes(r)).map(r => r.id));
    map.setPoints("gens", gens.filter(x => x.raw.location && !hidden.has(x.id)).map(x => pt(x.raw, { circuits: [x.pi?.CircuitID], color: G_STATUS[x.status].color, st: x.status,
      label: `${x.type} · ${G_STATUS[x.status].label} · ${fmtNum(x.out, 0)} MW`, tip: () => genPop(x.raw) })));
    if (was.size !== hidden.size || [...was].some(id => !hidden.has(id))) PowerNet.push(map);   // (its switches)
    map.noteHidden(all.length - hidden.size, all.length, "generators and switches", "the table's", () => unitTable.clearFilters());
  }
  function unitCount() {
    const shown = unitTable.shown, nGen = shown.filter(r => r.kind === "gen").length, nSw = shown.length - nGen;
    $("wUnitCount").textContent = `${nGen} generator${nGen === 1 ? "" : "s"} · ${nSw} switch${nSw === 1 ? "" : "es"}`;
    $("wUnitClear").disabled = !unitTable.hasFilters();
  }

  // ---- markup + events ---------------------------------------------------------------------------
  function init() {
    root.innerHTML = `<div class="mt-left">
      <div class="toolbar"><div class="seg-group" id="wGridGroup"><span class="lbl">Grid</span><span id="wGrids"></span></div></div>
      <div class="banner bad" id="wFuse"></div>
      <div class="tiles compact" id="wTiles"></div>
      <div class="pgrid">
        <div class="pcol">
          <section class="card w-chart" id="wChartCard"><div class="card-head"><h2>Power &amp; batteries</h2><span class="hint">like the in-game power graph · hover for values</span>
              <div class="seg-group right"><span id="wRange"></span></div></div>
            <div class="w-pb"><div class="w-graphs"><div id="wChart"></div><div id="wBatt"></div></div><div class="w-battpanel" id="wBattPanel"></div></div></section>
          <section class="card w-gens" id="wGensCard"><div class="card-head"><h2>Generators &amp; switches</h2><span class="hint" id="wUnitCount"></span>
              <button class="b clear" id="wUnitClear">Clear filters</button></div>
            <div class="table-wrap dtw tall" id="wUnits"></div></section>
          <div class="w-row">
          <section class="card w-layout" id="wLayoutCard"><div class="card-head"><h2>Grid layout</h2><span class="hint" id="wLayoutHint"></span></div>
            <div class="card-body" id="wLayout"></div></section>
          <section class="card w-break"><div class="break-cols">
            <div id="wGenCard"><div class="card-head"><h2>Generation</h2><span class="hint">hover to find · double-click to go there · lighter bar = capacity</span></div><div id="wGen" class="hbars"></div></div>
            <div id="wUseCard"><div class="card-head"><h2>Consumption</h2><span class="hint">hover to find · double-click to go there · lighter bar = max</span></div><div id="wUse" class="hbars"></div>
              <p class="warn-text small" id="wUnpowered"></p></div></div></section>
          </div>
        </div>
      </div></div>
      <section class="card map-panel w-map"><div id="wMap"></div></section>`;
    const gridTip = document.createElement("div");
    gridTip.className = "cargo-pop grid-pop"; gridTip.id = "wGridTip"; gridTip.setAttribute("role", "tooltip"); document.body.appendChild(gridTip);
    let hideGridTipTimer = null, tipButton = null, tipHtml = "";
    hideGridTip = () => { clearTimeout(hideGridTipTimer); hideGridTipTimer = null; gridTip.style.display = "none"; tipButton = null; map?.highlightGrid(null); };
    const deferHideGridTip = () => { clearTimeout(hideGridTipTimer); hideGridTipTimer = setTimeout(hideGridTip, 150); };
    const showGridTip = b => {
      clearTimeout(hideGridTipTimer); hideGridTipTimer = null;
      map?.highlightGrid(b.dataset.v === "all" ? null : b.dataset.v);
      const g = b.dataset.v === "all" ? allGrids() : groups.find(x => String(x.CircuitGroupID) === b.dataset.v);
      if (!g) return hideGridTip();
      tipButton = b;
      const html = gridPop(g), scroll = gridTip.scrollTop;
      if (tipHtml !== html) { gridTip.innerHTML = tipHtml = html; gridTip.scrollTop = scroll; }
      gridTip.style.display = "block"; gridTip.style.maxHeight = "";
      const r = b.getBoundingClientRect(), below = innerHeight - r.bottom - 12, above = r.top - 12;
      const up = gridTip.offsetHeight > below && above > below;
      gridTip.style.maxHeight = Math.max(40, up ? above : below) + "px";
      const h = gridTip.offsetHeight;
      gridTip.style.left = Math.max(8, Math.min(r.left, innerWidth - gridTip.offsetWidth - 8)) + "px";
      gridTip.style.top = (up ? Math.max(8, r.top - h - 4) : r.bottom + 4) + "px";
    };
    refreshGridTip = () => { if (tipButton && !hideGridTipTimer) tipButton.isConnected ? showGridTip(tipButton) : hideGridTip(); };
    Vehicles.stationListeners.add(refreshGridTip);
    const gridsEl = $("wGrids");
    let clicked = null;   // picking a grid closes its popup (it covers the tiles) until the pointer leaves the button
    gridsEl.addEventListener("pointerover", e => {
      const b = e.target.closest('button[data-g="grid"]'); if (!b || b.contains(e.relatedTarget) || b.dataset.v === clicked) return;
      clicked = null; showGridTip(b);
    });
    gridsEl.addEventListener("pointerleave", () => { clicked = null; deferHideGridTip(); });
    gridsEl.addEventListener("click", e => { const b = e.target.closest('button[data-g="grid"]'); if (b) { clicked = b.dataset.v; hideGridTip(); } });
    gridsEl.addEventListener("focusin", e => { const b = e.target.closest('button[data-g="grid"]'); if (b && b.matches(":focus-visible")) showGridTip(b); });
    gridsEl.addEventListener("focusout", deferHideGridTip);
    gridTip.addEventListener("pointerenter", () => { clearTimeout(hideGridTipTimer); hideGridTipTimer = null; });
    gridTip.addEventListener("pointerleave", deferHideGridTip);
    root.addEventListener("keydown", e => { if (e.key === "Escape") hideGridTip(); });
    chart = new LineChart($("wChart"), { height: 260, unit: "MW", fill: true });
    battChart = new LineChart($("wBatt"), { height: 96, unit: "MWh", fmt: v => fmtNum(v, v < 100 ? 1 : 0), fill: true });
    const pillFor = r => { const st = unitStatus(r); return `<span class="pill" style="color:${st.color};background:color-mix(in srgb, ${st.color} 14%, transparent)" title="${st.title}">${st.label}</span>`; };
    unitTable = new DataTable($("wUnits"), [
      { key: "name", label: "Name", minW: 140, val: r => (r.kind === "gen" ? "0" : "1") + r.name,
        filter: { value: r => r.type, noun: "types",
                  all: () => [...GEN_TYPES.map(t => ({ value: t, label: icon(t, "icon sm") + esc(t), group: "Generators" })),
                              ...SW_TYPES.map(t => ({ value: t, label: icon(t, "icon sm") + esc(t), group: "Switches" }))] },
        cell: r => `<span class="with-icon">${icon(r.type)}<span>${esc(r.name)}<br><span class="muted sub">${r.kind === "gen" ? esc(shortId(r.id)) : r.priority >= 0 ? "priority switch" : "power switch"}</span></span></span>` },
      { key: "status", label: "Status", minW: 88,
        filter: { value: r => unitStatus(r).label, noun: "statuses",
                  all: () => [...Object.values(G_STATUS).map(v => ({ value: v.label, group: "Generators", label: `<i class="sw" style="background:${v.color}"></i> ${v.label}` })),
                              ...Object.values(SW_STATUS).map(v => ({ value: v.label, group: "Switches", label: `<i class="sw" style="background:${v.color}"></i> ${v.label}` }))] },
        val: r => r.kind === "gen" ? Object.keys(G_STATUS).indexOf(r.status) : 10 + (r.status === "off"), cell: pillFor },
      // grids in the grid picker's order (generator grids first, "No generators" after), "Not Connected" always last
      { key: "grid", label: "Grid", minW: 76,
        filter: { value: r => r.gridG ? gridLabel(r.gridG) : "Not Connected", noun: "grids",
                  // only grids that have generators or switches (a grid with neither can't match a row)
                  all: () => { const has = new Set(unitRows().map(r => r.gridG));
                    return [...groups.filter(g => has.has(g)).map((g, i) => ({ value: gridLabel(g), ord: i })), { value: "Not Connected", ord: groups.length }]; } },
        val: r => r.gridG ? groups.indexOf(r.gridG) : groups.length, cell: r => r.gridG ? esc(gridLabel(r.gridG)) : `<span class="muted">Not Connected</span>` },
      { key: "mw", label: "MW", num: true, fitContent: true, minW: 104,
        filter: { value: r => (r.kind === "gen" ? r.out : r.ctrl.use) > 0 ? "Power flowing" : "None (0 MW)", noun: "",
                  all: () => [{ value: "Power flowing" }, { value: "None (0 MW)" }] }, title: "Generators: output now / capacity. Switches: power going through now / max",
        val: r => r.kind === "gen" ? r.out : r.ctrl.use,
        cell: r => r.kind === "gen" ? `${fmtNum(r.out, 1)} <span class="muted">/ ${fmtNum(r.cap, 0)}</span><span class="cell-bar">${bar(r.cap ? r.out / r.cap : 0, "var(--s1)")}</span>`
                                    : `${fmtNum(r.ctrl.use, 1)} <span class="muted">/ ${fmtNum(r.ctrl.max, 0)}</span>` },
      { key: "detail", label: "Fuel · controls", minW: 200,
        filter: { placeholder: "fuel, building…", text: r => r.kind === "gen" ? `${r.fuel?.Name || ""} ${r.sup ? "water" : ""}`
                  : `${r.feed.names.map(n => n[0]).join(" ")} ${r.ctrl.names.map(n => n[0]).join(" ")}` }, title: "Generators: fuel and water. Switches: what they're fed from → what they control",
        val: r => r.kind === "gen" ? (r.fuel ? r.fuel.Amount : -1) : r.ctrl.users.length,
        cell: r => r.kind === "gen"
          ? (r.fuel ? `<span class="with-icon">${icon(r.fuel.Name, "icon sm")}<span>${fmtRate(r.fuel.Amount)}${fluidSet.has(r.fuel.Name) ? " m³" : ""} ${esc(r.fuel.Name)}${r.burn ? ` · burning ${fmtRate(r.burn)}/min` : ""}${r.sup ? `<br><span class="muted sub">water ${pct(r.water)} · ${fmtRate(r.sup.CurrentConsumed)} m³/min</span>` : ""}</span></span>` : `<span class="muted">–</span>`)
          : `<span class="sw-feed">fed from: ${sideText(r.feed).replace(/<br>/g, ", ")}</span><br><span class="sw-ctrl">controls: ${sideText(r.ctrl).replace(/<br>/g, ", ")}</span>`,
        tip: r => r.kind === "sw" && switchPop(r) },
      { key: "prio", label: "Clock · priority", minW: 92,
        filter: { value: r => r.kind === "gen" ? `Clock ${Math.round(r.clock)}%` : r.priority < 0 ? "Not a priority switch" : `Priority ${prioLabel(r.priority)}`, noun: "values" }, title: "Generators: clock speed and power shards. Priority switches: group (Undefined turns off first, then 8 … 1)",
        val: r => r.kind === "gen" ? r.clock : 1000 + shedRank(r.priority),
        cell: r => r.kind === "gen" ? `${pct(r.clock)}${r.shards ? ` <span class="muted sub">◆${r.shards}</span>` : ""}`
                 : r.priority < 0 ? `<span class="muted">–</span>` : `${prioLabel(r.priority)}<br><span class="muted sub">${r.priority === 0 ? "turns off first" : r.priority === 1 ? "turns off last" : "group " + r.priority}</span>` },
    ], { sortKey: "status", storeKey: "pw.unitSort", empty: "Nothing matches the filters.", onFilter: () => { renderUnits(grid()); emphasize(); },
         isSel: r => sel?.id === r.id, rowAttrs: r => `data-${r.kind === "gen" ? "gid" : "sw"}="${esc(r.id)}" class="${sel?.id === r.id ? "sel" : ""}"` });

    const gridIdOf = p => {   // (none for a switch between two grids: showing one would fade the other)
      const ids = new Set((p?.circuits || []).map(c => PowerNet.gridOf(c)?.CircuitGroupID).filter(g => g != null));
      return ids.size === 1 ? [...ids][0] : null;
    };
    // Solid orange outline: only the grid of a selected generator or switch (both sides for a switch).
    // A grid picked in the grid picker fades the other networks instead; the power network has no row of its own.
    const selectedGrids = () => {
      const ids = new Set();
      if (sel?.kind === "gen" || sel?.kind === "sw") for (const c of selCircuits(sel) || []) {
        const id = PowerNet.groupOf.get(c); if (id != null) ids.add(id);
      }
      return [...ids];
    };
    map = new MapView($("wMap"), {
      // the selected grid only: its generators and consumers, and its part of the power network
      storeKey: "pw.map2", layerMenu: true, world: { on: l => l.group === "Power network" }, powerNet: (circuits, sw) => !hidden.has(sw?.ID), powerHighlight: selectedGrids, layers: [
        // points and lines not on the selected grid fade (All grids: nothing fades), see fade below
        { key: "gens", group: "Power", label: "Generators", color: "var(--ok)", size: 5, shape: "diamond", legend: "gens" },
        { key: "use", group: "Power", label: "Consumers", color: "#8c94a1", size: 2.5, legend: "consumers", on: true },
      ],
      fade: p => !!p.circuits && (!grid().all && !inGrid(p.circuits) || !!offSides && !p.circuits.some(c => offSides.has(c))),   // other grids, and what a selected switch isn't between
      fitTo: () => grid().all ? [] : map?.all(true).filter(p => p.circuits && inGrid(p.circuits)).map(p => p.ip),
      tooltip: p => { if (p.layer === "switches") { const r = switchRows().find(x => x.id === p.id); if (r) return switchPop(r); }
        return `<div class="row"><span>${esc(p.label)}</span></div>`; },
      onHover: p => {   // a switch: its two sides
        unitTable.highlight(p && (r => r.id === p.id));
        setPreview(p?.layer === "switches" ? { kind: "sw", id: p.id } : null);
        highlightGridPicker(p);
      },
      onClick: p => {
        if (!p) {   // empty map: clear the row/chip grid selection and return to All grids
          if (String(ui.grid) !== "all") selectGrid("all");
          else if (sel) select(null);
          return;
        }
        if (["poles", "towers", "outlets"].includes(p.layer)) {
          const gid = gridIdOf(p);
          if (gid != null) pickGrid(String(gid), true);
          return gid != null;
        }
        if (p.layer === "gens") pick({ kind: "gen", id: p.id }, true, gridIdOf(p));
        else if (p.layer === "switches") pick({ kind: "sw", id: p.id }, true, gridIdOf(p));
        else return false;   // a consumer has no row here: nothing is selected (a machine goes to Production, see MapView.click)
        return true;
      },
    });
    // hover a row: a generator is ringed on the map; a switch shows its two sides
    $("wUnits").addEventListener("mousemove", e => {
      const { gid, sw } = e.target.closest("tr[data-gid], tr[data-sw]")?.dataset || {};
      map.highlight(gid || sw || null); setPreview(sw ? { kind: "sw", id: sw } : null);
    });
    onLeave($("wUnits"), () => { map.highlight(null); setPreview(null); });
    onPick($("wUnits"), "tr[data-gid], tr[data-sw]", ({ dataset: d }) => pick(d.sw ? { kind: "sw", id: d.sw } : { kind: "gen", id: d.gid }));
    PowerNet.listeners.add(() => { if (loaded && groups.length) { renderLayout(grid()); renderUnits(grid()); emphasize(); refreshGridTip(); } });

    root.addEventListener("click", e => {
      const j = e.target.closest("[data-jump]");
      if (j) { const t = $(j.dataset.jump); t.scrollIntoView({ behavior: "smooth", block: "start" }); t.classList.remove("flash"); void t.offsetWidth; t.classList.add("flash"); return; }
      const sb = e.target.closest("[data-g]");
      if (sb && sb.dataset.g === "grid") { pickGrid(sb.dataset.v); return; }
      if (sb && sb.dataset.g === "range") { selectRange(+sb.dataset.v); }
    });
    $("wUnitClear").addEventListener("click", () => unitTable.clearFilters());
    onPick($("statsPower"), "[data-fuse-cycle]", cycleTrippedGrid);
    // Grid layout chips and Generation / Consumption bars: hover rings what they stand for on the map
    const bind = (el, hit, what, mapId) => {
      el.addEventListener("mousemove", e => {
        const h = e.target.closest(hit); setPreview(h && what(h.dataset));
        if (mapId) map.highlight(h && mapId(h.dataset));
      });
      onLeave(el, () => { setPreview(null); if (mapId) map.highlight(null); });
      onPick(el, hit, h => pick(what(h.dataset)));
    };
    bind($("wLayout"), "[data-lay]", d => d.id ? { kind: "sw", id: d.id } : { kind: "lay", type: d.k, circuit: +d.c }, d => d.id || null);
    bind($("wGen"), ".hb[data-key]", d => ({ kind: "bar", gen: true, name: d.key }));
    bind($("wUse"), ".hb[data-key]", d => ({ kind: "bar", gen: false, name: d.key }));
  }

  function selectGrid(grid) {
    if (String(ui.grid) === String(grid)) return;
    ui.grid = grid; led = false; saveUi();
    // One selection at a time, like the other tabs: changing the active grid replaces a row/chip selection.
    if (sel) select(null);
    else render();
    renderCharts(); map?.draw(); showGridChip();
  }
  // A grid was clicked in the picker, or through a pole, outlet or tower on the map. Re-clicking the picker
  // button clears it; a map marker has no selection outline of its own, so clicking one on the active grid keeps it.
  function pickGrid(v, fromMarker = false) {
    tap("grid " + v, {
      on: () => String(ui.grid) === v,
      pick: () => selectGrid(v),
      clear: () => { if (!fromMarker) selectGrid("all"); },
      frame: () => map.fit(),
    });
  }
  // header "fuse tripped" chip: cycle through tripped grids (same as picking one in the grid list: the second click of a double click frames what the first one picked)
  function cycleTrippedGrid() {
    const tripped = groups.filter(g => g.FuseTriggered).map(g => String(g.CircuitGroupID)), cur = String(ui.grid);
    if (tripped.length) pickGrid(tapping("grid " + cur) ? cur : tripped[(tripped.indexOf(cur) + 1) % tripped.length]);
  }

  function selectRange(range) {
    ui.range = range; saveUi(); render(); pollHistory();
  }

  // f: what the generators need seeing to (fuel or water, full waste); id: a grid
  const STUCK = { fuel: ["nofuel", "lowfuel", "nowater"], waste: ["wastefull"] };
  const link = { map: () => map, select: selectGrid,
    reset() { unitTable.clearFilters(); select(null); selectGrid("all"); },
    filter: f => unitTable.toggleFilter("status", STUCK[f].map(k => G_STATUS[k].label)),
    ready: (f, id) => loaded && (!id || groups.some(g => String(g.CircuitGroupID) === id)),
    target(f) {   // those generators, or what's on the grid
      const at = (f ? ["gens"] : ["gens", "use", "switches"]).flatMap(k => map.points[k] || []).filter(p => grid().all || inGrid(p.circuits)).map(p => ({ ...p.ip, layer: p.layer }));
      return f || !at.length ? at : [...at, { ...at[0], layer: "wires" }];
    } };
  return {
    link, STUCK,
    genPop,   // the Overview map's generator hover
    genOutput, // calculates the output of a generator (depends on type)
    genStatus, // returns the status of a generator
    G_STATUS,   // the map legend
    show() {
      if (!chart) init();
      PowerNet.need();   // the switch and pole tables use the shared power network
      pollHistory(); pollSinkValues();
      timer = timer || every(poll, POLL_MS);
      detailTimer = detailTimer || every(pollDetail, DETAIL_MS);
      histTimer = histTimer || every(pollHistory, 5000);
      sinkTimer = sinkTimer || every(pollSinkValues, 300000);
      return Promise.all([poll(), pollDetail()]);
    },
    hide() { hoverGridId = null; paintGridPickerHover(); hideGridTip(); [timer, detailTimer, histTimer, sinkTimer].forEach(stopPoll); timer = detailTimer = histTimer = sinkTimer = null; },
    gridLabel,
  };
})();
