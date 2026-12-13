// Progression tab: Space Elevator phase, milestones per tier, the HUB's active milestone, MAM research,
// AWESOME Sink, alternate recipes, collectibles and resource nodes — plus a map of what's left to find.
"use strict";

// Space Elevator phases (wiki, 1.0+): parts per phase, and what finishing it unlocks
const SE_PHASES = [
  { n: 1, name: "Distribution Platform", parts: ["Smart Plating"], unlocks: "Tiers 3 & 4" },
  { n: 2, name: "Construction Dock", parts: ["Smart Plating", "Versatile Framework", "Automated Wiring"], unlocks: "Tiers 5 & 6" },
  { n: 3, name: "Main Body", parts: ["Versatile Framework", "Modular Engine", "Adaptive Control Unit"], unlocks: "Tiers 7 & 8" },
  { n: 4, name: "Propulsion", parts: ["Assembly Director System", "Magnetic Field Generator", "Thermal Propulsion Rocket", "Nuclear Pasta"], unlocks: "Tier 9" },
  { n: 5, name: "Assembly", parts: ["Nuclear Pasta", "Biochemical Sculptor", "AI Expansion Server", "Ballistic Warp Drive"], unlocks: "Project Assembly launch" },
];
const TIER_PHASE = { 0: 0, 1: 0, 2: 0, 3: 1, 4: 1, 5: 2, 6: 2, 7: 3, 8: 3, 9: 4 };   // phase that must be done first
// totals in the world (wiki, 1.0+); FRM lists the ones still out there
const COLLECTIBLES = [
  { name: "Somersloop", total: 106, color: "#e66767", note: "doubles a machine's output; MAM research; Alien Power Augmenter" },
  { name: "Mercer Sphere", total: 298, color: "#9085e9", note: "MAM research; Dimensional Depot uploaders" },
  { name: "Blue Power Slug", total: 596, color: "#3987e5", note: "1 power shard each" },
  { name: "Yellow Power Slug", total: 389, color: "#c98500", note: "2 power shards each" },
  { name: "Purple Power Slug", total: 257, color: "#d55181", note: "5 power shards each" },
  { name: "Hard Drive", total: 118, color: "#f2c14e", note: "alternate recipes via MAM research" },
];
const fmtDur = mins => !isFinite(mins) || mins < 0 ? "–" : mins < 1 ? "<1 min" : mins < 60 ? `${Math.round(mins)} min` : mins < 48 * 60 ? `${(mins / 60).toFixed(1)} h` : `${(mins / 1440).toFixed(1)} days`;

// shared by the Overview tab too
function seState(se) {
  if (!se) return null;
  if (se.FullyUpgraded) return { done: true, phase: SE_PHASES[4], n: 5 };
  const names = (se.CurrentPhase || []).map(p => p.Name).sort().join("|");
  const phase = SE_PHASES.find(p => [...p.parts].sort().join("|") === names) || null;
  const parts = (se.CurrentPhase || []).map(p => ({ name: p.Name, total: p.TotalCost, left: p.RemainingCost, done: p.TotalCost - p.RemainingCost }));
  const frac = parts.reduce((a, p) => a + p.done, 0) / Math.max(1, parts.reduce((a, p) => a + p.total, 0));
  return { phase, n: phase ? phase.n : null, parts, frac, ready: se.UpgradeReady };
}
function milestoneTiers(schematics) {
  const tiers = {};
  for (const s of schematics) {
    const isHub = s.Type === "Tutorial" && /HUB Upgrade/i.test(s.Name || "");
    if (s.Type !== "Milestone" && !isHub) continue;
    const t = isHub ? 0 : s.TechTier;
    (tiers[t] = tiers[t] || { tier: t, list: [] }).list.push(s);
  }
  for (const t of Object.values(tiers)) {
    t.done = t.list.filter(s => s.Purchased).length;
    t.locked = t.list.every(s => s.Locked || s.LockedPhase) && !t.done;
  }
  return Object.values(tiers).sort((a, b) => a.tier - b.tier);
}

// FRM lists every crash site that still exists, looted or not. A looted pod that was dismantled is gone from the list,
// so its length is not the total: what counts as found is the total minus the pods that still hold a drive.
function validDropPods(value) {
  return Array.isArray(value) && value.every(p => p && typeof p.Looted === "boolean");
}
function remainingDropPods(value) {
  return (Array.isArray(value) ? value : []).filter(p => p && p.Looted === false);
}
function dropPodRequirement(p) {
  const item = p.RequiredItem;
  if (p.CostType === "Item" && item?.Name && Number.isFinite(item.Amount) && item.Amount > 0)
    return `${fmtNum(item.Amount)} × ${esc(item.Name)}`;
  if (Number.isFinite(p.RequiredPower) && p.RequiredPower > 0)
    return `${fmtNum(p.RequiredPower)} MW`;
  if (/^(none|free|no cost)$/i.test(p.CostType || "")) return "None";
  return "Not reported by FRM";
}
function dropPodTip(p) {
  return Pop.head("Hard Drive", { iconName: "Hard Drive", sub: p.Opened === true ? "drop pod opened" :"drop pod not opened yet", status: p.Opened === true ? "Opened" : p.Opened === false ? "Closed" : "Unknown", color: COLLECTIBLES.find(c => c.name === "Hard Drive")?.color || "var(--accent)" }) +
    Pop.sec("Drop pod") + Pop.row("Opened", p.Opened === true ? "Yes" : p.Opened === false ? "No" : "Unknown") +
    Pop.row("Looted", "No") + Pop.row(p.Opened === true ? "Original opening requirement" : "Opening requirement", dropPodRequirement(p)) +
    (p.Opened === true ? Pop.note("Already open: collect the Hard Drive inside.") : "") + Pop.where(p.location);
}

const Progression = (() => {
  let data = {}, timers = [], map, framed = false, tipOn = false, worldHtml = "";
  let dropPodState = "loading";
  const root = $("tab-progression");
  const ui = (() => { try { return { node: [], ...JSON.parse(localStorage.getItem("pg.ui") || "{}") }; } catch { return { node: [] }; } })();
  ui.node = Array.isArray(ui.node) ? ui.node : ui.node ? [ui.node] : [];

  const SLOWER = { getProdStats: 9, getWorldInv: 9 };   // big ones in fast(): a copy up to so many seconds old will do
  async function load(eps) {
    const res = await Promise.allSettled(eps.map(e => getJSON(e, SLOWER[e])));
    eps.forEach((e, i) => {
      const r = res[i];
      if (e === "getDropPod") {
        if (r.status === "fulfilled" && validDropPods(r.value)) {
          // Keep only the unlooted ones, like the other collectibles' endpoints.
          data[e] = remainingDropPods(r.value).map(p => ({ ...p, Name: "Hard Drive" }));
          dropPodState = "ready";
        } else {
          // A failed refresh must not erase the last good collectible snapshot.
          dropPodState = Array.isArray(data[e]) ? "stale" : "unavailable";
        }
      } else if (r.status === "fulfilled") data[e] = r.value;
    });
    if (res.some(r => r.status === "fulfilled")) setConn(true); else setConn(false, res[0].reason?.message || "error");
    render();
  }
  const fast = () => load(["getSpaceElevator", "getHUBTerminal", "getResourceSink", "getProdStats", "getWorldInv", "getCloudInv"]);
  const slow = () => load(["getSchematics", "getResearchTrees", "getTradingPost", "getSessionInfo", "getRecipes"]);
  const finds = () => load(["getArtifacts", "getPowerSlug", "getDropPod"]);   // picked up while you watch: they should go from the map soon after
  const world = () => load(["getResourceNode"]);

  const rateOf = name => (data.getProdStats || []).find(p => p.Name === name)?.CurrentProd || 0;
  const stockOf = name => ((data.getWorldInv || []).find(p => p.Name === name)?.Amount || 0) + ((data.getCloudInv || []).find(p => p.Name === name)?.Amount || 0);
  // one row per required part: delivered / total, what the factory produces per minute, what's in storage, time to finish
  const costRows = parts => `<div class="cost">${parts.map(p => {
    const rate = rateOf(p.name), stock = stockOf(p.name), need = Math.max(0, p.left - stock);
    return `<div class="cost-row"><span class="with-icon">${icon(p.name)}<span>${esc(p.name)}<br><span class="muted sub">${fmtNum(p.done)} / ${fmtNum(p.total)} delivered</span></span></span>
      ${bar(p.done / Math.max(1, p.total), p.left ? "var(--s1)" : "var(--ok)")}
      <span class="cost-meta">${p.left ? `<b>${fmtNum(p.left)}</b> to go<br><span class="muted sub">${stock ? `${fmtNum(stock)} in storage · ` : ""}${rate ? `producing ${fmtRate(rate)}/min · ${need ? fmtDur(need / rate) : "enough stored"}` : need ? "not being produced" : "enough stored"}</span>` : `<span style="color:var(--ok)">✓ done</span>`}</span></div>`;
  }).join("")}</div>`;

  function renderElevator() {
    const st = seState(data.getSpaceElevator?.[0]);
    if (!st) return `<p class="muted">No Space Elevator built yet.</p>`;
    const steps = SE_PHASES.map(p => {
      const cls = st.done || (st.n && p.n < st.n) ? "done" : p.n === st.n ? "cur" : "";
      return `<div class="step ${cls}"><b>${p.n}</b><span>${esc(p.name)}</span><span class="muted sub">→ ${esc(p.unlocks)}</span></div>`;
    }).join("");
    if (st.done) return `<div class="steps">${steps}</div><p>Project Assembly is complete. 🚀</p>`;
    return `<div class="steps">${steps}</div>
      <p class="lead">Phase ${st.n ?? "?"}${st.phase ? ` · ${esc(st.phase.name)}` : ""} — ${pct(st.frac * 100)} delivered${st.phase ? ` · unlocks ${esc(st.phase.unlocks)}` : ""}
      ${st.ready ? ` <span class="pill" style="color:var(--ok);background:#5fcf8022">ready to send — pull the lever</span>` : ""}</p>${costRows(st.parts)}`;
  }

  function renderHub() {
    const h = data.getHUBTerminal?.[0], lvl = data.getTradingPost?.[0]?.HUBLevel;
    if (!h) return `<p class="muted">No HUB terminal.</p>`;
    if (!h.HasActiveMilestone) return `<p class="muted">No milestone selected in the HUB terminal${lvl != null ? ` · HUB level ${lvl}` : ""}.</p>`;
    const m = h.ActiveMilestone;
    const parts = (m.Cost || []).map(c => ({ name: c.Name, total: c.TotalCost ?? c.Amount, left: c.RemainingCost ?? c.Amount, done: (c.TotalCost ?? c.Amount) - (c.RemainingCost ?? c.Amount) }));
    const unlocks = (m.Recipes || []).map(r => r.Name);
    return `<p class="lead">Tier ${m.TechTier} · <b>${esc(m.Name)}</b>${unlocks.length ? ` <span class="muted">— unlocks ${unlocks.map(esc).join(", ")}</span>` : ""}</p>${costRows(parts)}`;
  }

  function renderTiers() {
    const tiers = milestoneTiers(data.getSchematics || []);
    const st = seState(data.getSpaceElevator?.[0]);
    const phaseDone = st ? (st.done ? 5 : (st.n || 1) - 1) : 0;
    return `<div class="tiers">${tiers.map(t => {
      const gate = TIER_PHASE[t.tier] || 0, locked = gate > phaseDone && !t.done;
      return `<div class="tier${locked ? " locked" : ""}">
        <div class="tier-head"><b>Tier ${t.tier}</b>${bar(t.done / t.list.length, t.done === t.list.length ? "var(--ok)" : "var(--s1)")}<span class="muted">${t.done}/${t.list.length}</span>
          ${locked ? `<span class="muted sub">needs elevator phase ${gate}</span>` : ""}</div>
        <div class="ms">${t.list.map(s => `<span class="m${s.Purchased ? " got" : ""}" data-sch="${esc(s.ID)}"${locked ? " data-locked" : ""}>${s.Purchased ? "✓ " : ""}${esc(s.Name)}</span>`).join("")}</div></div>`;
    }).join("")}</div>`;
  }

  // hover a milestone: what it unlocks (FRM lists its recipes: build-gun ones are buildings, workshop ones equipment,
  // the rest item recipes with the machine that makes them) and, until it's bought, what it still costs
  function milestoneTip(s, locked) {
    const recipes = s.Recipes || [], made = r => r.ProducedIn || [];
    const buildings = recipes.filter(r => made(r).includes("BP_BuildGun_C"));
    const equipment = recipes.filter(r => made(r).includes("BP_WorkshopComponent_C"));
    const items = recipes.filter(r => !buildings.includes(r) && !equipment.includes(r));
    const machine = r => made(r).map(c => Production.RECIPE_BUILDINGS[c]).find(Boolean) || "Craft Bench";
    const list = (title, rs, row) => !rs.length ? "" : Pop.sec(`${title} · ${rs.length}`) + rs.slice(0, 10).map(row).join("") + (rs.length > 10 ? Pop.note(`+${rs.length - 10} more`) : "");
    const prod = r => r.Products?.[0]?.Name || r.Name;
    const status = s.Purchased ? "Unlocked" : locked ? "Locked" : "Available";
    const cost = (s.Cost || []).map(c => ({ name: c.Name, total: c.TotalCost ?? c.Amount, left: c.RemainingCost ?? c.Amount }));
    return Pop.head(s.Name, { sub: `Tier ${s.TechTier} milestone`, status, color: s.Purchased ? "var(--ok)" : locked ? "var(--muted)" : "var(--s1)" }) +
      list("Buildings", buildings, r => Pop.row(`${icon(r.Name, "icon sm")}${esc(r.Name)}`, "")) +
      list("Recipes", items, r => Pop.row(`${icon(prod(r), "icon sm")}${esc(r.Name)}`, `<span class="muted">${esc(machine(r))}</span>`)) +
      list("Equipment", equipment, r => Pop.row(`${icon(prod(r), "icon sm")}${esc(r.Name)}`, `<span class="muted">Equipment Workshop</span>`)) +
      (!recipes.length ? Pop.note(s.HasUnlocks ? "Unlocks things FRM doesn't list (inventory slots, upgrades…)" : "Nothing listed") : "") +
      (!s.Purchased && cost.length ? Pop.sec("Cost") + cost.map(c => Pop.item(c.name, c.left < c.total ? `${fmtNum(c.left)}${Pop.unit(`of ${fmtNum(c.total)} left`)}` : fmtNum(c.total))).join("") : "");
  }

  function renderOther() {
    const sch = data.getSchematics || [];
    const count = type => { const l = sch.filter(s => s.Type === type && s.Name); return [l.filter(s => s.Purchased).length, l.length]; };
    const [alt, altN] = count("Alternate"), [shop, shopN] = count("Resource Sink"), [mam, mamN] = count("M.A.M.");
    const sink = data.getResourceSink?.[0];
    const trees = (data.getResearchTrees || []).filter(t => t.Nodes.length);
    // machine recipes only (not build-gun / workbench ones); Unlocked needs FRM 1.5.5+
    const rec = (data.getRecipes || []).filter(r => typeof r.Unlocked === "boolean" && (r.ProducedIn || []).some(c => /^Build_/.test(c) && !/WorkBench/i.test(c)));
    return `
      <div class="kv">
        ${rec.length ? `<div><span class="muted">Machine recipes</span><b>${rec.filter(r => r.Unlocked).length} <small class="muted">of ${rec.length}</small></b><span class="muted sub">unlocked · ${rec.filter(r => r.Unlocked && /^Alternate:/i.test(r.Name)).length} alternates</span></div>` : ""}
        <div><span class="muted">Alternate recipes</span><b>${alt} <small class="muted">of ${altN}</small></b><span class="muted sub">from hard drives (MAM)</span></div>
        <div><span class="muted">AWESOME Shop</span><b>${shop} <small class="muted">of ${shopN}</small></b><span class="muted sub">items bought</span></div>
        <div><span class="muted">MAM research</span><b>${mam} <small class="muted">of ${mamN}</small></b><span class="muted sub">nodes researched</span></div>
        ${sink ? `<div><span class="muted">FICSIT Coupons</span><b>${fmtNum(sink.NumCoupon)}</b><span class="muted sub">to spend · ${pct(sink.Percent * 100)} to the next</span></div>
        <div><span class="muted">Sink points</span><b>${fmtNum(sink.TotalPoints / 1e6, 1)}M</b><span class="muted sub">${fmtNum(sink.PointsToCoupon)} for the next coupon</span></div>` : ""}
      </div>
      <h3>MAM research trees</h3>
      <div class="hbars">${trees.map(t => { const done = t.Nodes.filter(n => n.State === "Purchased").length, busy = t.Nodes.filter(n => /Research/i.test(n.State)).length;
        return `<div class="hb"><div class="hb-label">${esc(t.Name)}${busy ? ` <span class="pill" style="color:var(--info);background:#5fa8ef22">researching</span>` : ""}</div>
          <div class="hb-track"><i class="cap" style="width:100%;background:var(--track)"></i><i style="width:${done / t.Nodes.length * 100}%;background:${done === t.Nodes.length ? "var(--ok)" : "var(--s1)"}"></i></div>
          <div class="hb-val"><b>${done}</b> <span class="muted">/ ${t.Nodes.length}</span></div></div>`; }).join("")}</div>`;
  }

  function renderWorld() {
    const left = name => [...(data.getArtifacts || []), ...(data.getPowerSlug || []), ...(data.getDropPod || [])].filter(a => a.Name === name).length;
    const loaded = data.getArtifacts && data.getPowerSlug;
    const nodes = data.getResourceNode || [];
    const byRes = new Map();
    for (const n of nodes) {
      const r = byRes.get(n.Name) || { name: n.Name, n: 0, tapped: 0, pure: 0, pureT: 0 };
      r.n++; if (n.Exploited) r.tapped++; if (n.Purity === "Pure") { r.pure++; if (n.Exploited) r.pureT++; }
      byRes.set(n.Name, r);
    }
    const tapped = nodes.filter(n => n.Exploited).length;
    return `
      <h3>Collectibles found</h3>
      <div class="hbars">${COLLECTIBLES.map(c => { const pods = c.name === "Hard Drive", ready = loaded && (!pods || data.getDropPod), found = ready ? c.total - left(c.name) : 0;
        return `<div class="hb${ui.node.includes(c.name) ? " on" : ""}" data-node="${esc(c.name)}" title="${esc(c.note)} · click to select, double-click to go to them, triple-click to zoom; Ctrl/Cmd-click or use the checkbox for multiple"><div class="hb-label"><span class="with-icon"><span class="pg-pick-icon">${icon(c.name, "icon sm")}<input type="checkbox" aria-label="Show ${esc(c.name)} on the map"${ui.node.includes(c.name) ? " checked" : ""}></span><span>${esc(c.name)}<br><span class="muted sub">${esc(c.note)}</span></span></span></div>
          <div class="hb-track"><i class="cap" style="width:100%;background:var(--track)"></i><i style="width:${found / c.total * 100}%;background:var(--s1)"></i></div>
          <div class="hb-val"${pods && dropPodState === "unavailable" ? ' title="Drop-pod data unavailable"' : ""}>${ready ? `<b>${found}</b> <span class="muted">/ ${c.total}</span>` : pods && dropPodState === "unavailable" ? "unavailable" : "…"}</div></div>`; }).join("")}</div>
      <h3>Resource nodes tapped · ${tapped} of ${nodes.length} <span class="muted sub">(incl. wells and geysers)</span></h3>
      <div class="hbars">${[...byRes.values()].sort((a, b) => b.tapped - a.tapped || a.name.localeCompare(b.name)).map(r =>
        `<div class="hb${ui.node.includes(r.name) ? " on" : ""}" data-node="${esc(r.name)}" title="Click to select ${esc(r.name)}, double-click to go to it, triple-click to zoom; Ctrl/Cmd-click or use the checkbox for multiple"><div class="hb-label"><span class="with-icon"><span class="pg-pick-icon">${icon(r.name, "icon sm")}<input type="checkbox" aria-label="Show ${esc(r.name)} on the map"${ui.node.includes(r.name) ? " checked" : ""}></span><span>${esc(r.name)}<br><span class="muted sub">${r.pureT}/${r.pure} pure tapped</span></span></span></div>
          <div class="hb-track"><i class="cap" style="width:100%;background:var(--track)"></i><i style="width:${r.tapped / r.n * 100}%;background:var(--s3)"></i></div>
          <div class="hb-val"><b>${r.tapped}</b> <span class="muted">/ ${r.n}</span></div></div>`).join("")}</div>`;
  }

  // what a collectible gives you; what a node can give at its purity (per minute at 100% / 250% clock)
  const COLLECT_USE = { "Somersloop": "doubles a machine's output (alien research, then slot it in)", "Mercer Sphere": "alien research and the Dimensional Depot",
    "Blue Power Slug": "1 Power Shard", "Yellow Power Slug": "2 Power Shards", "Purple Power Slug": "5 Power Shards" };
  const collectTip = a => Pop.head(a.Name, { iconName: a.Name, sub: "not picked up yet", status: "On the map", color: COLLECTIBLES.find(c => c.name === a.Name)?.color || "var(--accent)" }) +
    Pop.sec("Collectible") + (COLLECT_USE[a.Name] ? Pop.row("Gives", COLLECT_USE[a.Name]) : "") + Pop.where(a.location);
  const PURE = { Impure: 0.5, Normal: 1, Pure: 2 };
  function nodeRates(n) {
    const k = PURE[n.Purity] || 1, fluid = n.ResourceForm === "Liquid" || n.ResourceForm === "Gas";
    if (/Geyser/i.test(n.Name) || /Geyser/i.test(n.NodeType)) return [["Geothermal Generator", `about ${fmtNum(200 * k)} MW`]];
    if (/Fracking|Satellite/i.test(n.NodeType)) return [["Well satellite", `${fmtNum(60 * k)} / ${fmtNum(150 * k)} m³`]];
    if (fluid) return [["Oil Extractor", `${fmtNum(120 * k)} / ${fmtNum(300 * k)} m³`]];
    return [["Miner Mk.1", `${fmtNum(60 * k)} / ${fmtNum(150 * k)}`], ["Miner Mk.2", `${fmtNum(120 * k)} / ${fmtNum(300 * k)}`], ["Miner Mk.3", `${fmtNum(240 * k)} / ${fmtNum(600 * k)}`]];
  }
  const nodeTip = n => Pop.head(n.Name, { iconName: n.Name, sub: `${esc(n.Purity)} ${n.NodeType === "Node" ? "node" : esc(n.NodeType).toLowerCase()}`,
                                          status: n.Exploited ? "Tapped" : "Free", color: n.Exploited ? "#199e70" : "var(--muted)" }) +
    Pop.sec(`Per minute at 100% / 250% clock · ${esc(n.Purity)} ×${PURE[n.Purity] ?? 1}`) + nodeRates(n).map(([k, v]) => Pop.row(k, v)).join("") +
    (n.Exploited ? Pop.note("an extractor is built on it") : "") + Pop.where(n.location);

  // on the map: what's selected is ringed (resources: white = untapped, green = tapped; collectibles: their colour) and, faintly,
  // the kind under the mouse in the list
  let preview = null;
  function emphasize() {
    const all = [...(data.getArtifacts || []), ...(data.getPowerSlug || []), ...(data.getDropPod || []), ...(data.getResourceNode || [])];
    const ring = a => COLLECTIBLES.find(c => c.name === a.Name)?.color || (a.Exploited ? "#5fcf80" : "#ffffff");
    map.setEmphasis(new Map(all.filter(a => ui.node.includes(a.Name)).map(a => [a.ID, ring(a)])),
                    new Map(all.filter(a => a.Name === preview && !ui.node.includes(preview)).map(a => [a.ID, "#fa9549"])));
  }
  function setPreview(name) { if (name !== preview) { preview = name; emphasize(); } }

  function renderMap() {
    if (!map) return;
    // (big: a selected kind is drawn larger; the rest stay as they are, small beside it)
    const pt = (a, extra) => ({ id: a.ID, x: a.location.x, y: a.location.y, z: a.location.z, node: a.Name, big: ui.node.includes(a.Name) ? 1.8 : 1, ...extra });
    const col = name => COLLECTIBLES.find(c => c.name === name)?.color;
    map.setPoints("sloop", (data.getArtifacts || []).filter(a => a.Name === "Somersloop").map(a => pt(a, { label: "Somersloop", tip: () => collectTip(a) })));
    map.setPoints("sphere", (data.getArtifacts || []).filter(a => a.Name === "Mercer Sphere").map(a => pt(a, { label: "Mercer Sphere", tip: () => collectTip(a) })));
    map.setPoints("slug", (data.getPowerSlug || []).map(a => pt(a, { label: a.Name, color: col(a.Name), tip: () => collectTip(a) })));
    map.setPoints("harddrive", (data.getDropPod || []).filter(a => Number.isFinite(a.location?.x) && Number.isFinite(a.location?.y)).map(a => pt(a, { label: a.Name, tip: () => dropPodTip(a) })));
    const nodes = data.getResourceNode || [];
    const nl = n => `${n.Name} · ${n.Purity}${n.NodeType !== "Node" ? " · " + n.NodeType : ""}${n.Exploited ? " · tapped" : ""}`;
    map.setPoints("free", nodes.filter(n => !n.Exploited).map(n => pt(n, { iconName: n.Name, label: nl(n), color: n.Purity === "Pure" ? "#f2f2f2" : n.Purity === "Normal" ? "#aab1bd" : "#6b7380", tip: () => nodeTip(n) })));
    map.setPoints("tapped", nodes.filter(n => n.Exploited).map(n => pt(n, { iconName: n.Name, label: nl(n), tip: () => nodeTip(n) })));
    emphasize();
    // frame the map once the collectibles and nodes have loaded (players arrive first and would otherwise set the zoom)
    if (!framed && data.getArtifacts && data.getResourceNode) { framed = true; map.autoFit(() => ui.node.length ? map.fitEmphasis() : map.fit()); }
    $("pgNodeFilter").innerHTML = ui.node.length ? `Selected: <b>${ui.node.map(esc).join(", ")}</b> <button class="b clear" data-clear-node>Clear</button>` : "click to select; Ctrl/Cmd-click or use checkboxes for multiple";
  }

  function render() {
    if (!$("pgElevator")) return;
    $("pgElevator").innerHTML = renderElevator();
    $("pgHub").innerHTML = renderHub();
    $("pgTiers").innerHTML = data.getSchematics ? renderTiers() : `<p class="muted">Loading…</p>`;
    $("pgOther").innerHTML = renderOther();
    const world = renderWorld();
    if (worldHtml !== world) $("pgWorld").innerHTML = worldHtml = world;   // only when it changes: rebuilding it under the mouse swallowed clicks
    renderMap();
    const st = seState(data.getSpaceElevator?.[0]), tiers = milestoneTiers(data.getSchematics || []);
    const top = tiers.filter(t => t.done).pop();
    $("statsProg").innerHTML = (top ? `<span class="stat"><b>Tier ${top.tier}</b>reached</span>` : "") +
      (st ? `<span class="stat"><b>${st.done ? "Done" : "Phase " + st.n}</b>space elevator</span>` : "") +
      (data.getResourceSink ? `<span class="stat"><b>${data.getResourceSink[0].NumCoupon}</b>coupons</span>` : "");
  }

  function setNodes(list) {
    ui.node = list;
    framed = true; map.fitted = true;   // keep the current view even if data arrives after the selection
    try { localStorage.setItem("pg.ui", JSON.stringify(ui)); } catch {}
    render();
  }

  function init() {
    // elevator + HUB + research | milestones + exploration on the left, the map on the right (same place on every tab)
    root.innerHTML = `<div class="mt-left">
      <div class="pgrid">
        <div class="pcol">
          <section class="card g-elev"><div class="card-head"><h2>Space Elevator</h2><span class="hint">parts delivered, what the factory produces, time to finish</span></div><div class="card-body" id="pgElevator"></div></section>
          <section class="card g-hub"><div class="card-head"><h2>HUB milestone</h2><span class="hint">selected in the HUB terminal</span></div><div class="card-body" id="pgHub"></div></section>
          <section class="card g-other"><div class="card-head"><h2>Research &amp; unlocks</h2></div><div class="card-body" id="pgOther"></div></section>
        </div>
        <div class="pcol">
          <section class="card g-tiers"><div class="card-head"><h2>Milestones</h2><span class="hint">tiers open as the Space Elevator advances</span></div><div class="card-body" id="pgTiers"></div></section>
          <section class="card g-world"><div class="card-head"><h2>Exploration</h2><span class="hint" id="pgNodeFilter"></span></div><div class="card-body" id="pgWorld"></div></section>
        </div>
      </div></div>
      <section class="card map-panel g-map"><div id="pgMap"></div></section>`;
    map = new MapView($("pgMap"), {
      storeKey: "pg.map", layerMenu: true,
      world: { on: l => l.key === "scimCaves" },   // SCIM Caves on by default here; Poptart caves stay off
      layers: [
        { key: "sloop", group: "Collectibles", label: "Somersloops", color: "#e66767", size: 4.5, shape: "diamond" },
        { key: "sphere", group: "Collectibles", label: "Mercer Spheres", color: "#9085e9", size: 4, shape: "diamond" },
        { key: "slug", group: "Collectibles", label: "Power slugs", color: "#3987e5", size: 3, on: false },
        { key: "harddrive", group: "Collectibles", label: "Hard Drives", color: "#f2c14e", size: 4.5, shape: "square" },
        { key: "free", group: "Resource nodes", label: "Untapped nodes", color: "#aab1bd", size: RESOURCE_NODE_SIZE, shape: "square", on: false },
        { key: "tapped", group: "Resource nodes", label: "Tapped nodes", color: "#199e70", size: RESOURCE_NODE_SIZE, shape: "square" },
      ],
      tooltip: p => `<div class="row"><span>${esc(p.label)}</span></div>`,
      // a collectible or a resource node is clicked like its row under Exploration (Ctrl/Cmd: one of several); empty map: nothing
      onClick: (p, e) => { if (!p) { if (ui.node.length) setNodes([]); } else if (rowOf(p.node)) return pickNode(p.node, e.ctrlKey || e.metaKey, true), true; },
      onHover: p => { for (const row of root.querySelectorAll("[data-node]")) row.classList.toggle("hl", row.dataset.node === p?.node); },   // its row lights up
    });
    // hovering a row under Exploration rings its kind on the map
    $("pgWorld").addEventListener("mousemove", e => setPreview(e.target.closest("[data-node]")?.dataset.node ?? null));
    onLeave($("pgWorld"), () => setPreview(null));
    root.addEventListener("mousemove", e => {
      const m = e.target.closest("[data-sch]"), s = m && (data.getSchematics || []).find(x => x.ID === m.dataset.sch);
      if (s) { showPopAt(milestoneTip(s, m.hasAttribute("data-locked")), e.clientX, e.clientY); tipOn = true; }
      else if (tipOn) { hideCargoPop(); tipOn = false; }
    });
    root.addEventListener("mouseleave", () => { if (tipOn) { hideCargoPop(); tipOn = false; } });
    function selectNode(e) {
      const n = e.target.closest("[data-node]");
      const restoreFocus = n && e.target.matches('input[type="checkbox"]') ? n.dataset.node : null;
      if (n) pickNode(n.dataset.node, restoreFocus || e.ctrlKey || e.metaKey);
      else if (e.target.closest("[data-clear-node]")) setNodes([]);
      if (restoreFocus) [...root.querySelectorAll("[data-node]")].find(row => row.dataset.node === restoreFocus)?.querySelector("input").focus();
    }
    function rowOf(name) { return [...root.querySelectorAll("[data-node]")].find(row => row.dataset.node === name); }
    // multi: it joins or leaves what's selected, instead of being the one thing that is. A marker of one of several selected kinds leaves them be
    function pickNode(name, multi, fromMap = false) {
      if (multi) return setNodes(ui.node.includes(name) ? ui.node.filter(v => v !== name) : [...ui.node, name]);
      tap("node " + name, { on: () => ui.node.length === 1 && ui.node[0] === name, clear: () => setNodes([]), frame: () => map.fitEmphasis(),
        pick: () => { if (fromMap && ui.node.includes(name)) return; setNodes([name]); if (fromMap) rowOf(name)?.scrollIntoView({ block: "nearest" }); } });
    }
    root.addEventListener("click", selectNode);
    root.addEventListener("contextmenu", e => {
      if (e.ctrlKey && e.button === 0 && e.target.closest("[data-node]")) {
        e.preventDefault();
        selectNode(e);
      }
    });
  }

  // id: the Space Elevator or the HUB (their layers' keys)
  const CARDS = { elevator: "pgElevator", hub: "pgHub" };
  const link = { map: () => map, reset: () => setNodes([]), ready: (f, id) => !id || FactorySrc.loaded,
    select: id => $(CARDS[id]).closest(".card").scrollIntoView({ block: "nearest" }),
    target: (f, id) => (map.points[id] || []).map(p => ({ ...p.ip, layer: id })) };
  return {
    link, seState, milestoneTiers, collectTip, nodeTip, COLLECTIBLES,   // the shared resource layers on other maps use these
    show() {
      if (!map) init();
      fast(); slow(); finds(); world();
      if (!timers.length) timers = [every(fast, LIVE_MS), every(slow, 60000), every(finds, 10000), every(world, 300000)];
    },
    hide() { timers.forEach(stopPoll); timers = []; },
  };
})();
