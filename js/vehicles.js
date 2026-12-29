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
  let hoverId = null, selId = null, pendingSelection = null;   // under the mouse · picked
  const layers = new Proxy({}, { get: (_, k) => vmap.isOn(k) });   // map layer toggles (state lives in the shared map)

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

  // ---- the table ----------------------------------------------------------------------
  // vehicle images from satisfactory.wiki.gg (downloaded to ./img)
  const TYPE_IMG = { "Factory Cart": "factory-cart", "Tractor": "tractor", "Truck": "truck", "Fluid Truck": "fluid-truck", "Explorer": "explorer",
                     "Cyber Wagon": "cyber-wagon", "Train": "train", "Drone": "drone" };
  const typeImg = (type, golden) => `<img class="vimg" src="/img/${golden ? "golden-factory-cart" : TYPE_IMG[type] || "factory-cart"}.png" alt="">`;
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
  const clamp = html => `<span class="clamp">${html}</span>`;   // long names: two lines, the rest on hover
  const COLS = [   // sorted by type at first: it never changes, and ties fall back to vehicle ID, so rows stay put
    { key: "id", label: "Vehicle", minW: 106, val: vehicleName,   // the name, then the ID the maps show and a train's makeup
      cell: v => { const name = vehicleName(v), id = shortId(v.id), sub = [name.endsWith(id) ? "" : id, v.consist].filter(Boolean).join(" · ");
        return clamp(esc(name)) + (sub ? `<span class="sub muted">${esc(sub)}</span>` : ""); },
      filter: { text: v => vehicleName(v) + " " + shortId(v.id), placeholder: "#id or name" } },
    { key: "type", label: "Type", minW: 104, val: v => v.type,
      cell: v => `<span class="type" title="${v.golden ? "Golden Factory Cart" : esc(v.type)}">${typeImg(v.type, v.golden)}${esc(v.type)}</span>`,
      filter: { noun: "types", value: v => v.type, all: () => Object.keys(TYPES).map((t, ord) => ({ value: t, ord, label: typeImg(t) + t })) } },
    { key: "status", label: "Status", minW: 84, val: v => STATUS_ORDER[v.status],
      cell: v => {
        const at = v.status === "docking" ? nearestStation(v) : null;   // the game already points "next stop" past a station while docking there
        const where = at && at.name && at.dist < 60 ? ` <span class="muted small">at ${esc(at.name)}</span>` : "";
        return `<span class="pill s-${v.status}">${v.status === "error" ? esc(v.error) : STATUS_LABEL[v.status]}</span>${where}`;
      },
      filter: { noun: "statuses", value: v => v.status, all: () => STATUS.map((s, ord) => ({ value: s, ord, label: `<span style="color:${STATUS_COLOR[s]}">●</span> ${STATUS_LABEL[s]}` })) } },
    { key: "speed", label: "km/h", title: "Speed (km/h)", num: true, minW: 50, val: v => v.speed ?? -1,
      cell: v => v.speed === null ? `<span class="muted">—</span>` : v.speed.toFixed(0),
      filter: { noun: "", value: v => v.speed === null ? "" : v.speed > 1 ? "Moving (>1)" : "Stopped (≤1)" } },
    { key: "fuel", label: "Fuel", title: "Estimated fuel per minute; hover for details", minW: 104, val: v => fuelDetails(v).rate ?? -1,
      cell: v => {
        const { name, rate, note } = fuelDetails(v);
        const text = rate == null ? "—/min" : `~${fuelNumber(rate)}/min`;
        return `<span title="${esc((name ? name + ": " : "") + note)}" class="${name ? "with-icon" : "muted"}">${name ? icon(name, "icon sm") + text : "—"}</span>`;
      },
      filter: { noun: "fuels", value: v => fuelDetails(v).name, label: n => icon(n, "icon sm") + esc(n) } },
    { key: "next", label: "Next stop", minW: 74, val: v => v.nextStop,
      cell: v => v.route === null ? `<span class="muted">n/a</span>` : v.nextStop ? clamp(esc(v.nextStop)) : `<span class="muted">—</span>`,
      filter: { noun: "stations", value: v => v.nextStop } },
    { key: "route", label: "Route", minW: 74, val: v => (v.route || []).map(w => w.name).join(" "),
      cell: v => {
        if (v.route === null) return `<span class="muted" title="Stock FRM reports every route as the placeholder &quot;PathName&quot;">needs patched FRM</span>`;
        if (!v.route.length) return `<span class="muted">no route</span>`;
        return clamp(v.route.map(w => w.next ? `<b>${esc(w.name)}</b>` : esc(w.name)).join(" → "));
      },
      filter: { noun: "stations", modes: "Route includes", value: v => (v.route || []).map(w => w.name) } },
    { key: "cargo", label: "Cargo", cls: "cargo", minW: 70, val: v => cargoText(v),
      cell: v => v.items.length ? v.items.map(i => `<span class="with-icon">${icon(i.name, "icon sm")}${esc(cargoItemText(i))}</span>`).join(", ") : `<span class="muted">empty</span>`,
      filter: { noun: "items", modes: "Carrying", value: v => v.items.map(i => i.name), label: n => icon(n, "icon sm") + esc(n) } },
    { key: "fill", label: "Fill", num: true, fitContent: true, val: v => v.fill,
      cell: v => `<span class="cell-split">${bar(v.fill)}<span>${pct(v.fill * 100)}</span></span>`,
      filter: { noun: "", value: v => v.fill <= 0 ? "Empty" : v.fill >= 0.999 ? "Full" : "Partial" } },
    { key: "near", label: "Nearest", title: "Nearest station", minW: 74, val: v => nearestStation(v).name,
      cell: v => { const n = nearestStation(v); return n.name ? clamp(`${esc(n.name)} <span class="muted">${n.dist < 1000 ? n.dist.toFixed(0) + " m" : (n.dist / 1000).toFixed(1) + " km"}</span>`) : `<span class="muted">—</span>`; },
      filter: { noun: "stations", value: v => nearestStation(v).name } },
    { key: "auto", label: "Auto", title: "Autopilot", minW: 50, val: v => v.autopilot ? 1 : 0, cell: v => v.autopilot ? "on" : `<span class="muted">off</span>`,
      filter: { noun: "", value: v => v.autopilot ? "On" : "Off" } },
  ];

  let table;
  const visible = () => table.filtered;
  function renderTable() {
    table.render(vehicles);
    const n = visible().length;
    $("vCount").textContent = n < vehicles.length ? `${n} of ${vehicles.length}` : `${n}`;
    $("vClear").disabled = !table.hasFilters();
  }
  function initTable() {
    table = new DataTable($("vTable"), COLS, { sortKey: "type", storeKey: "vt.sort", empty: "No vehicles to show.", isSel: v => v.id === selId,
      rowAttrs: v => `data-id="${esc(v.id)}" class="${v.id === selId ? "sel" : ""}"`,
      onFilter: () => { renderTable(); vmap.draw(); } });
    $("vClear").addEventListener("click", () => table.clearFilters());
    $("vTable").addEventListener("mousemove", e => setHover(e.target.closest("tr[data-id]")?.dataset.id || null));
    onLeave($("vTable"), () => setHover(null));
    onPick($("vTable"), "tr[data-id]", tr => pick(tr.dataset.id));
  }
  // select a vehicle (null: none): its row and marker stand out, and what's off its route fades
  function select(id) {
    if (vmap.following?.id === selId) vmap.stopFollow();   // the map was following the one that's no longer selected
    selId = id;
    if (id) vmap.unpick();
    renderTable(); vmap.draw();
  }
  // a row or marker was clicked. A double click zooms in on the vehicle and follows it
  function pick(id, fromMap = false) {
    tap("vehicle " + id, { on: () => selId === id, clear: () => select(null), frame: () => startFollow(id, true),
      pick: () => { select(id); if (fromMap) table.reveal(v => v.id === id); } });
  }
  function setHover(id) {   // a vehicle's row or marker is under the mouse: both light up
    if (id === hoverId) return;
    hoverId = id;
    table.highlight(id && (v => v.id === id)); vmap.draw();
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
      if (hoverId && !ids.has(hoverId)) hoverId = null;
      if (selId && !ids.has(selId)) selId = null;   // gone (the map stops following it by itself)
      vehicles = next;

      const routesSupported = !wheeled.length || wheeled.some(c => Array.isArray(c.Route));
      const selected = pendingSelection !== null && vehicles.find(v => String(v.id) === pendingSelection);
      if (selected) { hoverId = null; pendingSelection = null; }
      banner.style.display = routesSupported && pendingSelection === null ? "none" : "block";
      banner.textContent = pendingSelection !== null ? "The selected vehicle is not available yet." :
        "Route / Next stop for wheeled vehicles need the patched FRM build — this server runs stock FRM, which reports every route as the placeholder \"PathName\". Trains show their timetable either way.";
      setConn(true);
      renderStats(); renderTable(); renderLayerButtons();
      if (!fitted && vehicles.length) { vmap.autoFit(); fitted = true; }
      if (selected) { select(selected.id); table.reveal(v => v.id === selId); }   // an alert on the Overview led here: as a click on its row would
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
    const lines = raw.map(r => (r.SplineData?.length ? r.SplineData : [r.location0, r.location1]).filter(Boolean));
    return { of: find, at(l) {
      let best = null, bd = 3000;   // 30 m, to the track itself: its points can be further apart than that
      lines.forEach((pts, i) => pts.forEach((a, j) => {
        const b = pts[j + 1] || a, dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
        const t = Math.max(0, Math.min(1, ((l.x - a.x) * dx + (l.y - a.y) * dy + (l.z - a.z) * dz) / (dx * dx + dy * dy + dz * dz || 1)));
        const d = Math.hypot(a.x + t * dx - l.x, a.y + t * dy - l.y, a.z + t * dz - l.z);
        if (d < bd) { bd = d; best = i; }
      }));
      return best === null ? null : find(best);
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
  const onMap = () => visible().filter(v => layers["v:" + v.type] || v.id === selId);   // what's selected is drawn whatever layers are on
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
      onClick: p => { if (!p) { if (selId) select(null); }   // empty map
        else if (p.layer === "veh" && vehicles.some(v => v.id === p.id)) return pick(p.id, true), true; },   // its arrow on another tab's map
      onSpot: (mx, my) => {   // clicking a vehicle on the map is like clicking its row
        const hit = vehicleAt(mx, my); if (hit) pick(hit.v.id, true);
        return !!hit;
      },
    });
    canvas = vmap.canvas; ctx = vmap.ctx; view = vmap.view;   // screen = img * s + o  (CSS px)

    canvas.addEventListener("pointermove", e => {   // hovering a marker highlights its row
      if (vmap.dragging || e.pointerType === "touch") return;
      const r = canvas.getBoundingClientRect(), hit = vehicleAt(e.clientX - r.left, e.clientY - r.top);
      setHover(hit ? hit.v.id : null);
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

  // the map only repaints continuously while a vehicle on it is gliding to its latest position
  function mapMoving() {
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

  // follow a vehicle: the map glides onto it (same duration and easing as Fit), then stays centred on it as it moves
  function startFollow(id, zoom) {
    vmap.stopFollow();
    vmap.followAt(id, () => { const m = motion.get(id); return m && interp(m, performance.now()); }, zoom);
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
    if (mv.pointsAt(s.location)) mv.ring(p, h + 7);
  }

  // per-frame label collision list (reset at the start of each draw)
  let placedLabels = [];
  function claimLabel(b) {
    for (const o of placedLabels) if (b.x < o.x + o.w + 2 && o.x < b.x + b.w + 2 && b.y < o.y + o.h + 1 && o.y < b.y + b.h + 1) return false;
    placedLabels.push(b); return true;
  }

  // a focused vehicle's stops: bigger, with always-on labels (stop number or Home/Paired, "→ next"). No ring of their own: the vehicle
  // parked on one has the ring
  function drawStopHighlight(st, color, tag, isNext) {
    const p = toScreen(worldToImg(st.location.x, st.location.y));
    if (vmap.pointsAt(st.location)) vmap.ring(p, 13);
    ctx.fillStyle = color; ctx.strokeStyle = "#0d1013"; ctx.lineWidth = 2.5;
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
  // on(key) says which layers are shown. focus (Vehicles only): own(s) = a station left out because it's drawn
  // highlighted, link(l) = a drone's own route; and what fades, because it's not on the selected vehicle's route:
  // fade(s) = stations, fadeLink(l) = drone routes, rail = the one track network that doesn't.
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
      rails.forEach((r, i) => stroke(r.pts, focus.rail != null && railNet.of(i) !== focus.rail ? "rgba(195,156,247,.2)" : "rgba(195,156,247,.85)", Math.max(1, w - 0.5)));
    }
    const isLink = focus.link || (() => false), skip = focus.own || (() => false);
    if (on("droneRoutes") || focus.link) {
      ctx.setLineDash([8 * k, 6 * k]);
      for (const l of droneLinks()) {
        if (isLink(l)) continue;
        if (on("droneRoutes")) stroke(l, focus.fadeLink?.(l) ? "rgba(249,168,212,.2)" : "rgba(249,168,212,.75)", Math.max(1, w * k));
      }
      ctx.setLineDash([]);
      for (const l of droneLinks()) if (isLink(l)) {
        stroke(l, "rgba(13,16,19,.85)", Math.max(4, w + 4));
        stroke(l, "#f9a8d4", Math.max(2.5, w + 1));
      }
    }
    ctx.font = "11px Segoe UI, sans-serif"; ctx.textBaseline = "middle";
    // each station type is its own layer; label priority when names collide: train, then truck, then drone
    if (on("trainStations")) for (const s of trainStations) if (!skip(s)) drawStation(mv, s, STATION_COLOR.train, "#e2d4fb", focus.fade?.(s));
    if (on("truckStations")) for (const s of truckStations) if (!skip(s)) drawStation(mv, s, STATION_COLOR.truck, "#ffffff", focus.fade?.(s));
    if (on("dronePorts")) for (const s of dronePorts) if (!skip(s)) drawStation(mv, s, STATION_COLOR.drone, "#fde2f0", focus.fade?.(s));
  }

  // called by the shared map each frame, after it has drawn the map image
  function draw(now) {
    // focused vehicle (hovered, or else the selected one): its stops stand out, and a drone's link between its two ports
    // is drawn solid too. Only the selected one makes what's off its route fade
    const focusV = vehicles.find(v => v.id === (hoverId || selId)), selV = vehicles.find(v => v.id === selId);
    const stopsOf = v => v?.route?.length ? new Set(v.route.map(w => w.name)) : null;
    const focusStops = stopsOf(focusV), selStops = stopsOf(selV), focusDrone = focusV?.type === "Drone";
    const isStop = (v, stops) => stops && (s => stops.has(s.Name) && stopsFor(v).list.includes(s)), onRoute = isStop(selV, selStops);
    const isLink = (v, stops) => v?.type === "Drone" && stops?.size === 2 ? l => l.names.every(n => stops.has(n)) : null, ownLink = isLink(selV, selStops);
    drawNetwork(vmap, k => layers[k], { own: isStop(focusV, focusStops), link: isLink(focusV, focusStops),
      fade: onRoute && (s => !onRoute(s)), fadeLink: ownLink && (l => !ownLink(l)), rail: selV?.rail ? selV.net ??= railNet?.at(selV.loc) : null });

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
        drawStopHighlight(st, color, tag, w.name === focusV.nextStop);
      });
    }

    const vs = onMap(), rank = v => (v.id === hoverId) * 2 + (v.id === selId);
    vs.sort((a, b) => rank(a) - rank(b));   // the hovered and selected ones on top
    for (const v of vs) {
      if (!vmap.lgWants("vehicles", v.status)) continue;
      const m = motion.get(v.id); if (!m) continue;
      const c = interp(m, now), p = toScreen(c), isF = rank(v) > 0;
      if (isF || vmap.following?.id === v.id) vmap.ring(p, 15, v.id, v.id === selId, null, vehicleName(v));   // only hovered: faint; selected: strong; followed: dashed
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
    }
  }

  let banner, timer;
  function init() {
    root.innerHTML = `
      <div class="mt-left"><div class="pgrid"><div class="pcol">
        <section class="card v-list"><div class="card-head"><h2>Vehicles</h2><span class="hint" id="vCount"></span><button class="b" id="vClear">Clear filters</button></div>
          <div class="table-wrap dtw tall" id="vTable"></div></section>
      </div></div></div>
      <section class="card map-panel veh-map"><div id="vehMap"></div></section>`;
    banner = document.createElement("div"); banner.className = "banner"; root.before(banner);
    initTable(); initMap();
    vmap.resize(); renderLayerButtons();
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
  return {
    show() {
      if (!vmap) init();
      banner.hidden = false; poll();
      if (!timer) timer = every(poll, POLL_MS);
    },
    hide() {
      pendingSelection = null;
      if (banner) banner.hidden = true;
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
