// Vehicles tab: the vehicle and station tables, their filters, and the vehicle / transport map data shared with the other maps.
"use strict";

const Vehicles = (() => {
  const root = $("tab-vehicles");
  const POLL_MS = LIVE_MS;
  const TYPES = {   // order = filter order; size/shape for map markers; slots = inventory slots, carSlots = slots in a freight car, carTankM3 = m³ in a fluid freight car (wiki)
    "Factory Cart": { shape: "arrow", size: 7, slots: 1 },
    "Tractor":      { shape: "arrow", size: 8, slots: 25 },
    "Truck":        { shape: "arrow", size: 10, slots: 48 },
    "Fluid Truck":  { shape: "arrow", size: 10, tankM3: 3200 },
    "Explorer":     { shape: "arrow", size: 8, slots: 12 },
    "Cyber Wagon":  { shape: "arrow", size: 8, slots: 1 },
    "Train":        { shape: "train", size: 9, carSlots: 32, carTankM3: 2400 },
    "Drone":        { shape: "drone", size: 8, slots: 9 },
  };
  const typeOf = cls =>
    /Golfcart/i.test(cls) ? "Factory Cart" : /Tractor/i.test(cls) ? "Tractor" :
    /FluidTruck/i.test(cls) ? "Fluid Truck" : /Truck/i.test(cls) ? "Truck" :
    /Explorer/i.test(cls) ? "Explorer" : /Cyber|Testa/i.test(cls) ? "Cyber Wagon" : "Factory Cart";   // Cyber Wagon's class is Testa_BP_WB_C

  const STATUS = ["moving", "docking", "full", "stopped", "driven", "error"];
  const STATUS_LABEL = { error: "Error", driven: "Driven", moving: "Moving", docking: "Docking", full: "Output full", stopped: "Stopped" };
  const statusLabel = v => v.hovering ? "Hovering" : STATUS_LABEL[v.status];   // a drone that's stopped in the air
  const STATUS_ORDER = { error: 0, driven: 1, moving: 2, docking: 3, full: 4, stopped: 5 };
  const STATUS_COLOR = { moving: "#5fcf80", docking: "#5fa8ef", full: "#5fa8ef", stopped: "#c5cad3", driven: "#c39cf7", error: "#ef5f5f" };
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
  let hoverId = null, selId = null;   // the vehicle under the mouse · picked
  let hoverSt = null, selSt = null;   // the same for a station (its ID): one thing is selected at a time, a vehicle or a station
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
      route: Array.isArray(c.Route) ? c.Route.map(w => ({ name: w.Name, next: w.IsNextStop, key: w.PathNodeGUID })) : null,
      nextStop: c.NextStop || "", autopilot: !!c.Autopilot, driver: c.Driver || "", pathName: c.PathName || "",
      fuel: (c.FuelInventory || []).filter(i => i.Amount > 0), fuelUse: c.FuelConsumption, hasFuel: c.HasFuel,
      items: inv.map(i => tank ? { name: i.Name, amount: m3(i), unit: "m³" } : { ...itemOf(i.Name, i.Amount), MaxAmount: i.MaxAmount }),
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
    // FRM lists every car of the consist with its own inventory, so an item's room is the freight cars holding it, 32 slots each
    const grouped = {};
    for (const car of t.Vehicles || []) for (const i of car.Inventory || []) if (i.Amount > 0) {
      const g = grouped[i.Name] || (grouped[i.Name] = { amount: 0, stack: i.MaxAmount, cars: 0 });
      g.amount += i.Amount; g.cars++;
    }
    const cars = t.Vehicles || [];
    const locos = cars.filter(c => /Locomotive/i.test(c.ClassName)).length;
    return {
      id, type: "Train", name: t.Name, status, error: t.Derailed ? "Derailed" : autoErr || t.Status, speed, derailed: !!t.Derailed,
      errCode: `${t.SelfDriving || ""} ${t.Path || ""}`,
      consist: cars.length ? `${locos} loco${locos === 1 ? "" : "s"}+${cars.length - locos} car${cars.length - locos === 1 ? "" : "s"}` : "",
      route: stops, nextStop: stops.find(s => s.next)?.name || t.TrainStation || "",
      autopilot: t.Status === "Self-Driving", driver: t.Status === "Manual Driving" ? "(manual)" : "",
      mass: t.TotalMass, payload: t.PayloadMass, maxPayload: t.MaxPayloadMass, power: t.PowerInfo, cars: cars.length, trainStatus: t.Status,
      items: Object.entries(grouped).map(([name, g]) => { const it = itemOf(name, g.amount);
        return it.unit ? { ...it, tankM3: g.cars * TYPES.Train.carTankM3 } : { ...it, MaxAmount: g.stack, slots: g.cars * TYPES.Train.carSlots }; }),
      fill: t.MaxPayloadMass ? t.PayloadMass / t.MaxPayloadMass : 0,
      loc: t.location, rot: headingToCanvas(t.location.rotation), rail: true,
    };
  }

  // Drones: status comes from the home port; cargo needs the patched FRM (Inventory on getDrone)
  // port states while the drone itself isn't flying (speed ~0); a flying drone is always "moving", as one that's En Route is,
  // unless it's hovering: in the air but no further than 45 m from where it was 15 s ago. That's a drone waiting its turn above
  // a port, where the game has them circle 20 m around it; FRM has no word for it. It's "stopped", as a waiting truck is.
  // (A drone that lands or leaves is within 45 m of the top of its climb for some 8 s.)
  const HOVER_MAX_CM = 4500, HOVER_MS = 15000, hoverAt = new Map();   // drone id -> where it was (and when) as it last got that far from there
  // the port it hovers above: the one it's flying to if that's within those 45 m (ports can stand closer together), else the nearest
  const hoverPort = v => { const near = s => Math.hypot(s.location.x - v.loc.x, s.location.y - v.loc.y) < HOVER_MAX_CM, n = nearestStation(v).s;
    return dronePorts.find(s => s.Name === fixName(v.dest) && near(s)) || (n && near(n) ? n : null); };
  const DRONE_STATUS = { "En Route": "moving", "Taking Off": "docking", "Docking": "docking", "Docked": "stopped",
                         "Loading": "docking", "Unloading": "docking", "Not Enough Fuel": "error", "Cannot Unload": "error" };
  const droneSeen = new Map();   // drone id → the drone as last made here (on whichever tab), for the ports' visitors (portState)
  function fromDrone(d) {
    const id = d.ID || "Drone_" + d.HomeStation;
    travelled(id, d.location);
    const port = dronePorts.find(p => p.Name === d.HomeStation);
    const portStatus = port?.DroneStatus || "";
    const speed = typeof d.FlyingSpeed === "number" ? d.FlyingSpeed : null;
    const flying = speed > 1, now = Date.now(), l = d.location;
    const aloft = portStatus === "En Route" && (d.CurrentFlyingMode ? d.CurrentFlyingMode !== "None" : flying);   // "None": on a port's pad
    let was = hoverAt.get(id);   // (forgotten once it's gone unseen for as long: it may have landed and left since)
    if (!aloft) hoverAt.delete(id);
    else if (!was || now - was.seen > HOVER_MS || Math.hypot(l.x - was.x, l.y - was.y, l.z - was.z) > HOVER_MAX_CM) hoverAt.set(id, was = { x: l.x, y: l.y, z: l.z, t: now });
    if (aloft) was.seen = now;
    const hovering = aloft && now - was.t >= HOVER_MS;
    // A drone that can't unload at its nearest home port isn't in trouble: the port has all it needs ("Output full", as a machine).
    const homeD = port?.location && d.location ? Math.hypot(d.location.x - port.location.x, d.location.y - port.location.y) : Infinity;
    const atHome = !flying && homeD < 2500 && nearestStation({ air: true, loc: d.location }).name === port.Name;
    let status = portStatus === "Cannot Unload" && atHome ? "full" : DRONE_STATUS[portStatus] === "error" ? "error" : hovering ? "stopped" : flying || aloft ? "moving" : portStatus === "En Route" ? "docking" : DRONE_STATUS[portStatus] || "stopped";
    const dest = d.CurrentDestination && d.CurrentDestination !== "No Destination" ? d.CurrentDestination : "";
    const stops = [d.HomeStation, d.HasPairedStation ? d.PairedStation : null].filter(Boolean);
    const inv = (d.Inventory || []).filter(i => i.Amount > 0);
    const v = {
      id, type: "Drone", name: d.Name, status, hovering, error: portStatus, speed, home: d.HomeStation, dest,
      route: stops.map(s => ({ name: s, next: s === dest })), nextStop: dest,
      autopilot: true, driver: "",
      items: inv.map(i => ({ ...itemOf(i.Name, i.Amount), MaxAmount: i.MaxAmount })),
      fill: Math.min(1, inv.reduce((a, i) => a + i.Amount / (i.MaxAmount || i.Amount), 0) / TYPES.Drone.slots),
      loc: d.location, rot: headingToCanvas(d.location.rotation), rail: false, air: true,
    };
    droneSeen.set(id, v);
    return v;
  }

  // fluids (by the game's item list) are shown in m³
  const itemOf = (name, amount) => fluidSet.has(name) ? { name, amount, unit: "m³" } : { name, amount };

  function nearestStation(v) {
    let best = null, bd = Infinity;
    for (const s of v.rail ? trainStations : v.air ? dronePorts : truckStations) {
      const d = Math.hypot(s.location.x - v.loc.x, s.location.y - v.loc.y);
      if (d < bd) { bd = d; best = s; }
    }
    return best ? { name: best.Name, dist: bd / 100, s: best } : { name: "", dist: Infinity };
  }
  const atStation = (v, s) => v.loc && s.location && Math.hypot(v.loc.x - s.location.x, v.loc.y - s.location.y) < 2500;
  const cargoItemText = i => i.unit ? `${i.name} ${Math.round(i.amount).toLocaleString()} ${i.unit}` : `${i.name} ×${i.amount}`;
  const cargoText = v => v.items.map(cargoItemText).join(", ");

  // ---- which stations a vehicle stops at ------------------------------------------------
  // FRM names a route's stops but doesn't say which station each one is, and names aren't unique ("Truck Station"). Stations
  // that share a stop's name are all on the route when it has as many stops of that name (sure). When it has fewer, it's the
  // ones the vehicle has been seen docking at; until it has been, it's some of them, and which isn't known (not sure).
  const docks = new Map();   // vehicle id -> the IDs of the stations it has been seen docking at
  function stationsOf(v) {
    const list = stopsFor(v).list, stops = new Map(), seen = docks.get(v.id);
    for (const w of v.route || []) (stops.get(w.name) || stops.set(w.name, new Set()).get(w.name)).add(w.key);
    return [...stops].flatMap(([name, { size }]) => {
      const all = list.filter(s => s.Name === name), known = all.filter(s => seen?.has(s.ID));
      return (all.length > size && known.length === size ? known : all).map((s, i, at) => ({ s, sure: at.length <= size }));
    });
  }
  let vStops = new Map(), sVehicles = new Map();   // vehicle id -> its stations [{ s, sure }] · station ID -> the vehicles that stop there
  function link() {
    vStops = new Map(vehicles.map(v => [v.id, stationsOf(v)])); sVehicles = new Map();
    for (const v of vehicles) for (const { s } of vStops.get(v.id)) (sVehicles.get(s.ID) || sVehicles.set(s.ID, []).get(s.ID)).push(v);
  }
  const stopsAt = (v, st) => !!st && (vStops.get(v.id) || []).some(x => x.s.ID === st);
  const relV = v => stopsAt(v, selSt), relS = r => stopsAt({ id: selId }, r.id);   // rows linked to the selection
  // A vehicle whose route has stations stocked with different fuels may throw a tank of fuel away at every stop: a station
  // with Replace Differing Fuel on (the game's default) deletes the fuel in the vehicle and refills it with its own. FRM
  // doesn't report that setting (a station that did, as off, wouldn't count), so the swap is possible, not known.
  // null, or the stops that refuel it: [{ s, fuel }]
  const SWAP = "Possible fuel swap", UNSURE = "? Another station has the same name, and FRM doesn't say which one the route stops at.";
  function fuelSwap(v) {
    if (v.rail || v.air) return null;
    const at = stationsOf(v).flatMap(({ s, sure }) => (sure && s.ForceVehicleFuelType !== false ? s.FuelInventory || [] : []).filter(f => f.Amount > 0).map(f => ({ s, fuel: f.Name })));
    return new Set(at.map(x => x.fuel)).size > 1 ? at : null;
  }
  const swapText = at => at.map(x => `${x.fuel} at ${x.s.Name}`).join(", ");
  const SWAP_WHY = "A station with Replace Differing Fuel on, the game's default, deletes the fuel in the vehicle and refills it with its own, " +
    "so a tank of fuel may be lost at every stop. FRM doesn't report that setting, so this can't be confirmed from here.";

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
  const fuelLabel = n => n === SWAP ? `${WARN} ${SWAP}` : icon(n, "icon sm") + esc(n);
  const COLS = [   // sorted by type at first: it never changes, and ties fall back to vehicle ID, so rows stay put
    { key: "id", label: "Vehicle", minW: 106, val: vehicleName,   // the name, then the ID the maps show and a train's makeup
      cell: v => { const name = vehicleName(v), id = shortId(v.id), sub = [name.endsWith(id) ? "" : id, v.consist].filter(Boolean).join(" · ");
        return clamp(esc(name)) + (sub ? `<span class="sub muted">${esc(sub)}</span>` : ""); },
      filter: { text: v => vehicleName(v) + " " + shortId(v.id), placeholder: "#id or name" } },
    { key: "type", label: "Type", minW: 104, val: v => v.type,
      cell: v => `<span class="type"${v.golden ? ` data-tip="Golden Factory Cart"` : ""}>${typeImg(v.type, v.golden)}${esc(v.type)}</span>`,
      filter: { noun: "types", value: v => v.type, all: () => Object.keys(TYPES).map((t, ord) => ({ value: t, ord, label: typeImg(t) + t })) } },
    { key: "status", label: "Status", minW: 104, val: v => STATUS_ORDER[v.status],   // fits "Output full" on one line
      cell: v => {
        const at = v.status === "docking" ? nearestStation(v) : null, over = v.hovering && hoverPort(v);   // the game already points "next stop" past a station while docking there
        const where = over ? ` <span class="muted small">above ${esc(over.Name)}</span>` : at && at.name && at.dist < 60 ? ` <span class="muted small">at ${esc(at.name)}</span>` : "";
        return `<span class="pill s-${v.status}">${v.status === "error" ? esc(v.error) : statusLabel(v)}</span>${where}`;
      },
      filter: { noun: "statuses", value: v => v.status, all: () => STATUS.map((s, ord) => ({ value: s, ord, label: `<span style="color:${STATUS_COLOR[s]}">●</span> ${STATUS_LABEL[s]}` })) } },
    { key: "speed", label: "km/h", title: "Speed (km/h)", num: true, minW: 58, val: v => v.speed ?? -1,
      cell: v => v.speed === null ? `<span class="muted">—</span>` : v.speed.toFixed(0),
      filter: { noun: "", value: v => v.speed === null ? "" : v.speed > 1 ? "Moving (>1)" : "Stopped (≤1)" } },
    { key: "auto", label: "Auto", title: "Autopilot", minW: 58, val: v => v.autopilot ? 1 : 0, cell: v => v.autopilot ? "on" : `<span class="muted">off</span>`,
      filter: { noun: "", value: v => v.autopilot ? "On" : "Off" } },   // (not last: narrower than its filter, it would make the table scroll sideways)
    { key: "fuel", label: "Fuel", title: "Estimated fuel per minute; hover a cell for the fuel in the vehicle and at its stations", minW: 104, val: v => fuelDetails(v).rate ?? -1,
      cell: v => {
        const { name, rate } = fuelDetails(v);
        const text = rate == null ? "—/min" : `~${fuelNumber(rate)}/min`;
        return `<span class="${name ? "with-icon" : "muted"}">${fuelSwap(v) ? WARN : ""}${name ? icon(name, "icon sm") + text : "—"}</span>`;
      }, tip: v => fuelPop(v),
      filter: { noun: "fuels", value: v => [fuelDetails(v).name, fuelSwap(v) && SWAP], label: fuelLabel } },
    { key: "next", label: "Next stop", minW: 86, val: v => v.nextStop,
      cell: v => v.route === null ? `<span class="muted">n/a</span>` : v.nextStop ? clamp(esc(v.nextStop)) : `<span class="muted">—</span>`,
      tip: v => { const at = (vStops.get(v.id) || []).filter(x => x.s.Name === v.nextStop); return at.length === 1 && stationPopHtml({ kind: stopsFor(v).kind, s: at[0].s }); },
      filter: { noun: "stations", value: v => v.nextStop } },
    { key: "route", label: "Route", minW: 74, val: v => (v.route || []).map(w => w.name).join(" "),
      cell: v => {
        if (v.route === null) return `<span class="muted">needs patched FRM</span>`;
        if (!v.route.length) return `<span class="muted">no route</span>`;
        return clamp(v.route.map(w => w.next ? `<b>${esc(w.name)}</b>` : esc(w.name)).join(" → "));
      }, tip: v => routePop(v),
      filter: { noun: "stations", modes: "Route includes", value: v => (v.route || []).map(w => w.name) } },
    { key: "cargo", label: "Cargo", cls: "cargo", minW: 70, val: v => cargoText(v),
      cell: v => v.items.length ? v.items.map(i => `<span class="with-icon">${icon(i.name, "icon sm")}${esc(cargoItemText(i))}</span>`).join(", ") : `<span class="muted">empty</span>`,
      filter: { noun: "items", modes: "Carrying", value: v => v.items.map(i => i.name), label: n => icon(n, "icon sm") + esc(n) } },
    { key: "fill", label: "Fill", num: true, fitContent: true, val: v => v.fill,
      cell: v => `<span class="cell-split">${bar(v.fill)}<span>${pct(v.fill * 100)}</span></span>`,
      filter: { noun: "", value: v => v.fill <= 0 ? "Empty" : v.fill >= 0.999 ? "Full" : "Partial" } },
  ];

  // A drone port's status says whose it is. The game gives a port its drone's state wherever the drone is; here it's the
  // port's only while the drone is at it ("Home Drone Docking"), or flying ("Home Drone En Route"). What another port's drone
  // is doing at this one is "Visitor ..." when that's the bigger news: "Visitor Cannot Unload" is the full port a drone has
  // come to. Its own drone's Cannot Unload isn't an error: at home, the port has all it needs ("Output full", as its drone and
  // as a machine); at its other port it's that port's news and this one is Idle, as it is while its drone is busy there. Not Paired: it has no destination though it has a drone, or no
  // port flies to it. A drone only counts while its home port still says what it said when the drone was made (the drones
  // aren't fetched on every tab).
  const PORT_NEWS = ["Not Enough Fuel", "Cannot Unload", "Unloading", "Loading", "Docking", "Taking Off", "En Route"];   // biggest first
  const paired = s => s.PairedStation && s.PairedStation !== "None";
  // Why a station has no power, or "". Besides what any building can say (not wired up, fuse blown): it draws nothing at all.
  // A station with power always draws a little, and one fed by a track that's been cut keeps its circuit, so only that tells
  const stationOff = s => Pop.powerWhy(s.PowerInfo, s.PowerInfo?.MaxPowerConsumed > 0 && s.PowerInfo.PowerConsumed === 0);
  const lonePort = s => !paired(s) && ((s.DroneStatus || "No Drone") !== "No Drone" || !dronePorts.some(p => fixName(p.PairedStation) === s.Name));
  function portState(s) {
    const says = s.DroneStatus || "No Drone", news = t => PORT_NEWS.indexOf(t) + 1 || 99, at = v => atStation(v, s) && nearestStation(v).s === s;
    const seen = [...droneSeen.values()].filter(v => v.error === dronePorts.find(p => p.Name === v.home)?.DroneStatus), own = seen.find(v => v.home === s.Name);
    const raw = own?.status === "full" ? STATUS_LABEL.full : says === "Cannot Unload" || own && !at(own) && !["En Route", "Not Enough Fuel"].includes(says) ? "Idle" : says;
    const here = seen.filter(v => v.home !== s.Name && news(v.error) < 99 && v.error !== "En Route" && at(v)).sort((a, b) => news(a.error) - news(b.error));
    const guest = here[0] && news(here[0].error) < news(raw) ? here[0].error : "";
    const mine = ["Idle", "No Drone", "Not Enough Fuel", STATUS_LABEL.full].includes(raw) ? raw : "Home Drone " + raw, st = t => DRONE_STATUS[t] || (t === STATUS_LABEL.full ? "full" : "stopped");
    const text = stationOff(s) ? "No power" : DRONE_STATUS[guest || raw] !== "error" && lonePort(s) ? "Not Paired" : guest ? "Visitor " + guest : mine;
    const waiting = seen.filter(v => v.hovering && v.home !== s.Name && hoverPort(v) === s);   // above it, for their turn
    // port: its own status, whatever a visitor is doing and whether or not it's powered and paired
    return { text, st: text === "No power" ? "error" : text === "Not Paired" ? "serious" : st(guest || raw), port: { text: mine, st: st(raw) }, here, waiting, own };
  }
  // its cards give the port's own status where the pill is a visitor's or Not Paired (not when there's no power: it does nothing then), name the visiting drones (but the one
  // its red line names) with their pills, and give its own drone's pill and where it is
  function portDrones(s, { text, port, here, waiting, own }) {
    const spot = v => { if (v.hovering) return hoverPort(v); const p = nearestStation(v).s; return p && atStation(v, p) ? p : null; };
    const pill = v => Pop.pill(v.status === "error" ? v.error : statusLabel(v), VEH_STATUS_COLOR[v.status]);   // the drone's own, as in the Vehicles table
    const where = v => { const p = spot(v); return p ? p === s ? "here" : (v.hovering ? "above " : "at ") + esc(p.Name) : v.dest ? (v.hovering ? "on the way to " : "to ") + esc(v.dest) : ""; };
    return (port.text !== text && text !== "No power" ? Pop.row("Port status", Pop.pill(port.text, VEH_STATUS_COLOR[port.st])) : "") +
      here.filter(v => v.error !== "Cannot Unload" || stationOff(s)).concat(waiting).map(v => Pop.row("Visitor", esc(vehicleName(v)) + " " + pill(v))).join("") +
      (own ? Pop.row("Home drone", pill(own) + Pop.unit(where(own))) : "");
  }
  // What a truck station is doing, Transferring or Idle: FRM's LoadMode says that for now, IsTransferring once it's there (see
  // stationRows). Never LoadMode as it comes: https://github.com/porisius/FicsitRemoteMonitoring/issues/344 asks for it to become
  // the station's Load or Unload setting, and shown as the status an idle station set to Load would then read "Loading" forever
  const truckBusy = s => (s.IsTransferring ?? s.LoadMode === "Transferring") ? "Transferring" : "Idle";
  // What a station is doing and how that's coloured: { status, st, port }. One answer for the Stations table's pill, the cards
  // and its square on the maps (red while st is "error"), worked out once per station as polled: the maps ask on every frame
  let stStates = new WeakMap();
  function stationState(kind, s) {
    let state = stStates.get(s);
    if (!state) {
      const busy = kind === "train" && (s.CargoInventory || []).map(p => p.LoadingStatus).find(x => x && !/^(Idle|Empty Platform)$/.test(x));
      const port = kind === "drone" && portState(s), status = stationOff(s) ? "No power" : kind === "truck" ? truckBusy(s) : port ? port.text : busy || "Idle";
      stStates.set(s, state = { status, st: status === "No power" ? "error" : port ? port.st : status === "Idle" ? "stopped" : "docking", port });
    }
    return state;
  }
  // a station's layer on a map: its type's, or Problem while its pill is red (and that layer's switched on, whatever the legend's pass shows)
  const lit = (mv, k) => mv.layers.find(l => l.key === k)?.on;
  const stationKey = (mv, kind, s) => lit(mv, "stationBad") && stationState(kind, s).st === "error" ? "stationBad" : STATION_LAYER[kind];
  const stationColor = (kind, s, mv = vmap) => kind && stationKey(mv, kind, s) === "stationBad" ? VEH_COLOR.error : STATION_COLOR[kind];
  // the Stations table: truck stations, train stations and drone ports, one row each
  const ST_TYPES = { truck: "Truck Station", fluid: "Fluid Truck Station", train: "Train Station", drone: "Drone Port" };
  // inventory slots of the station containers (wiki): freight platform 48, truck station 48, drone port 18 on each
  // side (to send / received); a fuel buffer takes one stack; a fluid platform or truck station holds 3,200 m³
  const STATION_SLOTS = { train: 48, truck: 48, drone: 18, fuel: 1, tankM3: 3200 };
  const stationRows = () => [["truck", truckStations], ["train", trainStations], ["drone", dronePorts]].flatMap(([kind, list]) => list.map(s => {
    const type = kind === "truck" && /Fluid/i.test(s.ClassName) ? "fluid" : kind, sum = {};
    // keep the room for each item too: slots and tank of every container holding it
    const add = (inv, slots = 0, tankM3 = 0) => {
      for (const i of inv || []) if (i.Amount > 0) {
        const g = sum[i.Name] || (sum[i.Name] = { amount: 0, stack: i.MaxAmount || 0, slots: 0, tankM3: 0 });
        g.amount += i.Amount; g.stack = i.MaxAmount || g.stack;
        if (slots) g.slots += slots;
        if (tankM3 && fluidSet.has(i.Name)) g.tankM3 += tankM3;
      }
    };
    if (kind === "train") for (const p of s.CargoInventory || []) add(p.Inventory, STATION_SLOTS.train, STATION_SLOTS.tankM3);
    else if (kind === "drone") { add(s.InputInventory, STATION_SLOTS.drone); add(s.OutputInventory, STATION_SLOTS.drone); }
    else add(s.Inventory, STATION_SLOTS.truck, STATION_SLOTS.tankM3);
    // Its two settings, null where there's none or FRM doesn't report it yet. Both show up by themselves once FRM does:
    //  - mode, whether it loads or unloads. A truck station's LoadMode only says Transferring or Idle for now:
    //    https://github.com/porisius/FicsitRemoteMonitoring/issues/344 asks for LoadMode to say Loading or Unloading and for a
    //    separate IsTransferring, which truckBusy() reads as soon as it's sent
    //  - replace, a truck station's Replace Differing Fuel. FRM doesn't send it yet; ForceVehicleFuelType is the name asked
    //    for in https://github.com/porisius/FicsitRemoteMonitoring/issues/343 (here and in fuelSwap(), should it get another)
    const modes = kind === "truck" ? [s.LoadMode] : kind === "train" ? (s.CargoInventory || []).map(p => p.LoadingMode) : [];
    return { id: s.ID, kind, s, type, items: Object.entries(sum).sort((a, b) => b[1].amount - a[1].amount).map(([name, g]) => {
        const it = itemOf(name, g.amount);
        return { ...it, MaxAmount: g.stack, slots: g.slots, tankM3: it.unit ? g.tankM3 || undefined : undefined };
      }),
      mode: ["Load", "Unload"].filter(m => modes.some(x => String(x).startsWith(m))).join(" + ") || null,
      replace: kind === "truck" && typeof s.ForceVehicleFuelType === "boolean" ? (s.ForceVehicleFuelType ? "On" : "Off") : null,
      fuel: kind === "train" ? null : (s.FuelInventory || []).filter(f => f.Amount > 0),
      ...stationState(kind, s) };
  }));
  // the vehicles on a station's route that may swap fuel there (see fuelSwap)
  const swapsAt = r => (sVehicles.get(r.id) || []).filter(v => fuelSwap(v)?.some(x => x.s.ID === r.id));
  const ST_COLS = [   // sorted by type, then name, at first: neither changes, so rows stay put
    { key: "id", label: "Station", minW: 120, val: r => r.s.Name,
      cell: r => clamp(esc(r.s.Name)) + `<span class="sub muted">${esc(shortId(r.id))}</span>`,
      filter: { text: r => r.s.Name + " " + shortId(r.id), placeholder: "#id or name" } },
    { key: "type", label: "Type", minW: 124, val: r => Object.keys(ST_TYPES).indexOf(r.type) + " " + r.s.Name,
      cell: r => `<span class="with-icon">${icon(ST_TYPES[r.type], "icon sm")}${clamp(ST_TYPES[r.type])}</span>`,
      filter: { noun: "types", value: r => ST_TYPES[r.type], all: () => Object.values(ST_TYPES).map((value, ord) => ({ value, ord, label: icon(value, "icon sm") + value })) } },
    { key: "status", label: "Status", minW: 132, title: "What the station is doing (a train station: its busiest platform; a drone port: what its home drone or a visiting drone is doing at it, or what's wrong with it)", val: r => r.status,
      cell: r => `<span class="pill s-${r.st}">${esc(r.status)}</span>`,
      tip: r => { const more = stationWhy(r.kind, r.s) + (r.port ? portDrones(r.s, r.port) : ""); return more && stationPop(r, more); },
      filter: { noun: "statuses", value: r => r.status } },
    { key: "mode", label: "Mode", minW: 62, title: "Whether the station loads vehicles or unloads them (a train station: its freight platforms)", val: r => r.mode || "~", cell: r => setting(r.mode),
      tip: r => stationPop(r, (r.mode ? Pop.row("Load / Unload", r.mode) : "") + (r.kind === "train" ? (r.s.CargoInventory || []).map((p, i) => Pop.row(`Platform ${i + 1}`, esc(p.LoadingMode || "–"))).join("")
        : r.mode ? "" : Pop.note(r.kind === "truck" ? "FRM doesn't report this setting yet: its LoadMode only says whether the station is transferring or idle." : "A drone port sends and receives."))),
      filter: { noun: "settings", value: r => r.mode || unset(r) } },
    { key: "fuel", label: "Fuel", minW: 150, title: "Fuel stocked for the vehicles that stop here", val: r => r.fuel?.[0]?.Name || "~",
      cell: r => !r.fuel ? NA : !r.fuel.length ? `<span class="muted">none</span>`
        : `<span class="with-icon">${swapsAt(r).length ? WARN : ""}${icon(r.fuel[0].Name, "icon sm")}${clamp(esc(r.fuel.map(f => cargoItemText(itemOf(f.Name, f.Amount))).join(", ")))}</span>`,
      tip: r => stationPop(r, r.fuel ? stationFuel(r) + swapRows(r) : Pop.note("Trains use electricity, not vehicle fuel.")),
      filter: { noun: "fuels", value: r => r.fuel && (r.fuel.length ? [...r.fuel.map(f => f.Name), swapsAt(r).length ? SWAP : null] : "None"), label: n => n === "None" ? n : fuelLabel(n) } },
    { key: "replace", label: "Replace", minW: 74, title: "Whether a truck station replaces differing fuel (its Replace Differing Fuel setting)", val: r => r.replace || "~", cell: r => setting(r.replace),
      hide: rows => !rows.some(r => r.replace),   // (until FRM reports it)
      tip: r => stationPop(r, (r.replace ? Pop.row("Replace fuel", r.replace) : "") + Pop.note(r.kind !== "truck" ? "Only truck stations have this setting."
        : (r.replace ? "" : "FRM doesn't report this setting here. ") + "A station with Replace Differing Fuel on, the game's default, deletes the fuel in a vehicle that carries another and refills it with its own.")),
      filter: { noun: "settings", value: r => r.replace || unset(r) } },
    { key: "items", label: "Contents", cls: "cargo", minW: 84, title: "What's in the station (a train station: its freight platforms; a drone port: what it has to send and has received), and how fast that changes",
      val: r => r.items.map(cargoItemText).join(", "),
      cell: r => r.items.length ? r.items.map(i => `<span class="with-icon">${icon(i.name, "icon sm")}${esc(cargoItemText(i))}</span>`).join(", ") +
        `<div class="sub muted">${flowText(r)}</div>` : `<span class="muted">empty</span>`,
      tip: r => stationPop(r, holds(r, 10) + Pop.note(flowNote(r))),
      filter: { noun: "items", modes: "Holding", value: r => r.items.map(i => i.name), label: n => icon(n, "icon sm") + esc(n) } },
    { key: "veh", label: "Vehicles", minW: 84, title: "Vehicles whose route stops here", val: r => sVehicles.get(r.id)?.length || 0,
      cell: r => { const vs = sVehicles.get(r.id) || [], n = {}, unsure = vs.some(v => !sureAt(v, r));
        for (const v of vs) n[v.type] = (n[v.type] || 0) + 1;
        return vs.length ? Object.entries(n).map(([t, c]) => `${c} × ${esc(t)}`).join("<br>") + (unsure ? ` ${UNKNOWN}` : "") : `<span class="muted">none</span>`; },
      tip: r => { const vs = sVehicles.get(r.id) || [], unsure = vs.some(v => !sureAt(v, r));
        return vs.length && stationPop(r, vs.map(v => Pop.row(`${fuelSwap(v)?.some(x => x.s.ID === r.id) ? WARN + " " : ""}${esc(vehicleName(v))}${sureAt(v, r) ? "" : " " + UNKNOWN}`,
          Pop.pill(statusLabel(v), VEH_STATUS_COLOR[v.status]))).join("") + (unsure ? Pop.note(UNSURE) : "")); },
      filter: { noun: "types", value: r => sVehicles.has(r.id) ? [...new Set(sVehicles.get(r.id).map(v => v.type))] : "None", label: n => n === "None" ? n : typeImg(n) + n } },
  ];
  const sureAt = (v, r) => vStops.get(v.id).find(x => x.s.ID === r.id).sure;

  // How fast a station's contents rise or fall. FRM doesn't say, so it's measured from the amounts the station polls bring
  // anyway: one reading every 15 s, kept for 10 min, and the change from the oldest to the newest once they're a minute apart
  const flow = new Map();   // station ID -> [{ t, n: { item: amount } }]
  function sampleFlow(rows) {
    const t = Date.now();
    for (const r of rows) {
      const h = flow.get(r.id) || flow.set(r.id, []).get(r.id);
      if (h.length && t - h.at(-1).t < 15000) continue;
      h.push({ t, n: Object.fromEntries(r.items.map(i => [i.name, i.amount])) });
      while (t - h[0].t > 600000) h.shift();
    }
  }
  function flowOf(r, i) {   // an item's change per minute at a station: "+12/min", "steady", or "" while it's too soon to say
    const h = flow.get(r.id), min = h ? (h.at(-1).t - h[0].t) / 60000 : 0;
    if (min < 1) return "";
    const n = ((h.at(-1).n[i.name] || 0) - (h[0].n[i.name] || 0)) / min;
    return Math.abs(n) < 0.05 ? "steady" : `${n > 0 ? "+" : "−"}${fmtRate(Math.abs(n))}${i.unit ? " " + i.unit : ""}/min`;
  }
  const flowText = r => { const all = r.items.map(i => [i, flowOf(r, i)]), moving = all.filter(x => x[1] !== "steady");
    return !all[0][1] ? "measuring…" : !moving.length ? "steady" : moving.map(([i, f]) => (all.length > 1 ? esc(i.name) + " " : "") + f).join(", "); };
  const flowNote = r => { const h = flow.get(r.id), min = h ? (h.at(-1).t - h[0].t) / 60000 : 0;
    return min < 1 ? "How fast the contents change shows after a minute on this tab." : `Change per minute, measured over the last ${fmtNum(min)} min on this tab.`; };

  // ---- popup cards for the tables' cells ----------------------------------------------
  const NA = `<span class="muted">—</span>`, UNKNOWN = `<span class="muted">?</span>`;
  // a station's setting: a dash where it has none, or FRM doesn't report it
  const setting = x => x || NA, unset = r => r.kind === "truck" ? "Not reported" : "No such setting";
  const rowOf = s => stTable.rows?.find(r => r.id === s.ID);
  const stationPop = (r, body) => Pop.head(r.s.Name, { id: shortId(r.id), sub: ST_TYPES[r.type].toLowerCase(), status: r.status, color: VEH_STATUS_COLOR[r.st] }) + body;
  // what a station holds, with how fast each item changes and the room for it in the container (or containers) holding it
  const holds = (r, max) => !r.items.length ? Pop.note("empty") : r.items.slice(0, max).map(i => { const f = flowOf(r, i);
    const fluid = !!i.unit, stack = i.MaxAmount, fit = i.slots ?? 0;
    const cap = fluid ? (i.tankM3 || (fit === 1 && stack >= 1 ? stack : 0)) : (fit && stack >= 1 ? fit * stack : 0);
    const amount = fmtNum(i.amount, fluid && i.amount < 10 ? 1 : 0);
    return Pop.item(i.name, `${amount}${cap ? Pop.unit(`/ ${fmtNum(cap)}${fluid ? " m³" : ""}`) : fluid ? Pop.unit("m³") : ""}${f ? Pop.unit("· " + f) : ""}`); }).join("") + (r.items.length > max ? Pop.note(`+${r.items.length - max} more`) : "");
  const stationFuel = r => !r.fuel ? "" : (r.fuel.length ? Pop.sec("Fuel") + Pop.items(r.fuel, { slots: STATION_SLOTS.fuel }) : Pop.row("Fuel", `<span class="muted">none</span>`)) +
    (r.replace ? Pop.row("Replace fuel", r.replace) : "");
  const swapRows = r => { const vs = swapsAt(r);
    return vs.length ? Pop.note(`⚠ ${SWAP} for ${esc(vs.map(vehicleName).join(", "))}: other stations on ${vs.length === 1 ? "its route stock" : "their routes stock"} another fuel.`, "warn-text") + Pop.note(SWAP_WHY) : ""; };
  // which of its route's stops a station is: all of that name, "or" when several stations share it
  function stopTag(v, s, at) {
    const is = v.route.flatMap((w, i) => w.name === s.Name ? [i] : []), shared = at.filter(x => x.s.Name === s.Name).length > 1;
    return v.type === "Drone" ? (is[0] === 0 ? "Home" : "Paired") : `Stop ${is.map(i => i + 1).join(shared ? " or " : " & ")}/${v.route.length}`;
  }
  // a vehicle's stations, one section each: its settings and fuel and, in full, what it holds
  function stopsPop(v, full) {
    const at = vStops.get(v.id) || [], max = full ? 5 : 8;
    const html = at.slice(0, max).map(({ s, sure }) => { const r = rowOf(s);
      return !r ? "" : Pop.sec(`${stopTag(v, s, at)} · ${s.Name} ${shortId(s.ID)}${sure ? "" : " ?"}${s.Name === v.nextStop ? " → next" : ""}`) +
        (r.mode ? Pop.row("Load / Unload", r.mode) : "") + stationFuel(r) + (!full ? "" : r.items.length ? holds(r, 3) : Pop.row("Contents", `<span class="muted">empty</span>`)); }).join("") +
      (at.length > max ? Pop.note(`+${at.length - max} more`) : "");
    return html + (at.some(x => !x.sure) ? Pop.note(UNSURE) : "");
  }
  function fuelPop(v) {
    const { name, rate, note } = fuelDetails(v), swap = fuelSwap(v);
    return Pop.head(vehicleName(v), { id: shortId(v.id), sub: "fuel", status: swap && SWAP, color: "var(--warn)" }) +
      (swap ? Pop.note("⚠ Stations on its route stock different fuels.", "warn-text") + Pop.note(SWAP_WHY) : "") +
      Pop.sec(v.air ? "At its home port" : "In the vehicle") + (v.fuel ? Pop.items(v.fuel, { empty: v.hasFuel === false ? "out of fuel" : "none", slots: 1 }) : name ? Pop.item(name, "") : "") +
      (rate == null ? "" : Pop.row("Burning", `~${fuelNumber(rate)}${Pop.unit("/min")}`)) + Pop.note(esc(note)) + (v.rail || v.type === "Factory Cart" ? "" : stopsPop(v));
  }
  const routePop = v => v.route === null ? Pop.note(`Stock FRM reports every route as the placeholder "PathName".`) : v.route.length &&
    Pop.head(vehicleName(v), { id: shortId(v.id), sub: `route · ${v.route.length} stop${v.route.length === 1 ? "" : "s"}`, status: statusLabel(v), color: VEH_STATUS_COLOR[v.status] }) + stopsPop(v, true);
  let table, stTable, shownSt = null;   // shownSt: the IDs of the stations the Stations table's filters leave (the map shows those)
  const visible = () => table.filtered;
  function renderTable() {
    stStates = new WeakMap();   // (a drone port's depends on the drones too)
    // (not until every kind of station has arrived: the table sizes its columns from the first rows it's given)
    const rows = Object.values(stationStatus).includes("loading") ? [] : stationRows(), count = (t, all) => t.shown.length < all.length ? `${t.shown.length} of ${all.length}` : `${all.length}`;
    if (selSt && !rows.some(r => r.id === selSt)) { selSt = null; table.relate(); }   // gone, and its list of vehicles with it
    link(); sampleFlow(rows);
    table.render(vehicles); stTable.render(rows);
    syncNetFocus();
    shownSt = new Set(stTable.filtered.map(r => r.id));
    vmap?.noteHidden(visible().length + shownSt.size, vehicles.length + rows.length, "vehicles and stations", "the tables'", () => { table.clearFilters(); stTable.clearFilters(); });
    // (how many of them are the selection's, once its filter is taken off: while it's on, they're all the table lists)
    $("vCount").textContent = count(table, vehicles) + (selSt && !table.rel ? ` · ${table.shown.filter(relV).length} stop there` : "");
    $("sCount").textContent = count(stTable, rows) + (selId && !stTable.rel ? ` · ${stTable.shown.filter(relS).length} on its route` : "");
    $("vClear").disabled = !table.hasFilters(); $("sClear").disabled = !stTable.hasFilters();
  }
  function initTable() {
    // in both tables the rows linked to the selection (the vehicles that stop at the selected station, the selected vehicle's
    // stations) are marked, where they are
    const opts = (isSel, rel, attr) => ({ sortKey: "type", isSel, onFilter: () => { renderTable(); vmap.draw(); },
      rowAttrs: r => `data-${attr}="${esc(r.id)}" class="${isSel(r) ? "sel" : ""}${rel(r) ? " rel" : ""}"` });
    table = new DataTable($("vTable"), COLS, { ...opts(v => v.id === selId, relV, "id"), storeKey: "vt.sort", empty: "No vehicles to show." });
    stTable = new DataTable($("sTable"), ST_COLS, { ...opts(r => r.id === selSt, relS, "st"), storeKey: "vt.st", empty: "No stations to show." });
    $("vClear").addEventListener("click", () => table.clearFilters());
    $("sClear").addEventListener("click", () => stTable.clearFilters());
    const ROWS = "tr[data-id], tr[data-st]";
    for (const t of [table, stTable]) {
      t.el.addEventListener("mousemove", e => { const d = e.target.closest(ROWS)?.dataset; setHover(d?.id || null, d?.st || null); });
      onLeave(t.el, () => setHover(null));
      onPick(t.el, ROWS, ({ dataset: d }) => d.st ? pick(d.st, false, true) : pick(d.id));
    }
  }
  const stationNetIds = s => [s.ID, ...(s.CargoInventory || []).map(p => p.ID)].filter(id => id != null);
  const stationCircuits = s => [s.PowerInfo?.CircuitID, ...(s.CargoInventory || []).map(p => p.PowerInfo?.CircuitID)].filter(c => c != null && c >= 0);
  function syncNetFocus() {
    if (!vmap) return;
    const r = selSt && stTable?.rows?.find(x => x.id === selSt);
    vmap.setNetFocus(r ? NetFocus.buildings(stationNetIds(r.s), stationCircuits(r.s))
      : selId ? NetFocus.buildings([]) : null);   // a vehicle touches no belt, pipe or power network
  }
  // select a vehicle, or a station (null: nothing): its row and marker stand out. A vehicle: what's off its route fades
  function select(id, st = null) {
    if (vmap.following?.id === selId) vmap.stopFollow();   // the map was following the one that's no longer selected
    selId = id; selSt = st;
    // the other table lists what goes with it: a vehicle's stations, the vehicles that stop at a station
    const v = id && vehicles.find(x => x.id === id), r = st && stTable.rows?.find(x => x.id === st);
    if (v) stTable.relate({ test: x => stopsAt({ id }, x.id), html: `${typeImg(v.type, v.golden)}<b>${esc(vehicleName(v))}</b>` });
    else if (r) table.relate({ test: x => stopsAt(x, st), html: `${icon(ST_TYPES[r.type], "icon sm")}<b>${esc(r.s.Name)}</b>` });
    else { table.relate(); stTable.relate(); }
    renderTable(); syncNetFocus(); vmap.draw();
  }
  // a row or marker was clicked. A double click puts it in the middle of the map (a vehicle is followed), a triple click zooms in on it too
  function pick(id, fromMap = false, station = false) {
    tap((station ? "station " : "vehicle ") + id, { on: () => (station ? selSt : selId) === id, clear: () => select(null),
      frame: () => { const p = station && stationPos(id); if (p) vmap.fitBox([p], 40, true); else if (!station) startFollow(id, true); },
      pick: () => { select(station ? null : id, station ? id : null); if (fromMap) (station ? stTable : table).reveal(r => r.id === id); } });
  }
  const stationPos = id => { const l = stTable.rows?.find(r => r.id === id)?.s.location; return l && worldToImg(l.x, l.y); };   // where a station is on the map (image px)
  function setHover(id, st = null) {   // a vehicle's or a station's row or marker is under the mouse: both light up
    if (id === hoverId && st === hoverSt) return;
    hoverId = id; hoverSt = st;
    table.highlight(id && (v => v.id === id)); stTable.highlight(st && (r => r.id === st)); vmap.draw();
  }

  function renderStats() {
    const counts = Object.fromEntries(STATUS.map(s => [s, 0])), swaps = vehicles.filter(fuelSwap).length;
    vehicles.forEach(v => counts[v.status]++);
    $("statsVeh").innerHTML =
      `<span class="stat"><b>${vehicles.length}</b>vehicles</span>` +
      `<span class="stat" style="color:var(--ok)"${goStat("vehicles", "moving")}><b>${counts.moving}</b>moving</span>` +
      `<span class="stat" style="color:var(--info)"${goStat("vehicles", "docking")}><b>${counts.docking}</b>docking</span>` +
      (counts.full ? `<span class="stat" style="color:var(--info)"${goStat("vehicles", "full")}><b>${counts.full}</b>output full</span>` : "") +
      `<span class="stat muted"${goStat("vehicles", "stopped")}><b>${counts.stopped}</b>stopped</span>` +
      (counts.error ? `<span class="stat" style="color:var(--bad)"${goStat("vehicles", "error")}><b>${counts.error}</b>${counts.error === 1 ? "error" : "errors"}</span>` : "") +
      (swaps ? `<span class="stat" style="color:var(--warn)"${goStat("vehicles", "swap", "Vehicles whose route has stations stocked with different fuels: click to show only these, again to show all")}><b>⚠ ${swaps}</b>possible fuel ${swaps === 1 ? "swap" : "swaps"}</span>` : "") +
      `<span class="stat"><b>${vehicles.filter(v => v.items.length).length}</b>loaded</span>` +
      `<span class="stat"><b>${truckStations.length + trainStations.length + dronePorts.length}</b>stations</span>`;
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
      if (selId && !ids.has(selId)) { selId = null; stTable?.relate(); }   // gone (the map stops following it by itself), and its list of stations with it
      vehicles = next;
      for (const v of vehicles) if (v.status === "docking") {   // docking: the station it's at is one of its route's (see stationsOf)
        const at = nearestStation(v);
        if (at.dist < 60) (docks.get(v.id) || docks.set(v.id, new Set()).get(v.id)).add(at.s.ID);
      }

      const routesSupported = !wheeled.length || wheeled.some(c => Array.isArray(c.Route));
      const awaited = going?.id && !tabLink.ready("", going.id);   // a link led here, to a vehicle that isn't in the list (yet)
      banner.style.display = routesSupported && !awaited ? "none" : "block";
      banner.textContent = awaited ? "The selected vehicle is not available yet." :
        "Route / Next stop for wheeled vehicles need the patched FRM build — this server runs stock FRM, which reports every route as the placeholder \"PathName\". Trains show their timetable either way.";
      setConn(true);
      // the tab has its data: what a jump here came for (a vehicle's or a station's marker on another tab's map) can be selected
      // now, and the map is drawn so MapView.take() gets its turn (its own vehicles and stations aren't map points)
      vmap.readyAt ??= performance.now();
      renderStats(); renderTable(); renderLayerButtons(); vmap.draw();
      if (!fitted && vehicles.length) { vmap.autoFit(); fitted = true; }
    } catch (e) {
      setConn(false, e.message);
    }
  }
  // FRM sends station names with accents double-encoded ("CafÃ©" for "Café"); timetables have them right
  const fixName = s => { try { return typeof s === "string" && /[ÃÂ]/.test(s) ? decodeURIComponent(escape(s)) : s; } catch { return s; } };
  const fixNames = list => (list || []).map(x => x && x.Name ? { ...x, Name: fixName(x.Name) } : x);
  const setDronePorts = ports => {
    dronePorts = fixNames(ports); stationStatus.drone = "ready"; droneSeen.clear();   // their drones are made next (fromDrone)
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
      return v.status === "full" ? Pop.why("info", `Output full: no room to unload at ${esc(v.home)}`) : "";
    }
    if (v.status === "error") return Pop.why("bad", esc(trainErr(v.error) || v.error));
    if (v.hasFuel === false && v.autopilot && !v.driver) return Pop.why("bad", "Out of fuel");
    return "";
  }
  // the same, as plain text (Overview's attention list and stuck vehicles)
  const vehicleProblem = v => { const d = document.createElement("div"); d.innerHTML = vehicleWhy(v); return d.textContent || v.error || ""; };
  // one line under a station's title when something's wrong
  function stationWhy(kind, s) {
    const pw = stationOff(s);
    if (pw) return pw;
    const stuck = kind === "drone" && portState(s).here.find(v => v.error === "Cannot Unload");
    if (stuck) return Pop.why("bad", `${esc(vehicleName(stuck))} can't unload: this port is full`);
    if (kind === "drone" && lonePort(s)) return Pop.why("serious", `Not paired with another port${(s.DroneStatus || "No Drone") !== "No Drone" ? ": its drone has nowhere to go" : ", and no port flies to it"}`);
    if (kind === "drone" && portState(s).text === STATUS_LABEL.full) return Pop.why("info", `Output full: ${(s.OutputInventory || []).filter(i => i.Amount > 0).map(i => esc(i.Name)).join(", ") || "no room to unload"}`);
    return "";
  }
  async function pollStatic() {
    const [ts, rs, ds] = await Promise.allSettled([getJSON("getTruckStation"), getJSON("getTrainStation"), getJSON("getDroneStation")]);
    for (const [kind, result] of [["truck", ts], ["train", rs], ["drone", ds]])
      stationStatus[kind] = result.status === "fulfilled" ? "ready" : "unavailable";
    if (ts.status === "fulfilled") truckStations = fixNames(ts.value);
    if (rs.status === "fulfilled") trainStations = fixNames(rs.value);
    if (ds.status === "fulfilled") dronePorts = fixNames(ds.value);
    // some aren't wired up: that's no trouble if the machines show the No Power rule is on (Pop.powerFree)
    if (Pop.powerFree || [...truckStations, ...trainStations, ...dronePorts].some(s => s.PowerInfo?.CircuitID === -1)) await Production.snapshot(20).catch(() => {});
    if (vmap) renderLayerButtons();
    for (const listener of stationListeners) listener();
  }
  // the roads and tracks (the big ones): fetched again only where they are drawn, not for a map that has just its stations on
  async function pollLines() {
    const [ps, rl] = await Promise.allSettled([getJSON("getVehiclePaths"), getJSON("getTrainRails")]);
    if (ps.status === "fulfilled") paths = ps.value.map(p => ({ cart: /FactoryCart/i.test(p.ClassName), pts: p.PathPoints || [] }));
    if (rl.status === "fulfilled") { rails = rl.value.map(r => ({ pts: r.SplineData?.length ? r.SplineData : [r.location0, r.location1].filter(Boolean) })); railNet = buildRailNet(rl.value); }
    if (vmap) renderLayerButtons();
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
    // (always: on to start with on every map, like the bottlenecks. It only colours the stations of the types that show)
    { key: "stationBad", group: "Stations", label: "Problem", swatch: `background:${VEH_COLOR.error};width:9px;height:9px;border-radius:2px`, always: true,
      count: mv => [["truck", truckStations], ["train", trainStations], ["drone", dronePorts]].reduce((n, [kind, list]) => n + (lit(mv, STATION_LAYER[kind]) ? list.filter(s => stationState(kind, s).st === "error").length : 0), 0) },
  ];
  let vmap, canvas, ctx, view;
  function initMap() {
    vmap = new MapView($("vehMap"), {
      storeKey: "vt.layers", animate: () => mapMoving(), fitLabel: "Fit vehicles",
      layerMenu: true, drawsNetwork: true, world: { replaces: ["veh"] },   // its own vehicles (per type) instead of the shared arrows
      followPos: id => { const m = motion.get(id); return m && (() => interp(m, performance.now())); },   // a vehicle followed from another map: where it's drawn here
      // a layer per vehicle type (picture + count), then the transport network; every other kind of thing is in the Layers menu, off
      layers: [...Object.keys(TYPES).map(t => ({ key: "v:" + t, group: "Vehicles", label: t, swatchHtml: typeImg(t),
                legend: "vehicles", count: () => vehicles.filter(v => v.type === t).length })), ...networkLayers()],
      draw: (c, now) => draw(now),
      fitTo: () => { const vs = onMap(); return (vs.length ? vs : vehicles).map(v => worldToImg(v.loc.x, v.loc.y)); },
      onClick: p => { if (!p) { if (selId || selSt) select(null); }   // empty map
        else if (p.layer === "veh" && vehicles.some(v => v.id === p.id)) return pick(p.id, true), true;   // its arrow on another tab's map
        else if (Object.values(STATION_LAYER).includes(p.layer) && stTable.rows?.some(r => r.id === p.id)) return pick(p.id, true, true), true; },   // a station clicked on another tab's map
      onSpot: (mx, my) => {   // clicking a vehicle or a station on the map is like clicking its row
        const hit = spotAt(mx, my); if (hit) pick(hit.v?.id || hit.s.ID, true, !hit.v);
        return !!hit;
      },
    });
    canvas = vmap.canvas; ctx = vmap.ctx; view = vmap.view;   // screen = img * s + o  (CSS px)

    // the vehicle ({ v }) or station ({ kind, s }) under the cursor, whichever is nearer; right on a vehicle: the vehicle
    const spotAt = (mx, my) => { const v = vehicleAt(mx, my), st = stationAt(mx, my); return v && (!st || v.d < 7 || v.d <= st.d) ? v : st; };
    canvas.addEventListener("pointermove", e => {   // hovering a marker highlights its row
      if (vmap.dragging || e.pointerType === "touch") return;
      const r = canvas.getBoundingClientRect(), hit = spotAt(e.clientX - r.left, e.clientY - r.top);
      setHover(hit?.v?.id || null, hit?.s?.ID || null);
    });
    // what's under the cursor, for the legend (vehicles and stations are drawn by this tab, not as map points)
    vmap.opts.legendAt = (mx, my) => { const hit = spotAt(mx, my);
      return hit?.v ? { set: "vehicles", st: hit.v.status } : hit ? { key: hit.key } : null; };
    vmap.opts.extraTip = (mx, my) => { const hit = spotAt(mx, my); return hit?.v ? vehiclePop(hit.v) : hit ? stationPopHtml(hit) : null; };   // its popup
    vmap.opts.goalAt = (mx, my) => { const hit = spotAt(mx, my); return hit?.v ? hit.v.loc : hit?.s.location; };   // what extraTip is about, for the players' directions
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
      if (mv === vmap && shownSt && !shownSt.has(s.ID) && s.ID !== selSt) continue;   // hidden by the Stations table's filters
      const p = mv.toScreen(worldToImg(s.location.x, s.location.y)), d = Math.hypot(p.x - mx, p.y - my);
      if (d < bd) { bd = d; best = { kind, s, d, key: stationKey(mv, kind, s) }; }   // key: its entry in the legend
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
  const VEH_STATUS_COLOR = { moving: "var(--ok)", docking: "var(--info)", full: "var(--info)", stopped: "#c5cad3", driven: "var(--driven)", error: "var(--bad)", serious: "var(--serious)" };
  const stationPower = s => s.PowerInfo ? Pop.row("Power", Pop.mw(s.PowerInfo.PowerConsumed || 0, s.PowerInfo.MaxPowerConsumed)) + Pop.grid(s.PowerInfo.CircuitID) : "";
  // vehicles parked at a station right now
  const dockedAt = (s, list = vehicles) => list.filter(v => atStation(v, s) && ["docking", "full", "stopped"].includes(v.status));
  function stationPopHtml({ kind, s }, list) {
    const docked = dockedAt(s, list), dockRow = docked.length ? Pop.row("Vehicles here", docked.map(v => `${esc(v.type)} ${esc(shortId(v.id))}`).join(", ")) : "";
    if (kind === "truck") {
      const mode = stationOff(s) ? "No power" : truckBusy(s), swaps = (list || vehicles).filter(v => fuelSwap(v)?.some(x => x.s.ID === s.ID));
      return Pop.head(s.Name, { id: shortId(s.ID), sub: "truck station", status: mode, color: VEH_STATUS_COLOR[mode === "No power" ? "error" : mode === "Idle" ? "stopped" : "docking"] }) + stationWhy(kind, s) +
        Pop.sec("Station") + (s.StationStatus ? Pop.row("Status", esc(s.StationStatus)) : "") + dockRow + stationPower(s) +
        Pop.sec("Inventory") + Pop.items(s.Inventory, { max: 10, slots: STATION_SLOTS.truck, tankM3: STATION_SLOTS.tankM3 }) +
        ((s.FuelInventory || []).some(i => i.Amount > 0) ? Pop.sec("Fuel for trucks") + Pop.items(s.FuelInventory, { slots: STATION_SLOTS.fuel }) +
          (swaps.length ? Pop.note(`⚠ ${SWAP} for ${esc(swaps.map(vehicleName).join(", "))}: other stations on ${swaps.length === 1 ? "its route stock" : "their routes stock"} another fuel`, "warn-text") : "") : "") + Pop.where(s.location);
    }
    if (kind === "train") {
      const plats = s.CargoInventory || [], off = stationOff(s);
      return Pop.head(s.Name, { id: shortId(s.ID), sub: "train station", status: off ? "No power" : `${plats.length} platform${plats.length === 1 ? "" : "s"}`, color: off ? VEH_STATUS_COLOR.error : STATION_COLOR.train }) + off +
        Pop.sec("Station") + dockRow + stationPower(s) +
        (plats.map((pl, i) => Pop.sec(`Platform ${i + 1} · ${pl.LoadingMode || pl.Name || "freight"}${pl.DockingStatus && !/None/.test(pl.DockingStatus) ? " · " + pl.DockingStatus : ""}`) +
          Pop.items(pl.Inventory, { max: 6, slots: STATION_SLOTS.train, tankM3: STATION_SLOTS.tankM3 })).join("") || Pop.note("no freight platforms")) + Pop.where(s.location);
    }
    const dest = paired(s) ? esc(s.PairedStation) : lonePort(s) ? `<span class="warn-text">not paired</span>` : "none (other ports fly here)";
    const port = portState(s);
    return Pop.head(s.Name, { id: shortId(s.ID || ""), sub: "drone port", status: port.text, color: VEH_STATUS_COLOR[port.st] }) + stationWhy(kind, s) +
      Pop.sec("Port") + portDrones(s, port) + Pop.row("Paired with", dest) + stationPower(s) +
      ((s.FuelInventory || []).some(i => i.Amount > 0) ? Pop.sec("Batteries / fuel") + Pop.items(s.FuelInventory, { slots: STATION_SLOTS.fuel }) : "") +
      Pop.sec("To send") + Pop.items(s.InputInventory, { slots: STATION_SLOTS.drone }) + Pop.sec("Received") + Pop.items(s.OutputInventory, { slots: STATION_SLOTS.drone }) + Pop.where(s.location);
  }
  function vehiclePop(v) {
    const near = v.loc ? nearestStation(v) : null, stops = v.route || [];
    const title = v.name && v.name !== v.type ? `${v.type} · ${v.name}` : v.type;
    return Pop.head(title, { id: shortId(v.id), sub: v.consist ? esc(v.consist) : v.pathName ? esc(v.pathName) : v.autopilot ? "self-driving" : "manual",
                             status: statusLabel(v), color: VEH_STATUS_COLOR[v.status] }) + vehicleWhy(v) +
      Pop.sec("Driving") + Pop.row("Speed", v.speed != null ? `${fmtNum(v.speed)}${Pop.unit("km/h")}` : "–") +
      (v.nextStop ? Pop.row("Next stop", esc(v.nextStop)) : "") +
      Pop.row("Autopilot", v.autopilot ? "on" : "off") + (v.driver ? Pop.row("Driver", esc(v.driver)) : "") +
      (near && near.name ? Pop.row("Nearest station", `${esc(near.name)}${Pop.unit(`${fmtNum(near.dist)} m`)}`) : "") +
      (stops.length ? Pop.sec(`Route · ${stops.length} stop${stops.length === 1 ? "" : "s"}`) +
        stops.slice(0, 6).map((r, i) => Pop.row(`${i + 1}. ${esc(r.name)}`, r.next ? `<span style="color:var(--accent)">next</span>` : "")).join("") +
        (stops.length > 6 ? Pop.note(`+${stops.length - 6} more`) : "") : "") +
      Pop.sec(`Cargo · ${fmtNum(v.fill * 100)}% full`) + Pop.items(v.items, { max: 8, slots: TYPES[v.type]?.slots, tankM3: TYPES[v.type]?.tankM3 }) +
      (v.mass ? Pop.row("Weight", `${fmtNum(v.mass / 1000)}${Pop.unit(`t · payload ${fmtNum(v.payload / 1000)} of ${fmtNum(v.maxPayload / 1000)} t`)}`) : "") +
      (v.fuel ? Pop.sec("Fuel") + Pop.items(v.fuel, { empty: v.hasFuel === false ? "out of fuel" : "none", slots: 1 }) +
        (fuelSwap(v) ? Pop.note(`⚠ ${SWAP}: ${esc(swapText(fuelSwap(v)))}`, "warn-text") : "") : "") +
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

  // a focused vehicle's stops: bigger, with always-on labels (stop number or Home/Paired, "→ next"), ringed in the colour of
  // what's linked to the selection (strong: the vehicle is selected; faint: only hovered). The hovered or selected station
  // is drawn the same way, with its name alone (its ring is draw()'s)
  function drawStopHighlight(st, color, tag, isNext, strong) {
    const p = toScreen(worldToImg(st.location.x, st.location.y)), text = st.Name + (tag ? ` · ${tag}${isNext ? " → next" : ""}` : "");
    if (vmap.pointsAt(st.location)) vmap.ring(p, 13);
    if (tag != null) vmap.ring(p, 13, null, strong, "var(--related)", text);   // (named, for its arrow on the edge)
    ctx.fillStyle = color; ctx.strokeStyle = "#0d1013"; ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.rect(p.x - 6, p.y - 6, 12, 12); ctx.fill(); ctx.stroke();
    ctx.font = "600 12px Segoe UI, sans-serif"; ctx.textBaseline = "middle";
    // below-right of the station, so it never collides with the focused vehicle's label (drawn above-right)
    const w = ctx.measureText(text).width, ly = p.y + 6;
    ctx.fillStyle = "rgba(13,16,19,.92)"; ctx.fillRect(p.x + 14, ly, w + 12, 20);
    ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.strokeRect(p.x + 14.5, ly + .5, w + 11, 19);
    ctx.fillStyle = "#fff"; ctx.fillText(text, p.x + 20, ly + 10);
  }

  // station list + color for a vehicle's kind of stops
  const stopsFor = v => v.rail ? { kind: "train", list: trainStations, color: STATION_COLOR.train }
                      : v.air ? { kind: "drone", list: dronePorts, color: STATION_COLOR.drone }
                      : { kind: "truck", list: truckStations, color: STATION_COLOR.truck };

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
      const railFaded = i => focus.rail != null ? railNet.of(i) !== focus.rail : !!focus.fadeRail;
      rails.forEach((r, i) => stroke(r.pts, railFaded(i) ? "rgba(195,156,247,.2)" : "rgba(195,156,247,.85)", Math.max(1, w - 0.5)));
      // Selected or hovered track network: an orange halo outside the casing, with the rails' lavender and dark casing repainted inside
      const outlineRail = (id, alpha) => {
        if (id == null || !railNet) return;
        const segs = rails.filter((r, i) => railNet.of(i) === id);
        if (!segs.length) return;
        strokeNetworkOutline(mv, () => { for (const r of segs) r.pts.forEach((q, i) => {
          const s = mv.toScreen(worldToImg(q.x, q.y)); i ? ctx.lineTo(s.x, s.y) : ctx.moveTo(s.x, s.y);
        }); }, w + 3 * k, alpha);
        for (const r of segs) stroke(r.pts, "rgba(13,16,19,.8)", w + 3 * k);
        for (const r of segs) stroke(r.pts, "rgba(195,156,247,.85)", Math.max(1, w - 0.5));
      };
      outlineRail(focus.rail, 1);
      if (focus.railHover != null && focus.railHover !== focus.rail) outlineRail(focus.railHover, 0.5);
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
    // each station type is its own layer, and the ones with a problem are red (a layer too, see stationKey);
    // label priority when names collide: train, then truck, then drone
    for (const [kind, list, label] of [["train", trainStations, "#e2d4fb"], ["truck", truckStations, "#ffffff"], ["drone", dronePorts, "#fde2f0"]])
      if (lit(mv, STATION_LAYER[kind])) for (const s of list) if (!skip(s) && on(stationKey(mv, kind, s))) drawStation(mv, s, stationColor(kind, s, mv), label, focus.fade?.(s, kind));
  }

  const railAt = loc => loc && railNet ? railNet.at(loc) : null;

  // called by the shared map each frame, after it has drawn the map image
  function draw(now) {
    // focused vehicle (hovered, or else the selected one): its stops stand out, and a drone's link between its two ports
    // is drawn solid too. Only the selected one makes what's off its route fade
    const focusV = vehicles.find(v => v.id === (hoverId || selId)), selV = vehicles.find(v => v.id === selId);
    const stopsOf = v => v?.route?.length ? new Set(v.route.map(w => w.name)) : null;
    const focusStops = stopsOf(focusV), selStops = stopsOf(selV);
    const isStop = (v, stops) => stops && (s => stopsAt(v, s.ID)), onRoute = isStop(selV, selStops);
    const isLink = (v, stops) => v?.type === "Drone" && stops?.size === 2 ? l => l.names.every(n => stops.has(n)) : null, ownLink = isLink(selV, selStops);
    const ownStop = isStop(focusV, focusStops);   // left out of the network: drawn highlighted below, or hidden by the Stations table's filters
    // the stations that share a vehicle with the hovered or the selected station (-> whether that's the selected one)
    const linked = new Map([hoverSt, selSt].flatMap(st => (sVehicles.get(st) || []).flatMap(v => vStops.get(v.id).map(x => [x.s, st === selSt]))));
    const railOf = v => v?.rail ? (v.net ??= railAt(v.loc)) : null, stRail = id => { const r = id && rowOf({ ID: id }); return r?.kind === "train" ? railAt(r.s.location) : null; };
    const selRail = railOf(selV) ?? stRail(selSt), hoverV = vehicles.find(v => v.id === hoverId), hoverRail = railOf(hoverV) ?? stRail(hoverSt);
    const selStRow = selSt && stTable.rows?.find(r => r.id === selSt);
    const stLink = selStRow?.kind === "drone" ? l => l.names.includes(selStRow.s.Name) : null;   // a selected drone port keeps its paired route
    const focusLink = isLink(focusV, focusStops) || stLink;
    const fadeLink = ownLink ? (l => !ownLink(l)) : stLink ? (l => !stLink(l)) : selV || selSt ? (() => true) : null;
    drawNetwork(vmap, k => layers[k], { own: s => ownStop?.(s) || linked.has(s) || s.ID === hoverSt || s.ID === selSt || (shownSt && !shownSt.has(s.ID)), link: focusLink,
      fade: onRoute && (s => !onRoute(s)), fadeLink, rail: selRail, fadeRail: !selRail && !!(selV || selSt), railHover: hoverRail });

    if (focusStops) {   // stops drawn even if the Stations layer is off; dotted guide from vehicle to its next stop
      const { kind } = stopsFor(focusV), at = vStops.get(focusV.id) || [];
      const m = motion.get(focusV.id), vp = m && toScreen(interp(m, now));
      for (const { s: next } of at) if (vp && next.Name === focusV.nextStop) {   // (stations that share the name: FRM doesn't say which, so each)
        const q = toScreen(worldToImg(next.location.x, next.location.y));
        ctx.setLineDash([2, 5]); ctx.strokeStyle = "rgba(255,255,255,.8)"; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(vp.x, vp.y); ctx.lineTo(q.x, q.y); ctx.stroke(); ctx.setLineDash([]);
      }
      for (const { s } of at) drawStopHighlight(s, stationColor(kind, s), stopTag(focusV, s, at), s.Name === focusV.nextStop, focusV.id === selId);
    }
    // the hovered and the selected station: drawn like a stop (whatever layers are on) and ringed like anything else on a map.
    // The other stations its vehicles stop at are drawn big too, ringed like the vehicles
    for (const [s, strong] of linked) if (s.ID !== hoverSt && s.ID !== selSt && !ownStop?.(s)) drawStopHighlight(s, stationColor(rowOf(s)?.kind, s), "", false, strong);
    for (const id of new Set([hoverSt, selSt])) {
      const r = id && rowOf({ ID: id }); if (!r) continue;
      if (!ownStop?.(r.s)) drawStopHighlight(r.s, stationColor(r.kind, r.s));
      vmap.ring(toScreen(worldToImg(r.s.location.x, r.s.location.y)), 13, id, id === selSt, null, r.s.Name);
    }

    const vs = onMap(), rank = v => (v.id === hoverId) * 2 + (v.id === selId);
    vs.sort((a, b) => rank(a) - rank(b));   // the hovered and selected ones on top
    for (const v of vs) {
      if (!vmap.lgWants("vehicles", v.status)) continue;
      const m = motion.get(v.id); if (!m) continue;
      const c = interp(m, now), p = toScreen(c), isF = rank(v) > 0, stops = stopsAt(v, selSt) || stopsAt(v, hoverSt);
      if (isF || vmap.following?.id === v.id) vmap.ring(p, 15, v.id, v.id === selId, null, vehicleName(v));   // only hovered: faint; selected: strong; followed: dashed
      else if (stops) vmap.ring(p, 15, null, stopsAt(v, selSt), "var(--related)", vehicleName(v));   // it stops at the selected (or, faint, the hovered) station: as big as those
      drawMarker(v, p, c.rot, isF || stops);
      if (isF) {
        const cg = cargoText(v);
        const label = `${v.type} ${shortId(v.id)} · ${statusLabel(v)}${v.speed ? ` ${v.speed.toFixed(0)} km/h` : ""}${v.nextStop ? " → " + v.nextStop : ""}${cg ? " · " + cg : ""}`;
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
        <section class="card v-list"><div class="card-head"><h2>Vehicles</h2><span class="hint" id="vCount"></span><button class="b clear" id="vClear">Clear filters</button></div>
          <div class="table-wrap dtw tall" id="vTable"></div></section>
        <section class="card v-list"><div class="card-head"><h2>Stations</h2><span class="hint" id="sCount"></span><button class="b clear" id="sClear">Clear filters</button></div>
          <div class="table-wrap dtw tall" id="sTable"></div></section>
      </div></div></div>
      <section class="card map-panel veh-map"><div id="vehMap"></div></section>`;
    banner = document.createElement("div"); banner.className = "banner"; root.before(banner);
    initTable(); initMap();
    vmap.resize(); renderLayerButtons();
  }
  // Transport data is also used by the Overview, Power, and other maps before this tab is opened.
  const showsNetwork = () => activeTab === "vehicles" || activeTab === "overview" ||
    MapView.all.some(mv => mv.tab === activeTab && NET_KEYS().some(k => mv.isOn(k)));
  pollStatic(); pollLines();
  every(pollStatic, 60000, () => activeTab === "power" || showsNetwork());
  every(pollLines, 60000, () => activeTab === "vehicles" || activeTab === "overview" ||
    MapView.all.some(mv => mv.tab === activeTab && ["vehPaths", "cartPaths", "rails"].some(k => mv.isOn(k))));
  every(async () => {
    const [ts, rs] = await Promise.allSettled([getJSON("getTruckStation"), getJSON("getTrainStation")]);
    for (const [kind, result] of [["truck", ts], ["train", rs]])
      stationStatus[kind] = result.status === "fulfilled" ? "ready" : "unavailable";
    if (ts.status === "fulfilled") truckStations = fixNames(ts.value);
    if (rs.status === "fulfilled") trainStations = fixNames(rs.value);
    for (const listener of stationListeners) listener();
  }, LIVE_MS, () => activeTab === "power" || showsNetwork());
  const tabLink = { map: () => vmap,
    reset() { hoverId = null; table.clearFilters(); stTable.clearFilters(); select(null); },
    filter: f => f === "swap" ? table.toggleFilter("fuel", [SWAP]) : table.toggleFilter("status", [f]),
    ready: (f, id) => id ? vehicles.some(v => String(v.id) === id) : vehicles.length,
    select(id) { select(vehicles.find(v => String(v.id) === id).id); table.reveal(v => v.id === selId); },
    target: (f, id) => (id ? vehicles.filter(v => v.id === selId) : visible()).map(v => ({ ...worldToImg(v.loc.x, v.loc.y), layer: "v:" + v.type })) };
  return {
    link: tabLink,
    show() {
      if (!vmap) init();
      banner.hidden = false;
      if (!timer) timer = every(poll, POLL_MS);
      return poll();
    },
    hide() {
      if (banner) banner.hidden = true;
      stopPoll(timer); timer = null;
    },
    get truckStations() { return truckStations; },
    get trainStations() { return trainStations; },
    get dronePorts() { return dronePorts; },
    stationStatus, stationListeners,
    TYPES, STATUS_LABEL, statusLabel, typeImg, fromWheeled, fromTrain, fromDrone, setDronePorts, vehicleName, vehiclePop, vehicleProblem, fuelSwap,
    networkLayers, drawNetwork, railAt, stationAt, stationPopHtml, hasNetworkData: () => !!(paths.length || rails.length || truckStations.length) };
})();
