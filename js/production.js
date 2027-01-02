// Production tab: every machine (manufacturers + extractors), what each item's factory-wide production
// and consumption is, and how that changed over time (history recorded by server.py).
"use strict";

const Production = (() => {
  const POLL_MS = 5000;
  const RANGES = [["10m", 10], ["1h", 60], ["6h", 360], ["24h", 1440]];
  // machine states, worst first; colours are status colours (each always shown with its label)
  const RUN_OK = 99;   // productivity (%) that counts as running fine; below it = "Running <99%"
  const M_STATUS = {
    nopower: { label: "No power", color: "var(--bad)", title: "Fuse tripped, disconnected, or not receiving power" },
    starved: { label: "Starved", color: "var(--serious)", title: "Stopped: waiting for input" },
    full:    { label: "Output full", color: "var(--info)", title: "Stopped: output is backed up" },
    backed:  { label: "Running, output full", color: "var(--info)", title: "Running now and then: its output is backed up, so it only runs when there's room for more" },
    partial: { label: `Running <${RUN_OK}%`, color: "var(--warn)", title: `Running, but below ${RUN_OK}% productivity (input arrives too slowly or output backs up now and then)` },
    running: { label: `Running ≥${RUN_OK}%`, color: "var(--ok)", title: `Running at ${RUN_OK}% productivity or more` },
    paused:  { label: "Paused", color: "var(--muted)", title: "Switched off (standby)" },
    norecipe:{ label: "No recipe", color: "var(--muted)", title: "No recipe set" },
  };
  const WORKING = ["running", "backed", "partial"];   // producing; everything else is stopped
  const WASTE = { "Uranium Fuel Rod": ["Uranium Waste", 50], "Plutonium Fuel Rod": ["Plutonium Waste", 10] };

  let machines = [], items = new Map(), loaded = false, timer = null;
  let recipes = [], recipeTimer = null;   // machine recipes from FRM getRecipes (Unlocked needs FRM 1.5.5+)
  let selected = "";   // the item picked in the Items table (details + highlighted machines); "" = none
  const ui = (() => { const d = { mode: "all", range: 60, bld: [], st: [], items: [], q: "" };
    try { return { ...d, ...JSON.parse(localStorage.getItem("pt.ui") || "{}") }; } catch { return d; } })();
  const saveUi = () => { try { localStorage.setItem("pt.ui", JSON.stringify(ui)); } catch {} };
  let itemTable, machineTable, chart, map, selMachine = null;
  const relation = (m, item = selected || machineTable?.rel?.item) => !item ? null : m.outputs.some(o => o.name === item) ? "make" : m.inputs.some(i => i.name === item) ? "use" : null;
  // every production machine / extractor in the game, for the Building filter (ones you haven't built are greyed out)
  const GAME_BUILDINGS = ["Smelter", "Foundry", "Constructor", "Assembler", "Manufacturer", "Refinery", "Packager", "Blender",
    "Particle Accelerator", "Converter", "Quantum Encoder", "Miner Mk.1", "Miner Mk.2", "Miner Mk.3", "Water Extractor",
    "Oil Extractor", "Resource Well Extractor"];
  const root = $("tab-production");

  // ---- data -----------------------------------------------------------------------------
  const energy = name => gameItems.find(i => i.name === name)?.energy;
  const isFluid = name => fluidSet.has(name);
  const unitOf = name => isFluid(name) ? "m³/min" : "/min";

  // resource well extractors have no power plug: the pressurizer is what's powered
  const plugged = m => !/FrackingExtractor/.test(m.ClassName);
  function machineStatus(m, machine) {
    if (!m.IsConfigured) return "norecipe";
    if (m.IsPaused) return "paused";
    if (plugged(m) && (m.PowerInfo?.FuseTriggered || (m.PowerInfo?.CircuitID === -1 && !Pop.powerFree) || (!m.IsProducing && m.PowerInfo?.MaxPowerConsumed > 0 && m.PowerInfo.PowerConsumed === 0))) return "nopower";
    if (m.IsProducing) return m.eff >= RUN_OK ? "running" : "partial";
    if (backedOutputs(machine).length) return "full";
    // between cycles while waiting for input: only "starved" if it has barely produced lately (productivity is a moving average)
    return m.eff >= 10 ? "partial" : "starved";
  }
  function fromMachine(m, extractor) {
    const outputs = (m.production || []).map(p => ({ name: p.Name, cur: p.CurrentProd || 0, max: p.MaxProd || 0 }));
    const inputs = (m.ingredients || []).map(p => ({ name: p.Name, cur: p.CurrentConsumed || 0, max: p.MaxConsumed || 0 }));
    const eff = m.Productivity ?? m.production?.[0]?.ProdPercent ?? 0;
    const o = { id: m.ID, building: m.Name, recipe: m.Recipe || "", recipeCls: m.RecipeClassName || "", producing: !!m.IsProducing, extractor, outputs, inputs, eff,
      clock: m.ManuSpeed ?? 100, shards: m.PowerShards || 0, sloops: m.Somersloops || 0,
      mw: m.PowerInfo?.PowerConsumed || 0, maxMw: m.PowerInfo?.MaxPowerConsumed || 0, circuit: m.PowerInfo?.CircuitGroupID, circuitId: m.PowerInfo?.CircuitID,
      fuse: !!m.PowerInfo?.FuseTriggered,
      // Extractors report their stored output in production; for factory machines that field is recipe metadata,
      // not their buffer (a stopped machine with an empty OutputInventory still lists its recipe's product count).
      inv: { in: m.InputInventory || [], out: extractor ? (m.production || []) : (m.OutputInventory || []) }, loc: m.location };
    o.status = machineStatus({ ...m, eff }, o);
    if (o.status === "partial" && outputs.length === 1 && stuckOn(o)?.kind === "full") o.status = "backed";   // makes more than is used: nothing wrong with it
    if (!WORKING.includes(o.status)) o.eff = m.IsConfigured && !m.IsPaused ? eff : 0;
    return o;
  }

  // Which fuel a generator burns. FuelInventory is empty while it burns its last piece, so a running generator
  // with an empty tank is taken to burn what most generators of its type have loaded.
  const loadedFuel = g => (g.FuelInventory || []).find(f => f.Amount > 0 && energy(f.Name)) || null;
  function fuelPicker(gens) {
    const byType = new Map();
    for (const g of gens) {
      const f = loadedFuel(g);
      if (!f) continue;
      const n = byType.get(g.Name) || new Map();
      n.set(f.Name, (n.get(f.Name) || 0) + 1);
      byType.set(g.Name, n);
    }
    const common = new Map([...byType].map(([t, n]) => [t, [...n].sort((a, b) => b[1] - a[1])[0][0]]));
    return g => loadedFuel(g) || ((g.RegulatedDemandProd || 0) > 0 && common.has(g.Name) ? { Name: common.get(g.Name), Amount: 0 } : null);
  }
  // A generator short on fuel stalls on and off, which one snapshot of RegulatedDemandProd can't see. FRM's
  // getProdStats averages that over time once it lists fluids (FRM #324; older builds get fuel use wrong), so
  // each fuel's generator total becomes FRM's figure minus what machines use, at most what those generators
  // burn at full power. {fuel: factor for each generator's snapshot rate}
  function fuelScale(prodStats, machines, own, full) {
    const ps = new Map((prodStats || []).map(p => [p.Name, p]));
    if (![...ps.values()].some(p => p.Type === "Liquid" || p.Type === "Gas")) return new Map();
    const scale = new Map();
    for (const [fuel, rate] of own) {
      if (!(rate > 0) || !ps.has(fuel)) continue;
      const machineUse = machines.reduce((a, m) => a + m.inputs.reduce((b, i) => b + (i.name === fuel ? i.cur : 0), 0), 0);
      scale.set(fuel, Math.min(full.get(fuel), Math.max(0, ps.get(fuel).CurrentConsumed - machineUse)) / rate);
    }
    return scale;
  }

  function aggregate(machines, gens, prodStats) {
    const map = new Map();
    const get = name => {
      if (!map.has(name)) map.set(name, { id: name, name, fluid: isFluid(name), prod: 0, cons: 0, maxProd: 0, maxCons: 0, producers: new Map(), consumers: new Map() });
      return map.get(name);
    };
    const group = (g, key, building, recipe, cur, max) => {
      const e = g.get(key) || { building, recipe, n: 0, cur: 0, max: 0 };
      e.n++; e.cur += cur; e.max += max; g.set(key, e);
    };
    for (const m of machines) {
      for (const o of m.outputs) { const it = get(o.name); it.prod += o.cur; it.maxProd += o.max; group(it.producers, m.building + "|" + m.recipe, m.building, m.recipe, o.cur, o.max); }
      for (const i of m.inputs) { const it = get(i.name); it.cons += i.cur; it.maxCons += i.max; group(it.consumers, m.building + "|" + m.recipe, m.building, m.recipe, i.cur, i.max); }
    }
    // generators burn fuel (and coal/nuclear ones drink water); same maths as server.py
    const fuelOf = fuelPicker(gens), own = new Map(), full = new Map();
    for (const g of gens) {
      const fuel = fuelOf(g);
      if (!fuel) continue;   // stalled generators with fuel count toward full power, not toward the snapshot rate
      const e = energy(fuel.Name);
      own.set(fuel.Name, (own.get(fuel.Name) || 0) + (g.RegulatedDemandProd || 0) * 60 / e);
      full.set(fuel.Name, (full.get(fuel.Name) || 0) + (g.ProductionCapacity || 0) * 60 / e);
    }
    const scale = fuelScale(prodStats, machines, own, full);
    for (const g of gens) {
      const cap = g.ProductionCapacity || 0, fuel = fuelOf(g);
      if (fuel) {
        const mw = (g.RegulatedDemandProd || 0) * (scale.get(fuel.Name) ?? 1);
        const e = energy(fuel.Name), rate = mw * 60 / e, max = cap * 60 / e, it = get(fuel.Name);
        it.cons += rate; it.maxCons += max; group(it.consumers, g.Name + "|fuel", g.Name, "fuel", rate, max);
        if (WASTE[fuel.Name]) {
          const [w, per] = WASTE[fuel.Name], wt = get(w);
          wt.prod += rate * per; wt.maxProd += max * per; group(wt.producers, g.Name + "|waste", g.Name, "spent fuel", rate * per, max * per);
        }
      }
      const s = g.Supplement;
      if (s && s.Name && s.Name !== "N/A" && (s.MaxConsumed || s.CurrentConsumed)) {
        const it = get(s.Name); it.cons += s.CurrentConsumed || 0; it.maxCons += s.MaxConsumed || 0;
        group(it.consumers, g.Name + "|supplement", g.Name, "cooling", s.CurrentConsumed || 0, s.MaxConsumed || 0);
      }
    }
    for (const it of map.values()) it.net = it.prod - it.cons;
    map.fuelScale = scale;   // the Power tab uses it for its per-type fuel totals
    return map;
  }

  async function poll() {
    try {
      ({ machines, items } = await snapshot());
      loaded = true;
      setConn(true);
      render();
    } catch (e) { setConn(false, e.message); }
  }

  // machines + per-item totals, also used by the Overview tab
  // maxAge (s): an older copy server.py already has will do (its history recorder fetches these every 15 s)
  async function snapshot(maxAge) {
    const [fac, ext, gens, ps] = await Promise.all([getJSON("getFactory", maxAge), getJSON("getExtractor", maxAge),
      getJSON("getGenerators", maxAge).catch(() => []), getJSON("getProdStats", maxAge).catch(() => null)]);
    loadCycles();
    Pop.powerFree = [...fac, ...ext].some(m => m.IsProducing && m.PowerInfo?.CircuitID === -1 && plugged(m));
    const ms = fac.map(m => fromMachine(m, false)).concat(ext.map(m => fromMachine(m, true)));
    const gs = gens.map(g => ({ ...g, status: Power.genStatus(g), out: Power.genOutput(g) }));
    return { machines: ms, items: aggregate(ms, gens, ps), gens: gs };
  }
  // FRM ProducedIn class -> building name; recipes made anywhere else (build gun, workbench, equipment workshop) aren't production recipes
  const RECIPE_BUILDINGS = { Build_SmelterMk1_C: "Smelter", Build_FoundryMk1_C: "Foundry", Build_ConstructorMk1_C: "Constructor",
    Build_AssemblerMk1_C: "Assembler", Build_ManufacturerMk1_C: "Manufacturer", Build_OilRefinery_C: "Refinery", Build_Packager_C: "Packager",
    Build_Blender_C: "Blender", Build_HadronCollider_C: "Particle Accelerator", Build_Converter_C: "Converter", Build_QuantumEncoder_C: "Quantum Encoder" };
  // what one production cycle of each recipe takes in and puts out (by recipe class), for the machine hover's
  // "why isn't it at 100%" line. Loaded once on any tab that shows machines; the Production tab refreshes it.
  let cycles = new Map(), cyclesAt = 0;
  function setCycles(list) {
    cycles = new Map(list.map(r => [r.ClassName, { ins: new Map((r.Ingredients || []).map(i => [i.Name, i.Amount])),
      outs: new Map((r.Products || []).map(i => [i.Name, i.Amount])) }]));
  }
  function loadCycles() {
    if (cycles.size || Date.now() - cyclesAt < 60000) return;
    cyclesAt = Date.now();
    getJSON("getRecipes").then(setCycles).catch(() => {});
  }
  async function pollRecipes() {
    try {
      const raw = await getJSON("getRecipes");
      setCycles(raw);
      recipes = raw.map(r => ({ name: r.Name, building: (r.ProducedIn || []).map(c => RECIPE_BUILDINGS[c]).find(Boolean),
        unlocked: r.Unlocked, alt: /^Alternate:/i.test(r.Name || ""),
        ins: (r.Ingredients || []).map(i => ({ name: i.Name, rate: i.FactoryRate })), outs: (r.Products || []).map(p => ({ name: p.Name, rate: p.FactoryRate })) }))
        .filter(r => r.building);
      if (detail()) renderDetail();
    } catch {}
  }

  const isShort = it => it.net < -Math.max(0.01, it.prod * 0.015);
  const count = groups => [...groups.values()].reduce((a, g) => a + g.n, 0);

  // the item the details and the history are about: the selected one, or the one whose machines the Machines table lists
  // (so picking one of those machines leaves them, and the tables, where they are)
  const detail = () => selected || machineTable?.rel?.item || "";
  let histItem = "";
  async function pollHistory() {
    const item = histItem = detail();
    if (!item) { chart.emptyText = "Click an item to see its history and machines."; return chart.update(null); }
    chart.emptyText = "No history yet — the server records it while it runs.";
    try {
      const range = ui.range;
      const h = await (await live(`/hist/production?mins=${range}`)).json();
      if (range !== ui.range || item !== detail()) return;   // a newer request replaced this one
      const it = h.items[item];
      const zeros = h.t.map(() => 0);
      chart.unit = unitOf(item);
      chart.update({ t: h.t, interval: h.interval, series: [
        { key: "p", name: "Produced", color: "var(--produce)", values: it ? it.p : zeros },
        { key: "c", name: "Consumed", color: "var(--consume)", values: it ? it.c : zeros },
      ] });
    } catch { /* keep the last chart */ }
  }

  // ---- render ----------------------------------------------------------------------------
  const statusPill = s => `<span class="pill" style="color:${M_STATUS[s].color};background:color-mix(in srgb, ${M_STATUS[s].color} 14%, transparent)" title="${M_STATUS[s].title}">${M_STATUS[s].label}</span>`;
  // the pill, plus what the machine is stuck on (backed-up output / missing input) when it's stopped or slow
  function statusCell(r) {
    const s = ["full", "backed", "starved", "partial"].includes(r.status) ? stuckOn(r) : null;
    if (!s) return statusPill(r.status);
    const what = s.kind === "full" ? "Output full" : "Waiting for";
    return statusPill(r.status) + `<div class="stuck" title="${what}: ${esc(s.items.map(i => i.name).join(", "))}">` +
      (r.status === "partial" ? (s.kind === "full" ? "Backed up: " : "Short: ") : "") +
      s.items.map(i => `${icon(i.name, "icon sm")}<span>${esc(i.name)}</span>`).join(" ") + `</div>`;
  }
  const rateCell = (v, name) => `${fmtRate(v)}${isFluid(name) ? ` <span class="muted u">m³</span>` : ""}`;
  const netCell = it => {
    const v = it.net, eps = Math.max(0.01, it.prod * 0.015);
    if (Math.abs(v) < eps) return `<span class="muted">0</span>`;
    return `<span style="color:${v > 0 ? "var(--ok)" : "var(--bad)"}">${v > 0 ? "+" : "−"}${fmtRate(Math.abs(v))}</span>`;
  };

  const inMode = it => ui.mode === "all" || (ui.mode === "short" && isShort(it)) || (ui.mode === "fluid" && it.fluid) || (ui.mode === "solid" && !it.fluid);
  function visibleItems() {
    const q = ui.q.trim().toLowerCase();
    return [...items.values()].filter(it =>
      inMode(it)
      && (!q || it.name.toLowerCase().includes(q)) || it.name === selected);
  }
  // what the map shows: the machines the Machines table's filters leave, of the items the Items table's do (the selected ones always)
  function onMap() {
    const its = new Set([...items.values()].filter(it => inMode(it) && itemTable.passes(it) || it.name === selected).map(it => it.name));
    return machineTable.filtered.filter(m => m.loc && (its.size === items.size || m.id === selMachine || [...m.outputs, ...m.inputs].some(x => its.has(x.name))));
  }
  function visibleMachines() {
    const q = ui.q.trim().toLowerCase();
    return machines.filter(m => m.id === selMachine || (!q || [m.building, m.recipe, ...m.outputs.map(o => o.name), ...m.inputs.map(i => i.name)].some(s => s.toLowerCase().includes(q))));
  }

  // Summary tiles double as filters: clicking a tile (or a count inside one) filters or sorts the tables below;
  // a tile whose filter is active is highlighted, and clicking it again clears it.
  const STOPPED = ["starved", "full", "nopower", "paused", "norecipe"];
  const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x));
  const bldsOf = extractor => [...new Set(machines.filter(m => m.extractor === extractor).map(m => m.building))].sort();
  const statusAct = list => ({ on: () => sameSet(ui.st, list()), run: on => { ui.st = on ? [] : list(); } });
  const bldAct = extractor => ({ on: () => ui.bld.length > 0 && sameSet(ui.bld, bldsOf(extractor)), run: on => { ui.bld = on ? [] : bldsOf(extractor); } });
  const sortAct = (key, dir) => ({ on: () => machineTable.sort.key === key && machineTable.sort.dir === dir,
                                   run: on => { machineTable.sort = on ? { key: "status", dir: 1 } : { key, dir }; } });
  const TILE_ACTS = {
    // "Machines" is a reset, so it's never shown as active
    all: { on: () => false, run: () => { ui.st = []; ui.bld = []; selected = ""; selMachine = null; itemTable.relate(); machineTable.relate(); ui.mode = "all"; } },
    production: bldAct(false), extractors: bldAct(true),
    working: statusAct(() => WORKING), partial: statusAct(() => ["partial"]), backed: statusAct(() => ["backed"]),
    stopped: statusAct(() => STOPPED),
    ...Object.fromEntries(STOPPED.map(k => [k, statusAct(() => [k])])),
    eff: sortAct("eff", 1), mw: sortAct("mw", -1),
    short: { on: () => ui.mode === "short", run: on => { ui.mode = on ? "all" : "short"; } },
  };
  function tileAction(act) {
    const a = TILE_ACTS[act]; if (!a) return;
    a.run(a.on());
    if (act === "all") machineTable.sort = { key: "status", dir: 1 };
    saveUi(); render();
    $(act === "short" ? "pItems" : "pMachines").scrollTop = 0;
  }
  const tileOn = act => TILE_ACTS[act].on() ? " on" : "";
  const tl = (act, text, title) => `<span class="tl${tileOn(act)}" data-act="${act}" title="${esc(title)}">${text}</span>`;

  function renderTiles() {
    const counts = {}; for (const k in M_STATUS) counts[k] = 0;
    machines.forEach(m => counts[m.status]++);
    const active = WORKING.reduce((a, k) => a + counts[k], 0), configured = machines.filter(m => m.status !== "norecipe" && m.status !== "paused");
    const avgEff = configured.length ? configured.reduce((a, m) => a + m.eff, 0) / configured.length : 0;
    const mw = machines.reduce((a, m) => a + m.mw, 0);
    const shorts = [...items.values()].filter(it => it.net < -Math.max(0.01, it.prod * 0.015)).length;
    const idle = STOPPED.filter(k => counts[k]).map(k => tl(k, `${counts[k]} ${M_STATUS[k].label.toLowerCase()}`, `Show only ${M_STATUS[k].label.toLowerCase()} machines`)).join(" · ");
    const tile = (act, title, body) => `<div class="tile click${tileOn(act)}" data-act="${act}" title="${esc(title)}">${body}</div>`;
    $("pTiles").innerHTML =
      tile("all", "Show all machines (clear filters)", `<div class="t-label">Machines</div><div class="t-val">${fmtNum(machines.length)}</div>
        <div class="t-sub">${tl("production", `${fmtNum(machines.filter(m => !m.extractor).length)} production`, "Show only production machines")} · ${tl("extractors", `${fmtNum(machines.filter(m => m.extractor).length)} extractors`, "Show only extractors")}</div>`) +
      tile("working", "Show machines that are running", `<div class="t-label">Working</div><div class="t-val">${fmtNum(active)} <small>${pct(active / Math.max(1, machines.length) * 100)}</small></div>
        <div class="t-sub">${tl("partial", `${counts.partial} below ${RUN_OK}% productivity`, `Show only machines below ${RUN_OK}% productivity`)}${counts.backed ? " · " + tl("backed", `${counts.backed} output full`, "Show only running machines whose output is backed up") : ""}</div>`) +
      tile("stopped", "Show machines that are stopped", `<div class="t-label">Stopped</div><div class="t-val">${fmtNum(machines.length - active)}</div><div class="t-sub">${idle || "none"}</div>`) +
      tile("eff", "Sort machines by productivity, lowest first (average of machines that have a recipe and aren't paused)",
        `<div class="t-label">Average productivity</div><div class="t-val">${pct(avgEff)}</div><div class="t-sub">${bar(avgEff / 100, "var(--s1)")}across active machines</div>`) +
      tile("mw", "Sort machines by power draw, highest first", `<div class="t-label">Power draw</div><div class="t-val">${fmtNum(mw)} <small>MW</small></div><div class="t-sub">machines and extractors</div>`) +
      tile("short", "Show only items in shortfall", `<div class="t-label">Items in shortfall</div><div class="t-val">${shorts} <small>of ${items.size}</small></div><div class="t-sub">consumed faster than produced</div>`);
    $("statsProd").innerHTML = `<span class="stat"><b>${machines.length}</b>machines</span><span class="stat" style="color:var(--ok)"${goStat("production", "working")}><b>${active}</b>working</span>` +
      `<span class="stat muted"${goStat("production", "stopped")}><b>${machines.length - active}</b>stopped</span><span class="stat"><b>${pct(avgEff)}</b>avg productivity</span>`;
  }


  // machine status views for the toolbar's Machines control (each is a set of statuses; the tiles select these too)
  const statusViews = () => {
    const sc = {}; machines.forEach(m => sc[m.status] = (sc[m.status] || 0) + 1);
    const n = list => list.reduce((a, k) => a + (sc[k] || 0), 0);
    return [
      { v: "all", label: "All", st: [], n: machines.length, title: "Every machine" },
      { v: "working", label: "Working", st: WORKING, title: "Running or partly running" },
      { v: "partial", label: M_STATUS.partial.label, st: ["partial"], dot: M_STATUS.partial.color, title: M_STATUS.partial.title },
      ...(sc.backed ? [{ v: "backed", label: M_STATUS.backed.label, st: ["backed"], dot: M_STATUS.backed.color, title: M_STATUS.backed.title }] : []),
      { v: "stopped", label: "Stopped", st: STOPPED, title: "Not producing, for any reason" },
      ...STOPPED.filter(k => sc[k]).map(k => ({ v: k, label: M_STATUS[k].label, st: [k], dot: M_STATUS[k].color, title: M_STATUS[k].title })),
    ].map(o => ({ ...o, n: o.n ?? n(o.st) }));
  };
  const seg = segControl;

  function renderChips() {
    const short = [...items.values()].filter(isShort).length;
    const modes = [{ v: "all", label: "All" }, { v: "short", label: "Shortfalls", n: short, dot: short ? "var(--bad)" : null, title: "Consumed faster than produced" },
                   { v: "solid", label: "Solids" }, { v: "fluid", label: "Fluids" }];
    setSeg($("pModes"), seg("mode", modes, o => ui.mode === o.v));
    setSeg($("pStSeg"), seg("view", statusViews(), o => sameSet(ui.st, o.st)));
    setSeg($("pRange"), seg("range", RANGES.map(([l, v]) => ({ v, label: l })), o => ui.range === o.v));

  }

  // every machine recipe that makes the item: in use (by how many machines), unlocked or still locked
  function recipeList(name) {
    const list = recipes.filter(r => r.outs.some(o => o.name === name));
    if (!list.length) return "";
    const used = new Map();
    for (const m of machines) if (m.recipe) used.set(m.recipe, (used.get(m.recipe) || 0) + 1);
    const known = list.some(r => typeof r.unlocked === "boolean");   // FRM before 1.5.5 doesn't say
    const rank = r => used.get(r.name) ? 0 : r.unlocked ? 1 : known && !r.unlocked ? 3 : 2;
    const pill = r => used.get(r.name) ? `<span class="pill" style="color:var(--ok);background:#3ecf8e22">${used.get(r.name)} in use</span>`
      : r.unlocked ? `<span class="pill" style="color:var(--info);background:#5fa8ef22">unlocked</span>`
      : known ? `<span class="pill" style="color:var(--muted);background:#8c94a122">locked</span>` : "";
    const io = l => l.map(x => `${fmtRate(x.rate)} ${esc(x.name)}`).join(" + ");
    const unl = list.filter(r => r.unlocked).length;
    return `<h3>Recipes${known ? ` <span class="muted sub">${unl} of ${list.length} unlocked</span>` : ""}</h3>
      <div class="glist">${list.sort((a, b) => rank(a) - rank(b) || a.alt - b.alt || a.name.localeCompare(b.name)).map(r => `<div class="g${known && !r.unlocked ? " muted" : ""}">${icon(r.building, "icon sm")}
        <span class="g-name">${esc(r.name)} <span class="muted">· ${esc(r.building)}</span><br><span class="muted sub">${io(r.ins) || "–"} → ${io(r.outs)} per min</span></span>
        <span class="g-val">${pill(r)}</span></div>`).join("")}</div>`;
  }

  function renderDetail() {
    const item = detail(), it = items.get(item);
    $("pDetailTitle").innerHTML = item ? `${icon(item)}<span>${esc(item)}</span>` : "Item details";
    $("pDetailTitle").closest(".p-detail").classList.toggle("none", !item);   // nothing picked: a one-line strip, the tables get the room
    if (!it) { $("pDetailBody").innerHTML = `<p class="muted">${item ? `No machine produces or consumes ${esc(item)} right now.` : "Click an item in the Items table to see where it's produced and consumed, and to highlight those machines."}</p>${item ? recipeList(item) : ""}`; return; }
    const u = unitOf(it.name);
    const lines = (g, verb) => {
      const rows = [...g.values()].sort((a, b) => b.cur - a.cur);
      if (!rows.length) return `<p class="muted">Nothing ${verb} it.</p>`;
      return `<div class="glist">${rows.map(r => `<div class="g">${icon(r.building, "icon sm")}<span class="g-name">${r.n} × ${esc(r.building)}${r.recipe && r.recipe !== it.name ? ` <span class="muted">· ${esc(r.recipe)}</span>` : ""}</span>
        <span class="g-val"><b>${fmtRate(r.cur)}</b> <span class="muted">/ ${fmtRate(r.max)} ${u}</span></span></div>`).join("")}</div>`;
    };
    $("pDetailBody").innerHTML = `
      <div class="kv"><div><span class="muted">Producing</span><b>${fmtRate(it.prod)}</b> <span class="muted">${u}</span></div>
        <div><span class="muted">Consuming</span><b>${fmtRate(it.cons)}</b> <span class="muted">${u}</span></div>
        <div><span class="muted">Net</span><b>${netCell(it)}</b> <span class="muted">${u}</span></div>
        <div><span class="muted">Capacity</span><b>${fmtRate(it.maxProd)}</b> <span class="muted">${u}</span></div></div>
      <div class="detail-lists"><div><h3>Produced by</h3>${lines(it.producers, "produces")}</div><div><h3>Consumed by</h3>${lines(it.consumers, "consumes")}</div></div>
      ${recipeList(it.name)}`;
  }

  const layerOf = m => GAME_BUILDINGS.includes(m.building) ? "b:" + m.building : "b:Other";   // its layer on the map
  function render() {
    if (!loaded) return;
    renderTiles(); renderChips();
    itemTable.render(visibleItems());
    machineTable.body.classList.toggle("focus", !!selected);
    machineTable.render(visibleMachines());
    $("pItemCount").textContent = `${itemTable.shown.length} of ${items.size}`;
    $("pItemClear").disabled = !itemTable.hasFilters();
    $("pClear").disabled = !machineTable.hasFilters();
    $("pMachCount").textContent = `${machineTable.shown.length} of ${machines.length}`;
    const byType = new Map(map.layers.filter(l => l.key.startsWith("b:")).map(l => [l.key, []]));
    const vm = onMap();
    for (const m of vm) {
      byType.get(layerOf(m)).push({ id: m.id, x: m.loc.x, y: m.loc.y, z: m.loc.z, color: M_STATUS[m.status].color, st: m.status,
        label: `${m.building}${m.recipe ? " · " + m.recipe : ""} · ${M_STATUS[m.status].label}` });
    }
    for (const [key, pts] of byType) map.setPoints(key, pts);
    // the map follows the search and the tables' filters: say so when they hide machines
    const all = machines.filter(m => m.loc).length, shown = vm.length;
    map.noteHidden(shown, all, "machines", "the search and the tables'",
      () => { ui.q = ""; $("pSearch").value = ""; ui.mode = "all"; saveUi(); itemTable.clearFilters(); machineTable.clearFilters(); render(); });
    emphasize();
    renderDetail();
    if (detail() !== histItem) pollHistory();
  }

  // on the map: the selected machine, or the machines that produce (blue) and consume (orange) the selected item, ringed;
  // and, faintly, those of the item under the mouse in the Items table
  let preview = "";
  function emphasize() {
    const rings = item => new Map(machineTable.filtered.filter(m => relation(m, item)).map(m => [m.id, relation(m, item) === "make" ? "var(--produce)" : "var(--consume)"]));
    const em = selMachine ? new Map([[selMachine, "#fa9549"]]) : selected && rings(selected);
    map.setEmphasis(em, preview && preview !== selected && rings(preview));
    map.setNetFocus(selMachine || selected ? NetFocus.buildings(em ? [...em.keys()] : []) : null);
  }
  const byId = id => machines.find(m => m.id === id);
  function setPreview(item) { if (item !== preview) { preview = item; emphasize(); } }
  // one thing is selected at a time: an item (its details, history and machines), a machine, or nothing
  function select(kind, id) {
    selected = kind === "item" ? id : ""; selMachine = kind === "machine" ? id : null;
    // the other table lists what goes with it: an item's producers and consumers, a machine's inputs and outputs
    const n = (k, noun) => { const c = machineTable.filtered.filter(m => relation(m, id) === k).length; return ` <span class="key ${k}"></span>${c} ${noun}${c === 1 ? "" : "s"}`; };
    if (selected) machineTable.relate({ item: id, test: m => relation(m, id), html: () => `${icon(id, "icon sm")}<b>${esc(id)}</b>${n("make", "producer")}${n("use", "consumer")}` });   // (the name first: it's what's left when there's little room)
    else if (selMachine) { const m = byId(id); itemTable.relate({ test: r => relation(byId(id) || m, r.name), html: `${icon(m.building, "icon sm")}<b>${esc(m.building)}</b>${m.recipe ? ` <span class="muted">${esc(m.recipe)}</span>` : ""}` }); }
    else { itemTable.relate(); machineTable.relate(); }
    render();
  }
  function pick(kind, id, fromMap = false) {
    tap(kind + " " + id, { on: () => (kind === "item" ? selected : selMachine) === id, clear: () => select(null), frame: () => map.fitEmphasis(),
      pick: () => { select(kind, id); if (fromMap) machineTable.reveal(m => m.id === id); } });
  }

  // machine hover: a clear title (building, recipe, status) and labelled rows. Extractors also say what they took out
  // lately (server.py averages each one over the last 10 / 60 minutes), the most they can at this clock, what's unused,
  // and the node's purity (worked out from the max rate) with what it would give at 250%.
  const EXTRACT_BASE = { "Miner Mk.1": 60, "Miner Mk.2": 120, "Miner Mk.3": 240, "Oil Extractor": 120 };   // per min at 100% on a normal node
  const PURITY = { 0.5: "Impure", 1: "Normal", 2: "Pure" };
  const popRow = Pop.row;
  const perMin = (v, name) => v == null ? "–" : `${fmtRate(v)} <small>${unitOf(name)}</small>`;
  // Why a machine isn't at 100%: is its output backed up, or which input is it waiting for? Read from its buffers:
  // an output that can't fit another cycle's worth = blocked; an input holding less than one cycle needs = starved.
  // Productivity is the game's moving average, so a machine that just recovered still reads low for a while.
  const SLOOP_SLOTS = { Constructor: 1, Smelter: 1, Assembler: 2, Foundry: 2, Refinery: 2, Converter: 2, Manufacturer: 4, Blender: 4, "Particle Accelerator": 4, "Quantum Encoder": 4 };
  // FRM reports one stack's capacity for fluids (50 m³), but the Quantum Encoder's input and output fluid
  // buffers hold 100 m³ each; its grouped inventory can therefore report 100 against MaxAmount 50.
  const FLUID_BUFFER_M3 = { "Quantum Encoder": 100 };
  const bufferCap = (m, i) => !i ? 0 : isFluid(i.Name) ? Math.max(i.MaxAmount || 0, FLUID_BUFFER_M3[m.building] || 0) : (i.MaxAmount || 0);
  function backedOutputs(m) {
    const cyc = cycles.get(m.recipeCls), boost = 1 + (m.sloops || 0) / (SLOOP_SLOTS[m.building] || 1);
    return m.outputs.filter(o => {
      const b = m.inv.out.find(i => i.Name === o.name), n = b?.Amount || 0, cap = bufferCap(m, b), per = (cyc?.outs.get(o.name) || 0) * boost;
      return cap > 0 && (n >= cap * 0.8 || (per && n + per > cap));
    });
  }
  // What a stopped / slow machine is stuck on: { kind: "full", items: [backed-up outputs] }, { kind: "starved", items: [short inputs] },
  // or null. Used by the map hover and the machines table's Status cell.
  function stuckOn(m) {
    if (m.status === "norecipe" || m.status === "paused" || m.status === "nopower" || m.eff >= 99.5) return null;
    const cyc = cycles.get(m.recipeCls);
    const have = (list, name) => list.find(i => i.Name === name);
    // output first: a backed-up machine stops taking input, so its inputs look full
    const backed = backedOutputs(m);
    if (backed.length) return { kind: "full", items: backed };
    // starved: under two cycles' worth in the buffer (nearly empty when the recipe isn't known)
    const starved = m.extractor ? [] : m.inputs.filter(i => {
      const b = have(m.inv.in, i.name), n = b?.Amount || 0, cap = bufferCap(m, b), per = cyc?.ins.get(i.name) || 0;
      return per ? n < per * 2 : n < cap * 0.1;
    });
    return starved.length ? { kind: "starved", items: starved } : null;
  }
  function whyPop(m) {
    if (m.status === "nopower") return Pop.powerWhy({ CircuitID: m.circuitId, FuseTriggered: m.fuse }, true);
    if (m.status === "norecipe" || m.status === "paused" || m.eff >= 99.5) return "";
    const lost = o => Pop.short(o.cur, o.max, unitOf(o.name)), s = stuckOn(m);
    if (s?.kind === "full") return Pop.why("info", `Output full: ${s.items.map(o => esc(o.name)).join(", ")}${lost(s.items[0])}`);
    if (s?.kind === "starved") return Pop.why("serious", `Starved: ${s.items.map(i => esc(i.name) + lost(i)).join(", ")}`);
    return m.outputs[0] ? Pop.why("muted", `Catching up, buffers OK${lost(m.outputs[0])}`) : "";
  }
  const popHead = (m, st = M_STATUS[m.status]) => Pop.head(m.building, { id: shortId(m.id), sub: m.recipe ? esc(m.recipe) : "no recipe", status: st.label, color: st.color });
  function machinePop(m) {
    const st = M_STATUS[m.status], out = m.outputs[0];
    let html = popHead(m) + whyPop(m);
    if (m.extractor && out) {
      const h = extHist[m.id], base = EXTRACT_BASE[m.building], clock = m.clock || 100;
      const lately = h?.m10 ?? out.cur, unused = Math.max(0, out.max - lately);
      const purity = base ? PURITY[Math.round(out.max / (clock / 100) / base * 2) / 2] : null;
      html += popSection(`Extracting ${out.name}`) +
        // FRM's current rate is the game's productivity average, so it lags: a stopped extractor reads 0 now
        popRow("Right now", WORKING.includes(m.status) ? perMin(out.cur, out.name) : `0 <small>${unitOf(out.name)} · ${st.label.toLowerCase()}</small>`) +
        popRow("Last 10 min", h?.m10 != null ? perMin(h.m10, out.name) : `<span class="muted">collecting…</span>`) +
        popRow(h && h.mins < 55 ? `Last ${Math.max(1, Math.round(h.mins))} min` : "Last hour", h?.m60 != null ? perMin(h.m60, out.name) : `<span class="muted">collecting…</span>`) +
        popRow(`Max at ${pct(clock)} clock`, perMin(out.max, out.name)) +
        popRow("Unused", `${perMin(unused, out.name)} <small>(${pct(out.max ? lately / out.max * 100 : 0)} used)</small>`, unused > 0.05 ? "mp-hi" : "");
      if (purity || base) html += popSection("Node") + (purity ? popRow("Purity", purity) : "") +
        (clock < 250 ? popRow("At 250% clock", perMin(out.max / clock * 250, out.name)) : "");
    } else {
      if (m.outputs.length) html += popSection("Produces (now / max)") + m.outputs.map(o => popRow(`${icon(o.name, "icon sm")}${esc(o.name)}`, `${fmtRate(o.cur)} / ${perMin(o.max, o.name)}`)).join("");
      if (m.inputs.length) html += popSection("Consumes (now / max)") + m.inputs.map(i => popRow(`${icon(i.name, "icon sm")}${esc(i.name)}`, `${fmtRate(i.cur)} / ${perMin(i.max, i.name)}`)).join("");
    }
    html += popSection("Machine") + popRow("Productivity", pct(m.eff)) + Pop.grid(m.circuitId) +
      popRow("Clock", `${pct(m.clock)}${m.shards ? ` <small>· ${m.shards} shard${m.shards > 1 ? "s" : ""}</small>` : ""}${m.sloops ? ` <small>· ${m.sloops} Somersloop${m.sloops > 1 ? "s" : ""}</small>` : ""}`) +
      popRow("Power", `${fmtNum(m.mw, 1)} <small>of ${fmtNum(m.maxMw, 1)} MW</small>`);
    const held = [...m.inv.in, ...m.inv.out].filter(i => i.Amount > 0);
    if (held.length) html += popSection("Holding") + held.map(i => { const fluid = isFluid(i.Name), cap = bufferCap(m, i);
      return popRow(`${icon(i.Name, "icon sm")}${esc(i.Name)}`, `${fmtNum(i.Amount, fluid ? 1 : 0)}${cap ? ` <small>/ ${fmtNum(cap)}${fluid ? " m³" : ""}</small>` : fluid ? " <small>m³</small>" : ""}`); }).join("");
    return html + Pop.where(m.loc);
  }
  let extHist = {};
  async function pollExtractors() { try { extHist = await (await live("/hist/extractors")).json(); } catch {} }

  // ---- markup + events -----------------------------------------------------------------------
  function init() {
    root.innerHTML = `<div class="mt-left">
      <div class="toolbar">
        <span><input class="f-input search" id="pSearch" placeholder="Search items, recipes, buildings…" value="${esc(ui.q)}">${CLEAR_X}</span>
        <div class="seg-group"><span class="lbl">Items</span><span id="pModes"></span></div>
        <div class="seg-group"><span class="lbl">Machines</span><span id="pStSeg"></span></div>
        <div class="seg-group right"><span class="lbl">History</span><span id="pRange"></span></div>
      </div>
      <div class="tiles compact" id="pTiles"></div>
      <!-- left: items, machines, item details; right: the map (same place and size on every tab) -->
      <div class="pgrid">
        <div class="pcol">
          <section class="card p-items"><div class="card-head"><h2>Items</h2><span class="hint" id="pItemCount"></span>
            <span class="hint">per minute, fluids in m³</span>
            <button class="b clear" id="pItemClear">Clear filters</button></div>
            <div class="table-wrap dtw" id="pItems"></div></section>
          <section class="card p-mach"><div class="card-head"><h2>Machines</h2><span class="hint" id="pMachCount"></span>
              <button class="b clear" id="pClear">Clear filters</button></div>
            <div class="table-wrap dtw tall" id="pMachines"></div></section>
          <section class="card p-detail"><div class="card-head"><h2 id="pDetailTitle" class="with-icon"></h2></div>
            <div class="detail-grid"><div id="pChart"></div><div id="pDetailBody"></div></div></section>
        </div>
      </div></div>
      <section class="card map-panel p-map"><div id="pMap"></div></section>`;

    itemTable = new DataTable($("pItems"), [
      { key: "name", label: "Item", minW: 140, val: r => r.name, cell: r => `<span class="with-icon">${icon(r.name)}${esc(r.name)}</span>`,
        filter: { value: r => r.name, noun: "items", get: () => ui.items, set: v => { ui.items = v; saveUi(); },
                  all: () => gameItems.map(i => ({ value: i.name, label: icon(i.name, "icon sm") + esc(i.name), group: i.kind === "fluid" ? "Fluids" : "Solids" })) } },
      { key: "prod", label: "Producing", minW: 96, title: "Produced per minute right now, by all machines", num: true, val: r => r.prod, cell: r => rateCell(r.prod, r.name) },
      { key: "cons", label: "Consuming", minW: 100, title: "Consumed per minute right now, by machines and generators (fuel, water)", num: true, val: r => r.cons, cell: r => rateCell(r.cons, r.name) },
      { key: "net", label: "Net", minW: 58,
        filter: { value: r => r.net < -Math.max(0.01, r.prod * 0.015) ? "Shortfall" : r.net > Math.max(0.01, r.prod * 0.015) ? "Surplus" : "Balanced", noun: "",
                  all: () => ["Shortfall", "Balanced", "Surplus"].map(value => ({ value })) }, title: "Producing − consuming, per minute (red = consumed faster than produced)", num: true, val: r => r.net, cell: netCell },
      { key: "cap", label: "Capacity", minW: 86, title: "What the machines producing it could produce per minute at 100% productivity; underneath, how much of that is in use", num: true,
        val: r => r.maxProd, cell: r => r.maxProd ? `${rateCell(r.maxProd, r.name)}<br><span class="muted sub">${pct(r.prod / r.maxProd * 100)} in use</span>` : `<span class="muted">–</span>` },
      { key: "np", label: "Producers", minW: 90, filter: { value: r => count(r.producers) ? "Made" : "Not made", noun: "", all: () => [{ value: "Made", label: "Produced" }, { value: "Not made", label: "Not produced" }] }, title: "Number of machines producing it", num: true, val: r => count(r.producers), cell: r => count(r.producers) || `<span class="muted">0</span>` },
      { key: "nc", label: "Consumers", minW: 94, filter: { value: r => count(r.consumers) ? "Used" : "Not used", noun: "", all: () => [{ value: "Used", label: "Consumed" }, { value: "Not used", label: "Not consumed" }] }, title: "Number of machines and generators consuming it", num: true, val: r => count(r.consumers), cell: r => count(r.consumers) || `<span class="muted">0</span>` },
    ], { sortKey: "prod", dir: -1, storeKey: "pt.itemSort", onFilter: () => render(), key: r => r.name, isSel: r => r.name === selected,
         rowAttrs: r => { const m = selMachine && byId(selMachine), rel = m && relation(m, r.name); return `data-item="${esc(r.name)}" class="${r.name === selected ? "sel" : ""}${rel ? " rel-" + rel : ""}"`; } });

    machineTable = new DataTable($("pMachines"), [
      { key: "building", label: "Building", minW: 128, val: r => r.building,
        filter: { value: r => r.building, noun: "buildings", get: () => ui.bld, set: v => { ui.bld = v; saveUi(); },
                  all: () => [...new Set([...GAME_BUILDINGS, ...machines.map(m => m.building)])].map(b => ({ value: b, label: icon(b, "icon sm") + esc(b) })) }, cell: r => `<span class="with-icon">${icon(r.building)}<span>${esc(r.building)}<br><span class="muted sub">${esc(shortId(r.id))}</span></span></span>` },
      { key: "recipe", label: "Recipe", minW: 96, filter: { value: r => r.recipe || "No recipe", noun: "recipes" }, val: r => r.recipe,
        cell: r => r.recipe ? `<span class="with-icon recipe">${icon(r.outputs[0]?.name, "icon sm")}<span>${esc(r.recipe)}</span></span>` : `<span class="muted">–</span>` },
      { key: "status", label: "Status", minW: 96,
        filter: { value: r => r.status, noun: "statuses", get: () => ui.st, set: v => { ui.st = v; saveUi(); },
                  all: () => Object.entries(M_STATUS).map(([k, v]) => ({ value: k, label: `<i class="sw" style="background:${v.color}"></i> ${esc(v.label)}` })) },
        val: r => Object.keys(M_STATUS).indexOf(r.status), cell: statusCell, tip: r => whyPop(r) && popHead(r) + whyPop(r) },
      { key: "eff", label: "Productivity", fitContent: true, minW: 104,
        filter: { value: r => r.eff >= 90 ? "90–100%" : r.eff >= 50 ? "50–89%" : r.eff > 0 ? "1–49%" : "0%", noun: "",
                  all: () => ["90–100%", "50–89%", "1–49%", "0%"].map(value => ({ value })) }, num: true, val: r => r.eff, cell: r => `<span class="cell-split">${bar(r.eff / 100, "var(--s1)")}<span>${pct(r.eff)}</span></span>` },
      { key: "in", label: "Input /min", filter: { value: r => r.inputs.map(o => o.name), noun: "inputs", label: v => icon(v, "icon sm") + esc(v) }, val: r => r.inputs[0]?.cur || 0, num: true,
        cell: r => r.inputs.map(o => `<div class="io">${fmtRate(o.cur)} <span class="muted">/ ${fmtRate(o.max)}</span> ${icon(o.name, "icon sm")}<span class="muted">${esc(o.name)}</span></div>`).join("") || `<span class="muted">–</span>` },
      { key: "out", label: "Output /min", filter: { value: r => r.outputs.map(o => o.name), noun: "outputs", label: v => icon(v, "icon sm") + esc(v) }, title: "Now / at 100% productivity", val: r => r.outputs[0]?.cur || 0, num: true,
        cell: r => r.outputs.map(o => `<div class="io">${fmtRate(o.cur)} <span class="muted">/ ${fmtRate(o.max)}</span> ${icon(o.name, "icon sm")}<span class="muted">${esc(o.name)}</span></div>`).join("") || `<span class="muted">–</span>` },
      { key: "clock", label: "Clock", minW: 62, filter: { value: r => pct(r.clock), noun: "" }, num: true, title: "Clock speed · power shards · Somersloops", val: r => r.clock,
        cell: r => `${pct(r.clock)}${r.shards ? `<br><span class="muted sub" title="Power shards">◆${r.shards}</span>` : ""}${r.sloops ? ` <span class="muted sub" title="Somersloops">✦${r.sloops}</span>` : ""}` },
      { key: "mw", label: "MW", minW: 58, num: true, title: "Power draw now (max)", val: r => r.mw, cell: r => `${fmtNum(r.mw, 1)}<br><span class="muted sub">max ${fmtNum(r.maxMw, 1)}</span>` },
    ], { sortKey: "status", storeKey: "pt.machSort", virtual: true, onFilter: () => render(), isSel: r => r.id === selMachine, rowAttrs: r => `data-mid="${esc(r.id)}" class="${r.id === selMachine ? "sel" : ""}${relation(r) ? " rel-" + relation(r) : ""}"` });



    chart = new LineChart($("pChart"), { height: 150, fill: true });
    map = new MapView($("pMap"), {
      // one layer per machine type (with its icon) so the dropdown can show/hide each; markers stay coloured by status
      storeKey: "pt.map2", layerMenu: true, logistics: b => b.p,   // belts and pipes on production lines
      world: { replaces: ["machines"], on: l => l.group === "Belts" || l.group === "Pipes" },   // its machines (per type) instead of the shared dots
      layers: [...GAME_BUILDINGS, "Other"].map(b => ({ key: "b:" + b, group: "Machines", label: b, color: "var(--ok)", size: 4, legend: "machines", swatchHtml: b === "Other" ? "" : icon(b, "icon sm") })),
      tooltip: p => { const m = machines.find(x => x.id === p.id); return m ? machinePop(m) : ""; },
      onHover: p => machineTable.highlight(p && (r => r.id === p.id)),
      onClick: p => { if (!p) { if (selected || selMachine) select(null); } else if (machines.some(m => m.id === p.id)) return pick("machine", p.id, true), true; },   // empty map: nothing; a machine: its row, on this map or not (a filter hides it)
    });

    $("pSearch").addEventListener("input", e => { ui.q = e.target.value; saveUi(); render(); });
    $("pTiles").addEventListener("click", e => { const t = e.target.closest("[data-act]"); if (t) tileAction(t.dataset.act); });
    root.addEventListener("click", e => {
      const c = e.target.closest("[data-g]");
      if (c) {
        const g = c.dataset.g, v = c.dataset.v;
        if (g === "mode") ui.mode = v;
        else if (g === "range") { ui.range = +v; pollHistory(); }
        else if (g === "view") ui.st = [...statusViews().find(o => o.v === v).st];
        saveUi(); render(); return;
      }
      if (e.target.closest("#pClear")) { machineTable.clearFilters(); return; }
      if (e.target.closest("#pItemClear")) { itemTable.clearFilters(); return; }
    });
    onPick(root, "tr[data-item], tr[data-mid]", ({ dataset: d }) => d.item ? pick("item", d.item) : pick("machine", d.mid));
    // hover an item: its machines on the map; hover a machine: its marker (whose card says all about it)
    $("pItems").addEventListener("mousemove", e => setPreview(e.target.closest("tr[data-item]")?.dataset.item || ""));
    onLeave($("pItems"), () => setPreview(""));
    $("pMachines").addEventListener("mousemove", e => map.highlight(e.target.closest("tr[data-mid]")?.dataset.mid || null));
    onLeave($("pMachines"), () => map.highlight(null));
  }

  const link = { map: () => map, filter: tileAction, ready: () => loaded,   // (its filters are the tiles')
    reset() { TILE_ACTS.all.run(); ui.q = ""; $("pSearch").value = ""; itemTable.clearFilters(); machineTable.clearFilters(); },
    target: () => onMap().map(m => ({ ...worldToImg(m.loc.x, m.loc.y), layer: layerOf(m) })) };
  return {
    link, snapshot, isShort, M_STATUS, WORKING, fuelPicker, machinePop, RECIPE_BUILDINGS, pollExtractors, machine: byId,   // the Overview map uses the same machine hover
    show() {
      if (!itemTable) init();
      pollHistory();
      timer = timer || every(poll, POLL_MS);
      if (!this.histTimer) { pollExtractors(); this.histTimer = every(() => { pollHistory(); pollExtractors(); }, 15000); }
      if (!recipeTimer) { pollRecipes(); recipeTimer = every(pollRecipes, 300000); }   // unlocks change rarely
      return poll();
    },
    hide() { stopPoll(timer); stopPoll(this.histTimer); stopPoll(recipeTimer); timer = this.histTimer = recipeTimer = null; },
  };
})();
