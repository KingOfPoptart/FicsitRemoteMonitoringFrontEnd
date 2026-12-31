// Every repeating fetch goes through every(), so the page goes easy on the game server (FRM answers most calls on
// the game thread):
//  - a page in the background (another browser tab, minimised window) polls at most once a minute;
//  - a poll with a when() test is skipped while nothing on screen needs it (the power network with no power map open);
//  - wakePolls() catches up whatever fell behind as soon as it's needed again (page shown, tab switched).
// The charts don't mind the slow-down: their history is recorded by server.py, not by the page.
// What a poll reads with live() is pushed by the server as it changes (below), and the poll runs when it arrives; its
// timer only fetches when there's no connection to push over.
"use strict";

const BACKGROUND_MS = 60000;
const LIVE_MS = 1000;   // the small lists that change all the time (players, vehicles, power, …); the big ones are asked for less often
const polls = new Set();
let pressed = 0;   // when the mouse button or finger that's down went down
for (const e of ["pointerdown", "pointerup", "pointercancel"]) addEventListener(e, () => { pressed = e === "pointerdown" ? Date.now() : 0; }, true);
let reading = null;   // the poll that's running, to know what it reads
let onFetched = () => {};   // called when a poll is done, pushed or fetched: a link waits for its tab's data with it (goTo)

function every(fn, ms, when, lazy = false) {
  // callers fetch once themselves right before starting the timer; a lazy one hasn't, so the first wake runs it
  const p = { ms, last: lazy ? 0 : Date.now(), h: 0, busy: 0, reads: new Set() };
  p.wait = () => document.hidden ? Math.max(ms, BACKGROUND_MS) : ms;
  p.on = () => !when || when();
  p.run = () => {
    Live.sync();
    if (!p.on()) return;
    p.last = Date.now(); p.reads.clear(); reading = p; p.busy++;
    try { return Promise.resolve(fn()).finally(() => { p.busy--; onFetched(); }); } finally { reading = null; }
  };
  // connected, every change of what it reads is pushed and starts the wait again; the timer is only there to be safe
  // (not connected, one that's still waiting for its last fetch isn't run again: they'd pile up when nothing answers)
  p.arm = (delay = Live.open && p.reads.size ? Math.max(p.wait() * 1.5, 15000) : p.wait()) => { clearTimeout(p.h); p.h = setTimeout(() => { p.arm(); if (Live.open || !p.busy) p.run(); }, delay); };
  p.stop = () => { clearTimeout(p.h); polls.delete(p); Live.sync(); };
  polls.add(p); p.arm();
  return p;
}
const stopPoll = p => p && p.stop();

function wakePolls() {
  Live.check(); Live.sync();
  for (const p of polls) {
    const wait = p.last + p.wait() - Date.now();
    if (wait > 0) p.arm(wait); else { p.arm(); p.run(); }
  }
}
document.addEventListener("visibilitychange", wakePolls);

// ---- the server's pushes (push.go) ------------------------------------------------------------------------------
// live(path) is fetch(path) over one WebSocket: a Response like fetch's, but only what changed since the last one for that
// path was sent. For what the polls on screen read, the server sends each change by itself and live() has it at once.
// Without a connection (an old server, a proxy that doesn't pass it) it is just fetch().
const Live = {
  ws: null, open: false, opening: null, retry: 1000, heard: 0, wants: "{}",
  now: new Map(),     // path -> its latest reply, for the paths the server keeps up to date
  base: new Map(),    // path without its ?query -> the last bytes for it, which the next patch applies to
  asked: new Map(),   // path -> who's waiting for it

  connect() {
    if (this.ws || typeof DecompressionStream === "undefined") return;
    const ws = this.ws = new WebSocket(location.origin.replace(/^http/, "ws") + "/live");
    let queue = Promise.resolve();   // one at a time: unpacking takes a moment, and each builds on the one before
    ws.binaryType = "arraybuffer";
    this.opening = new Promise(done => {
      setTimeout(done, 3000);   // a proxy that leaves it hanging: carry on without
      ws.onopen = () => { this.open = true; this.heard = Date.now(); this.retry = 1000; this.wants = "{}"; this.sync(); done(); };
      ws.onclose = () => { this.drop(ws); done(); };
    });
    ws.onmessage = e => {
      this.heard = Date.now();
      if (e.data.byteLength) queue = queue.then(() => this.ws === ws && this.receive(e.data)).catch(() => this.drop(ws));
    };
  },
  drop(ws) {   // start again from nothing in a while; what was asked for is fetched
    if (this.ws !== ws) return;
    ws.close(); this.ws = this.opening = null; this.open = false;
    this.now.clear(); this.base.clear();
    for (const w of this.asked.values()) w.done(null);
    this.asked.clear();
    for (const p of polls) p.arm();   // back to fetching: not after the long wait it had while connected
    setTimeout(() => this.connect(), this.retry); this.retry = Math.min(this.retry * 2, 60000);
  },
  async receive(buf) {
    const n = new DataView(buf).getUint16(0), head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 2, n))), bare = head.p.split("?")[0];
    let data = new Uint8Array(buf, 2 + n);
    if (head.z) data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    if (head.d) data = patch(this.base.get(bare), data, head.n);
    if (data.length !== head.n) throw new Error("not what the server sent");
    this.base.set(bare, data);
    const reply = { status: head.s, headers: head.h, data }, w = this.asked.get(head.p);
    if (this.pushed(head.p)) this.now.set(head.p, reply);
    if (w) { this.asked.delete(head.p); w.done(reply); return; }
    // (one that reads what another poll wants more often than it does itself: no more often than it asks for)
    const ms = JSON.parse(this.wants)[head.p];
    for (const p of polls) if (p.reads.has(head.p) && (ms >= p.wait() || Date.now() - p.last > p.wait() * 0.9)) this.due(p);
  },
  // nothing heard for a while, not even that the connection is there (the computer slept, the network changed): a new one
  check() { if (this.open && Date.now() - this.heard > 40000) this.drop(this.ws); if (!document.hidden) this.connect(); },
  // run a poll whose data came in; what it reads tends to come together, so once for all of it
  // (not in the middle of a click: what's under the mouse would be rebuilt, and the click lost)
  due(p) { p.due ||= setTimeout(() => { p.due = 0; if (Date.now() - pressed < 600) this.due(p); else if (polls.has(p)) { p.arm(); p.run(); } }, 100); },
  pushed(path) { return path in JSON.parse(this.wants); },
  // tell the server what the polls on screen read, and how often they'd fetch it (once they've all had their say)
  sync() {
    this.syncing ||= setTimeout(() => {
      this.syncing = 0;
      if (!this.open) return;
      const want = {};
      for (const p of polls) if (p.on()) for (const path of p.reads) want[path] = Math.min(want[path] || Infinity, p.wait());
      const s = JSON.stringify(want, Object.keys(want).sort());
      if (s === this.wants) return;
      this.wants = s; this.ws.send(`{"sub":${s}}`);
      for (const path of this.now.keys()) if (!(path in want)) this.now.delete(path);
    });
  },
  async read(path) {
    if (this.opening && !this.open) await this.opening;
    if (!this.open) return null;
    const reply = this.now.get(path);
    if (reply) return reply;
    let w = this.asked.get(path);
    if (!w) {
      w = {}; w.reply = new Promise(done => { w.done = done; });
      this.asked.set(path, w); this.ws.send(JSON.stringify({ get: path }));
    }
    return w.reply;
  },
};
async function live(path) {
  reading?.reads.add(path);
  const r = await Live.read(path);
  return r ? new Response(r.data, { status: r.status, headers: r.headers }) : fetch(path, { cache: "no-store" });
}
// a patch: [n][n bytes to put in] [where to go on in the old bytes][how many to copy] … (see diff in push.go)
function patch(old, p, size) {
  const out = new Uint8Array(size);
  let i = 0, o = 0, at = 0;
  const num = () => { let v = 0, m = 1, b; do { b = p[i++]; v += (b & 127) * m; m *= 128; } while (b & 128); return v; };
  while (i < p.length) {
    let n = num();
    out.set(p.subarray(i, i + n), o); i += n; o += n;
    if (i >= p.length) break;
    const d = num(); at += d % 2 ? -(d + 1) / 2 : d / 2;
    n = num();
    out.set(old.subarray(at, at + n), o); at += n; o += n;
  }
  return out;
}
setInterval(() => { if (Live.open) Live.check(); }, 5000);
Live.connect();
