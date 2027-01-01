package main

import (
	"encoding/json"
	"math"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ---- logistics: conveyor belts and pipes ---------------------------------------------------------------------
// FRM lists belts and pipes (curve, both ends, whether each end is connected). Newer FRM also says what each end is
// plugged into, which is followed exactly; for older builds networks are worked out from geometry: segments whose
// ends meet, segments touching the same joiner (splitter, merger, pipe junction, pump, valve) and, for belts,
// connected ends straight above each other (a conveyor lift) form one network. A network feeds "production" if any
// end sits at a machine or extractor and "power" if at a generator; other buildings it reaches are listed by name.
// Only while someone is looking: getBelts / getPipes are big and FRM answers them on the game thread (a short hitch
// on the server: 0.3 and 0.15 s in a factory with 3,000 belts), so it's every minute for a page showing them, every 5
// minutes for one in the background, else never. Pages with a connection get each result as soon as it's there (feedNow).

const (
	logiEveryS   = 60
	logiBgEveryS = 300
	logiIdleS    = 90 // (a page asks at least once a minute)
)

var logi struct {
	sync.Mutex
	json         *Body
	t, tried     time.Time // last result, last try
	fg, bg       time.Time // last asked by a page showing them / one in the background
	wake         chan struct{}
	everComputed bool
}

func init() { logi.wake = make(chan struct{}, 1) }

func since(t time.Time) float64 {
	if t.IsZero() {
		return 1e9
	}
	return time.Since(t).Seconds()
}

// logisticsDue (logi locked)
func logisticsDue() bool {
	if since(logi.tried) < 10 { // working on it, or FRM just failed: don't hammer it
		return false
	}
	age := since(logi.t)
	return (since(logi.fg) < logiIdleS && age >= logiEveryS-5) || (since(logi.bg) < logiIdleS && age >= logiBgEveryS-5)
}

var pipeFlow = map[int]float64{1: 300, 2: 600}                                // m³/min per pipe tier (wiki)
var beltIPM = map[int]float64{1: 60, 2: 120, 3: 270, 4: 480, 5: 780, 6: 1200} // items/min per belt tier (wiki)

type box [6]float64 // x0 y0 z0 x1 y1 z1

func boxOf(b *Obj, pad float64) box {
	if bb := b.BoundingBox; bb != nil && bb.Min != nil && bb.Max != nil && *bb.Min != *bb.Max {
		mn, mx := bb.Min, bb.Max
		return box{mn.X - pad, mn.Y - pad, mn.Z - pad, mx.X + pad, mx.Y + pad, mx.Z + pad}
	}
	l := b.at() // no size reported: a box around its location
	return box{l.X - 600 - pad, l.Y - 600 - pad, l.Z - 200 - pad, l.X + 600 + pad, l.Y + 600 + pad, l.Z + 1200 + pad}
}

// boxGrid: boxes bucketed on a 20 m grid so "which boxes contain this point" is quick
type boxGrid[T any] struct {
	cells map[[2]int][]boxEntry[T]
}

type boxEntry[T any] struct {
	tag T
	b   box
}

const gridS = 2000

func cell(v float64) int { return int(math.Floor(v / gridS)) }

func newBoxGrid[T any](entries []boxEntry[T]) *boxGrid[T] {
	g := &boxGrid[T]{cells: map[[2]int][]boxEntry[T]{}}
	for _, e := range entries {
		for gx := cell(e.b[0]); gx <= cell(e.b[3]); gx++ {
			for gy := cell(e.b[1]); gy <= cell(e.b[4]); gy++ {
				g.cells[[2]int{gx, gy}] = append(g.cells[[2]int{gx, gy}], e)
			}
		}
	}
	return g
}

func (g *boxGrid[T]) hits(p Vec, f func(T)) {
	for _, e := range g.cells[[2]int{cell(p.X), cell(p.Y)}] {
		b := e.b
		if b[0] <= p.X && p.X <= b[3] && b[1] <= p.Y && p.Y <= b[4] && b[2] <= p.Z && p.Z <= b[5] {
			f(e.tag)
		}
	}
}

func tier(name string) int {
	if strings.Contains(name, "Mk.") {
		s := name[strings.LastIndex(name, ".")+1:]
		if n, err := strconv.Atoi(s); err == nil && s != "" && s[0] != '-' && s[0] != '+' {
			return n
		}
	}
	return 1
}

func isLift(s *Obj) bool {
	n := s.ClassName
	if n == "" {
		n = s.Name
	}
	return strings.Contains(n, "Lift")
}

// building: something a belt / pipe network can end at. cat: 'p' production (machine / extractor), 'w' power
// (generator), 'o' other.
type building struct {
	cat  byte
	name string
	id   string
	box  box
}

type tag struct {
	cat  byte
	name string
	id   string
}

type unionFind []int

func newUnionFind(n int) unionFind {
	p := make(unionFind, n)
	for i := range p {
		p[i] = i
	}
	return p
}

func (p unionFind) find(i int) int {
	for p[i] != i {
		p[i] = p[p[i]]
		i = p[i]
	}
	return i
}

func (p unionFind) union(a, b int) { p[p.find(a)] = p.find(b) }

type logiNet struct {
	ID        string      `json:"id"`
	Kind      string      `json:"kind"`
	Segs      int         `json:"segs"`
	Lifts     int         `json:"lifts"`
	Len       float64     `json:"len"`
	Tiers     map[int]int `json:"tiers"`
	Open      int         `json:"open"`
	P         bool        `json:"p"`
	W         bool        `json:"w"`
	Touches   ordered     `json:"touches"`
	St        []string    `json:"st"`
	Buildings []string    `json:"buildings,omitempty"` // everything at its ends: machines, storage, stations, generators…
	Items     []string    `json:"items,omitempty"`     // belts: what is put on it, most sources first
	// what it carries -> kind of machine at its ends -> what those make of it (its producers) or take of it (its
	// consumers): now and at most, per minute, then how many of them. From, To: the kinds of storage, station and sink
	// (they have no rate) that put things on it, and that it takes them to
	Prod   map[string]map[string]*[3]float64 `json:"prod,omitempty"`
	Cons   map[string]map[string]*[3]float64 `json:"cons,omitempty"`
	From   []string                          `json:"from,omitempty"`
	To     []string                          `json:"to,omitempty"`
	Cap    *float64                          `json:"cap"`
	Box    [4]int64                          `json:"box"`
	HL     string                            `json:"hl,omitempty"`
	x0, y0 float64
	x1, y1 float64
	top    int // its fastest tier
}

type logiSeg struct {
	T   int        `json:"t"`
	Pts [][2]int64 `json:"pts"`
	P   bool       `json:"p"`
	W   bool       `json:"w"`
	N   string     `json:"n"`
	BN  bool       `json:"bn,omitempty"` // a bottleneck: slower than a piece whose whole load it carries
	FS  []int      `json:"fs,omitempty"` // … the tiers of such pieces at its end 0 (a belt: before it) and end 1 (after it), 0 = none
	Mk  float64    `json:"mk,omitempty"` // … or than what the machines before it can make (a pipe: than has to get through it), per minute
	Tk  float64    `json:"tk,omitempty"` // … or than what the machines after it can take
	ID  string     `json:"id,omitempty"` // pipes only
	// pipes, with head lift data (FRM PR #320): top height, fill, flow, fluid, run, height needed, head lift problem
	Z  *float64 `json:"z,omitempty"`
	C  *float64 `json:"c,omitempty"`
	F  *float64 `json:"f,omitempty"`
	Fl *string  `json:"fl,omitempty"`
	R  string   `json:"r,omitempty"`
	Nd *float64 `json:"nd,omitempty"`
	HL string   `json:"hl,omitempty"`
}

type logiLift struct {
	ID string  `json:"id"`
	T  int     `json:"t"`
	X  int64   `json:"x"`
	Y  int64   `json:"y"`
	H  float64 `json:"h"`
	Up bool    `json:"up"`
	P  bool    `json:"p"`
	W  bool    `json:"w"`
	N  string  `json:"n"`
	BN bool    `json:"bn,omitempty"`
	FS []int   `json:"fs,omitempty"`
	Mk float64 `json:"mk,omitempty"`
	Tk float64 `json:"tk,omitempty"`
}

// networks: segs: belts (conveyor lifts included: they're belt pieces that go up) or pipes; joiners: splitters /
// mergers or junctions / pumps / valves; storage: IDs of storage buildings, listed per network as "st" so the page can
// link a network to its storage. Segments without both end locations are skipped. gives: building ID -> the items it
// puts on a belt. FRM doesn't say what is on a belt, so a network's items are those of the buildings feeding it.
// rates: building ID -> item or fluid -> what it makes now, makes at most, takes now, takes at most (per minute).
func networks(kind string, segs []Obj, joiners []Obj, buildings []building, storage map[string]bool, gives map[string][]string, rates map[string]map[string][4]float64) ([]logiSeg, []logiLift, []*logiNet) {
	segs = withEnds(segs)
	uf := newUnionFind(len(segs))
	touch := map[int]map[tag]int{}      // network root -> buildings at its ends: 1 = feeding it, 2 = fed by it
	carried := map[int]map[string]int{} // network root -> items put on it: how many buildings do (pipes: the fluid in them)
	at := make([][]string, 2*len(segs)) // piece end (2 x piece + end) -> the buildings there
	addTouch := func(i int, t tag, in bool) {
		r := uf.find(i)
		if touch[r] == nil {
			touch[r], carried[r] = map[tag]int{}, map[string]int{}
		}
		side := 2
		if in { // items go from end 0 to end 1: this building's come in here
			side = 1
			for _, item := range gives[t.id] {
				carried[r][item]++
			}
		}
		touch[r][t] |= side
		at[2*i+side-1] = append(at[2*i+side-1], t.id)
	}
	joint := newUnionFind(2 * len(segs)) // piece ends (2 x piece + end) that meet: each other, or on the same joiner
	join := func(a, b int) { uf.union(a/2, b/2); joint.union(a, b) }
	stop := make([]bool, 2*len(segs)) // piece ends where the load changes: a splitter shares it out, a merger adds to it, a junction either
	halt := func(a int, name string) {
		stop[a] = stop[a] || strings.Contains(name, "Junction") || strings.Contains(name, "Splitter") && a%2 == 0 || strings.Contains(name, "Merger") && a%2 == 1
	}
	allConnected := len(segs) > 0
	for i := range segs {
		if segs[i].ConnectedTo0 == nil {
			allConnected = false
			break
		}
	}
	if allConnected {
		// newer FRM says what each end is plugged into: follow that (exact; lifts, splitters, machines…)
		segAt := make(map[string]int, len(segs))
		for i := range segs {
			segAt[segs[i].ID] = i
		}
		joinerIDs := make(map[string]string, len(joiners))
		for i := range joiners {
			joinerIDs[joiners[i].ID] = joiners[i].Name
		}
		byID := make(map[string]tag, len(buildings))
		for _, b := range buildings {
			byID[b.id] = tag{b.cat, b.name, b.id}
		}
		first := map[string]int{}
		type endTo struct {
			i  int
			t  tag
			in bool
		}
		var endsTo []endTo
		for i := range segs {
			for k := 0; k < 2; k++ {
				to := segs[i].connectedTo(k)
				if to == "" {
					continue
				}
				if j, ok := segAt[to]; ok {
					e := 0
					if segs[j].connectedTo(1) == segs[i].ID {
						e = 1
					}
					join(2*i+k, 2*j+e)
				} else if t, ok := byID[to]; ok {
					endsTo = append(endsTo, endTo{i, t, k == 0})
				} else if name, ok := joinerIDs[to]; ok || strings.Contains(to, "Passthrough") || strings.Contains(to, "Hole") {
					// a splitter / merger / junction / pump / valve, or a floor or wall hole: the pieces on it are one network
					halt(2*i+k, name)
					if f, ok := first[to]; ok {
						join(f, 2*i+k)
					} else {
						first[to] = 2*i + k
					}
				}
				// anything else (a building this page doesn't list) ends the line, like a machine does
			}
		}
		for _, e := range endsTo {
			addTouch(e.i, e.t, e.in)
		}
	} else { // older FRM: work it out from where the ends are
		type end struct {
			i         int
			q         Vec
			connected bool
		}
		ends := make([]end, 0, 2*len(segs))
		for i := range segs {
			ends = append(ends, end{i, *segs[i].Location0, segs[i].Connected0}, end{i, *segs[i].Location1, segs[i].Connected1})
		}
		r50 := func(v float64) int { return int(math.RoundToEven(v / 50)) }
		grid := map[[3]int][]int{} // ends at the same spot (within 20 cm)
		for n, e := range ends {
			k := [3]int{r50(e.q.X), r50(e.q.Y), r50(e.q.Z)}
			grid[k] = append(grid[k], n)
		}
		for m, e := range ends {
			gx, gy, gz := r50(e.q.X), r50(e.q.Y), r50(e.q.Z)
			for dx := -1; dx <= 1; dx++ {
				for dy := -1; dy <= 1; dy++ {
					for dz := -1; dz <= 1; dz++ {
						for _, n := range grid[[3]int{gx + dx, gy + dy, gz + dz}] {
							r := ends[n]
							if r.i != e.i && math.Abs(e.q.X-r.q.X) < 20 && math.Abs(e.q.Y-r.q.Y) < 20 && math.Abs(e.q.Z-r.q.Z) < 20 {
								join(m, n)
							}
						}
					}
				}
			}
		}
		jentries := make([]boxEntry[int], len(joiners))
		for n := range joiners {
			jentries[n] = boxEntry[int]{n, boxOf(&joiners[n], 60)}
		}
		jgrid, first, on := newBoxGrid(jentries), map[int]int{}, map[int]string{}
		for m, e := range ends { // segments touching the same joiner
			jgrid.hits(e.q, func(n int) {
				on[m] = joiners[n].Name
				halt(m, on[m])
				if f, ok := first[n]; ok {
					join(f, m)
				} else {
					first[n] = m
				}
			})
		}
		// lifts: FRM reports their ends on the lift's centre line, so join each to the nearest belt end at that height
		var liftEnds, beltEnds []int
		for m, e := range ends {
			if !e.connected {
				continue
			}
			if isLift(&segs[e.i]) {
				liftEnds = append(liftEnds, m)
			} else {
				beltEnds = append(beltEnds, m)
			}
		}
		for _, m := range liftEnds {
			e, best, bestD := ends[m], -1, math.Inf(1)
			for _, n := range beltEnds {
				r := ends[n]
				if math.Abs(e.q.Z-r.q.Z) < 50 && math.Abs(e.q.X-r.q.X) < 450 && math.Abs(e.q.Y-r.q.Y) < 450 {
					d := math.Hypot(e.q.X-r.q.X, e.q.Y-r.q.Y)
					if d < bestD || (d == bestD && n < best) {
						best, bestD = n, d
					}
				}
			}
			if best >= 0 {
				join(m, best)
				halt(m, on[best]) // a lift straight onto a splitter or merger
			}
		}
		bentries := make([]boxEntry[tag], len(buildings))
		for n, b := range buildings {
			bentries[n] = boxEntry[tag]{tag{b.cat, b.name, b.id}, b.box}
		}
		bgrid := newBoxGrid(bentries)
		for k, e := range ends {
			bgrid.hits(e.q, func(t tag) { addTouch(e.i, t, k%2 == 0) })
		}
	}

	// per-network summary
	nets := map[int]*logiNet{}
	var order []int
	for i := range segs {
		s := &segs[i]
		r := uf.find(i)
		n := nets[r]
		if n == nil {
			n = &logiNet{ID: string(kind[0]) + strconv.Itoa(r), Kind: kind, Tiers: map[int]int{},
				x0: 1e12, y0: 1e12, x1: -1e12, y1: -1e12}
			nets[r] = n
			order = append(order, r)
		}
		if isLift(s) {
			n.Lifts++
		} else {
			n.Segs++
		}
		n.Len += s.Length / 100 // metres
		n.Tiers[tier(s.Name)]++
		if kind == "pipe" && s.Fluid != "" && touch[r] != nil {
			carried[r][s.Fluid]++
		}
		n.top = max(n.top, tier(s.Name))
		if !s.Connected0 {
			n.Open++
		}
		if !s.Connected1 {
			n.Open++
		}
		for _, q := range [2]*Vec{s.Location0, s.Location1} {
			n.x0, n.y0 = min(n.x0, q.X), min(n.y0, q.Y)
			n.x1, n.y1 = max(n.x1, q.X), max(n.y1, q.Y)
		}
	}
	outNets := make([]*logiNet, 0, len(order))
	for _, r := range order {
		n := nets[r]
		names, ends := map[string]int{}, [2]map[string]int{{}, {}}
		n.St, n.Buildings = []string{}, []string{}
		for t, side := range touch[r] {
			n.Buildings = append(n.Buildings, t.id)
			names[t.name]++
			for k := range ends {
				if t.cat == 'o' && (kind != "belt" || side&(1+k) != 0) { // a pipe flows either way
					ends[k][t.name]++
				}
			}
			n.P = n.P || t.cat == 'p'
			n.W = n.W || t.cat == 'w'
			if storage[t.id] {
				n.St = append(n.St, t.id)
			}
			for item := range carried[r] {
				f := rates[t.id][item]
				for k, to := range [2]*map[string]map[string]*[3]float64{&n.Prod, &n.Cons} {
					now, most := round(f[2*k], 2), round(f[2*k+1], 2)
					if now == 0 && most == 0 || kind == "belt" && side&(1+k) == 0 {
						continue // a belt has a direction, a pipe takes what a machine makes of its fluid
					}
					if *to == nil {
						*to = map[string]map[string]*[3]float64{}
					}
					if (*to)[item] == nil {
						(*to)[item] = map[string]*[3]float64{}
					}
					v := (*to)[item][t.name]
					if v == nil {
						v = &[3]float64{}
						(*to)[item][t.name] = v
					}
					v[0], v[1], v[2] = round(v[0]+now, 2), round(v[1]+most, 2), v[2]+1
				}
			}
		}
		sort.Strings(n.St)
		sort.Strings(n.Buildings)
		nameOrder := mostFirst(names)
		if kind == "belt" {
			n.Items = mostFirst(carried[r])
		}
		n.From, n.To = mostFirst(ends[0]), mostFirst(ends[1])
		n.Touches = make(ordered, len(nameOrder))
		for i, name := range nameOrder {
			n.Touches[i] = kv{name, names[name]}
		}
		n.Len = round(n.Len, 0)
		n.Box = [4]int64{iround(n.x0), iround(n.y0), iround(n.x1), iround(n.y1)}
		outNets = append(outNets, n)
	}
	// a bottleneck is a piece slower than another whose whole load it carries. A belt carries items from end 0 to end 1:
	// all that a faster belt before it carries, unless a splitter between them shares that out (a manifold's slow belts
	// into its machines, a trunk that slows after each splitter, a load balancer's branches), and all that a faster belt
	// after it gets, unless a merger between them adds to it (machines merging onto a faster trunk). A pipe flows either
	// way: a slower pipe in a run between junctions, or one with faster pipes on both sides.
	meet := make([][]int, len(joint)) // joint -> the piece ends there
	for a := range joint {
		meet[joint.find(a)] = append(meet[joint.find(a)], a)
	}
	// walk: the piece ends reached from piece end a (while the load stays the same), each one's far end, until visit says stop
	// (seen: the walk that last reached each piece, so the many walks share one list. A visit never starts another walk)
	seen, walks, todo := make([]int, len(segs)), 0, []int{}
	walk := func(a int, same bool, visit func(a int) bool) bool {
		walks++
		seen[a/2], todo = walks, append(todo[:0], a)
		for len(todo) > 0 {
			a, todo = todo[len(todo)-1], todo[:len(todo)-1]
			if visit(a) {
				return true
			}
			if same && stop[a] {
				continue
			}
			for _, b := range meet[joint.find(a)] {
				if seen[b/2] != walks && (kind != "belt" || b%2 != a%2) { // belts: an end 1 only feeds an end 0
					seen[b/2] = walks
					todo = append(todo, b^1)
				}
			}
		}
		return false
	}
	faster := func(a int, same bool) (top int) { // the tier of a faster piece reachable from piece end a, 0 = none
		t := tier(segs[a/2].Name)
		walk(a, same, func(b int) bool {
			if u := tier(segs[b/2].Name); u > t {
				top = u
			}
			return top > 0
		})
		return top
	}
	// A belt is also a bottleneck if it carries less than the machines before it can make (those whose whole output
	// it gets: no splitter between) or than the ones after it can take (those it alone feeds: no merger between),
	// unless the machines at its other side, by any way, take or make no more than it carries. Storage, stations
	// and sinks there have no such limit.
	can := func(a int, same bool) (sum float64, limited bool) { // what the machines reached from piece end a make (end 0) or take (end 1) at most
		limited = true
		met := map[string]bool{}
		walk(a, same, func(a int) bool {
			for _, id := range at[a] {
				if met[id] {
					continue
				}
				met[id] = true
				v := 0.0
				for item := range carried[uf.find(a/2)] {
					v += rates[id][item][1+2*(a%2)]
				}
				sum, limited = sum+v, limited && v > 0
			}
			return false
		})
		return round(sum, 2), limited
	}
	short := func(a int, c float64) float64 { // what the machines on piece end a's side can make or take, if that's more than c and the other side isn't the limit
		if sum, _ := can(a, true); sum > c+0.5 {
			if other, limited := can(a^1, false); !limited || other > c+0.5 {
				return sum
			}
		}
		return 0
	}
	// A pipe flows either way. Where there is no way around it, it is also a bottleneck if it carries less than has to
	// get through it: what the machines at one side make beyond what is taken there, as far as the other side takes
	// more than is made there. Buffers and stations have no rate, so they count for nothing here.
	through := func(i int) float64 {
		var spare [2]float64 // per side: made - taken, at most
		met := map[string]int{}
		for e := range spare {
			if walk(2*i+e, false, func(a int) bool {
				for _, id := range at[a] {
					if side, ok := met[id]; ok && side != e {
						return true // a building with a pipe at both sides
					} else if !ok {
						met[id] = e
						for item := range carried[uf.find(i)] {
							spare[e] += rates[id][item][1] - rates[id][item][3]
						}
					}
				}
				return joint.find(a) == joint.find(2*i+1-e)
			}) {
				return 0
			}
		}
		return round(max(min(spare[0], -spare[1]), min(spare[1], -spare[0])), 2)
	}
	caps := pipeFlow
	if kind == "belt" {
		caps = beltIPM
	}
	out, lifts := make([]logiSeg, 0, len(segs)), []logiLift{}
	for i := range segs {
		s := &segs[i]
		n := nets[uf.find(i)]
		var fs []int
		if tier(s.Name) < n.top {
			a, b := faster(2*i, true), faster(2*i+1, true)
			if kind == "pipe" && a+b == 0 {
				if a, b = faster(2*i, false), faster(2*i+1, false); a == 0 || b == 0 {
					a, b = 0, 0
				}
			}
			if a+b > 0 {
				fs = []int{a, b}
			}
		}
		slow := fs != nil
		c, ok := caps[tier(s.Name)]
		var mk, tk float64
		if ok && kind == "belt" && rates != nil {
			mk, tk = short(2*i, c), short(2*i+1, c)
			slow = slow || mk+tk > 0
		} else if ok && rates != nil {
			if mk = through(i); mk <= c+0.5 {
				mk = 0
			}
			slow = slow || mk > 0
		}
		if ok && slow && (n.Cap == nil || c < *n.Cap) {
			n.Cap = ptr(c) // the network's bottleneck: its slowest such piece
		}
		if isLift(s) { // drawn as a marker on the map, not a line
			at := s.Location
			if at == nil {
				at = s.Location0
			}
			lifts = append(lifts, logiLift{ID: s.ID, T: tier(s.Name), X: iround(at.X), Y: iround(at.Y),
				H:  round(math.Abs(s.Location1.Z-s.Location0.Z)/100, 1),
				Up: s.Location1.Z > s.Location0.Z, // items go from end 0 to end 1
				P:  n.P, W: n.W, N: n.ID, BN: slow, FS: fs, Mk: mk, Tk: tk})
			continue
		}
		pts := s.SplineData
		if len(pts) == 0 {
			pts = []Vec{*s.Location0, *s.Location1}
		}
		xy := make([][2]int64, len(pts))
		for j, q := range pts {
			xy[j] = [2]int64{iround(q.X), iround(q.Y)}
		}
		seg := logiSeg{T: tier(s.Name), Pts: xy, P: n.P, W: n.W, N: n.ID, BN: slow, FS: fs, Mk: mk, Tk: tk}
		if kind == "pipe" {
			seg.ID = s.ID
		}
		out = append(out, seg)
	}
	return out, lifts, outNets
}

// mostFirst: the names, the one counted most first
func mostFirst(count map[string]int) []string {
	names := make([]string, 0, len(count))
	for name := range count {
		names = append(names, name)
	}
	sort.Slice(names, func(a, b int) bool {
		if count[names[a]] != count[names[b]] {
			return count[names[a]] > count[names[b]]
		}
		return names[a] < names[b]
	})
	return names
}

// withEnds: the segments that have both end locations (all of them, from any FRM this page supports)
func withEnds(segs []Obj) []Obj {
	for i := range segs {
		if segs[i].Location0 == nil || segs[i].Location1 == nil {
			out := make([]Obj, 0, len(segs))
			for j := range segs {
				if segs[j].Location0 != nil && segs[j].Location1 != nil {
					out = append(out, segs[j])
				}
			}
			return out
		}
	}
	return segs
}

// ---- pipes: head lift ---------------------------------------------------------------------------------------
// Liquids only climb so far above whatever pushes them: a pump (Mk.1 20 m, Mk.2 50 m), an extractor, a machine's
// output or a fluid buffer. A little past that ("recommended") the flow slows; a few metres more and it stops (wiki
// "Head lift": recommended / actual / max, measured from the source's pipe connector; where sources join, the highest
// one counts). A powered pump starts the count again from itself; an unpowered one passes nothing on. Head lift only
// passes through completely filled segments, and a buffer counts as one (wiki): one that isn't full starts the count
// again with its own head lift scaled by how full it is (8 / 12 m when full); once it's full, the push carries through
// (seen in-game: Mk.2 pump -> Industrial Fluid Buffer -> pipe 25 m up past it: empty, pump gauge 3 m, while the
// buffer filled; full, gauge 29 m, once the buffer was). Gases don't need head lift.
// So the pipes are split at pumps and filling buffers into runs; each run's ceiling is its best source's height +
// lift, and pipe pieces reaching above it are flagged. The live content of those pieces then says how sure that is:
// fluid can't fill a pipe above its head lift. Needs FRM with ConnectedType0/1 on getPipes (what's at each end).

type lift3 [3]float64 // recommended, actual, max (m)

var headLift = map[string]lift3{ // ClassName -> head lift (wiki)
	"Build_WaterPump_C": {10, 12, 13}, "Build_OilPump_C": {10, 12, 13},
	"Build_FrackingExtractor_C": {10, 11, 13}, "Build_OilRefinery_C": {10, 11, 13}, "Build_Packager_C": {10, 11, 13},
	"Build_Blender_C": {10, 11, 13}, "Build_TrainDockingStationLiquid_C": {10, 11, 13},
	"Build_PipeStorageTank_C": {8, 8, 8}, "Build_IndustrialTank_C": {12, 12, 12},
}

var headLiftDefault = lift3{10, 11, 13} // any other building with a fluid output

var idSuffix = regexp.MustCompile(`_\d+$`)

func clsOf(id string) string { return idSuffix.ReplaceAllString(id, "") }

func isValve(p *Obj) bool {
	if p.DesignHeadLift != nil && *p.DesignHeadLift != 0 {
		return false
	}
	n := p.ClassName
	if n == "" {
		n = p.Name
	}
	if n == "" {
		n = p.ID
	}
	return strings.Contains(n, "Valve")
}

type hlSource struct {
	Kind string  `json:"kind"`
	Z    float64 `json:"z"`
	Lift lift3   `json:"lift"`
	Name string  `json:"name"`
	ID   string  `json:"id"`
	X    int64   `json:"x"`
	Y    int64   `json:"y"`
	On   bool    `json:"on"`
}

type pipeInfo struct {
	run   string
	top   float64
	fill  *float64
	flow  float64
	fluid string
	need  *float64
	hl    string
}

type hlTop struct {
	X int64   `json:"x"`
	Y int64   `json:"y"`
	Z float64 `json:"z"`
}

type hlRun struct {
	ID      string    `json:"id"`
	Pipes   int       `json:"pipes"`
	Fluid   string    `json:"fluid"`
	Gas     bool      `json:"gas"`
	Src     *hlSource `json:"src"`
	Ceil    *float64  `json:"ceil"`
	Sev     string    `json:"sev"`
	Need    *float64  `json:"need,omitempty"`
	Over    *float64  `json:"over,omitempty"`
	Top     *hlTop    `json:"top,omitempty"`
	Flagged []string  `json:"flagged,omitempty"`
	Fill    *float64  `json:"fill,omitempty"`
	Fed     *float64  `json:"fed,omitempty"`
	Live    string    `json:"live,omitempty"`
	N       *string   `json:"n"`
}

type hlPump struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	X       int64    `json:"x"`
	Y       int64    `json:"y"`
	Z       float64  `json:"z"`
	Valve   bool     `json:"valve"`
	Design  *float64 `json:"design"`
	Max     *float64 `json:"max"`
	HL      *float64 `json:"hl"`
	Flow    *float64 `json:"flow"`
	MaxFlow *float64 `json:"maxFlow"`
	Limit   *float64 `json:"limit"`
	Fluid   string   `json:"fluid"`
	On      bool     `json:"on"`
	MW      float64  `json:"mw"`
	Over    bool     `json:"over"`
	Sev     string   `json:"sev"`
	In      *string  `json:"in"`
	Out     *string  `json:"out"`
	N       *string  `json:"n"`
}

// headLiftRuns: pipes / pumps / junctions / buffers: FRM lists; nameOf(id) -> building name or "".
// ok = false when FRM is too old to say what's at the end of a pipe.
func headLiftRuns(pipes, pumps, junctions, buffers []Obj, free bool, nameOf func(string) string) (runs []*hlRun, outPumps []*hlPump, perPipe map[string]*pipeInfo, ok bool) {
	if len(pipes) == 0 || pipes[0].ConnectedType0 == nil {
		return nil, nil, nil, false
	}
	pipeBy := make(map[string]*Obj, len(pipes))
	for i := range pipes {
		pipeBy[pipes[i].ID] = &pipes[i]
	}
	pumpBy := map[string]*Obj{}
	mergeIDs := map[string]bool{} // what doesn't split a run: junctions, valves, floor / wall holes
	for i := range pumps {
		if isValve(&pumps[i]) {
			mergeIDs[pumps[i].ID] = true
		} else {
			pumpBy[pumps[i].ID] = &pumps[i]
		}
	}
	for i := range junctions {
		mergeIDs[junctions[i].ID] = true
	}
	bufBy := map[string]*Obj{}
	for i := range buffers {
		bufBy[buffers[i].ID] = &buffers[i]
	}
	parent := map[string]string{}
	find := func(a string) string {
		if _, ok := parent[a]; !ok {
			parent[a] = a
		}
		for parent[a] != a {
			parent[a] = parent[parent[a]]
			a = parent[a]
		}
		return a
	}
	type source struct {
		pipe, kind string
		z          float64
		lift       lift3
		name, bid  string
		loc        Vec
	}
	type pumpSide struct {
		pump, pipe string
		loc        Vec
	}
	var sources []source
	var pumpSides []pumpSide
	for i := range pipes {
		p := &pipes[i]
		find(p.ID)
		for k := 0; k < 2; k++ {
			to, loc := p.connectedTo(k), p.loc(k)
			if to == "" || loc == nil {
				continue
			}
			ctype := p.ConnectedType0
			if k == 1 {
				ctype = p.ConnectedType1
			}
			if _, isPipe := pipeBy[to]; isPipe || mergeIDs[to] || strings.Contains(to, "Passthrough") || strings.Contains(to, "Hole") {
				parent[find(p.ID)] = find(to)
			} else if b, isBuf := bufBy[to]; isBuf { // a buffer pushes each pipe on it with its own head lift (once it has fluid in it)
				if b.Capacity != 0 && b.Content >= b.Capacity*0.98 {
					parent[find(p.ID)] = find(to) // full: whatever pushes into it pushes on through
				}
				frac := 1.0
				if b.Capacity != 0 {
					frac = min(1, b.Content/b.Capacity)
				}
				if b.Content > 0.5 { // "buffers propagate head lift proportional to their fill height" (wiki)
					base, ok := headLift[clsOf(to)]
					if !ok {
						base = lift3{8, 8, 8}
					}
					l := lift3{round(base[0]*frac, 1), round(base[1]*frac, 1), round(base[2]*frac, 1)}
					name := nameOf(to)
					if name == "" {
						name = "Fluid Buffer"
					}
					sources = append(sources, source{p.ID, "buffer", loc.Z / 100, l, name, to, *loc})
				}
			} else if _, isPump := pumpBy[to]; isPump {
				pumpSides = append(pumpSides, pumpSide{to, p.ID, *loc})
			} else if ctype != nil && *ctype == "Producer" { // an extractor's or machine's fluid output
				l, ok := headLift[clsOf(to)]
				if !ok {
					l = headLiftDefault
				}
				name := nameOf(to)
				if name == "" {
					name = clsOf(to)
				}
				sources = append(sources, source{p.ID, "building", loc.Z / 100, l, name, to, *loc})
			}
		}
	}
	// pumps: the pipe on the pump's output starts a fresh count from the pump
	pumpOut, pumpIn := map[string]string{}, map[string]string{}
	for _, ps := range pumpSides {
		pm := pumpBy[ps.pump]
		out := (pm.connectedTo(0) == ps.pipe && pm.ConnectionType0 == "Producer") ||
			(pm.connectedTo(0) != ps.pipe && pm.connectedTo(1) == ps.pipe && pm.ConnectionType1 == "Producer")
		if out {
			pumpOut[ps.pump] = ps.pipe
			var l lift3 // an unpowered pump passes nothing on
			if free || pm.PowerInfo.circuit() >= 0 {
				d, m := deref(pm.DesignHeadLift), deref(pm.MaxHeadLift)
				l = lift3{d, (d + m) / 2, m} // the game's design / max (Mk.1 20 / 22 m, Mk.2 50 / 55 m)
			}
			name := pm.Name
			if name == "" {
				name = "Pipeline Pump"
			}
			sources = append(sources, source{ps.pipe, "pump", ps.loc.Z / 100, l, name, ps.pump, ps.loc})
		} else {
			pumpIn[ps.pump] = ps.pipe
		}
	}
	// runs: the pipes in each, and its best source (the highest ceiling)
	type runAcc struct {
		pipes []*Obj
		src   *hlSource
	}
	runBy := map[string]*runAcc{}
	var runOrder []string
	for i := range pipes {
		r := find(pipes[i].ID)
		if runBy[r] == nil {
			runBy[r] = &runAcc{}
			runOrder = append(runOrder, r)
		}
		runBy[r].pipes = append(runBy[r].pipes, &pipes[i])
	}
	for _, s := range sources {
		r := runBy[find(s.pipe)]
		if r.src == nil || s.z+s.lift[0] > r.src.Z+r.src.Lift[0] {
			r.src = &hlSource{Kind: s.kind, Z: round(s.z, 1), Lift: s.lift, Name: s.name, ID: s.bid,
				X: iround(s.loc.X), Y: iround(s.loc.Y), On: s.lift[2] > 0}
		}
	}
	perPipe = make(map[string]*pipeInfo, len(pipes))
	runs = make([]*hlRun, 0, len(runOrder))
	for n, root := range runOrder {
		r := runBy[root]
		rid := "h" + strconv.Itoa(n)
		counts, fluid, best := map[string]int{}, "", 0
		for _, p := range r.pipes {
			if p.Fluid != "" {
				counts[p.Fluid]++
				if counts[p.Fluid] > best {
					fluid, best = p.Fluid, counts[p.Fluid]
				}
			}
		}
		gas := items[fluid].Gas
		src := r.src
		type flag struct {
			p    *Obj
			top  Vec
			need float64
			fill *float64
			info *pipeInfo
		}
		var flagged []flag
		for _, p := range r.pipes {
			top := Vec{Z: math.Inf(-1)}
			for _, q := range p.SplineData {
				if q.Z > top.Z {
					top = q
				}
			}
			for _, q := range [2]*Vec{p.Location0, p.Location1} {
				if q != nil && q.Z > top.Z {
					top = *q
				}
			}
			var fill *float64
			if p.Capacity != 0 {
				fill = ptr(finite(min(p.Content/p.Capacity, 1)))
			}
			info := &pipeInfo{run: rid, top: round(top.Z/100, 1), flow: round(deref(p.Flow), 1), fluid: p.Fluid}
			if fill != nil {
				info.fill = ptr(round(*fill, 2))
			}
			if src != nil && !gas {
				// centre to centre, like the game: pumps stacked every 20 m work. A metre or two past the recommended
				// head lift still flows; past "actual" the flow drops, at max it stops
				need := top.Z/100 - src.Z
				info.need = ptr(round(need, 1))
				slack := 0.05
				if src.Kind == "buffer" { // a filling buffer's lift (scaled by its fill) is only an estimate
					slack = 1
				}
				if need > src.Lift[2]+slack {
					info.hl = "bad"
				} else if need > src.Lift[1]+slack {
					info.hl = "warn"
				}
				if info.hl != "" {
					flagged = append(flagged, flag{p, top, need, fill, info})
				}
			}
			perPipe[p.ID] = info
		}
		run := &hlRun{ID: rid, Pipes: len(r.pipes), Fluid: fluid, Gas: gas, Src: src, Sev: "ok"}
		if src != nil {
			run.Ceil = ptr(round(src.Z+src.Lift[0], 1))
		}
		if len(flagged) > 0 {
			worst := flagged[0]
			bad := false
			for _, f := range flagged {
				if f.need > worst.need {
					worst = f
				}
				bad = bad || f.info.hl == "bad"
			}
			run.Sev = "warn"
			if bad {
				run.Sev = "bad"
			}
			run.Need = ptr(round(worst.need, 1))
			run.Over = ptr(round(worst.need-src.Lift[0], 1))
			run.Top = &hlTop{iround(worst.top.X), iround(worst.top.Y), round(worst.top.Z/100, 1)}
			for _, f := range flagged {
				run.Flagged = append(run.Flagged, f.p.ID)
			}
			// the live readings say how sure that is: fluid can't fill pipes above its head lift
			var ff, rest []float64
			for _, f := range flagged {
				if f.fill != nil {
					ff = append(ff, *f.fill)
				}
			}
			for _, p := range r.pipes {
				if i := perPipe[p.ID]; i.hl == "" && i.fill != nil {
					rest = append(rest, *i.fill)
				}
			}
			if len(ff) > 0 {
				run.Fill = ptr(round(mean(ff), 2))
				fed := 0.0
				if len(rest) > 0 {
					run.Fed = ptr(round(mean(rest), 2))
					fed = *run.Fed
				}
				switch {
				case minOf(ff) >= 0.9 || *run.Fill >= 0.85: // full after all: something else lifts it (or the estimate is off)
					run.Sev, run.Live = "ok", "full"
					for _, f := range flagged {
						f.info.hl = ""
					}
				case *run.Fill < 0.35 && fed > max(0.3, *run.Fill*2):
					// the rest of the run has fluid, these pieces hardly any (a sloped piece keeps a little at its low
					// end even when the fluid stops partway up): very likely head lift
					run.Live = "starved"
				case *run.Fill < 0.15:
					run.Live = "empty" // nothing in the whole run: can't tell yet
				default:
					run.Live = "partly"
				}
			}
		}
		runs = append(runs, run)
	}
	runOf := func(pipe string) *string {
		if i := perPipe[pipe]; i != nil {
			return ptr(i.run)
		}
		return nil
	}
	outPumps = make([]*hlPump, 0, len(pumps))
	for i := range pumps {
		pm := &pumps[i]
		valve := isValve(pm)
		l := pm.at()
		pi := pm.PowerInfo
		on := free || pi.circuit() >= 0
		p := &hlPump{ID: pm.ID, Name: pm.Name, X: iround(l.X), Y: iround(l.Y), Z: round(l.Z/100, 1), Valve: valve,
			Design: pm.DesignHeadLift, Max: pm.MaxHeadLift, MaxFlow: pm.MaxFlow, Limit: pm.FlowLimit, Fluid: pm.Fluid, On: on, Sev: "ok"}
		if pm.HeadLift != nil {
			p.HL = ptr(round(*pm.HeadLift, 1))
		}
		if pm.Flow != nil {
			p.Flow = ptr(round(math.Abs(*pm.Flow), 1))
		}
		if pi != nil {
			p.MW = pi.PowerConsumed
		}
		// its gauge = the height of fluid pushing back on it. That sits at the max whenever the line is full and
		// backed up too (seen at full flow), so on its own it's no sign of trouble; the pipes above it are (the run
		// checks). An unpowered pump passes nothing on.
		p.Over = deref(pm.DesignHeadLift) != 0 && pm.HeadLift != nil && *pm.HeadLift > *pm.DesignHeadLift+0.05
		if !valve && !on && pm.Fluid != "" {
			p.Sev = "bad"
		}
		// which run it takes from / feeds (a valve sits inside one run: its two pipes)
		if valve {
			p.In, p.Out = runOf(pm.connectedTo(0)), runOf(pm.connectedTo(1))
		} else {
			p.In, p.Out = runOf(pumpIn[pm.ID]), runOf(pumpOut[pm.ID])
		}
		outPumps = append(outPumps, p)
	}
	return runs, outPumps, perPipe, true
}

func deref(p *float64) float64 {
	if p == nil {
		return 0
	}
	return *p
}

func mean(v []float64) float64 {
	s := 0.0
	for _, x := range v {
		s += x
	}
	return s / float64(len(v))
}

func minOf(v []float64) float64 {
	m := math.Inf(1)
	for _, x := range v {
		m = min(m, x)
	}
	return m
}

// ---- the worker -----------------------------------------------------------------------------------------------

type logiCounts struct {
	Splitters int `json:"splitters"`
	Mergers   int `json:"mergers"`
	Junctions int `json:"junctions"`
	Pumps     int `json:"pumps"`
	Valves    int `json:"valves"`
}

type logiResult struct {
	Belts    []logiSeg  `json:"belts"`
	Lifts    []logiLift `json:"lifts"`
	Pipes    []logiSeg  `json:"pipes"`
	Networks []*logiNet `json:"networks"`
	Counts   logiCounts `json:"counts"`
	Headlift *struct {
		Runs  []*hlRun  `json:"runs"`
		Pumps []*hlPump `json:"pumps"`
	} `json:"headlift"`
}

var beltParts = []string{"Pipeline", "Pipe", "Junction", "Pump", "Valve", "Conveyor", "Splitter", "Merger", "Lift"}

// fetchAll: the FRM lists, fetched one after another (FRM answers on the game thread: asking for several big ones at
// once only makes one longer hitch) and decoded in parallel while the next one downloads.
func fetchAll(maxAge float64, eps ...string) (map[string][]Obj, error) {
	out := make(map[string][]Obj, len(eps))
	errs := make([]error, len(eps))
	var mu sync.Mutex
	var wg sync.WaitGroup
	for i, ep := range eps {
		optional := strings.HasPrefix(ep, "?")
		ep = strings.TrimPrefix(ep, "?")
		raw, err := frmRaw(ep, maxAge, false)
		if err != nil {
			if !optional {
				errs[i] = err
				break
			}
			continue
		}
		wg.Add(1)
		go func(i int, ep string, raw []byte) {
			defer wg.Done()
			var v []Obj
			if err := json.Unmarshal(raw, &v); err != nil {
				if !optional {
					errs[i] = err
				}
				return
			}
			mu.Lock()
			out[ep] = v
			mu.Unlock()
		}(i, ep, raw)
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

func computeLogistics() ([]byte, error) {
	d, err := fetchAll(10, "getFactory", "getExtractor", "getGenerators", "?getFluidBuffer", "getStorageInv", "getPowerUsage",
		"getBelts", "getLifts", "getSplitterMerger", "getPump", "getPipes", "getPipeJunctions",
		"?getTruckStation", "?getDroneStation", "?getTrainStation")
	if err != nil {
		return nil, err
	}
	fac, ext, gens := d["getFactory"], d["getExtractor"], d["getGenerators"]
	buffers := d["getFluidBuffer"] // needs a newer FRM build
	seen := map[string]bool{}
	for _, l := range [][]Obj{fac, ext, gens} {
		for i := range l {
			seen[l[i].ID] = true
		}
	}
	store := append(append([]Obj{}, d["getStorageInv"]...), buffers...)
	storage := map[string]bool{}
	for i := range store {
		if store[i].ID != "" {
			storage[store[i].ID] = true
		}
	}
	// other buildings a network can reach (storage, stations, sinks…), not the belt/pipe parts themselves
	var other []Obj
	for _, b := range append(append([]Obj{}, d["getPowerUsage"]...), store...) {
		if seen[b.ID] {
			continue
		}
		part := false
		for _, w := range beltParts {
			if strings.Contains(b.Name, w) {
				part = true
				break
			}
		}
		if !part {
			other = append(other, b)
		}
	}
	var buildings []building
	for _, l := range [][]Obj{fac, ext} {
		for i := range l {
			buildings = append(buildings, building{'p', l[i].Name, l[i].ID, boxOf(&l[i], 80)})
		}
	}
	for i := range gens {
		buildings = append(buildings, building{'w', gens[i].Name, gens[i].ID, boxOf(&gens[i], 80)})
	}
	for i := range other {
		if other[i].Location != nil && other[i].Name != "" {
			buildings = append(buildings, building{'o', other[i].Name, other[i].ID, boxOf(&other[i], 80)})
		}
	}
	// what each building puts on a belt: a machine's or miner's products and whatever storage, a station or a freight
	// platform holds; a nuclear plant's waste goes by the rods it burns (its waste slot is empty once a belt took it)
	gives := map[string][]string{}
	rates := map[string]map[string][4]float64{} // and what each machine makes and takes: now and at most, per minute
	flow := func(id, item string, k int, now, most float64) {
		if rates[id] == nil {
			rates[id] = map[string][4]float64{}
		}
		f := rates[id][item]
		f[k], f[k+1] = f[k]+now, f[k+1]+most
		rates[id][item] = f
	}
	give := func(id, item string) { // ("Unassigned" is what FRM calls the product of a machine with no recipe)
		if item != "" && item != "Unassigned" && items[item].Kind != "fluid" && !slices.Contains(gives[id], item) {
			gives[id] = append(gives[id], item)
		}
	}
	fuelOf := fuelPicker(gens)
	for i := range gens {
		for _, f := range gens[i].FuelInventory {
			give(gens[i].ID, waste[f.Name].item)
		}
		full := gens[i] // the same generator at full power
		full.RegulatedDemandProd = full.ProductionCapacity
		if s := full.Supplement; s != nil {
			full.Supplement = &Amount{Name: s.Name, CurrentConsumed: s.MaxConsumed}
		}
		for k, g := range []*Obj{&gens[i], &full} { // now, at most
			for _, b := range generatorBurn(g, fuelOf, nil) {
				v, to := [2]float64{}, 2
				if v[k] = math.Abs(b.rate); b.rate < 0 { // nuclear waste: made, not taken
					to = 0
				}
				flow(g.ID, b.item, to, v[0], v[1])
			}
		}
	}
	for _, l := range [][]Obj{fac, ext, store, d["getTruckStation"], d["getDroneStation"], d["getTrainStation"]} {
		for i := range l {
			b := &l[i]
			for _, a := range slices.Concat(b.Production, b.Inventory, b.OutputInventory) {
				give(b.ID, a.Name)
			}
			for _, a := range b.Production {
				flow(b.ID, a.Name, 0, a.CurrentProd, a.MaxProd)
			}
			for _, a := range b.Ingredients {
				flow(b.ID, a.Name, 2, a.CurrentConsumed, a.MaxConsumed)
			}
			for _, p := range b.CargoInventory { // a train station's freight platforms
				for _, a := range p.Inventory {
					give(p.ID, a.Name)
				}
			}
		}
	}
	pumps, rawPipes, junctions, sm := d["getPump"], d["getPipes"], d["getPipeJunctions"], d["getSplitterMerger"]

	// belts and pipes are separate networks: work them out side by side
	var belts, pipes []logiSeg
	var lifts []logiLift
	var bnets, pnets []*logiNet
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		belts, lifts, bnets = networks("belt", append(append([]Obj{}, d["getBelts"]...), d["getLifts"]...), sm, buildings, storage, gives, rates)
	}()
	pipes, _, pnets = networks("pipe", rawPipes, append(append([]Obj{}, junctions...), pumps...), buildings, storage, nil, rates)
	names := map[string]string{}
	for _, l := range [][]Obj{fac, ext, gens, other} {
		for i := range l {
			if l[i].ID != "" {
				names[l[i].ID] = l[i].Name
			}
		}
	}
	runs, hlPumps, perPipe, ok := headLiftRuns(rawPipes, pumps, junctions, buffers, powerFree(fac, ext), func(id string) string { return names[id] })
	wg.Wait()

	res := logiResult{Belts: belts, Lifts: lifts, Pipes: pipes, Networks: append(bnets, pnets...)}
	if ok {
		netOf := map[string]string{}
		for i := range pipes { // each piece: top height, fill, flow, fluid, its run and whether it's above the head lift
			seg := &pipes[i]
			info := perPipe[seg.ID]
			if info == nil {
				continue
			}
			seg.Z, seg.C, seg.F, seg.Fl, seg.R = ptr(info.top), info.fill, ptr(info.flow), ptr(info.fluid), info.run
			seg.Nd, seg.HL = info.need, info.hl
			if _, ok := netOf[info.run]; !ok {
				netOf[info.run] = seg.N
			}
		}
		netPtr := func(run *string) *string {
			if run == nil {
				return nil
			}
			if n, ok := netOf[*run]; ok {
				return ptr(n)
			}
			return nil
		}
		for _, r := range runs {
			r.N = netPtr(&r.ID)
		}
		for _, pm := range hlPumps {
			if pm.Out != nil {
				pm.N = netPtr(pm.Out)
			} else {
				pm.N = netPtr(pm.In)
			}
		}
		worst := map[string]string{}
		note := func(n *string, sev string) { // per network: its worst run / pump
			if sev == "ok" || n == nil {
				return
			}
			if sev == "bad" || worst[*n] == "bad" {
				worst[*n] = "bad"
			} else {
				worst[*n] = "warn"
			}
		}
		for _, r := range runs {
			note(r.N, r.Sev)
		}
		for _, pm := range hlPumps {
			note(pm.N, pm.Sev)
		}
		for _, n := range pnets {
			n.HL = worst[n.ID]
			if n.HL == "" {
				n.HL = "ok"
			}
		}
		res.Headlift = &struct {
			Runs  []*hlRun  `json:"runs"`
			Pumps []*hlPump `json:"pumps"`
		}{runs, hlPumps}
	}
	for i := range sm {
		if strings.Contains(sm[i].Name, "Splitter") {
			res.Counts.Splitters++
		}
		if strings.Contains(sm[i].Name, "Merger") {
			res.Counts.Mergers++
		}
	}
	res.Counts.Junctions = len(junctions)
	for i := range pumps {
		if strings.Contains(pumps[i].Name, "Pump") {
			res.Counts.Pumps++
		}
		if strings.Contains(pumps[i].Name, "Valve") {
			res.Counts.Valves++
		}
	}
	return marshal(res)
}

func logisticsWorker() {
	for {
		select {
		case <-logi.wake:
		case <-time.After(10 * time.Second): // is it due by now? (also after a try that failed: the game was still loading)
		}
		logi.Lock()
		// FRM down: the last result still stands, nothing new to work out
		due := logisticsDue() && !(frmDownSince() != 0 && logi.json != nil)
		if due {
			logi.tried = time.Now()
		}
		logi.Unlock()
		if !due {
			continue
		}
		b, err := computeLogistics()
		if err != nil {
			continue // FRM down or loading: keep the last result
		}
		logi.Lock()
		logi.json, logi.t = newBody(b), time.Now()
		logi.Unlock()
		feedNow("/logistics")
	}
}
