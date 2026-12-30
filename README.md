# Ficsit Remote Monitoring – FICSIT Monitor

A live web dashboard for a Satisfactory world: how the factory is doing at a glance, every vehicle, every production machine, the power grid, every conveyor belt and pipe, what players and the Dimensional Depot hold, FICSIT Coupon income, and your progression. It reads data from the [Ficsit Remote Monitoring](https://github.com/porisius/FicsitRemoteMonitoring) (FRM) mod's web API.

![Overview](docs/screenshots/overview.png)

## Requirements
- Satisfactory 1.2 with the **Ficsit Remote Monitoring** mod, with its web server started (`/frm http start` in game chat, or its autostart setting turned on).
- Windows (64-bit) or Linux (x64 or ARM64) for the ready-made download; anything Go runs on when built from source. Nothing else to install.
- **FRM 1.5.4 or newer** for everything this dashboard shows. Older builds still work, with less: vehicles have no routes or next stops and stay frozen whenever no player is nearby; power poles, wall outlets and towers are missing from the maps (power lines and switches still show); fluid buffers are missing, storage slots used are estimated from stack sizes and the Dimensional Depot shows amounts without limits; belt / lift / pipe networks are worked out from positions (some lines through conveyor lifts come out split), and the Sink tab can't tell what feeds each sink.
- **Head lift** and the Pipes tab's pumps need FRM [PR #320](https://github.com/porisius/FicsitRemoteMonitoring/pull/320) (pipe contents and flow, each pump's head lift, and which pipe ends are a building's fluid output — not released yet). Without it the Head lift tile says so and pumps aren't shown.
- **FRM 1.5.5** (the next release) adds which machine recipes are unlocked, each generator's water level and where a player is looking. Until then the Production tab shows recipes without locked / unlocked, the water level is estimated from the water in the generator, and the maps show players' direction but not whether they're looking up or down.

## Install and setup

### 1. Turn on the FRM web server
1. Install the **Ficsit Remote Monitoring** mod with the [Satisfactory Mod Manager](https://smm.ficsit.app/), on the game or dedicated server that hosts your world.
2. Start its web server: type `/frm http start` in the game chat, or turn on its autostart setting so it starts with the world.
3. Check it answers: open http://localhost:8080/getPower in a browser on the machine running the game. You should see JSON text. (8080 is FRM's default port; if FRM runs on another machine, use that machine's address.)

### 2. Get the monitor
Pick one:
- **Download (simplest):** on the [Releases](https://github.com/KingOfPoptart/FicsitRemoteMonitoringFrontEnd/releases) page, download the latest release's **ficsit-monitor-windows-amd64.zip** (Linux: `ficsit-monitor-linux-amd64.zip`, or `ficsit-monitor-linux-arm64.zip` for a Raspberry Pi or other ARM machine) and extract it to a folder of its own, e.g. `C:\FICSIT Monitor`. It holds the program (`ficsit-monitor.exe`, or `ficsit-monitor` on Linux) and the page's files. ("Source code (zip)" has no program in it.)
- **git:** `git clone https://github.com/KingOfPoptart/FicsitRemoteMonitoringFrontEnd.git`, then build the program in that folder with [Go](https://go.dev/dl/) 1.24 or newer (on Windows: `winget install GoLang.Go`): `go build -o ficsit-monitor.exe .` (Linux: `go build -o ficsit-monitor .`). See [Running from source](#running-from-source).

Both can update themselves later from the page (see [Updating](#updating)).

### 3. Fetch the map and pictures (once)
The map image, vehicle pictures and icons are Coffee Stain's game art, so they aren't included. Open a terminal in the monitor's folder (in Explorer: right-click the folder → **Open in Terminal**) and run:
```sh
.\ficsit-monitor.exe fetch-assets --game-dir "<Satisfactory install folder>"
```
(Linux: `./ficsit-monitor fetch-assets --game-dir ...`.) `--game-dir` is a Satisfactory or SatisfactoryDedicatedServer folder **with FRM installed** (the map image comes from FRM's files). For Steam: right-click Satisfactory → **Manage** → **Browse local files**, and copy that path. The pictures and icons come from the [Satisfactory wiki](https://satisfactory.wiki.gg), so this step needs internet. `--skip-images` copies only the map.

### 4. Run it
Double-click `ficsit-monitor.exe`, or run it in a terminal in its folder:
```sh
.\ficsit-monitor.exe
```
(Linux: `./ficsit-monitor`.) Then open http://localhost:8090. Leave the window open: closing it stops the monitor. The header shows **live** with a green light once it's talking to FRM.

Options:
- `--frm http://<host>:8080`, or set `FRM_URL`, if FRM runs on another machine.
- `--host 0.0.0.0` to open the dashboard from other devices on your network (http://<this PC's address>:8090). Windows may ask to allow ficsit-monitor through the firewall: allow it on private networks.
- `--port` to use a port other than 8090.
- `--no-history` to not record power, production and sink history.
- `--auto-update` to install new releases by itself (see [Updating](#updating)).
- `--no-update-check` to never ask GitHub for new releases.

To start it with Windows, make a shortcut in the Startup folder (Win+R → `shell:startup`) with the target `"C:\FICSIT Monitor\ficsit-monitor.exe"` (your folder, plus any options, e.g. `--auto-update`) and **Start in** set to the monitor's folder. On Linux, start it from a systemd user service or your desktop's autostart, with the monitor's folder as the working directory.

`items.json` (every item in the game, with fuel energy values) is included. To regenerate it after a game update, run `ficsit-monitor generate-items --game-dir "<Satisfactory install>"`.

`js/caves.js` (the caves and their entrances) is included too, so you don't need to do anything for it. It's computed by `tools/caves` from the level files of an installed copy of the game: the rocks, the landscape and the holes in it are turned into a 3D grid, and a cave is covered air you can walk into. Nothing in it is taken from another map or website. To regenerate it after a game update (needs the [.NET 10 SDK](https://dotnet.microsoft.com/download), about 16 GB of free memory and an hour or two), run `dotnet run -c Release -- "<Satisfactory install>"` in `tools/caves`. It reads the game's files with [CUE4Parse](https://github.com/FabianFG/CUE4Parse) (Apache-2.0), which `dotnet` downloads.

### Running from source
The monitor is one Go program that uses only Go's standard library. With [Go](https://go.dev/dl/) 1.24 or newer, in a clone of this repo:
```sh
go run .                          # build and run it in one step; same options, e.g. go run . --port 8091 --frm http://192.168.1.5:8080
go run . fetch-assets --game-dir "<Satisfactory install folder>"
go build -o ficsit-monitor.exe .  # or build the program once (Linux: -o ficsit-monitor) and run that
go test -short ./...              # quick tests; without -short it also runs the updater's end-to-end tests (a few minutes)
```
`go run .` serves the page from the folder you run it in. A clone built as `ficsit-monitor.exe` (or `ficsit-monitor`) in its own folder updates itself like a download does: the updater rebuilds the program with `go build`. Under `go run` it still fast-forwards to a release, and the next `go run` picks the change up.

### Troubleshooting
- **"offline: FRM not answering"**: FRM's web server isn't running, or isn't at the address the monitor uses. Check step 1, and `--frm` if FRM runs on another machine. While the game server is down, the dashboard shows the last state it saw ("offline since …").
- **Question marks instead of icons**: those pictures haven't been downloaded, or the wiki has none. Run step 3 again: updates can add new ones.
- **No map background**: run step 3 (look for `map.avif` in the monitor's folder).
- **Windows says it protected your PC** (SmartScreen) the first time you run the program: the program isn't signed. Click **More info** → **Run anyway**, or build it yourself from source.
- **Port 8090 already in use**: another copy is already running, or use `--port 8091`.

## Updating
The monitor checks this repo's [releases](https://github.com/KingOfPoptart/FicsitRemoteMonitoringFrontEnd/releases) a few seconds after it starts and then every 6 hours. When there's a newer one, an **Update to vX** button shows next to Reset layout (hover it for what's new). Click it on the computer running the monitor: it installs the release, restarts itself (a few seconds) and the page reloads. Pages opened from other devices show that a release is out but can't install it. With `--auto-update` it installs releases without asking; open pages then offer a reload.
- A downloaded copy downloads the release's zip for its system (`ficsit-monitor-<os>-<arch>.zip`) and copies it over the folder, program included (the running program is moved aside and deleted at the next start). Files the release doesn't ship (`history.json`, `laststate.json.gz`, `map.avif`, `img/`) are never touched. A release is only offered once its downloads are built, a few minutes after it's published.
- A `git clone` updates with a `git pull`-style fast-forward to the release tag, then rebuilds the program with `go build`, so it needs Go. It's left alone (the button says why) when it has uncommitted changes, commits of its own, is on a branch other than `main`, or Go isn't installed.
- If the new version doesn't start, the update is undone and the old one keeps running; the button says "Update failed" with the reason.
- If GitHub can't be reached, the check only prints a line in the window and tries again in an hour. The dashboard isn't affected.
- Only published releases count; drafts, pre-releases and commits pushed without a release are never offered.

**From the Python version (1.x) to 2.0.** Versions before 2.0 were a Python script, `server.py`. They update to 2.0 by themselves like any other release (the button, or `--auto-update`). Their updater installs 2.0 and starts `python server.py` again, which in 2.0 is only a small launcher: it downloads the program for this system (a git clone builds it with Go instead) and starts it. Once the program runs, it deletes the Python files it doesn't need (`updater.py`, `tools/*.py`, `tests/`, `__pycache__`). On Windows it also changes the shortcuts in the Start menu (Startup included) and on the desktop that ran `server.py`, so they start `ficsit-monitor.exe` with the same options, and then deletes `server.py` too. Python isn't needed after that. On Linux, change whatever starts `python server.py` (a service, a script) so it starts `./ficsit-monitor` instead, then delete `server.py`. A git clone keeps `server.py`, because the repo keeps it for copies still on 1.x.

## Maps

On a desktop every tab's map sits in the same place on the right, at the same size, and changing tabs keeps the same spot and zoom, so the map doesn't move or flash when you switch. The **Players** button beside Whole map selects a player like any other click: they're ringed, and the map stays where it is. Double-click it to follow them: the map goes to them and stays on them as they move (their arrow glides between updates, and the map glides with it); triple-click to zoom in on them as well. Each further click goes on to the next player (online players first, then A–Z) and from the last one to nobody; right-click goes the other way. A player's arrow on the map works the same way: click to select, double-click to follow, click again for neither. A vehicle, train or drone arrow on any other tab's map opens the Vehicles tab with it selected; double-click it to follow it there. Dragging the map, pressing Esc, Fit or Whole map, or a double click on something else stops following; zooming doesn't, and neither does selecting or clearing something in a table: the map can stay on a player while you pick what to look for. A player is picked on their own, beside whatever the tab has selected, and has their own arrow on the edge of the map when out of view. Following a vehicle ends when it's no longer the selected one.

Drag a map to move it and turn the mouse wheel to zoom. On a touch screen, drag with one finger and pinch with two; on a trackpad, scroll with two fingers or pinch to zoom.

Every map has a **legend** in its top-left corner: the status colours of what's switched on (machines, generators, vehicles, sinks) and a key for every other layer, grouped like the Layers menu. Hover a legend entry to dim everything else on the map (an "Output full" entry lights up just the backed-up machines; a heading lights up its whole group), and hover something on the map to light up its legend entry. The **Legend** button hides or shows it on every map.

With **Directions** on (the button between Players and Legend), hovering anything on a map puts a label over every logged-in player's marker: how far it is from them in a straight line, in which direction, and how far up or down (except for belts and pipes). It works while the Players layer is on.

Every tab's map shares the same parts: a Layers dropdown with **everything** — factory buildings, vehicles and their paths, stations, the power network, belts, pipes, storage, resource nodes, collectibles, hypertubes (tubes, entrances and the open ends rides launch from, with their angle), caves and players. Each tab starts with only what it's about switched on, plus players (the Overview starts with everything except resource nodes, collectibles and caves); switch anything else on from the menu, and the page only fetches what's switched on. Right-click a map to open the same spot in another tab's map, and hover anything for a detailed popup. Machines, generators, vehicles, stations, storage, belts and pipes, power poles and switches, players, resource nodes and collectibles all show a title, a status badge and labelled rows: what it's doing, rates, contents, its power grid, height and position. Extractors also show what they took out over the last 10 minutes and hour, the most they can at their clock speed, what's unused, and the node's purity. Anything with a problem says why in one line under its title, with numbers: a machine that's "Starved: Coal −25/min (56%)" or has its "Output full", a generator with no fuel (and how much it burns), a train that can't reach its next station (on a different track, or check signals), a fuse that tripped (what the grid wants vs makes), full storage, a pump past its head lift, batteries draining.

**Caves** (off to start with) are three layers: the ground each cave covers, a ring at every way in, and a red ring where cracked rocks block an entrance or a passage until you blow them up with a Nobelisk (they stay red afterwards: the map shows the world as it starts). Hover an entrance for how big the opening is, how high up it is, whether you walk in or drop through the roof, and the size of the cave behind it.

![Hover popup](docs/screenshots/hover.png)

## Tabs

### Overview (home)
- **Needs attention**: an overloaded grid or tripped fuse, max consumption over capacity, generators out of fuel or water, starved machines, items consumed faster than they're produced, stuck vehicles (derailed, station unreachable, …), unconnected belt/pipe ends, AWESOME Sinks without power, milestones ready to unlock, coupons to spend. Each links to the tab that explains it.
- **Summary cards** in rows: power (key figures and the four-line power chart); production (status mix, top products, shortfalls) and progression (Space Elevator and HUB parts); vehicles (per type, stuck ones by name), belts & pipes (totals by tier, head lift problems) and the AWESOME Sink (points per minute, time to the next coupon, the items earning the most).
- **World map** of machines, generators, vehicles, players, the HUB, the Space Elevator, AWESOME Sinks, every belt and pipe, the power network (lines, poles, wall outlets, towers, switches, power storage), every storage container, fluid buffer and Dimensional Depot uploader, hypertubes, roads, rail, drone routes and truck / train stations, with a categorized Layers dropdown.

### Vehicles
![Vehicles](docs/screenshots/vehicles.png)
- **Table of every vehicle**: factory carts, tractors, trucks, fluid trucks, explorers, Cyber Wagons, trains and drones, with status (moving, docking, stopped, driven, error), speed, fuel use, next stop, route, cargo, fill level, nearest station and autopilot. Fuel, station and cargo filters are searchable multi-selects; speed can be filtered by stopped (≤1 km/h) or moving (>1 km/h). The Route and Cargo filters match any or all of what's picked.
- Vehicles use their reported names when available; unnamed drones use their home port, and otherwise unnamed vehicles use their next stop. If none is available, the type and ID are shown. The ID the maps use is under the name. The Overview uses the same names for vehicles needing attention.
- Selecting a vehicle in Overview's Needs attention list opens it here, selected: its row is there whatever the filters say.
- **Fuel** shows the fuel type and estimated items per minute. For wheeled vehicles this converts FRM's reported MW using the fuel slot item's energy value; it is not a measured average and may not reflect vehicle activity. The fuel slot can differ from the item currently burning. Drones show their home port's estimated fuel supply for continuous trips; actual use may be lower. Trains use electricity and factory carts need no fuel. Hover for details. These figures cannot yet be summed into a measured fleet average.
- An idle drone with a full home-port buffer is shown as stopped, not an error. Drone unload warnings name the nearby route port when its location identifies it unambiguously; otherwise they do not guess which port is full.
- **Live map** with smoothly moving markers (it only redraws while something moves). Hover a vehicle to highlight its stops; hover a station to see what's in it; click a row, or a vehicle on the map, to select it: what isn't on its route fades. Double-click to follow it, triple-click to zoom in on it as well; dragging the map stops following but keeps it selected.

### Production
![Production](docs/screenshots/production.png)
- **Items**: producing, consuming and net per minute for every item (generators' fuel and water included), capacity and how much of it is in use. Click an item to see its history and highlight the machines that produce (blue) and consume (orange) it, in the table (a coloured edge on their rows, which stay where the sort puts them) and on the map, where hovering an item already rings them faintly; double-click to go to them, triple-click to zoom.
- **Machines**: status (running ≥99% / <99% productivity, running with its output full, starved, stopped with its output full, paused, no power) with what a stopped or slow machine is stuck on under it (the backed-up output, e.g. Polymer Resin on a Fuel refinery, or the missing input), productivity, input and output, clock speed, power shards, Somersloops and power draw. A filter under the columns (building, recipe, status, productivity, inputs, outputs, clock); click a row to find the machine on the map.
- **Item details** under the two tables: the picked item's history, the machines that produce and consume it, and its recipes (a one-line strip until you pick an item).
- The summary tiles are shortcuts: click "5 starved" to see those five.

### Power
![Power](docs/screenshots/power.png)
- **All grids** together or one grid at a time (click a grid to pick it, again for all of them; double-click to centre the map on it, triple-click to zoom to it). Grids are named after the generators on them, biggest capacity first, with used / present capacity: "Nuclear (200/2,000 MW)", "Coal #1", "Coal #2"; grids with no generators come last.
- Hover or focus a grid selector for its present and maximum power, stations, named switches and configured production outputs, sorted by AWESOME Sink points per item (unknown values last). Each list shows up to three entries and a count of the remainder.
- The in-game power graph's numbers (capacity, production, consumption, max consumption) plus max capacity (every connected generator running flat out), headroom, batteries and fuse state. Hover a summary tile for its explanation and any warning; click it to jump to details.
- **Power & batteries**: the power graph with a stored-charge graph (MWh) under it on the same time axis, beside a battery readout like the in-game Power Storage panel: charge gauge and %, time until full (or empty while draining), stored charge (e.g. 3,300 / 3,300 MWh) and charge rate.
- The power charts show the full selected time window. Hover over a hatched region to see whether the web host was running but could not get valid FRM power data, or whether the web host was not running. Closing the browser does not stop recording while the monitor server runs.
- **Generators & switches** in one table, with a filter under every column: each generator's status (including paused or full nuclear waste), output, fuel and water; each power switch's state, priority group (Undefined turns off first, then 8 … 1), what it's fed from and what it controls. Nuclear generator popups show their waste inventory. Paused generators also appear in muted colors on maps. Hover a switch to see its two sides on the map (supply blue, controlled orange).
- Geothermal output follows its fluctuating current capacity. Generator-type history records the corrected value after the monitor restarts; older samples are unchanged.
- **Grid layout**: each grid's sections, following the switches out from the generators.
- Generation by generator type and consumption by building type, beside the grid layout. Hoverpacks connected to the grid are listed with the players wearing them, if FRM reports equipped items (`Equipment` on `getPlayer`); without it they are left out.
- Hover a building, switch or pole count in **Grid layout**, or a row in **Generation** or **Consumption**, to ring those on the map; click to keep them ringed, double-click to centre the map on them, triple-click to zoom to them. Selecting a switch rings what's on either side of it and fades the rest. Click a pole, generator or switch on the map to pick its grid or its table row, without moving the map. The red "fuse tripped" warning in the header picks each tripped grid in turn (double-click to go to it).
- A map of the power network: lines (red when their grid has no power or its fuse tripped, on every map), poles, wall outlets, towers, switches and power storage, with the selected grid bright and the rest faded.

### Belts
![Belts](docs/screenshots/belts.png)
- Every conveyor belt grouped into **networks** (belts that connect to each other; conveyor lifts are belt pieces that go up or down, so a line keeps going through them), and every item **storage** building: Storage Container, Industrial Storage Container, Personal / Medical / Hazard Storage Box (and the HUB's), Dimensional Depot Uploader and dismantle / death crate.
- Totals: belts, lifts, splitters and mergers, unconnected ends, slots used across containers, and full storage (click those to list them).
- **Belt networks table**: what each network feeds (production, power), the buildings it connects (storage included), its length, pieces, lifts, tier mix and bottleneck (the slowest tier, lifts included), and open ends. **Storage table**: type, contents, slots used, amount stored and the belts into it.
- The two are **linked**: click a network (in the table or on the map) and storage that isn't on it fades, and the Storage table's header says how many are on it; click a storage and the belts into it are lit up on the map as they are under the mouse (in white: orange is for the network that's selected itself). Every column of both tables has a filter, and the map follows them.
- Lifts are drawn as small squares in their belt tier's colour with a ↕, on top of the belts.

### Pipes
![Pipes](docs/screenshots/pipes.png)
- Every pipe grouped into networks, and every **fluid buffer** (Fluid Buffer, Industrial Fluid Buffer), linked the same way as on the Belts tab.
- Totals: pipes and junctions, pumps and valves (how many are pumping, their power), head lift problems, unconnected ends, m³ stored across buffers, and full buffers.
- **Pipe networks table**: the fluid in each, what it feeds, what it connects, length, pieces, tiers, bottleneck, open ends and head lift. **Fluid buffers table**: contents, how full, fill / drain rate and the pipes into it.
- Under the tables: pipe pieces by tier, and every **pump** with its head-lift gauge (how high it's pushing now, against its design) and flow — click one to ring it on the map with its network, double-click to zoom to it.
- **Head lift**: liquids only climb so high above whatever pushes them — a pump (Mk.1 20 m, Mk.2 50 m), an extractor or machine output (10 m) or a fluid buffer (8 / 12 m); a little past that the flow drops, a few metres more and it stops. Head lift only passes through completely filled pipes, and a fluid buffer counts as one: a pump's push carries through a buffer once it's full; while it fills, past it only the buffer's own head lift counts, in proportion to how full it is. The monitor splits the pipes at pumps and filling buffers into runs, finds what pushes each run and how high that reaches, and flags pipe pieces above it: a little over = **near limit** (yellow), past the point where flow stops = **too high** (red). The live contents of those pipes then say how sure that is (they stay empty while the rest of the run has fluid = almost certainly head lift; full anyway = not flagged). Flagged pipes are drawn dashed red / yellow with a ⚠ at the highest point (popup: what pushes it, from what height, how far over); the tile and the Head lift column list them, and the Overview shows them under what needs attention. Gases need no head lift and are skipped.
- Hover a belt, pipe, lift, pump or storage on any map to see it; the maps have one layer per kind of storage building.
- The monitor works the networks out by following what each belt, lift and pipe end is plugged into (FRM's `ConnectedTo0` / `ConnectedTo1`), through splitters/mergers, junctions/pumps/valves and floor holes. With an FRM build that doesn't report those, it falls back to geometry (ends that meet, each lift joined to the nearest belt end at its height). A network counts as production or power if it reaches a machine or a generator. It doesn't know what's on a belt or how full it is.

### Sink
![Sink](docs/screenshots/sink.png)
- FICSIT Coupon income: points per minute in the last minute and over 10 minutes (the in-game sink graph's numbers), time until the next coupon and how far along it is, coupons waiting to be printed, total points and DNA points.
- **Points per minute** over 10 minutes to 24 hours, from the monitor's own record of the sink's running total.
- **What's being sunk**: every item reaching an AWESOME Sink, how fast it's produced, its points, points per minute and share, and the machines and recipes producing it. Click one to ring those machines and the sinks it goes to; the others fade.
- **Sinks**: each sink named after what feeds it most, the items it gets, belts into it, storage or stations it's fed from, belts that start at nothing, and power. Click one (in the table or on the map) to see only its items and ring the machines feeding it; the others fade.
- The monitor follows the belts back from each sink (through splitters, mergers, lifts and floor holes) to the machines, storage and stations they start at; this needs FRM's `ConnectedTo0` / `ConnectedTo1` fields. Belts don't report their flow, so an item's points per minute is what its machines produce: where a splitter on the way sends some of it elsewhere it's marked ≤, and the tab shows it beside what the sinks actually take in.

### Progression
![Progression](docs/screenshots/progression.png)
- Space Elevator phase with each part's delivered amount, how many are in storage, how fast the factory produces them and time to finish; the HUB's active milestone; milestones per tier (hover one to see what it unlocks: buildings, recipes and the machine that produces each, equipment, and what it still costs); MAM research; alternate recipes, AWESOME Shop and coupons.
- Collectibles found (Somersloops, Mercer Spheres, power slugs, Hard Drives) and resource nodes tapped. What's still out there is refreshed every 10 seconds, on every map that shows it, so one you pick up is gone soon after. Click one, or one of its markers on the map, to mark the ones still out there on the map: they're drawn large and ringed, and everything else stays where it is, small beside them. Hover a row to ring its kind faintly without selecting it (also when its layer is off); hover a marker and its row lights up. Ctrl/Cmd-click (a row or a marker), or the checkbox on its icon, marks several at once; with several marked, a click on one of their markers leaves them marked.

### Inventory
![Inventory](docs/screenshots/inventory.png)
- **Player inventory**: what every player is carrying, one row per player and item, with the amount, the stacks it takes, and how many of that item the Dimensional Depot holds. Players who are online come first.
- **Dimensional Depot**: every item in the depot with its amount, limit, how full it is, stacks, and how many players are carrying right now. Click "At the limit" to list the items that can't take any more uploads.
- The two are **linked** by item: each table shows the other's amount. Every column has a filter under it.

### Everywhere
- Every map has a **Layers** dropdown, a **legend**, X/Y coordinates under the cursor, and shows players (online and offline) as arrows pointing the way they face. **Right-click** a map to open the same spot, at the same zoom, in another tab's map. The Production map shows the belts and pipes of production lines; the Overview map shows them all, the Belts and Pipes maps one each.
- Every table has its title and row count on the left, **Clear filters** on the right, and filters under the column headings.
- **Hover hints** are popup cards like the map's, everywhere: a column heading's explanation, a table cell's details, a tile's, a button's, and the full text of anything that's cut off. They follow the mouse, keep up with the data while it rests, and leave when you scroll.
- **Selecting** works the same in every tab: click a row, bar or marker to select it (ringed on the map, its row marked in the table) without moving the map, double-click to centre the map on it, as zoomed as it is (a player or vehicle is then followed as it moves; several things that wouldn't all be in view are shown from as far out as it takes), triple-click to zoom in on it as well, and click it again, or an empty spot on the map, to clear it. A triple click always ends at the same zoom, or further out when what was clicked is several things that wouldn't fit. A marker is selected when a tab has a row for it. One that **belongs to another tab** (a machine on the Power or Sink map, a pole or a sink on the Production map, a belt, anything on the Overview map) opens that tab with it selected, as a click on it there would: the map stays where it is on the screen, showing the same spot, and the tab you left keeps its own selection. What you had selected stays on the map as you go, whatever layers the new tab shows, so after a click on the wrong thing one click on the right one takes you back to the tab as you left it. A machine on the Sink map selects the sink it feeds. What has no row anywhere (the HUB, power storage, a hypertube entrance) isn't selected by a click; hovering shows it. Players are, apart from the tab's own selection: the Players button shows who is picked. **A click never lands on nothing**: what's selected has its row whatever the filters and the search box say, and is on the map whatever layers are on, for as long as it's selected; filters and layers stay as you set them. When what you're hovering or have selected is **out of view, an arrow on the edge of the map** points to where it is with its name beside it, faint or strong like its ring (so there can be two); it moves as you move the map and goes when the thing comes into view. Click the selection's arrow to go there; a double and a triple click on it do what they do on the thing itself. **Nothing else moves the map, and nothing but a triple click, Fit and Whole map zooms it in for you**: not a filter, not clearing one, not a link from the Overview; the Fit button frames what the filters leave. The browser's **Back and Forward** retrace the tabs. Hovering only previews, and never scrolls a table.
- On a map, whatever is picked out has **one ring** around it, the same on every tab and for every kind of thing (markers, players, vehicles, stations): faint while it's only **under the mouse**, strong once it's **selected**, and dashed while the map is **following** it. It's orange, except where a tab rings what belongs to the selection in colours that say how (the machines that make and use an item, what feeds a sink, the two sides of a switch). Rows are marked the same way: faintly orange under the mouse, strongly orange when selected.
- Every panel has a **full-screen** button (Esc to close). Table columns can be resized (double-click an edge to fit) and sorted.
- In a window at least 1200 pixels wide each tab fits one screen, with the map on the right; in narrower ones and on phones the panels stack and the map comes last.
- **Resize anything** (wide windows, mouse or touch): drag the gap between two panels to give one more room, and drag the map's left edge to make it wider (one width for every tab). Pull a gap further and the panels after it squeeze down to their titles one by one; pull back and they open again in reverse. The top tiles resize sideways. Double-click a gap to put that group back, or use **Reset layout** under the clock in the header for everything. Sizes are remembered in your browser.
- The monitor records power (battery charge and capacity included), production and sink points history (every 5 s / 15 s, 24 hours kept, saved to `history.json`), so charts have data from before the page was opened. It works out the belt and pipe networks every minute while a page shows them (every 5 minutes for a page in the background, not at all when nobody is looking).

## Notes
- The map image, vehicle pictures and icons aren't included because they're Coffee Stain's game art. `ficsit-monitor fetch-assets` gets them on your own machine.
- The monitor serves the page and passes API calls through to FRM, so the browser never has to deal with cross-origin (CORS) restrictions.
- **When the game server goes down** (shut down, restarting, a save loading), the dashboard keeps showing the last state it reported, and the header says "offline since …" with a red light instead of "live" (the light flashes red as the server goes down and green when it comes back). The Overview lists it first under Needs attention; click that to flash the light. The monitor keeps FRM's last answer to every request and saves them to `laststate.json.gz` every few minutes and the moment FRM stops answering, so this also works after the monitor itself restarts. It goes live again by itself once the server is back. History charts show a gap for the time it was down.
- **Load on the game server**: FRM answers most calls on the game thread, so the dashboard tries to ask little:
  - each tab polls only what it shows, and maps fetch shared data (players, power network, storage, belts and pipes) only while a tab showing them is open;
  - a page in the background (another browser tab, a minimised window) polls at most once a minute and catches up when it's shown again;
  - the monitor caches replies (1 s; 4 s for the big ones), so several open pages and the history recorder share requests, and the Overview reuses the recorder's machine snapshot.
  With one page open this costs FRM about 2–3 s of work a minute; the biggest single request (`getBelts`, a few hundred ms on a large factory) runs once a minute only while belts and pipes are on screen.
- Replies to the browser are gzip-compressed (FRM's biggest answers shrink about 4×), each one compressed once however many pages ask for it.
- **Making a release**: push to `main`, then publish a GitHub release with a new tag (`vMAJOR.MINOR.PATCH`) on that commit; its description is what the Update button shows. Publishing it starts the **release** GitHub Action (`.github/workflows/release.yml`). It runs the tests, builds the program for Windows (x64) and Linux (x64, ARM64), and attaches `ficsit-monitor-<os>-<arch>.zip` to the release: the release's files plus the program, with `VERSION` filled in with the commit (`git archive` and `.gitattributes` export-subst), which is how downloaded copies know their version. Installed copies are offered the release once the download for their system is there. To rebuild a release's downloads, run the Action by hand (Actions → release → Run workflow) with its tag. `go test -run TestUpdate -v ./...` tests the updater end to end against a fake GitHub, including the move from the last Python version (a few minutes).
- Code: `main.go` (options, start-up), `httpserver.go` (the page, the FRM pass-through, gzip), `frm.go` (FRM requests, caching, the last state kept for when FRM is down), `history.go` (history recording), `production.go`, `logistics.go` (belt and pipe networks, head lift), `sinks.go` (sink feeds, hypertubes), `updater.go` and `shortcuts_*.go` (updates), `assets.go` (`fetch-assets`, `generate-items`), `server.py` (only the launcher for copies moving from the Python version). The page: `index.html` (page and shared setup), `js/poll.js` (polling), `js/update.js` (the update button), `js/charts.js` (charts, tables, dropdowns), `js/map.js` (the shared map), `js/caves.js` (generated cave data, see `tools/caves`), `js/resize.js` (resizable panels), and one file per other tab.
