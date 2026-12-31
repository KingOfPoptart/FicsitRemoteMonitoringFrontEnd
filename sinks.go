package main

import (
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ---- AWESOME Sinks: what feeds each one ----------------------------------------------------------------------
// Newer FRM says what each belt end is plugged into, so from each sink the belts are followed back (through
// splitters, mergers, lifts and floor holes) to the machines, storage and stations they start at. Belts don't report
// their flow, so a machine's output is what it could send: anything split off on the way goes elsewhere too.

const sinkEveryS = 60

var passThrough = []string{"Splitter", "Merger", "Passthrough", "Hole"}

type sinkFeed struct {
	Src      string  `json:"src"`
	Building string  `json:"building"`
	Recipe   *string `json:"recipe"`
	Item     string  `json:"item"`
	Rate     float64 `json:"rate"`
	Max      float64 `json:"max"`
	Pts      float64 `json:"pts"`
	Split    bool    `json:"split"`
	X        int64   `json:"x"`
	Y        int64   `json:"y"`
}

type sinkHold struct {
	Item string  `json:"item"`
	N    float64 `json:"n"`
	Pts  float64 `json:"pts"`
}

type sinkOther struct {
	Src   string     `json:"src"`
	Name  *string    `json:"name"`
	Holds []sinkHold `json:"holds"`
}

type sinkOut struct {
	ID     string      `json:"id"`
	X      int64       `json:"x"`
	Y      int64       `json:"y"`
	Z      int64       `json:"z"`
	On     bool        `json:"on"`
	Inputs int         `json:"inputs"`
	Feeds  []sinkFeed  `json:"feeds"`
	Other  []sinkOther `json:"other"`
	Loose  int         `json:"loose"`
}

var buildPrefix = regexp.MustCompile(`^Build_|_C_\d+$`)

func sinkFeeds() (map[string]any, error) {
	d, err := fetchAll(30, "getResourceSinkBuilding", "getBelts", "getLifts")
	if err != nil {
		return nil, err
	}
	sinks := d["getResourceSinkBuilding"]
	belts := append(append([]Obj{}, d["getBelts"]...), d["getLifts"]...)
	base := func(s *Obj) sinkOut {
		l := s.at()
		on := s.PowerInfo != nil && s.PowerInfo.PowerConsumed != 0
		return sinkOut{ID: s.ID, X: iround(l.X), Y: iround(l.Y), Z: iround(l.Z), On: on, Feeds: []sinkFeed{}, Other: []sinkOther{}}
	}
	if len(belts) > 0 && belts[0].ConnectedTo0 == nil { // older FRM: no way to tell what a belt is plugged into
		out := make([]sinkOut, len(sinks))
		for i := range sinks {
			out[i] = base(&sinks[i])
		}
		return map[string]any{"sinks": out, "traced": false}, nil
	}
	d2, err := fetchAll(30, "getFactory", "getExtractor")
	if err != nil {
		return nil, err
	}
	if powerFree(d2["getFactory"], d2["getExtractor"]) {
		powered := base
		base = func(s *Obj) sinkOut {
			o := powered(s)
			o.On = o.On || s.PowerInfo.circuit() < 0
			return o
		}
	}
	fac := map[string]*Obj{}
	for _, ep := range []string{"getFactory", "getExtractor"} {
		for i := range d2[ep] {
			fac[d2[ep][i].ID] = &d2[ep][i]
		}
	}
	list, err := frmJSON[[]SinkListEntry]("getSinkList", 300, false)
	if err != nil {
		return nil, err
	}
	points := make(map[string]float64, len(list))
	for _, i := range list {
		points[i.ClassName] = i.Points
	}
	type named struct {
		name *string
		inv  []Amount
	}
	nameOf := map[string]named{} // storage / stations a belt can start at: name and what's in them
	d3, _ := fetchAll(30, "?getStorageInv", "?getTruckStation", "?getTrainStation")
	for _, ep := range []string{"getStorageInv", "getTruckStation", "getTrainStation"} {
		for _, b := range d3[ep] {
			inv := b.Inventory
			if len(inv) == 0 {
				inv = nil
				for _, p := range b.CargoInventory {
					inv = append(inv, p.Inventory...)
				}
			}
			var name *string
			if b.Name != "" {
				name = ptr(b.Name)
			}
			nameOf[b.ID] = named{name, inv}
		}
	}
	byID := make(map[string]*Obj, len(belts))
	into := map[string][]string{} // building -> belts whose output end is plugged into it
	for i := range belts {
		byID[belts[i].ID] = &belts[i]
		if to := belts[i].connectedTo(1); to != "" {
			into[to] = append(into[to], belts[i].ID)
		}
	}
	out := make([]sinkOut, 0, len(sinks))
	for i := range sinks {
		s := &sinks[i]
		type item struct {
			id  string
			via bool
		}
		seen, sources, srcOrder, loose := map[string]bool{}, map[string]bool{}, []string{}, 0
		var stack []item
		for _, b := range into[s.ID] {
			stack = append(stack, item{b, false})
		}
		for len(stack) > 0 {
			it := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if seen[it.id] {
				continue
			}
			seen[it.id] = true
			if b, ok := byID[it.id]; ok {
				if up := b.connectedTo(0); up != "" {
					stack = append(stack, item{up, it.via})
				} else {
					loose++
				}
				continue
			}
			pass := false
			for _, w := range passThrough {
				if strings.Contains(it.id, w) {
					pass = true
					break
				}
			}
			if pass { // via = some of it is split off to somewhere else on the way
				for _, b := range into[it.id] {
					stack = append(stack, item{b, it.via || strings.Contains(it.id, "Splitter")})
				}
			} else {
				if _, ok := sources[it.id]; !ok {
					srcOrder = append(srcOrder, it.id)
				}
				sources[it.id] = sources[it.id] || it.via
			}
		}
		o := base(s)
		o.Inputs, o.Loose = len(into[s.ID]), loose
		for _, src := range srcOrder {
			via := sources[src]
			if m := fac[src]; m != nil {
				for _, p := range m.Production {
					if items[p.Name].Kind == "fluid" { // a refinery's fluid output goes down a pipe, not this belt
						continue
					}
					l := m.at()
					o.Feeds = append(o.Feeds, sinkFeed{Src: src, Building: m.Name, Recipe: m.Recipe, Item: p.Name,
						Rate: round(p.CurrentProd, 3), Max: round(p.MaxProd, 3), Pts: points[p.ClassName], Split: via,
						X: iround(l.X), Y: iround(l.Y)})
				}
				continue
			}
			n, ok := nameOf[src]
			if !ok {
				n = named{ptr(strings.ReplaceAll(buildPrefix.ReplaceAllString(src, ""), "_", " ")), nil}
			}
			var inv []Amount
			for _, a := range n.inv {
				if a.Amount != 0 {
					inv = append(inv, a)
				}
			}
			sort.SliceStable(inv, func(a, b int) bool { return inv[a].Amount > inv[b].Amount })
			holds := []sinkHold{}
			for _, a := range inv[:min(3, len(inv))] {
				holds = append(holds, sinkHold{a.Name, a.Amount, points[a.ClassName]})
			}
			o.Other = append(o.Other, sinkOther{src, n.name, holds})
		}
		out = append(out, o)
	}
	return map[string]any{"sinks": out, "traced": true}, nil
}

// cachedJSON: a result worked out at most every `every`, shared by every page asking in between.
type cachedJSON struct {
	mu    sync.Mutex
	body  *Body
	t     time.Time
	every time.Duration
	build func() (map[string]any, error)
}

func (c *cachedJSON) get() (*Body, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.body == nil || time.Since(c.t) >= c.every-5*time.Second { // (pages ask every `every`: just before it's that old will do, or they'd get it a round late)
		v, err := c.build()
		if err != nil {
			return nil, err
		}
		b, err := marshal(v)
		if err != nil {
			return nil, err
		}
		c.body, c.t = newBody(b), time.Now()
	}
	return c.body, nil
}

var sinksCache = &cachedJSON{every: sinkEveryS * time.Second, build: sinkFeeds}
var hyperCache = &cachedJSON{every: hyperEveryS * time.Second, build: hyperBuild}

// ---- hypertubes: networks, entrances, launch points --------------------------------------------------------
// FRM lists tubes (curve + both ends), entrances (with power) and junctions, but not what connects to what, so
// networks come from geometry like the belts: tube ends that meet, ends at the same entrance or junction, and ends
// a few metres apart with nothing else near (a wall / floor hole between them). A tube end touching nothing is where
// a ride shoots you out - the muzzle of a hypertube cannon - so those are listed with the angle they point at.

const hyperEveryS = 30

func d3(a, b Vec) float64 {
	return math.Sqrt((a.X-b.X)*(a.X-b.X) + (a.Y-b.Y)*(a.Y-b.Y) + (a.Z-b.Z)*(a.Z-b.Z))
}

type hyperExit struct {
	X       int64   `json:"x"`
	Y       int64   `json:"y"`
	Z       int64   `json:"z"`
	Pitch   float64 `json:"pitch"`
	Heading float64 `json:"heading"`
}

type hyperNet struct {
	ID    string      `json:"id"`
	Tubes int         `json:"tubes"`
	Len   float64     `json:"len"`
	Ents  []string    `json:"ents"`
	Juncs int         `json:"juncs"`
	Exits []hyperExit `json:"exits"`
	Z0    float64     `json:"z0"`
	Z1    float64     `json:"z1"`
	Box   [4]float64  `json:"box"`
}

type hyperTube struct {
	N   string     `json:"n"`
	Len float64    `json:"len"`
	Pts [][3]int64 `json:"pts"`
}

type hyperEnt struct {
	ID      string   `json:"id"`
	X       int64    `json:"x"`
	Y       int64    `json:"y"`
	Z       int64    `json:"z"`
	N       *string  `json:"n"`
	MW      float64  `json:"mw"`
	Max     float64  `json:"max"`
	Fuse    bool     `json:"fuse"`
	Circuit *float64 `json:"circuit"`
}

func hyperBuild() (map[string]any, error) {
	d, err := fetchAll(30, "getHypertube", "getHyperEntrance", "?getHyperJunctions")
	if err != nil {
		return nil, err
	}
	tubes, ents, juncs := withEnds(d["getHypertube"]), d["getHyperEntrance"], d["getHyperJunctions"]
	T, E := len(tubes), len(ents)
	uf := newUnionFind(T + E + len(juncs)) // tubes, then entrances, then junctions
	type end struct {
		i int
		q Vec
	}
	ends := make([]end, 0, 2*T)
	for i := range tubes {
		ends = append(ends, end{i, *tubes[i].Location0}, end{i, *tubes[i].Location1})
	}
	c500 := func(v float64) int { return int(math.Floor(v / 500)) }
	grid := map[[2]int][]int{}
	for n, e := range ends {
		k := [2]int{c500(e.q.X), c500(e.q.Y)}
		grid[k] = append(grid[k], n)
	}
	near := func(q Vec, r float64) []int { // end indexes within r cm of q (r <= 500)
		var out []int
		gx, gy := c500(q.X), c500(q.Y)
		for dx := -1; dx <= 1; dx++ {
			for dy := -1; dy <= 1; dy++ {
				for _, n := range grid[[2]int{gx + dx, gy + dy}] {
					if d3(ends[n].q, q) <= r {
						out = append(out, n)
					}
				}
			}
		}
		return out
	}
	used := make([]bool, len(ends))
	for n, e := range ends { // ends that meet
		for _, m := range near(e.q, 60) {
			if m != n {
				uf.union(e.i, ends[m].i)
				used[n], used[m] = true, true
			}
		}
	}
	for e := range ents { // the tube plugged into an entrance
		for _, m := range near(ents[e].at(), 300) {
			uf.union(T+e, ends[m].i)
			used[m] = true
		}
	}
	for j := range juncs {
		spots := []Vec{juncs[j].at()}
		for _, l := range []*Vec{juncs[j].Location0, juncs[j].Location1} {
			if l != nil {
				spots = append(spots, *l)
			}
		}
		set := map[int]bool{}
		for _, s := range spots {
			for _, m := range near(s, 200) {
				set[m] = true
			}
		}
		ms := make([]int, 0, len(set))
		for m := range set {
			ms = append(ms, m)
		}
		sort.Ints(ms)
		for _, m := range ms {
			uf.union(T+E+j, ends[m].i)
			used[m] = true
		}
	}
	// two loose ends a few metres apart: a floor or wall hole between them
	for n, e := range ends {
		if used[n] {
			continue
		}
		best, bestD := -1, math.Inf(1)
		for _, m := range near(e.q, 500) {
			if m != n && !used[m] && ends[m].i != e.i {
				if dd := d3(ends[m].q, e.q); dd < bestD || (dd == bestD && m < best) {
					best, bestD = m, dd
				}
			}
		}
		if best >= 0 {
			uf.union(e.i, ends[best].i)
			used[n], used[best] = true, true
		}
	}
	nets := map[int]*hyperNet{}
	var order []int
	pts := make([][]Vec, T)
	outTubes := make([]hyperTube, 0, T)
	for i := range tubes {
		t := &tubes[i]
		p := append([]Vec{}, t.SplineData...)
		if len(p) == 0 {
			p = []Vec{*t.Location0, *t.Location1}
		}
		// FRM samples the curve every 75 cm and can stop short of the far end: put both ends on
		a, b := *t.Location0, *t.Location1
		if d3(p[0], a) > d3(p[0], b) {
			a, b = b, a
		}
		if d3(p[0], a) > 5 {
			p = append([]Vec{a}, p...)
		}
		if d3(p[len(p)-1], b) > 5 {
			p = append(p, b)
		}
		pts[i] = p // the open-end direction below uses the same points
		length := 0.0
		for j := 1; j < len(p); j++ {
			length += d3(p[j-1], p[j])
		}
		length /= 100
		r := uf.find(i)
		n := nets[r]
		if n == nil {
			n = &hyperNet{ID: "h" + strconv.Itoa(r), Ents: []string{}, Exits: []hyperExit{}, Z0: 1e12, Z1: -1e12,
				Box: [4]float64{1e12, 1e12, -1e12, -1e12}}
			nets[r] = n
			order = append(order, r)
		}
		n.Tubes++
		n.Len += length
		xyz := make([][3]int64, len(p))
		for j, q := range p {
			n.Z0, n.Z1 = min(n.Z0, q.Z), max(n.Z1, q.Z)
			n.Box = [4]float64{min(n.Box[0], q.X), min(n.Box[1], q.Y), max(n.Box[2], q.X), max(n.Box[3], q.Y)}
			xyz[j] = [3]int64{iround(q.X), iround(q.Y), iround(q.Z)}
		}
		outTubes = append(outTubes, hyperTube{n.ID, round(length, 1), xyz})
	}
	for n, e := range ends { // open ends: which way a ride leaves (outwards along the tube's last bit)
		if used[n] {
			continue
		}
		p := pts[e.i]
		if len(p) < 2 {
			continue
		}
		a, b := p[len(p)-2], p[len(p)-1]
		if d3(p[0], e.q) <= d3(p[len(p)-1], e.q) {
			a, b = p[1], p[0]
		}
		dx, dy, dz := b.X-a.X, b.Y-a.Y, b.Z-a.Z
		h := math.Hypot(dx, dy)
		if h == 0 {
			h = 1e-9
		}
		heading := math.Mod(math.Atan2(dy, dx)*180/math.Pi+90, 360)
		if heading < 0 {
			heading += 360
		}
		net := nets[uf.find(e.i)]
		net.Exits = append(net.Exits, hyperExit{iround(e.q.X), iround(e.q.Y), iround(e.q.Z),
			round(math.Atan2(dz, h)*180/math.Pi, 1), round(heading, 0)}) // compass, like FRM
	}
	outEnts := make([]hyperEnt, 0, E)
	for e := range ents {
		x := &ents[e]
		r := uf.find(T + e)
		l := x.at()
		o := hyperEnt{ID: x.ID, X: iround(l.X), Y: iround(l.Y), Z: iround(l.Z)}
		if p := x.PowerInfo; p != nil {
			o.MW, o.Max, o.Fuse, o.Circuit = p.PowerConsumed, p.MaxPowerConsumed, p.FuseTriggered, p.CircuitID
		}
		if net := nets[r]; net != nil {
			o.N = ptr(net.ID)
			net.Ents = append(net.Ents, x.ID)
		}
		outEnts = append(outEnts, o)
	}
	for j := range juncs {
		if net := nets[uf.find(T+E+j)]; net != nil {
			net.Juncs++
		}
	}
	outNets := make([]*hyperNet, 0, len(order))
	for _, r := range order {
		n := nets[r]
		n.Len = round(n.Len, 0)
		n.Z0, n.Z1 = round(n.Z0/100, 1), round(n.Z1/100, 1)
		for i := range n.Box {
			n.Box[i] = round(n.Box[i], 0)
		}
		outNets = append(outNets, n)
	}
	return map[string]any{"tubes": outTubes, "entrances": outEnts, "networks": outNets, "junctions": len(juncs)}, nil
}
