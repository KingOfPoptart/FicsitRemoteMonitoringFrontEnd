// Vehicles tab: table, filters and vehicle / transport map data shared with the other maps.
"use strict";

const Vehicles = (() => {
  const root = $("tab-vehicles");
  const POLL_MS = 1000;
  const TYPES = {   // order = filter order; size/shape for map markers; slots = inventory slots (wiki)
    "Factory Cart": { shape: "arrow", size: 7, slots: 1 },
    "Tractor":      { shape: "arrow", size: 8, slots: 25 },
    "Truck":        { shape: "arrow", size: 10, slots: 48 },
    "Fluid Truck":  { shape: "arrow", size: 10, tankM3: 3200 },
    "Explorer":     { shape: "arrow", size: 8, slots: 12 },
    "Cyber Wagon":  { shape: "arrow", size: 8, slots: 1 },
    "Train":        { shape: "train", size: 9 },
    "Drone":        { shape: "drone", size: 8, slots: 9 },
  };
  const typeOf = cls =>
    /Golfcart/i.test(cls) ? "Factory Cart" : /Tractor/i.test(cls) ? "Tractor" :
    /FluidTruck/i.test(cls) ? "Fluid Truck" : /Truck/i.test(cls) ? "Truck" :
    /Explorer/i.test(cls) ? "Explorer" : /Cyber|Testa/i.test(cls) ? "Cyber Wagon" : "Factory Cart";   // Cyber Wagon's class is Testa_BP_WB_C

  const STATUS = ["moving", "docking", "stopped", "driven", "error"];
  const STATUS_LABEL = { error: "Error", driven: "Driven", moving: "Moving", docking: "Docking", stopped: "Stopped" };
  const STATUS_ORDER = { error: 0, driven: 1, moving: 2, docking: 3, stopped: 4 };
  const STATUS_COLOR = { moving: "#5fcf80", docking: "#5fa8ef", stopped: "#c5cad3", driven: "#c39cf7", error: "#ef5f5f" };
  // station squares use colors no vehicle status uses
  // map palette: green/yellow/orange/blue/red are status (machines, vehicles); each other system has one hue —
  // roads white (truck stations white squares on them), cart paths tan, rail + train stations lavender, drones light pink (pale enough not to read as the red error status)
  const STATION_COLOR = { truck: "#f4f4f4", train: "#c39cf7", drone: "#f9a8d4" };
  const PATH_COLOR = { vehicle: "rgba(240,244,250,.85)", cart: "#d8b48a" };

  // ---- state ----------------------------------------------------------------
  let vehicles = [];
  let truckStations = [], trainStations = [], dronePorts = [], paths = [], rails = [];
  const stationStatus = { truck: "loading", train: "loading", drone: "loading" };
  const stationListeners = new Set();
  const motion = new Map();   // id -> {fx,fy,tx,ty,frot,trot,t0}  (image px, canvas angle deg)
  const history = new Map();  // id -> recent world positions [{t,x,y,z}]
  let hoverId = null, followId = null, pendingSelection = null;
  let sort = { key: "type", dir: 1 };   // type never changes, and ties fall back to vehicle ID, so rows stay put
  let hasSpeed = false;       // patched FRM reports autopilot speed (LocationSource field present)
  const layers = new Proxy({}, { get: (_, k) => vmap.isOn(k) });   // map layer toggles (state lives in the shared map)

  const MULTI_KEYS = ["type", "status", "fuel", "next", "route", "near", "cargo"];
  const DEFAULT_FILTERS = { id: "", type: [], status: [], speed: "", fuel: [], next: [], route: [], routeMode: "any", cargo: [], cargoMode: "any", fill: "", near: [], auto: "" };
  const freshFilters = () => ({ ...DEFAULT_FILTERS, ...Object.fromEntries(MULTI_KEYS.map(k => [k, []])) });
  let filters = loadFilters();

  const idNum = v => +String(v.id).replace(/^.*_/, "") || 0;

  function loadFilters() {
    try {
      const f = { ...freshFilters(), ...JSON.parse(localStorage.getItem("vt.filters2") || "{}") };
      const legacyCargo = { loaded: "__loaded", empty: "__empty" };   // older saves stored single values
      if (typeof f.cargo === "string") f.cargo = f.cargo ? [legacyCargo[f.cargo] || f.cargo.replace(/^item:/, "")] : [];
      if (f.speed === "unknown") f.speed = "";
      for (const k of MULTI_KEYS) if (!Array.isArray(f[k])) f[k] = f[k] && typeof f[k] === "string" && k !== "route" ? [f[k]] : [];
      f.fuel = f.fuel.filter(x => !["__electric", "__no_fuel", "__unknown"].includes(x));
      return f;
    } catch { return freshFilters(); }
  }
  function saveFilters() { try { localStorage.setItem("vt.filters2", JSON.stringify(filters)); } catch {} }

  // ---- normalization ----------------------------------------------------------
  // FRM rotation: 0..360, 0 = north (= Unreal yaw + 90). Canvas angle: 0 = +X (east), clockwise.
  const headingToCanvas = r => (r || 0) - 90;

  // "moving" when speed is known; else travelled > 2 m within the last 10 s
  const MOVE_WINDOW_MS = 10000, MOVE_MIN_CM = 200;
  function travelled(id, l) {
    const now = Date.now(), h = history.get(id) || [];
    h.push({ t: now, x: l.x, y: l.y, z: l.z });
    while (h.length && now - h[0].t > MOVE_WINDOW_MS) h.shift();
    history.set(id, h);
    return Math.max(...h.map(p => Math.hypot(l.x - p.x, l.y - p.y, l.z - p.z)));
  }

  function fromWheeled(c) {
    const dist = travelled(c.ID, c.location);
    const speed = "LocationSource" in c ? Math.abs(c.ForwardSpeed) : null;
    const isMoving = speed !== null ? speed > 1 : dist > MOVE_MIN_CM;
    const status = c.Driver ? "driven" : (c.AutoPilotStatus && c.AutoPilotStatus !== "None") ? "error"
                 : c.IsCurrentlyDocking ? "docking" : isMoving ? "moving" : "stopped";
    const inv = (c.Inventory || []).filter(i => i.Amount > 0);
    const type = typeOf(c.ClassName), tank = TYPES[type].tankM3;
    // Fluids are usually stored in liters internally; treat amounts that can't fit the tank in m³ as liters
    const m3 = i => i.Amount > tank || (i.MaxAmount || 0) > 50000 ? i.Amount / 1000 : i.Amount;
    // Solid cargo: FRM groups items and reports MaxAmount = one stack, so fill = stacks used / slots
    const stacks = tank ? 0 : inv.reduce((a, i) => a + i.Amount / (i.MaxAmount || i.Amount), 0);
    return {
      id: c.ID, type, golden: /Gold/i.test(c.ClassName), name: c.Name, status, error: c.AutoPilotStatus, speed,
      route: Array.isArray(c.Route) ? c.Route.map(w => ({ name: w.Name, next: w.IsNextStop })) : null,
      nextStop: c.NextStop || "", autopilot: !!c.Autopilot, driver: c.Driver || "", pathName: c.PathName || "",
      fuel: (c.FuelInventory || []).filter(i => i.Amount > 0), fuelUse: c.FuelConsumption, hasFuel: c.HasFuel,
      items: inv.map(i => tank ? { name: i.Name, amount: m3(i), unit: "m³" } : itemOf(i.Name, i.Amount)),
      fill: Math.min(1, tank ? inv.reduce((a, i) => a + m3(i), 0) / tank : stacks / TYPES[type].slots),
      loc: c.location, rot: headingToCanvas(c.location.rotation), rail: false,
    };
  }

  // FRM's self-driving / path error codes -> words ("SDLE_StationUnreachable" -> "Station unreachable")
  const trainErr = code => !code || /_NoError$/.test(code) ? "" :
    code.replace(/^[A-Z]+_/, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/^./, c => c.toUpperCase());
  function fromTrain(t) {
    const id = t.ID || "Train_" + t.Name;
    // a self-driving train can be stuck with an autopilot / pathing error (no route, station unreachable, no power…)
    const autoErr = t.Status === "Self-Driving" ? trainErr(t.SelfDriving) || trainErr(t.Path) : "";
    const dist = travelled(id, t.location);
    const speed = typeof t.ForwardSpeed === "number" ? Math.abs(t.ForwardSpeed) : null;
    const isMoving = (speed !== null && speed > 1) || dist > MOVE_MIN_CM;
    const status = t.Derailed || t.Status === "Derailed" || autoErr ? "error"
                 : t.Status === "Manual Driving" ? "driven"
                 : t.Docking && t.Docking !== "TDS_None" ? "docking"
                 : isMoving ? "moving" : "stopped";
    const stops = (t.TimeTable || []).map((s, i) => ({ name: s.StationName, next: i === t.TimeTableIndex }));
    const grouped = {};
    for (const car of t.Vehicles || []) for (const i of car.Inventory || []) if (i.Amount > 0) grouped[i.Name] = (grouped[i.Name] || 0) + i.Amount;
    const cars = t.Vehicles || [];
    const locos = cars.filter(c => /Locomotive/i.test(c.ClassName)).length;
    return {
      id, type: "Train", name: t.Name, status, error: t.Derailed ? "Derailed" : autoErr || t.Status, speed, derailed: !!t.Derailed,
      errCode: `${t.SelfDriving || ""} ${t.Path || ""}`,
      consist: cars.length ? `${locos} loco${locos === 1 ? "" : "s"}+${cars.length - locos} car${cars.length - locos === 1 ? "" : "s"}` : "",
      route: stops, nextStop: stops.find(s => s.next)?.name || t.TrainStation || "",
      autopilot: t.Status === "Self-Driving", driver: t.Status === "Manual Driving" ? "(manual)" : "",
      mass: t.TotalMass, payload: t.PayloadMass, maxPayload: t.MaxPayloadMass, power: t.PowerInfo, cars: cars.length, trainStatus: t.Status,
      items: Object.entries(grouped).map(([name, amount]) => itemOf(name, amount)),
      fill: t.MaxPayloadMass ? t.PayloadMass / t.MaxPayloadMass : 0,
      loc: t.location, rot: headingToCanvas(t.location.rotation), rail: true,
    };
  }

  // Drones: status comes from the home port; cargo needs the patched FRM (Inventory on getDrone)
  // port states while the drone itself isn't flying (speed ~0); a flying drone is always "moving"
  const DRONE_STATUS = { "En Route": "docking", "Taking Off": "docking", "Docking": "docking", "Docked": "stopped",
                         "Loading": "docking", "Unloading": "docking", "Not Enough Fuel": "error", "Cannot Unload": "error" };
  function fromDrone(d) {
    const id = d.ID || "Drone_" + d.HomeStation;
    travelled(id, d.location);
    const port = dronePorts.find(p => p.Name === d.HomeStation);
    const portStatus = port?.DroneStatus || "";
    const speed = typeof d.FlyingSpeed === "number" ? d.FlyingSpeed : null;
    const flying = speed > 1;
    // A drone idle at its nearest home port has a full buffer, not an unloading error.
    const homeD = port?.location && d.location ? Math.hypot(d.location.x - port.location.x, d.location.y - port.location.y) : Infinity;
    const atHome = !flying && homeD < 2500 && nearestStation({ air: true, loc: d.location }).name === port.Name;
    let status = portStatus === "Cannot Unload" && atHome ? "stopped" : DRONE_STATUS[portStatus] === "error" ? "error" : flying ? "moving" : DRONE_STATUS[portStatus] || "stopped";
    const dest = d.CurrentDestination && d.CurrentDestination !== "No Destination" ? d.CurrentDestination : "";
    const stops = [d.HomeStation, d.HasPairedStation ? d.PairedStation : null].filter(Boolean);
    const inv = (d.Inventory || []).filter(i => i.Amount > 0);
    return {
      id, type: "Drone", name: d.Name, status, error: portStatus, speed, home: d.HomeStation, dest,
      route: stops.map(s => ({ name: s, next: s === dest })), nextStop: dest,
      autopilot: true, driver: "",
      items: inv.map(i => itemOf(i.Name, i.Amount)),
      fill: Math.min(1, inv.reduce((a, i) => a + i.Amount / (i.MaxAmount || i.Amount), 0) / TYPES.Drone.slots),
      loc: d.location, rot: headingToCanvas(d.location.rotation), rail: false, air: true,
    };
  }

  // fluids (by the game's item list) are shown in m³
  const itemOf = (name, amount) => fluidSet.has(name) ? { name, amount, unit: "m³" } : { name, amount };

  function nearestStation(v) {
    let best = null, bd = Infinity;
    for (const s of v.rail ? trainStations : v.air ? dronePorts : truckStations) {
      const d = Math.hypot(s.location.x - v.loc.x, s.location.y - v.loc.y);
      if (d < bd) { bd = d; best = s; }
    }
    return best ? { name: best.Name, dist: bd / 100 } : { name: "", dist: Infinity };
  }
  const atStation = (v, s) => v.loc && s.location && Math.hypot(v.loc.x - s.location.x, v.loc.y - s.location.y) < 2500;
  const cargoItemText = i => i.unit ? `${i.name} ${Math.round(i.amount).toLocaleString()} ${i.unit}` : `${i.name} ×${i.amount}`;
  const cargoText = v => v.items.map(cargoItemText).join(", ");
  const fillBucket = v => v.fill <= 0 ? "empty" : v.fill >= 0.999 ? "full" : "partial";

  // ---- columns: sort value, cell, and the filter that lives under the header ----------
  // vehicle images from satisfactory.wiki.gg (downloaded to ./img)
  const TYPE_IMG = { "Factory Cart": "factory-cart", "Tractor": "tractor", "Truck": "truck", "Fluid Truck": "fluid-truck", "Explorer": "explorer",
                     "Cyber Wagon": "cyber-wagon", "Train": "train", "Drone": "drone" };
  const typeImg = (type, golden) => `<img class="vimg" src="/img/${golden ? "golden-factory-cart" : TYPE_IMG[type] || "factory-cart"}.png" alt="">`;
  const uniq = arr => [...new Set(arr.filter(Boolean))].sort((a, b) => a.localeCompare(b));
  // every item in the game (items.json, extracted from the game's CommunityResources/Docs/en-US.json);
  // items not on any vehicle right now are dimmed but still selectable
  function cargoOptions() {
    const onboard = new Set(vehicles.flatMap(v => v.items.map(i => i.name)));
    const known = new Map(gameItems.map(i => [i.name, i.kind]));
    for (const n of onboard) if (!known.has(n)) known.set(n, "solid");   // modded items etc.
    const opt = (name, kind) => ({ value: name, label: esc(name), group: kind === "fluid" ? "Fluids" : "Items", dim: !onboard.has(name) });
    const all = [...known].map(([n, k]) => opt(n, k)).sort((a, b) => a.value.localeCompare(b.value));
    return [{ value: "__loaded", label: "Loaded (any cargo)", group: "" }, { value: "__empty", label: "Empty", group: "" },
            ...all.filter(o => o.group === "Items"), ...all.filter(o => o.group === "Fluids")];
  }

  // one station list shared by the Next stop, Route and Nearest station filters
  function stationOptions() {
    return uniq([...vehicles.flatMap(v => [v.nextStop, ...(v.route || []).map(w => w.name)]),
                 ...truckStations.map(s => s.Name), ...trainStations.map(s => s.Name), ...dronePorts.map(s => s.Name)])
      .map(s => ({ value: s, label: esc(s) }));
  }
  const textMatch = (hay, q) => q.toLowerCase().split(/\s+/).filter(Boolean).every(t => hay.toLowerCase().includes(t));
  function vehicleName(v) {
    const name = (v.name || "").trim();
    if (name && !/^(Factory Cart™?|Golden Factory Cart™?|Tractor|Truck|Fluid Truck|Explorer|Cyber Wagon|Train|Drone)$/.test(name)) return name;
    if (v.type === "Drone" && v.home && v.home !== "None") return `Drone from ${v.home}`;
    const stop = (v.nextStop || "").trim();
    if (stop && !["None", "No Destination", "No Station", "PathName"].includes(stop))
      return `${v.type} going to ${stop}`;
    return `${v.type} ${shortId(v.id)}`;
  }
  const fuelNumber = n => n.toLocaleString(undefined, { maximumSignificantDigits: 4 });
  function fuelDetails(v) {
    if (v.type === "Train") return { note: "Trains use electricity, not vehicle fuel." };
    if (v.type === "Factory Cart") return { note: "Factory carts do not need fuel." };
    if (v.type === "Drone") {
      const f = dronePorts.find(p => p.Name === v.home)?.ActiveFuel;
      const name = f && f.FuelName && f.FuelName !== "N/A" ? f.FuelName : "";
      const rate = name && Number.isFinite(f.EstimatedFuelCostRate) && f.EstimatedFuelCostRate > 0 ? f.EstimatedFuelCostRate : null;
      return { name, rate, note: rate === null ? "No active fuel estimate is available from the home port."
        : "The home port's estimated fuel supply rate for continuous trips." };
    }
    const names = [...new Set((v.fuel || []).map(f => f.Name).filter(Boolean))];
    const name = names.length === 1 ? names[0] : "";
    const energy = gameItems.find(i => i.name === name)?.energy;
    const mw = Number.isFinite(v.fuelUse) && v.fuelUse >= 0 ? v.fuelUse : null;
    const converted = name && Number.isFinite(energy) && energy > 0 && mw !== null ? mw * 60 / energy : null;
    const rate = Number.isFinite(converted) ? converted : null;
    const note = `${mw === null ? "FRM's fuel consumption value is unavailable." : `FRM reports ${fuelNumber(mw)} MW.`} ` +
      (rate === null ? "An items/min estimate requires one known fuel in the fuel slot and its energy value. "
        : "Converted using the fuel slot item's energy value. ") +
      "This is not a measured average and may not reflect vehicle activity. The fuel slot may not be the item currently burning.";
    return { name, rate, note };
  }
  const fuelFilterValue = v => fuelDetails(v).name || "";
  function fuelOptions() {
    const names = uniq([...vehicles.map(fuelFilterValue), ...filters.fuel]);
    return names.map(n => ({ value: n, label: icon(n, "icon sm") + esc(n) }));
  }

  const COLS = [
    { key: "id", label: "Vehicle", val: vehicleName,
      // name (two lines at most, hover for the rest), then the ID the maps show and a train's makeup
      cell: v => { const name = vehicleName(v), id = shortId(v.id), sub = [name.endsWith(id) ? "" : id, v.consist].filter(Boolean).join(" · ");
        return `<span class="vname">${esc(name)}</span>${sub ? `<span class="sub muted">${esc(sub)}</span>` : ""}`; },
      cls: "vid",
      filter: { kind: "text", placeholder: "#id or name", test: (v, q) => textMatch(vehicleName(v) + " " + shortId(v.id), q) } },
    { key: "type", label: "Type", val: v => v.type,
      cell: v => `<span class="type" title="${v.golden ? "Golden Factory Cart" : esc(v.type)}">${typeImg(v.type, v.golden)}${esc(v.type)}</span>`,
      filter: { kind: "multi", all: "All types", options: () => Object.keys(TYPES).map(t => ({ value: t, label: `${typeImg(t)}${t}` })), get: v => v.type } },
    { key: "status", label: "Status", val: v => STATUS_ORDER[v.status],
      cell: v => {
        const at = v.status === "docking" ? nearestStation(v) : null;   // the game already points "next stop" past a station while docking there
        const where = at && at.name && at.dist < 60 ? ` <span class="muted">at ${esc(at.name)}</span>` : "";
        return `<span class="pill s-${v.status}" title="${esc(v.error)}">${v.status === "error" ? esc(v.error) : STATUS_LABEL[v.status]}</span>${where}`;
      },
      filter: { kind: "multi", all: "All statuses", options: () => STATUS.map(s => ({ value: s, label: `<span style="color:${STATUS_COLOR[s]}">●</span> ${STATUS_LABEL[s]}` })), get: v => v.status } },
    { key: "speed", label: "km/h", title: "Speed (km/h)", num: true, optional: () => hasSpeed, val: v => v.speed ?? -1,
      cell: v => v.speed === null ? `<span class="muted">—</span>` : v.speed.toFixed(0),
      filter: { kind: "select", all: "Any speed", options: () => [{ value: "stopped", label: "Stopped (≤1)" }, { value: "moving", label: "Moving (>1)" }],
        test: (v, q) => Number.isFinite(v.speed) && (q === "moving" ? v.speed > 1 : v.speed <= 1) } },
    { key: "fuel", label: "Fuel", cls: "fuel", title: "Estimated fuel per minute; hover for details", val: v => fuelDetails(v).rate ?? -1,
      cell: v => {
        const { name, rate } = fuelDetails(v);
        const text = rate == null ? "—/min" : `~${fuelNumber(rate)}/min`;
        return name ? `<span class="with-icon" aria-label="${esc(`${name} ${text}`)}">${icon(name, "icon sm")}${text}</span>`
          : `<span class="muted">—</span>`;
      },
      filter: { kind: "multi", all: "Any fuel", search: true, searchLabel: "Find fuel…", options: fuelOptions, get: fuelFilterValue } },
    { key: "next", label: "Next stop", val: v => v.nextStop,
      cell: v => v.route === null ? `<span class="muted">n/a</span>` : v.nextStop ? esc(v.nextStop) : `<span class="muted">—</span>`,
      filter: { kind: "multi", all: "Any stop", unit: "stations", search: true, options: stationOptions, get: v => v.nextStop } },
    { key: "route", label: "Route", val: v => (v.route || []).map(w => w.name).join(" "),
      cell: v => {
        if (v.route === null) return `<span class="muted" title="Stock FRM reports every route as the placeholder &quot;PathName&quot;">needs patched FRM</span>`;
        if (!v.route.length) return `<span class="muted">no route</span>`;
        return `<span class="route">${v.route.map(w => w.next ? `<span class="next">${esc(w.name)}</span>` : esc(w.name)).join(" → ")}</span>`;
      },
      filter: { kind: "multi", all: "Any station", unit: "stations", search: true, modes: true, options: stationOptions,
        getMany: v => (v.route || []).map(w => w.name) } },
    { key: "cargo", label: "Cargo", cls: "cargo", val: v => cargoText(v),
      cell: v => v.items.length ? v.items.map(i => `<span class="with-icon">${icon(i.name, "icon sm")}${esc(cargoItemText(i))}</span>`).join(", ") : `<span class="muted">empty</span>`,
      filter: { kind: "multi", all: "Any cargo", unit: "selected", search: true, modes: true, modeLabel: "Carrying", searchLabel: "Find item…",
        options: cargoOptions, getMany: v => [v.items.length ? "__loaded" : "__empty", ...v.items.map(i => i.name)] } },
    { key: "fill", label: "Fill", num: true, fitContent: true, val: v => v.fill,
      cell: v => `<span class="cell-split"><span class="fill"><i style="width:${(v.fill * 100).toFixed(0)}%"></i></span><span>${(v.fill * 100).toFixed(0)}%</span></span>`,
      filter: { kind: "select", all: "Any", options: () => [{ value: "empty", label: "Empty" }, { value: "partial", label: "Partial" }, { value: "full", label: "Full" }],
        test: (v, q) => fillBucket(v) === q } },
    { key: "near", label: "Nearest", title: "Nearest station", val: v => nearestStation(v).name,
      cell: v => { const n = nearestStation(v); return n.name ? `${esc(n.name)} <span class="muted">${n.dist < 1000 ? n.dist.toFixed(0) + " m" : (n.dist / 1000).toFixed(1) + " km"}</span>` : `<span class="muted">—</span>`; },
      filter: { kind: "multi", all: "Any station", unit: "stations", search: true, options: stationOptions, get: v => nearestStation(v).name } },
    { key: "auto", label: "Auto", title: "Autopilot", val: v => v.autopilot ? 1 : 0, cell: v => v.autopilot ? "on" : `<span class="muted">off</span>`,
      filter: { kind: "select", all: "Any", options: () => [{ value: "on", label: "On" }, { value: "off", label: "Off" }], test: (v, q) => v.autopilot === (q === "on") } },
  ];
  const cols = () => COLS.filter(c => !c.optional || c.optional());

  // ---- filtering ------------------------------------------------------------------
  const isActive = c => { const f = filters[c.key]; return Array.isArray(f) ? f.length > 0 : !!f; };
  function matchesFilter(v, c) {
    const q = filters[c.key];
    if (c.filter.kind !== "multi") return c.filter.test(v, q);
    const vals = c.filter.getMany ? c.filter.getMany(v) : [c.filter.get(v)];
    const all = c.filter.modes && filters[c.key + "Mode"] === "all";
    return all ? q.every(x => vals.includes(x)) : q.some(x => vals.includes(x));
  }
  function passes(v, ignoreKey) {
    for (const c of cols()) {
      if (!c.filter || c.key === ignoreKey || !isActive(c)) continue;
      if (!matchesFilter(v, c)) return false;
    }
    return true;
  }
  const visible = () => vehicles.filter(v => passes(v));
  const anyActive = () => COLS.some(c => c.filter && isActive(c));

  // ---- header: sort row + filter row ---------------------------------------------------
  let headSig = "";
  function renderHead() {
    const cs = cols(), sig = cs.map(c => c.key).join();
    if (sig !== headSig) {   // (re)build both rows only when the column set changes, so inputs keep focus
      headSig = sig;
      $("sortRow").innerHTML = cs.map(c => `<th data-key="${c.key}" class="${c.num ? "num" : ""}"></th>`).join("");
      $("filterRow").innerHTML = cs.map(c => {
        if (!c.filter) return `<th></th>`;
        if (c.filter.kind === "text") return `<th data-f="${c.key}"><input class="f-input" type="search" data-f="${c.key}" placeholder="${esc(c.filter.placeholder)}"></th>`;
        if (c.filter.kind === "select") return `<th data-f="${c.key}"><select class="f-select" data-f="${c.key}"></select></th>`;
        return `<th data-f="${c.key}"><button class="f-multi" data-f="${c.key}"></button></th>`;
      }).join("");

      layoutPending = true;
    }
    for (const th of $("sortRow").children) {
      const c = COLS.find(x => x.key === th.dataset.key);
      th.classList.toggle("sorted", sort.key === c.key);
      th.title = c.title || "";
      th.innerHTML = `${c.label}${sort.key === c.key ? `<span class="arrow">${sort.dir > 0 ? "▲" : "▼"}</span>` : ""}<span class="rz" data-rz="${c.key}" title="Drag to resize · double-click to fit"></span>`;
    }
    renderFilterControls();
  }

  // ---- column widths (resizable, remembered) -----------------------------------------
  let userWidths = (() => { try { return JSON.parse(localStorage.getItem("vt.widths") || "{}"); } catch { return {}; } })();
  const autoWidths = {};      // measured defaults for columns the user hasn't sized
  let layoutPending = true, justResized = false;
  const MAX_AUTO_W = 320, MIN_W = 48;

  let resizingKey = null;   // column whose edge is being dragged (spare width goes elsewhere meanwhile)
  function applyWidths() {
    const cs = cols();
    const ws = cs.map(c => userWidths[c.key] || autoWidths[c.key] || 100);
    const flexible = cs.map((c, i) => c.fitContent ? -1 : i).filter(i => i >= 0);
    const available = $("tableWrap").clientWidth - 2 - ws.reduce((sum, w, i) => sum + (flexible.includes(i) ? 0 : w), 0);
    const settled = settleWidths(flexible.map(i => ws[i]), available, flexible.findIndex(i => cs[i].key === resizingKey));
    flexible.forEach((i, j) => { ws[i] = settled[j]; });
    $("colgroup").innerHTML = cs.map((c, i) => `<col data-col="${c.key}" style="width:${ws[i]}px">`).join("");
    $("table").style.width = ws.reduce((a, b) => a + b, 0) + "px";
    $("table").classList.add("fixed");
  }

  // measure natural (unwrapped) widths once real rows exist, cap them, then shrink the text columns
  // so the table fits the panel; finally lock to fixed layout
  // how far each column may shrink when fitting the panel (text columns wrap, so they give up most)
  // (sized so content never clips: "Factory Cart" + image, "100%" + bar, "1 loco+2 cars")
  const MIN_COL_W = { route: 74, next: 74, near: 74, cargo: 70, id: 110, type: 104, status: 88,
                      speed: 62, fuel: 108, fill: 88, auto: 50 };
  function layoutColumns() {
    if (!layoutPending || !vehicles.length) return;
    layoutPending = false;
    const t = $("table");
    t.classList.remove("fixed"); t.classList.add("measuring"); t.style.width = "auto"; $("colgroup").innerHTML = "";
    for (const th of $("sortRow").children)
      autoWidths[th.dataset.key] = Math.min(MAX_AUTO_W, Math.max(MIN_W, MIN_COL_W[th.dataset.key] || 0, th.offsetWidth));
    t.style.width = "max-content";
    for (const th of $("sortRow").children) if (COLS.find(c => c.key === th.dataset.key)?.fitContent)
      autoWidths[th.dataset.key] = Math.ceil(th.getBoundingClientRect().width);
    t.classList.remove("measuring");
    const keys = cols().map(c => c.key), avail = $("tableWrap").clientWidth - 2;
    const total = () => keys.reduce((a, k) => a + (userWidths[k] || autoWidths[k]), 0);
    let over = total() - avail;
    const shrink = keys.filter(k => k in MIN_COL_W && !userWidths[k] && !COLS.find(c => c.key === k)?.fitContent);
    for (let pass = 0; over > 0 && pass < 4; pass++) {
      const room = shrink.map(k => Math.max(0, autoWidths[k] - MIN_COL_W[k])), sum = room.reduce((a, b) => a + b, 0);
      if (!sum) break;
      shrink.forEach((k, i) => { autoWidths[k] -= Math.round(Math.min(room[i], over * room[i] / sum)); });
      over = total() - avail;
    }
    applyWidths();
  }

  function fitColumn(key) {   // double-click: size to the longest cell content
    const i = cols().findIndex(c => c.key === key); if (i < 0) return;
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap;font:14px 'Segoe UI',system-ui,sans-serif";
    document.body.appendChild(probe);
    let w = $("sortRow").children[i].scrollWidth;
    for (const tr of $("tbody").querySelectorAll("tr[data-id]")) { probe.innerHTML = tr.children[i].innerHTML; w = Math.max(w, probe.offsetWidth + 22); }
    probe.remove();
    userWidths[key] = Math.max(MIN_W, Math.ceil(w));
    try { localStorage.setItem("vt.widths", JSON.stringify(userWidths)); } catch {}
    applyWidths();
  }

  function bindResizeEvents() {
    $("sortRow").addEventListener("mousedown", e => {
      const h = e.target.closest(".rz"); if (!h) return;
      e.preventDefault(); e.stopPropagation(); closePopover();
      const key = h.dataset.rz, col = $("colgroup").querySelector(`col[data-col="${key}"]`);
      const startX = e.clientX, startW = col.getBoundingClientRect().width || parseFloat(col.style.width);
      resizingKey = key; h.classList.add("dragging"); document.body.classList.add("resizing");
      const move = ev => { userWidths[key] = Math.max(MIN_W, Math.round(startW + ev.clientX - startX)); applyWidths(); };
      const up = () => {
        removeEventListener("mousemove", move); removeEventListener("mouseup", up);
        h.classList.remove("dragging"); document.body.classList.remove("resizing"); resizingKey = null; applyWidths();
        try { localStorage.setItem("vt.widths", JSON.stringify(userWidths)); } catch {}
        justResized = true; setTimeout(() => justResized = false, 0);   // swallow the click that follows
      };
      addEventListener("mousemove", move); addEventListener("mouseup", up);
    });
    $("sortRow").addEventListener("dblclick", e => { const h = e.target.closest(".rz"); if (h) { e.stopPropagation(); fitColumn(h.dataset.rz); } });

    // window resize (or crossing the desktop/mobile breakpoint): refit the columns to the new table width
    let lastWrapW = 0;
    new ResizeObserver(() => {
      const w = $("tableWrap").clientWidth;
      if (!w) return;   // hidden tab
      if (Math.abs(w - lastWrapW) > 40) { lastWrapW = w; layoutPending = true; layoutColumns(); }
      else if ($("table").classList.contains("fixed")) applyWidths();
    }).observe($("tableWrap"));
  }

  function renderFilterControls() {
    for (const c of cols()) {
      if (!c.filter) continue;
      const th = $("filterRow").querySelector(`th[data-f="${c.key}"]`); if (!th) continue;
      th.classList.toggle("active", isActive(c));
      const el = th.querySelector("[data-f]");
      if (c.filter.kind === "text") {
        if (document.activeElement !== el && el.value !== filters[c.key]) el.value = filters[c.key];
        el.classList.toggle("f-active", isActive(c));
      } else if (c.filter.kind === "select") {
        const opts = c.filter.options(), cur = filters[c.key];
        if (cur && !opts.some(o => o.value === cur)) opts.push({ value: cur, label: cur.replace(/^item:/, "") + " (none now)" });
        let html = `<option value="">${c.filter.all}</option>`, group = null;
        for (const o of opts) {
          if (o.group !== group) { if (group) html += `</optgroup>`; if (o.group) html += `<optgroup label="${esc(o.group)}">`; group = o.group; }
          html += `<option value="${esc(o.value)}">${esc(o.label)}</option>`;
        }
        if (group) html += `</optgroup>`;
        if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
        el.value = cur;
        el.classList.toggle("f-active", isActive(c));
      } else {
        const sel = filters[c.key];
        const one = sel.length === 1 && (c.filter.options().find(o => o.value === sel[0])?.label.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").trim() || sel[0]);
        const mode = c.filter.modes && sel.length > 1 ? (filters[c.key + "Mode"] === "all" ? " (all)" : " (any)") : "";
        el.innerHTML = `<span>${sel.length === 0 ? c.filter.all : sel.length === 1 ? esc(one) : `${sel.length} ${c.filter.unit || "selected"}${mode}`}</span>`;
        el.title = sel.join(", ");
        el.classList.toggle("f-active", isActive(c));
      }
    }
    const n = visible().length;
    $("fCount").textContent = anyActive() ? `${n} of ${vehicles.length}` : `${vehicles.length}`;
    $("fClear").disabled = !anyActive();
    if (popKey) renderPopover();
  }

  function bindFilterEvents() {
    $("sortRow").addEventListener("click", e => {
      const th = e.target.closest("th"); if (!th || justResized || e.target.closest(".rz")) return;
      const k = th.dataset.key;
      sort = sort.key === k ? { key: k, dir: -sort.dir } : { key: k, dir: 1 };
      renderHead(); renderTable();
    });
    $("filterRow").addEventListener("input", e => {
      const k = e.target.dataset.f; if (!k || e.target.tagName !== "INPUT") return;
      filters[k] = e.target.value.trim(); applyFilters();
    });
    $("filterRow").addEventListener("change", e => {
      const k = e.target.dataset.f; if (!k || e.target.tagName !== "SELECT") return;
      filters[k] = e.target.value; applyFilters();
    });
    $("filterRow").addEventListener("click", e => {
      const b = e.target.closest(".f-multi"); if (!b) return;
      popKey === b.dataset.f ? closePopover() : openPopover(b.dataset.f, b);
    });
  }

  // multi-select popover (fixed-position so the scrolling table doesn't clip it)
  let popover, popKey = null;
  function openPopover(key, anchor) {
    popKey = key;
    const r = anchor.getBoundingClientRect(), p = popover;
    p.style.left = Math.min(r.left, innerWidth - 330) + "px"; p.style.top = r.bottom + 4 + "px";
    p.classList.add("open"); renderPopover();
    p.querySelector(".pop-search")?.focus();
  }
  function closePopover() { popKey = null; popSearch = ""; popover.dataset.key = ""; popover.classList.remove("open"); }
  let popSearch = "";
  function renderPopover() {
    const c = COLS.find(x => x.key === popKey), counts = {};
    for (const v of vehicles) if (passes(v, popKey)) {
      for (const k of new Set(c.filter.getMany ? c.filter.getMany(v) : [c.filter.get(v)])) counts[k] = (counts[k] || 0) + 1;
    }
    const p = popover, q = popSearch.toLowerCase();
    const items = c.filter.options().filter(o => !q || o.label.replace(/<[^>]+>/g, "").toLowerCase().includes(q));
    let group;
    const listHtml = items.map(o => {
      const head = o.group && o.group !== group ? `<div class="pop-group">${esc(o.group)}</div>` : "";
      group = o.group;
      const dim = "dim" in o ? o.dim : !counts[o.value];   // explicit dim (cargo: not on any vehicle) or no matches
      return head + `<label class="${dim ? "empty" : ""}"><input type="checkbox" value="${esc(o.value)}" ${filters[popKey].includes(o.value) ? "checked" : ""}>${o.label}<span class="n">${counts[o.value] || 0}</span></label>`;
    }).join("") || `<div class="muted" style="padding:6px 8px;font-size:12px">No matches</div>`;
    if (p.dataset.key !== popKey) {   // build the shell once per open so the search box keeps focus while typing
      p.dataset.key = popKey;
      const mode = c.filter.modes ? `<div class="pop-mode">${c.filter.modeLabel || "Route includes"}
        <label><input type="radio" name="pm" value="any">any</label><label><input type="radio" name="pm" value="all">all</label> selected</div>` : "";
      p.innerHTML = (c.filter.search ? `<input class="f-input pop-search" type="search" placeholder="${c.filter.searchLabel || "Find station…"}">` : "") + mode +
        `<div class="pop-list"></div><div class="pop-foot"><button data-act="all">Show all</button><button data-act="close">Done</button></div>`;
    }
    p.querySelector(".pop-list").innerHTML = listHtml;
    const rm = p.querySelector(`input[name="pm"][value="${filters[popKey + "Mode"] || "any"}"]`); if (rm) rm.checked = true;
  }
  function bindPopoverEvents() {
    popover.addEventListener("input", e => {
      if (!e.target.classList.contains("pop-search")) return;
      popSearch = e.target.value; renderPopover();
    });
    popover.addEventListener("change", e => {
      if (e.target.name === "pm") { filters[popKey + "Mode"] = e.target.value; applyFilters(); return; }
      if (e.target.type !== "checkbox") return;
      const list = filters[popKey], i = list.indexOf(e.target.value);
      e.target.checked ? i < 0 && list.push(e.target.value) : i >= 0 && list.splice(i, 1);
      applyFilters();
    });
    popover.addEventListener("click", e => {
      const a = e.target.dataset.act;
      if (a === "all") { filters[popKey] = []; applyFilters(); }
      if (a === "close") closePopover();
    });
    document.addEventListener("mousedown", e => { if (popKey && !popover.contains(e.target) && !e.target.closest(".f-multi")) closePopover(); });
    $("tableWrap").addEventListener("scroll", closePopover);
    addEventListener("resize", closePopover);
  }

  function applyFilters() {
    saveFilters();
    if (followId && !visible().some(v => v.id === followId)) followId = null;
    renderFilterControls(); renderTable();
  }

  // ---- body -------------------------------------------------------------------------
  function renderTable() {
    const cs = cols(), col = cs.find(c => c.key === sort.key) || cs[0];
    const rows = visible().sort((a, b) => {
      const va = col.val(a), vb = col.val(b);
      const r = typeof va === "number" && typeof vb === "number" ? va - vb : String(va).localeCompare(String(vb), undefined, { numeric: true });
      return r * sort.dir || idNum(a) - idNum(b);   // tie-break on the shown vehicle ID (always ascending)
    });
    $("tbody").innerHTML = rows.map(v =>
      `<tr data-id="${esc(v.id)}" class="${v.id === hoverId || v.id === followId ? "hl" : ""}${cargoOpen.has(v.id) ? " cargo-open" : ""}">${cs.map((c, i) =>
        `<td class="${c.num ? "num" : ""} ${c.cls || ""}"><div class="cell">${c.cell(v)}</div>${i === 0 ? `<span class="rh" title="Drag to resize rows · double-click to reset"></span>` : ""}</td>`).join("")}</tr>`).join("")
      || `<tr><td colspan="${cs.length}" class="muted">${vehicles.length ? "No vehicles match the filters." : "No vehicles found."}</td></tr>`;
  }
  // ---- row height (fixed, resizable, remembered) -----------------------------------------
  const ROW_H_DEFAULT = 60, ROW_H_MIN = 30, ROW_H_MAX = 220, LINE_H = 19.6;
  let rowH = (() => { try { return +localStorage.getItem("vt.rowh") || ROW_H_DEFAULT; } catch { return ROW_H_DEFAULT; } })();
  function applyRowHeight() {
    $("table").style.setProperty("--row-h", rowH + "px");
    $("table").style.setProperty("--row-lines", Math.max(1, Math.floor((rowH - 10) / LINE_H)));
  }
  let rowResized = false;
  const cargoOpen = new Set();
  function bindRowEvents() {
    $("tbody").addEventListener("mouseover", e => { const tr = e.target.closest("tr[data-id]"); setHover(tr ? tr.dataset.id : null); });
    $("tbody").addEventListener("mouseleave", () => setHover(null));
    $("tbody").addEventListener("mousedown", e => {
      const h = e.target.closest(".rh"); if (!h) return;
      e.preventDefault(); e.stopPropagation();
      const startY = e.clientY, startH = rowH;
      document.body.classList.add("row-resizing");
      const move = ev => { rowH = Math.round(Math.min(ROW_H_MAX, Math.max(ROW_H_MIN, startH + ev.clientY - startY))); applyRowHeight(); };
      const up = () => {
        removeEventListener("mousemove", move); removeEventListener("mouseup", up);
        document.body.classList.remove("row-resizing");
        try { localStorage.setItem("vt.rowh", rowH); } catch {}
        rowResized = true; setTimeout(() => rowResized = false, 0);   // swallow the click that follows
      };
      addEventListener("mousemove", move); addEventListener("mouseup", up);
    });
    $("tbody").addEventListener("dblclick", e => {
      if (!e.target.closest(".rh")) return;
      rowH = ROW_H_DEFAULT; applyRowHeight(); try { localStorage.removeItem("vt.rowh"); } catch {}
    });

    // hover popups: fuel details, cargo items, or full text for clamped cells
    $("tbody").addEventListener("mousemove", e => {
      if (document.body.classList.contains("row-resizing")) return hideCargoPop();
      const td = e.target.closest("td"), tr = td && td.closest("tr[data-id]");
      if (!tr) return hideCargoPop();
      if (td.classList.contains("fuel")) {
        const v = vehicles.find(x => x.id === tr.dataset.id);
        if (!v) return hideCargoPop();
        const { name, note } = fuelDetails(v);
        setCargoPopHtml(`<div class="head">${esc(name || "Fuel")}</div><div class="row"><span>${esc(note)}</span></div>`);
      } else if (td.classList.contains("cargo")) {
        const v = !tr.classList.contains("cargo-open") && vehicles.find(x => x.id === tr.dataset.id);
        if (!v || !v.items.length) return hideCargoPop();
        setCargoPopHtml(`<div class="head">${esc(v.type)} ${esc(shortId(v.id))}${v.consist ? ` (${esc(v.consist)})` : ""} · ${(v.fill * 100).toFixed(0)}% full</div>` +
          v.items.map(i => `<div class="row"><span>${esc(i.name)}</span><b>${i.unit ? Math.round(i.amount).toLocaleString() + " " + i.unit : "×" + i.amount.toLocaleString()}</b></div>`).join(""));
      } else {
        const cell = td.querySelector(".vname") || td.querySelector(".cell");
        if (!cell || (cell.scrollHeight <= cell.clientHeight + 1 && cell.scrollWidth <= cell.clientWidth + 1)) return hideCargoPop();
        setCargoPopHtml(`<div class="row"><span>${esc(cell.innerText.trim())}</span></div>`);
      }
      cargoPop.style.display = "block";
      const r = cargoPop.getBoundingClientRect();
      cargoPop.style.left = Math.min(e.clientX + 14, innerWidth - r.width - 8) + "px";
      cargoPop.style.top = (e.clientY + 18 + r.height > innerHeight ? e.clientY - r.height - 10 : e.clientY + 18) + "px";
    });
    $("tbody").addEventListener("mouseleave", hideCargoPop);
    $("tableWrap").addEventListener("scroll", hideCargoPop);

    // clicking a row follows it on the map and toggles that row's cargo open/closed (per-row state)
    $("tbody").addEventListener("click", e => {
      const tr = e.target.closest("tr[data-id]"); if (!tr || rowResized || e.target.closest(".rh")) return;
      const id = tr.dataset.id;
      cargoOpen.has(id) ? cargoOpen.delete(id) : cargoOpen.add(id);
      followId = followId === id ? null : id;
      if (followId) centerOn(followId, true);
      renderTable(); hideCargoPop();
    });
  }
  function setHover(id) {
    if (id === hoverId) return;
    hoverId = id;
    for (const tr of $("tbody").querySelectorAll("tr[data-id]")) tr.classList.toggle("hl", tr.dataset.id === hoverId || tr.dataset.id === followId);
  }

  function renderStats() {
    const counts = Object.fromEntries(STATUS.map(s => [s, 0]));
    vehicles.forEach(v => counts[v.status]++);
    $("statsVeh").innerHTML =
      `<span class="stat"><b>${vehicles.length}</b>vehicles</span>` +
      `<span class="stat" style="color:var(--ok)"><b>${counts.moving}</b>moving</span>` +
      `<span class="stat" style="color:var(--info)"><b>${counts.docking}</b>docking</span>` +
      `<span class="stat muted"><b>${counts.stopped}</b>stopped</span>` +
      (counts.error ? `<span class="stat" style="color:var(--bad)"><b>${counts.error}</b>${counts.error === 1 ? "error" : "errors"}</span>` : "") +
      `<span class="stat"><b>${vehicles.filter(v => v.items.length).length}</b>loaded</span>`;
  }

  let fitted = false;
  async function poll() {
    if (activeTab !== "vehicles") return;
    try {
      const [wheeled, trains, drones, ports] = await Promise.all([getJSON("getVehicles"), getJSON("getTrains").catch(() => []),
        getJSON("getDrone").catch(() => []), getJSON("getDroneStation").catch(() => null)]);
      if (ports) setDronePorts(ports);
      const next = wheeled.map(fromWheeled).concat(trains.map(fromTrain), drones.map(fromDrone));
      const now = performance.now();
      for (const v of next) {
        const p = worldToImg(v.loc.x, v.loc.y), m = motion.get(v.id);
        if (!m) motion.set(v.id, { fx: p.x, fy: p.y, tx: p.x, ty: p.y, frot: v.rot, trot: v.rot, t0: now });
        else { const c = interp(m, now); Object.assign(m, { fx: c.x, fy: c.y, frot: c.rot, tx: p.x, ty: p.y, trot: v.rot, t0: now }); }
      }
      const ids = new Set(next.map(v => v.id));
      for (const id of [...motion.keys()]) if (!ids.has(id)) { motion.delete(id); history.delete(id); }
      vehicles = next;

      hasSpeed = wheeled.some(c => "LocationSource" in c) || trains.length > 0 || drones.length > 0;
      const routesSupported = !wheeled.length || wheeled.some(c => Array.isArray(c.Route));
      const selected = pendingSelection !== null && vehicles.find(v => String(v.id) === pendingSelection);
      if (selected) {
        const defaults = freshFilters();
        for (const c of cols()) if (c.filter && isActive(c) && !matchesFilter(selected, c)) filters[c.key] = defaults[c.key];
        saveFilters();
        hoverId = null; followId = selected.id; pendingSelection = null;
        if (!vmap.isOn("v:" + selected.type)) vmap.setLayers({ ["v:" + selected.type]: true });
      }
      banner.style.display = routesSupported && pendingSelection === null ? "none" : "block";
      banner.textContent = pendingSelection !== null ? "The selected vehicle is not available yet." :
        "Route / Next stop for wheeled vehicles need the patched FRM build — this server runs stock FRM, which reports every route as the placeholder \"PathName\". Trains show their timetable either way.";
      setConn(true);
      renderStats(); renderHead(); renderTable(); layoutColumns(); renderLayerButtons();
      if (!fitted && vehicles.length) { vmap.autoFit(); fitted = true; }
      if (selected) {
        centerOn(followId, true);
        scrollRowIntoView($("tbody").querySelector(`tr[data-id="${CSS.escape(String(followId))}"]`));
      }
    } catch (e) {
      setConn(false, e.message);
    }
  }
  // FRM sends station names with accents double-encoded ("CafÃ©" for "Café"); timetables have them right
  const fixName = s => { try { return typeof s === "string" && /[ÃÂ]/.test(s) ? decodeURIComponent(escape(s)) : s; } catch { return s; } };
  const fixNames = list => (list || []).map(x => x && x.Name ? { ...x, Name: fixName(x.Name) } : x);
  const setDronePorts = ports => {
    dronePorts = fixNames(ports); stationStatus.drone = "ready";
    for (const listener of stationListeners) listener();
  };

  // rail networks: track pieces whose ends meet (within 50 cm) are one network. at(loc) = the network of the track
  // nearest a place (a train, a station), so "can't reach" can tell "on another track" from "same track".
  let railNet = null;
  function buildRailNet(raw) {
    const par = raw.map((_, i) => i), find = i => { while (par[i] !== i) i = par[i] = par[par[i]]; return i; };
    const cells = new Map(), C = 100, key = (x, y, z) => x + "," + y + "," + z;
    raw.forEach((r, i) => [r.location0, r.location1].forEach(p => {
      if (!p) return;
      const cx = Math.round(p.x / C), cy = Math.round(p.y / C), cz = Math.round(p.z / C);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++)
        for (const e of cells.get(key(cx + dx, cy + dy, cz + dz)) || [])
          if (Math.hypot(e.p.x - p.x, e.p.y - p.y, e.p.z - p.z) < 50) par[find(i)] = find(e.i);
      const k = key(cx, cy, cz); (cells.get(k) || cells.set(k, []).get(k)).push({ p, i });
    }));
    const pts = raw.flatMap((r, i) => (r.SplineData?.length ? r.SplineData : [r.location0, r.location1]).filter(Boolean).map(p => ({ p, i })));
    return { at(l) {
      let best = null, bd = 3000;   // 30 m
      for (const q of pts) { const d = Math.hypot(q.p.x - l.x, q.p.y - l.y, q.p.z - l.z); if (d < bd) { bd = d; best = q; } }
      return best ? find(best.i) : null;
    } };
  }

  // one line under a vehicle's title when something's wrong
  function vehicleWhy(v) {
    if (v.type === "Train") {
      if (v.derailed) return Pop.why("bad", "Derailed");
      if (v.status !== "error") return "";
      if (!v.route?.length) return Pop.why("bad", "No stops in its timetable");
      if (v.power) { const pw = Pop.powerWhy(v.power); if (pw) return pw; }
      if (/Unreachable|NoPath|NoRoute|InvalidNextStop/i.test(v.errCode)) {
        const name = v.nextStop, st = trainStations.find(s => s.Name === name);
        if (!st) return Pop.why("bad", `Can't reach ${esc(name)}: station not found`);
        const a = railNet?.at(v.loc), b = railNet?.at(st.location);
        const far = v.loc ? ` <small>· ${fmtNum(Math.hypot(st.location.x - v.loc.x, st.location.y - v.loc.y) / 100)} m away</small>` : "";
        if (a != null && b != null && a !== b) return Pop.why("bad", `Can't reach ${esc(name)}: on a different track${far}`);
        return Pop.why("bad", `Can't reach ${esc(name)}: check signals / direction${far}`);
      }
      return Pop.why("bad", esc(trainErr(v.error) || v.error));
    }
    if (v.type === "Drone") {
      const port = dronePorts.find(p => p.Name === v.home);
      if (v.error === "Not Enough Fuel") {
        const fuel = (port?.FuelInventory || []).filter(i => i.Amount > 0);
        return Pop.why("bad", `Not enough fuel: home port has ${fuel.length ? fuel.map(i => `${fmtNum(i.Amount)} ${esc(i.Name)}`).join(", ") : "none"}`);
      }
      if (v.status === "error" && v.error === "Cannot Unload") {
        const names = new Set([v.home, port?.PairedStation, ...(v.route || []).map(s => s.name)]);
        const nearby = dronePorts.filter(p => names.has(p.Name) && atStation(v, p));
        return Pop.why("bad", `Can't unload: ${nearby.length === 1 ? esc(nearby[0].Name) : "port"} is full`);
      }
      return "";
    }
    if (v.status === "error") return Pop.why("bad", esc(trainErr(v.error) || v.error));
    if (v.hasFuel === false && v.autopilot && !v.driver) return Pop.why("bad", "Out of fuel");
    return "";
  }
  // the same, as plain text (Overview's attention list and stuck vehicles)
  const vehicleProblem = v => { const d = document.createElement("div"); d.innerHTML = vehicleWhy(v); return d.textContent || v.error || ""; };
  // one line under a station's title when something's wrong
  function stationWhy(kind, s) {
    const pw = Pop.powerWhy(s.PowerInfo);
    if (pw) return pw;
    if (kind === "drone" && !(s.PairedStation && s.PairedStation !== "None")) return Pop.why("serious", "Not paired with another port");
    return "";
  }
  async function pollStatic() {
    const [ts, rs, ds, ps, rl] = await Promise.allSettled([getJSON("getTruckStation"), getJSON("getTrainStation"), getJSON("getDroneStation"), getJSON("getVehiclePaths"), getJSON("getTrainRails")]);
    for (const [kind, result] of [["truck", ts], ["train", rs], ["drone", ds]])
      stationStatus[kind] = result.status === "fulfilled" ? "ready" : "unavailable";
    if (ts.status === "fulfilled") truckStations = fixNames(ts.value);
    if (rs.status === "fulfilled") trainStations = fixNames(rs.value);
    if (ds.status === "fulfilled") dronePorts = fixNames(ds.value);
    if (ps.status === "fulfilled") paths = ps.value.map(p => ({ cart: /FactoryCart/i.test(p.ClassName), pts: p.PathPoints || [] }));
    if (rl.status === "fulfilled") { rails = rl.value.map(r => ({ pts: r.SplineData?.length ? r.SplineData : [r.location0, r.location1].filter(Boolean) })); railNet = buildRailNet(rl.value); }
    if (vmap) renderLayerButtons();
    for (const listener of stationListeners) listener();
  }

  // drones fly straight between paired ports: one line per pair
  function droneLinks() {
    const byName = new Map(dronePorts.map(p => [p.Name, p])), seen = new Set(), links = [];
    for (const p of dronePorts) {
      const q = byName.get(p.PairedStation); if (!q) continue;
      const key = [p.Name, q.Name].sort().join("|"); if (seen.has(key)) continue;
      seen.add(key); links.push(Object.assign([p.location, q.location], { names: [p.Name, q.Name] }));
    }
    return links;
  }

  function renderLayerButtons() { vmap.renderButtons(); }

  // ---- map ------------------------------------------------------------------------
  // the shared map component (js/map.js) does pan/zoom/layers/coordinates; this tab adds its drawing via draw()
  // vehicles drawn on the map: the table's filters, minus vehicle types switched off in the map's Layers dropdown
  const onMap = () => visible().filter(v => layers["v:" + v.type]);
  // transport network layers, drawn by drawNetwork() on the Vehicles and Overview maps
  const networkLayers = () => [
    { key: "vehPaths", group: "Transport", label: "Vehicle paths", swatch: "background:#f0f4fa", count: () => paths.filter(p => !p.cart).length },
    { key: "cartPaths", group: "Transport", label: "Cart paths", swatch: "background:#d8b48a", count: () => paths.filter(p => p.cart).length },
    { key: "rails", group: "Transport", label: "Train tracks", swatch: "background:#c39cf7", count: () => rails.length },
    { key: "droneRoutes", group: "Transport", label: "Drone routes", swatch: "background:repeating-linear-gradient(90deg,#f9a8d4 0 3px,transparent 3px 5px)", count: () => droneLinks().length },
    { key: "truckStations", group: "Stations", label: "Truck stations", swatch: "background:#f4f4f4;width:9px;height:9px;border-radius:2px", count: () => truckStations.length },
    { key: "trainStations", group: "Stations", label: "Train stations", swatch: "background:#c39cf7;width:9px;height:9px;border-radius:2px", count: () => trainStations.length },
    { key: "dronePorts", group: "Stations", label: "Drone ports", swatch: "background:#f9a8d4;width:9px;height:9px;border-radius:2px", count: () => dronePorts.length },
  ];
  let vmap, canvas, ctx, view;
  function initMap() {
    vmap = new MapView($("vehMap"), {
      storeKey: "vt.layers", animate: () => mapMoving(), fitLabel: "Fit vehicles",
      layerMenu: true, drawsNetwork: true, world: { replaces: ["veh"] },   // its own vehicles (per type) instead of the shared arrows
      // a layer per vehicle type (picture + count), then the transport network; every other kind of thing is in the Layers menu, off
      layers: [...Object.keys(TYPES).map(t => ({ key: "v:" + t, group: "Vehicles", label: t, swatchHtml: typeImg(t),
                legend: "vehicles", count: () => vehicles.filter(v => v.type === t).length })), ...networkLayers()],
      draw: (c, now) => draw(now),
      fitTo: () => { const vs = onMap(); return (vs.length ? vs : vehicles).map(v => worldToImg(v.loc.x, v.loc.y)); },
      onPan: () => { if (followId) { followId = null; renderTable(); } },
    });
    canvas = vmap.canvas; ctx = vmap.ctx; view = vmap.view;   // screen = img * s + o  (CSS px)

    canvas.addEventListener("mousemove", e => {   // hovering a marker highlights its row
      if (vmap.dragging) return;
      const r = canvas.getBoundingClientRect(), hit = vehicleAt(e.clientX - r.left, e.clientY - r.top);
      setHover(hit ? hit.v.id : null);
      if (hit) scrollRowIntoView(document.querySelector(`tr[data-id="${CSS.escape(hit.v.id)}"]`));
    });
    // what's under the cursor, for the legend (vehicles and stations are drawn by this tab, not as map points)
    vmap.opts.legendAt = (mx, my) => {
      const v = vehicleAt(mx, my), st = stationAt(mx, my);
      return v && (!st || v.d < 7 || v.d <= st.d) ? { set: "vehicles", st: v.v.status } : st ? { key: { truck: "truckStations", train: "trainStations", drone: "dronePorts" }[st.kind] } : null;
    };
    // popup: the vehicle or station under the cursor, whichever is nearer
    vmap.opts.extraTip = (mx, my) => {
      const v = vehicleAt(mx, my), st = stationAt(mx, my);
      return v && (!st || v.d < 7 || v.d <= st.d) ? vehiclePop(v.v) : st ? stationPopHtml(st) : null;   // right on a vehicle: the vehicle
    };
    vmap.opts.goalAt = (mx, my) => {   // what extraTip is about, for the players' directions
      const v = vehicleAt(mx, my), st = stationAt(mx, my);
      return v && (!st || v.d < 7 || v.d <= st.d) ? v.v.loc : st?.s.location;
    };
    canvas.addEventListener("mouseleave", () => { setHover(null); hideCargoPop(); });
  }
  const toScreen = p => vmap.toScreen(p);

  // the map only repaints continuously while something on it moves: a vehicle gliding to its latest position, or the
  // pulsing rings round a focused vehicle and its stops
  function mapMoving() {
    if (hoverId || followId) return true;
    const now = performance.now();
    for (const m of motion.values())
      if (now - m.t0 < POLL_MS && (Math.abs(m.tx - m.fx) + Math.abs(m.ty - m.fy) > 0.01 || Math.abs(m.trot - m.frot) > 0.1)) return true;
    return false;
  }
  function interp(m, now) {
    const t = Math.min(1, (now - m.t0) / POLL_MS);
    const d = ((m.trot - m.frot + 540) % 360) - 180;   // shortest turn
    return { x: m.fx + (m.tx - m.fx) * t, y: m.fy + (m.ty - m.fy) * t, rot: m.frot + d * t };
  }

  const fitBox = (pts, pad = 60) => vmap.fitBox(pts, pad);
  function fitVehicles() { vmap.fit(); }
  function centerOn(id, zoom) {
    const m = motion.get(id); if (!m) return;
    const r = canvas.getBoundingClientRect(), p = interp(m, performance.now());
    if (zoom && view.s < 0.6) view.s = 0.6;
    view.ox = r.width / 2 - p.x * view.s; view.oy = r.height / 2 - p.y * view.s;
  }

  // ---- station contents popup on the map ---------------------------------------------
  function stationAt(mx, my, mv = vmap) {
    // only station types that are shown on the map
    const groups = [["drone", dronePorts, "dronePorts"], ["truck", truckStations, "truckStations"], ["train", trainStations, "trainStations"]].filter(g => mv.isOn(g[2]));
    let best = null, bd = 11;
    for (const [kind, list] of groups) for (const s of list) {
      const p = mv.toScreen(worldToImg(s.location.x, s.location.y)), d = Math.hypot(p.x - mx, p.y - my);
      if (d < bd) { bd = d; best = { kind, s, d }; }
    }
    return best;
  }
  // the vehicle drawn under the cursor on the Vehicles map (they glide, so where it is on screen right now)
  function vehicleAt(mx, my) {
    const now = performance.now();
    let best = null, bd = 14;
    for (const v of onMap()) {
      const m = motion.get(v.id); if (!m) continue;
      const p = toScreen(interp(m, now)), d = Math.hypot(p.x - mx, p.y - my);
      if (d < bd) { bd = d; best = v; }
    }
    return best && { v: best, d: bd };
  }
  const invRows = (inv, empty = "empty") => {
    const items = (inv || []).filter(i => i.Amount > 0);
    if (!items.length) return `<div class="row muted"><span>${empty}</span></div>`;
    return items.map(i => { const it = itemOf(i.Name, i.Amount);
      return `<div class="row"><span>${esc(i.Name)}</span><b>${it.unit ? Math.round(it.amount).toLocaleString() + " " + it.unit : "×" + it.amount.toLocaleString()}</b></div>`; }).join("");
  };
  const VEH_STATUS_COLOR = { moving: "var(--ok)", docking: "var(--info)", stopped: "#c5cad3", driven: "var(--driven)", error: "var(--bad)" };
  const stationPower = s => s.PowerInfo ? Pop.row("Power", Pop.mw(s.PowerInfo.PowerConsumed || 0, s.PowerInfo.MaxPowerConsumed)) + Pop.grid(s.PowerInfo.CircuitID) : "";
  // vehicles parked at a station right now
  const dockedAt = (s, list = vehicles) => list.filter(v => atStation(v, s) && (v.status === "docking" || v.status === "stopped"));
  function stationPopHtml({ kind, s }, list) {
    const docked = dockedAt(s, list), dockRow = docked.length ? Pop.row("Vehicles here", docked.map(v => `${esc(v.type)} ${esc(shortId(v.id))}`).join(", ")) : "";
    if (kind === "truck") {
      const mode = s.LoadMode || "Idle";
      return Pop.head(s.Name, { id: shortId(s.ID), sub: "truck station", status: mode, color: STATION_COLOR.truck }) + stationWhy(kind, s) +
        Pop.sec("Station") + (s.StationStatus ? Pop.row("Status", esc(s.StationStatus)) : "") + dockRow + stationPower(s) +
        Pop.sec("Inventory") + Pop.items(s.Inventory, { max: 10 }) +
        ((s.FuelInventory || []).some(i => i.Amount > 0) ? Pop.sec("Fuel for trucks") + Pop.items(s.FuelInventory) : "") + Pop.where(s.location);
    }
    if (kind === "train") {
      const plats = s.CargoInventory || [];
      return Pop.head(s.Name, { id: shortId(s.ID), sub: "train station", status: `${plats.length} platform${plats.length === 1 ? "" : "s"}`, color: STATION_COLOR.train }) + stationWhy(kind, s) +
        Pop.sec("Station") + dockRow + stationPower(s) +
        (plats.map((pl, i) => Pop.sec(`Platform ${i + 1} · ${pl.LoadingMode || pl.Name || "freight"}${pl.DockingStatus && !/None/.test(pl.DockingStatus) ? " · " + pl.DockingStatus : ""}`) +
          Pop.items(pl.Inventory, { max: 6 })).join("") || Pop.note("no freight platforms")) + Pop.where(s.location);
    }
    const paired = s.PairedStation && s.PairedStation !== "None" ? esc(s.PairedStation) : `<span class="warn-text">not paired</span>`;
    return Pop.head(s.Name, { id: shortId(s.ID || ""), sub: "drone port", status: s.DroneStatus || "No drone", color: STATION_COLOR.drone }) + stationWhy(kind, s) +
      Pop.sec("Port") + Pop.row("Paired with", paired) + stationPower(s) +
      ((s.FuelInventory || []).some(i => i.Amount > 0) ? Pop.sec("Batteries / fuel") + Pop.items(s.FuelInventory) : "") +
      Pop.sec("To send") + Pop.items(s.InputInventory) + Pop.sec("Received") + Pop.items(s.OutputInventory) + Pop.where(s.location);
  }
  function vehiclePop(v) {
    const near = v.loc ? nearestStation(v) : null, stops = v.route || [];
    const title = v.name && v.name !== v.type ? `${v.type} · ${v.name}` : v.type;
    return Pop.head(title, { id: shortId(v.id), sub: v.consist ? esc(v.consist) : v.pathName ? esc(v.pathName) : v.autopilot ? "self-driving" : "manual",
                             status: STATUS_LABEL[v.status], color: VEH_STATUS_COLOR[v.status] }) + vehicleWhy(v) +
      Pop.sec("Driving") + Pop.row("Speed", v.speed != null ? `${fmtNum(v.speed)}${Pop.unit("km/h")}` : "–") +
      (v.nextStop ? Pop.row("Next stop", esc(v.nextStop)) : "") +
      Pop.row("Autopilot", v.autopilot ? "on" : "off") + (v.driver ? Pop.row("Driver", esc(v.driver)) : "") +
      (near && near.name ? Pop.row("Nearest station", `${esc(near.name)}${Pop.unit(`${fmtNum(near.dist)} m`)}`) : "") +
      (stops.length ? Pop.sec(`Route · ${stops.length} stop${stops.length === 1 ? "" : "s"}`) +
        stops.slice(0, 6).map((r, i) => Pop.row(`${i + 1}. ${esc(r.name)}`, r.next ? `<span style="color:var(--accent)">next</span>` : "")).join("") +
        (stops.length > 6 ? Pop.note(`+${stops.length - 6} more`) : "") : "") +
      Pop.sec(`Cargo · ${fmtNum(v.fill * 100)}% full`) + Pop.items(v.items, { max: 8 }) +
      (v.mass ? Pop.row("Weight", `${fmtNum(v.mass / 1000)}${Pop.unit(`t · payload ${fmtNum(v.payload / 1000)} of ${fmtNum(v.maxPayload / 1000)} t`)}`) : "") +
      (v.fuel ? Pop.sec("Fuel") + Pop.items(v.fuel, { empty: v.hasFuel === false ? "out of fuel" : "none" }) : "") +
      (v.power ? Pop.sec("Power") + Pop.row("Drawing", Pop.mw(v.power.PowerConsumed || 0, v.power.MaxPowerConsumed)) : "") +
      Pop.where(v.loc);
  }
  // icons/lines shrink as you zoom out (full size from ~0.8 zoom up, never below 40%)
  const iconScale = (mv = vmap) => Math.max(0.4, Math.min(1, Math.sqrt(mv.view.s / 0.8)));

  function drawMarker(v, p, rot, isF) {
    const t = TYPES[v.type] || TYPES["Factory Cart"], size = isF ? t.size + 4 : t.size * iconScale();
    ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(rot * Math.PI / 180);
    ctx.fillStyle = STATUS_COLOR[v.status]; ctx.strokeStyle = "#0d1013"; ctx.lineWidth = 2;
    ctx.beginPath();
    if (t.shape === "train") ctx.roundRect(-size * 1.6, -size * 0.6, size * 3.2, size * 1.2, 3);
    else if (t.shape === "drone") {   // diamond with a nose so heading still reads
      ctx.moveTo(size * 1.5, 0); ctx.lineTo(0, size * 0.9); ctx.lineTo(-size * 0.9, 0); ctx.lineTo(0, -size * 0.9); ctx.closePath();
    }
    else { ctx.moveTo(size * 1.4, 0); ctx.lineTo(-size, size * 0.85); ctx.lineTo(-size * 0.5, 0); ctx.lineTo(-size, -size * 0.85); ctx.closePath(); }
    ctx.fill(); ctx.stroke(); ctx.restore();
  }

  function drawStation(mv, s, color, label, dim) {
    const ctx = mv.ctx, p = mv.toScreen(worldToImg(s.location.x, s.location.y)), r = mv.canvas.getBoundingClientRect();
    if (p.x < -50 || p.y < -50 || p.x > r.width + 50 || p.y > r.height + 50) return;
    ctx.globalAlpha = dim ? 0.3 : 1;
    const h = 5 * iconScale(mv);
    ctx.fillStyle = color; ctx.strokeStyle = "#0d1013"; ctx.lineWidth = h > 3 ? 2 : 1;
    ctx.beginPath(); ctx.rect(p.x - h, p.y - h, h * 2, h * 2); ctx.fill(); ctx.stroke();
    if (mv.view.s > 0.2 && !dim) {
      const w = ctx.measureText(s.Name).width, box = { x: p.x + h + 4, y: p.y - 8, w: w + 8, h: 16 };
      if (claimLabel(box)) {   // skip names that would overlap ones already drawn this frame
        ctx.fillStyle = "rgba(13,16,19,.75)"; ctx.fillRect(box.x, box.y, box.w, box.h);
        ctx.fillStyle = label; ctx.fillText(s.Name, box.x + 4, p.y);
      }
    }
    ctx.globalAlpha = 1;
  }

  // per-frame label collision list (reset at the start of each draw)
  let placedLabels = [];
  function claimLabel(b) {
    for (const o of placedLabels) if (b.x < o.x + o.w + 2 && o.x < b.x + b.w + 2 && b.y < o.y + o.h + 1 && o.y < b.y + b.h + 1) return false;
    placedLabels.push(b); return true;
  }

  // a focused vehicle's stops: pulsing rings + always-on labels (stop number or Home/Paired, "→ next")
  const hexA = (hex, a) => `rgba(${parseInt(hex.slice(1, 3), 16)},${parseInt(hex.slice(3, 5), 16)},${parseInt(hex.slice(5, 7), 16)},${a})`;
  function drawStopHighlight(st, color, tag, isNext, now) {
    const p = toScreen(worldToImg(st.location.x, st.location.y));
    const pulse = (now % 1400) / 1400;
    ctx.strokeStyle = hexA(color, 0.9 * (1 - pulse)); ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(p.x, p.y, 12 + pulse * 20, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = color; ctx.lineWidth = isNext ? 3 : 2;
    ctx.beginPath(); ctx.rect(p.x - 10, p.y - 10, 20, 20); ctx.stroke();
    ctx.fillStyle = color; ctx.strokeStyle = "#0d1013";
    ctx.beginPath(); ctx.rect(p.x - 6, p.y - 6, 12, 12); ctx.fill(); ctx.stroke();
    const text = `${st.Name} · ${tag}${isNext ? " → next" : ""}`;
    ctx.font = "600 12px Segoe UI, sans-serif"; ctx.textBaseline = "middle";
    // below-right of the station, so it never collides with the focused vehicle's label (drawn above-right)
    const w = ctx.measureText(text).width, ly = p.y + 6;
    ctx.fillStyle = "rgba(13,16,19,.92)"; ctx.fillRect(p.x + 14, ly, w + 12, 20);
    ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.strokeRect(p.x + 14.5, ly + .5, w + 11, 19);
    ctx.fillStyle = "#fff"; ctx.fillText(text, p.x + 20, ly + 10);
  }

  // station list + color for a vehicle's kind of stops
  const stopsFor = v => v.rail ? { list: trainStations, color: STATION_COLOR.train }
                      : v.air ? { list: dronePorts, color: STATION_COLOR.drone }
                      : { list: truckStations, color: STATION_COLOR.truck };

  // Roads, cart paths, train tracks, drone routes and stations, on any map (Vehicles and Overview).
  // on(key) says which layers are shown. focus (Vehicles only): stops = station names to leave out because they're
  // drawn highlighted, drone = a drone is focused (other routes fade), link(l) = that drone's own route.
  function drawNetwork(mv, on, focus = {}) {
    const ctx = mv.ctx, view = mv.view;
    placedLabels = [];
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    const stroke = (pts, color, width) => {
      if (pts.length < 2) return;
      ctx.strokeStyle = color; ctx.lineWidth = width; ctx.beginPath();
      pts.forEach((q, i) => { const s = mv.toScreen(worldToImg(q.x, q.y)); i ? ctx.lineTo(s.x, s.y) : ctx.moveTo(s.x, s.y); });
      ctx.stroke();
    };
    const w = Math.max(1, Math.min(4, 3 * view.s));
    // paths drawn like roads: dark casing underneath, bright opaque line on top
    const k = iconScale(mv), pw = Math.max(1.2, Math.min(5, 3.5 * view.s)), casing = pw + 3 * k;
    // all casings first, then all lines, so segment joins don't show dark seams
    const shown = paths.filter(p => p.cart ? on("cartPaths") : on("vehPaths"));
    for (const p of shown) stroke(p.pts, "rgba(10,12,16,.85)", casing);
    for (const p of shown) stroke(p.pts, p.cart ? PATH_COLOR.cart : PATH_COLOR.vehicle, pw);
    if (on("rails")) {   // two-tone so track reads differently from roads; casings first to avoid seams
      for (const r of rails) stroke(r.pts, "rgba(13,16,19,.8)", w + 3 * k);
      for (const r of rails) stroke(r.pts, "rgba(195,156,247,.85)", Math.max(1, w - 0.5));
    }
    const isLink = focus.link || (() => false);
    if (on("droneRoutes") || focus.drone) {
      ctx.setLineDash([8 * k, 6 * k]);
      for (const l of droneLinks()) {
        if (isLink(l)) continue;
        if (on("droneRoutes")) stroke(l, focus.drone ? "rgba(249,168,212,.2)" : "rgba(249,168,212,.75)", Math.max(1, w * k));
      }
      ctx.setLineDash([]);
      for (const l of droneLinks()) if (isLink(l)) {
        stroke(l, "rgba(13,16,19,.85)", Math.max(4, w + 4));
        stroke(l, "#f9a8d4", Math.max(2.5, w + 1));
      }
    }
    ctx.font = "11px Segoe UI, sans-serif"; ctx.textBaseline = "middle";
    const fade = !!focus.stops, skip = s => focus.stops && focus.stops.has(s.Name);
    // each station type is its own layer; label priority when names collide: train, then truck, then drone
    if (on("trainStations")) for (const s of trainStations) if (!skip(s)) drawStation(mv, s, STATION_COLOR.train, "#e2d4fb", fade);
    if (on("truckStations")) for (const s of truckStations) if (!skip(s)) drawStation(mv, s, STATION_COLOR.truck, "#ffffff", fade);
    if (on("dronePorts")) for (const s of dronePorts) if (!skip(s)) drawStation(mv, s, STATION_COLOR.drone, "#fde2f0", fade);
  }

  // called by the shared map each frame, after it has drawn the map image
  function draw(now) {
    if (followId && !vmap.dragging && !vmap.anim) centerOn(followId, false);   // let a glide finish first
    // focused vehicle (hovered row/marker or followed): its stops stand out, other stations fade;
    // for drones the link between their two ports is drawn solid too
    const focusV = (hoverId || followId) && vehicles.find(v => v.id === (hoverId || followId));
    const focusStops = focusV && focusV.route && focusV.route.length ? new Set(focusV.route.map(w => w.name)) : null;
    const focusDrone = focusV && focusV.type === "Drone" ? focusV : null;
    const focusPorts = focusDrone ? focusStops : null;
    drawNetwork(vmap, k => layers[k], { stops: focusStops, drone: !!focusDrone,
      link: l => focusPorts && focusPorts.size === 2 && l.names.every(n => focusPorts.has(n)) });

    if (focusStops) {   // stops drawn even if the Stations layer is off; dotted guide from vehicle to its next stop
      const { list, color } = stopsFor(focusV);
      const m = motion.get(focusV.id), vp = m && toScreen(interp(m, now));
      const next = list.find(s => s.Name === focusV.nextStop);
      if (vp && next) {
        const q = toScreen(worldToImg(next.location.x, next.location.y));
        ctx.setLineDash([2, 5]); ctx.strokeStyle = "rgba(255,255,255,.8)"; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(vp.x, vp.y); ctx.lineTo(q.x, q.y); ctx.stroke(); ctx.setLineDash([]);
      }
      const n = focusV.route.length;
      focusV.route.forEach((w, i) => {
        const st = list.find(s => s.Name === w.name); if (!st) return;
        const tag = focusDrone ? (i === 0 ? "Home" : "Paired") : `Stop ${i + 1}/${n}`;
        drawStopHighlight(st, color, tag, w.name === focusV.nextStop, now);
      });
    }

    const vs = onMap(), focus = hoverId || followId;
    vs.sort((a, b) => (a.id === focus) - (b.id === focus));   // focused one on top
    for (const v of vs) {
      if (!vmap.lgWants("vehicles", v.status)) continue;
      const m = motion.get(v.id); if (!m) continue;
      const c = interp(m, now), p = toScreen(c), isF = v.id === focus;
      ctx.globalAlpha = focus && !isF ? 0.35 : 1;
      if (isF) {
        const pulse = (now % 1200) / 1200;
        ctx.strokeStyle = `rgba(250,149,73,${1 - pulse})`; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.arc(p.x, p.y, 14 + pulse * 22, 0, Math.PI * 2); ctx.stroke();
        ctx.strokeStyle = "#fa9549";
        ctx.beginPath(); ctx.arc(p.x, p.y, 15, 0, Math.PI * 2); ctx.stroke();
      }
      drawMarker(v, p, c.rot, isF);
      if (isF) {
        const cg = cargoText(v);
        const label = `${v.type} ${shortId(v.id)} · ${STATUS_LABEL[v.status]}${v.speed ? ` ${v.speed.toFixed(0)} km/h` : ""}${v.nextStop ? " → " + v.nextStop : ""}${cg ? " · " + cg : ""}`;
        ctx.font = "600 12px Segoe UI, sans-serif"; ctx.textBaseline = "middle";
        const w = ctx.measureText(label).width;
        ctx.fillStyle = "rgba(13,16,19,.9)"; ctx.fillRect(p.x + 20, p.y - 28, w + 12, 20);
        ctx.strokeStyle = "#fa9549"; ctx.lineWidth = 1; ctx.strokeRect(p.x + 20, p.y - 28, w + 12, 20);
        ctx.fillStyle = "#fff"; ctx.fillText(label, p.x + 26, p.y - 18);
      }
      ctx.globalAlpha = 1;
    }
  }

  let banner, timer;
  function init() {
    root.innerHTML = `
      <div class="vt-table mt-left">
        <div class="map-head vt-head"><h2>Vehicles</h2><span class="hint" id="fCount"></span><button class="b" id="fClear">Clear filters</button></div>
        <div class="table-wrap" id="tableWrap">
          <table id="table">
            <colgroup id="colgroup"></colgroup>
            <thead>
              <tr class="sort-row" id="sortRow"></tr>
              <tr class="filter-row" id="filterRow"></tr>
            </thead>
            <tbody id="tbody"></tbody>
          </table>
        </div>
      </div>
      <section class="card map-panel veh-map"><div id="vehMap"></div></section>`;
    banner = document.createElement("div"); banner.className = "banner"; root.before(banner);
    popover = document.createElement("div"); popover.className = "popover"; document.body.appendChild(popover);
    bindResizeEvents(); bindFilterEvents(); bindPopoverEvents(); bindRowEvents();
    initMap();
    $("fClear").addEventListener("click", () => { filters = freshFilters(); closePopover(); applyFilters(); });
    vmap.resize(); renderHead(); renderLayerButtons(); applyRowHeight();
  }
  // Transport data is also used by the Overview, Power, and other maps before this tab is opened.
  const showsNetwork = () => activeTab === "vehicles" || activeTab === "overview" ||
    MapView.all.some(mv => mv.tab === activeTab && NET_KEYS().some(k => mv.isOn(k)));
  pollStatic();
  every(pollStatic, 60000, () => activeTab === "power" || showsNetwork());
  every(async () => {
    const [ts, rs] = await Promise.allSettled([getJSON("getTruckStation"), getJSON("getTrainStation")]);
    for (const [kind, result] of [["truck", ts], ["train", rs]])
      stationStatus[kind] = result.status === "fulfilled" ? "ready" : "unavailable";
    if (ts.status === "fulfilled") truckStations = fixNames(ts.value);
    if (rs.status === "fulfilled") trainStations = fixNames(rs.value);
    for (const listener of stationListeners) listener();
  }, 3000, () => activeTab === "power" || showsNetwork());
  itemsReady.then(() => { if (popKey === "cargo") renderPopover(); });
  return {
    show() {
      if (!vmap) init();
      banner.hidden = false; poll();
      if (!timer) timer = every(poll, POLL_MS);
    },
    hide() {
      pendingSelection = null;
      if (banner) { banner.hidden = true; closePopover(); }
      stopPoll(timer); timer = null;
    },
    select(id) { pendingSelection = String(id); },
    get truckStations() { return truckStations; },
    get trainStations() { return trainStations; },
    get dronePorts() { return dronePorts; },
    stationStatus, stationListeners,
    TYPES, STATUS_LABEL, typeImg, fromWheeled, fromTrain, fromDrone, setDronePorts, vehicleName, vehiclePop, vehicleProblem,
    networkLayers, drawNetwork, stationAt, stationPopHtml, hasNetworkData: () => !!(paths.length || rails.length || truckStations.length) };
})();
