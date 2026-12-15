package main

import (
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"sync"
	"time"
)

const (
	keepS       = 24 * 3600
	powerEveryS = 5
	prodEveryS  = 15
	saveEveryS  = 60
	hostGapS    = 45 // recorder rows further apart than this: this server wasn't running (FRM timing out can delay one 15 s or more)
)

// powerRow: [t, {groupId: [prod, cons, cap, maxCons, batteryPct, battIn, battOut, fuse, battCapMWh]}]; no groups =
// asked, but FRM had no valid answer. Older rows have no battery capacity (8 values).
type powerRow struct {
	T float64
	G map[string][]float64
}

// prodRow: [t, {item: [p, c]}, {genType: MW}]
type prodRow struct {
	T     float64
	Items map[string][2]float64
	Gen   map[string]float64
}

// sinkRow: [t, total standard points, total DNA points]
type sinkRow [3]float64

func (r powerRow) MarshalJSON() ([]byte, error) { return marshal([]any{r.T, r.G}) }
func (r *powerRow) UnmarshalJSON(b []byte) error {
	var a []json.RawMessage
	if err := json.Unmarshal(b, &a); err != nil || len(a) < 2 {
		return errors.New("bad power row")
	}
	if err := json.Unmarshal(a[0], &r.T); err != nil {
		return err
	}
	return json.Unmarshal(a[1], &r.G)
}

func (r prodRow) MarshalJSON() ([]byte, error) { return marshal([]any{r.T, r.Items, r.Gen}) }
func (r *prodRow) UnmarshalJSON(b []byte) error {
	var a []json.RawMessage
	if err := json.Unmarshal(b, &a); err != nil || len(a) < 3 {
		return errors.New("bad production row")
	}
	if err := json.Unmarshal(a[0], &r.T); err != nil {
		return err
	}
	if err := json.Unmarshal(a[1], &r.Items); err != nil {
		return err
	}
	return json.Unmarshal(a[2], &r.Gen)
}

type extRow struct {
	t, rate float64
}

// History: rolling 24 h history, columnar so it serialises small. One instance, guarded by its lock. history.json
// has the same layout the Python server wrote, so either can read the other's.
type History struct {
	mu      sync.Mutex
	session *string
	power   []powerRow
	prod    []prodRow
	sink    []sinkRow
	ext     map[string][]extRow // extractor ID -> readings for the last hour (memory only, not saved)
}

var hist = &History{ext: map[string][]extRow{}}

type historyFile struct {
	Session *string    `json:"session"`
	Power   []powerRow `json:"power"`
	Prod    []prodRow  `json:"prod"`
	Sink    []sinkRow  `json:"sink"`
}

func historyPath() string { return filepath.Join(root, "history.json") }

func (h *History) load() {
	raw, err := os.ReadFile(historyPath())
	if err != nil {
		return
	}
	var d historyFile
	if json.Unmarshal(raw, &d) != nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.session, h.power, h.prod, h.sink = d.Session, d.Power, d.Prod, d.Sink
	// rows are kept in time order; sort what's loaded in case the file was written otherwise
	sort.SliceStable(h.power, func(i, j int) bool { return h.power[i].T < h.power[j].T })
	sort.SliceStable(h.prod, func(i, j int) bool { return h.prod[i].T < h.prod[j].T })
	sort.SliceStable(h.sink, func(i, j int) bool { return h.sink[i][0] < h.sink[j][0] })
	h.trim()
}

func (h *History) save() error {
	h.mu.Lock()
	data, err := marshal(historyFile{h.session, orEmpty(h.power), orEmpty(h.prod), orEmpty(h.sink)})
	h.mu.Unlock()
	if err != nil {
		return err
	}
	tmp := filepath.Join(root, "history.tmp")
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, historyPath())
}

func orEmpty[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}

// dropBefore: rows from the first one at or after cut (rows are in time order).
func dropBefore[T any](rows []T, t func(T) float64, cut float64) []T {
	i := sort.Search(len(rows), func(i int) bool { return t(rows[i]) >= cut })
	if i == 0 {
		return rows
	}
	return append(rows[:0:0], rows[i:]...) // a fresh array, so the dropped rows can be freed
}

func (h *History) trim() {
	cut := unixNow() - keepS
	h.power = dropBefore(h.power, func(r powerRow) float64 { return r.T }, cut)
	h.prod = dropBefore(h.prod, func(r prodRow) float64 { return r.T }, cut)
	h.sink = dropBefore(h.sink, func(r sinkRow) float64 { return r[0] }, cut)
}

// checkSession: a different save was loaded: its history doesn't belong on the same chart.
func (h *History) checkSession(name string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if name != "" && (h.session == nil || *h.session != name) {
		h.session = &name
		h.power, h.prod, h.sink = nil, nil, nil
	}
}

func nowRounded() float64 { return math.RoundToEven(unixNow()) }

func (h *History) addPower(groups []PowerGroup) {
	r := func(v float64) float64 { return round(v, 2) }
	h.mu.Lock()
	var last map[string][]float64
	for i := len(h.power) - 1; i >= 0; i-- {
		if len(h.power[i].G) > 0 {
			last = h.power[i].G
			break
		}
	}
	h.mu.Unlock()
	key := func(g *PowerGroup) string { return strconv.FormatFloat(g.CircuitGroupID, 'f', -1, 64) }
	// a grid that was producing a moment ago and now reads all zeros (no fuse) is a glitch - FRM sometimes returns an
	// empty reading while the server is busy; a real outage shows as a tripped fuse instead
	row := map[string][]float64{}
	for i := range groups {
		g := &groups[i]
		k := key(g)
		if prev, ok := last[k]; ok && len(prev) > 2 && prev[2] > 0 && !g.FuseTriggered &&
			g.PowerProduction == 0 && g.PowerConsumed == 0 && g.PowerCapacity == 0 {
			continue
		}
		fuse := 0.0
		if g.FuseTriggered {
			fuse = 1
		}
		// MWh, so stored charge = % x this
		row[k] = []float64{r(g.PowerProduction), r(g.PowerConsumed), r(g.PowerCapacity), r(g.PowerMaxConsumed),
			r(g.BatteryPercent), r(g.BatteryInput), r(g.BatteryOutput), fuse, r(g.BatteryCapacity)}
	}
	// one value reading 0 for a grid that's running (no fuse) is a glitch too: keep its previous value
	// (production, consumption, capacity, max consumption, battery %)
	for k, v := range row {
		prev, ok := last[k]
		if ok && v[7] == 0 {
			for i := 0; i < 5 && i < len(prev); i++ {
				if v[i] == 0 && prev[i] > 0 {
					v[i] = prev[i]
				}
			}
		}
	}
	h.mu.Lock()
	h.power = append(h.power, powerRow{nowRounded(), row})
	h.trim()
	h.mu.Unlock()
}

func (h *History) addProd(totals map[string]*[2]float64, gen map[string]float64) {
	it := make(map[string][2]float64, len(totals))
	for k, v := range totals {
		it[k] = [2]float64{round(v[0], 3), round(v[1], 3)}
	}
	gn := make(map[string]float64, len(gen))
	for k, v := range gen {
		gn[k] = round(v, 2)
	}
	h.mu.Lock()
	h.prod = append(h.prod, prodRow{nowRounded(), it, gn})
	h.mu.Unlock()
}

func (h *History) addSink(total, dna float64) {
	h.mu.Lock()
	h.sink = append(h.sink, sinkRow{nowRounded(), total, dna})
	h.mu.Unlock()
}

func (h *History) addExtractors(extractors []Obj) {
	now, cut := nowRounded(), unixNow()-3600
	h.mu.Lock()
	defer h.mu.Unlock()
	seen := make(map[string]bool, len(extractors))
	for i := range extractors {
		m := &extractors[i]
		rate := 0.0
		for _, p := range m.Production {
			rate += p.CurrentProd
		}
		rows := append(h.ext[m.ID], extRow{now, round(rate, 3)})
		j := 0
		for j < len(rows) && rows[j].t < cut {
			j++
		}
		h.ext[m.ID] = rows[j:]
		seen[m.ID] = true
	}
	for k := range h.ext { // dismantled
		if !seen[k] {
			delete(h.ext, k)
		}
	}
}

type extAvg struct {
	M10  *float64 `json:"m10"`
	M60  *float64 `json:"m60"`
	Mins float64  `json:"mins"`
}

// extractorsJSON: per extractor: average output per minute over the last 10 and 60 minutes, and how many minutes it has
func (h *History) extractorsJSON() map[string]extAvg {
	now := unixNow()
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make(map[string]extAvg, len(h.ext))
	for k, rows := range h.ext {
		avg := func(mins float64) *float64 {
			s, n := 0.0, 0
			for _, r := range rows {
				if r.t >= now-mins*60 {
					s += r.rate
					n++
				}
			}
			if n == 0 {
				return nil
			}
			return ptr(round(s/float64(n), 2))
		}
		a := extAvg{M10: avg(10), M60: avg(60)}
		if len(rows) > 0 {
			a.Mins = round((now-rows[0].t)/60, 1)
		}
		out[k] = a
	}
	return out
}

// window: rows from the last mins minutes; when there are more than maxPoints, split into maxPoints buckets to
// average (step = rows per bucket). With step 1 each row is a bucket of its own.
func window[T any](rows []T, t func(T) float64, mins float64, maxPoints int) ([][]T, float64) {
	cut := unixNow() - mins*60
	i := sort.Search(len(rows), func(i int) bool { return t(rows[i]) >= cut })
	rows = rows[i:]
	if len(rows) <= maxPoints {
		out := make([][]T, len(rows))
		for i := range rows {
			out[i] = rows[i : i+1]
		}
		return out, 1
	}
	step := float64(len(rows)) / float64(maxPoints)
	out := make([][]T, maxPoints)
	for i := range out {
		out[i] = rows[int(float64(i)*step):int(float64(i+1)*step)]
	}
	return out, step
}

const maxPoints = 720

// sinkJSON: points/min over the minute before each sample (the sink takes items in bursts: a 15 s step is too jumpy)
func (h *History) sinkJSON(mins float64) map[string]any {
	h.mu.Lock()
	rows := append([]sinkRow(nil), h.sink...)
	session := h.session
	h.mu.Unlock()
	type pt struct{ t, p, d float64 } // NaN = no reading
	out := make([]pt, len(rows))
	j := 0
	for i, r := range rows {
		t, p, d := r[0], r[1], r[2]
		for j < i-1 && t-rows[j+1][0] >= 60 {
			j++
		}
		t0, p0, d0 := rows[j][0], rows[j][1], rows[j][2]
		// a gap (server down) or the total going back (save reloaded): no reading
		ok := j < i && 50 <= t-t0 && t-t0 <= 180 && p >= p0 && d >= d0
		out[i] = pt{t, math.NaN(), math.NaN()}
		if ok {
			out[i].p = round((p-p0)/(t-t0)*60, 0)
			out[i].d = round((d-d0)/(t-t0)*60, 0)
		}
	}
	buckets, step := window(out, func(p pt) float64 { return p.t }, mins, maxPoints)
	ts, points, dna := make(nums, len(buckets)), make(nums, len(buckets)), make(nums, len(buckets))
	avg := func(b []pt, v func(pt) float64) float64 {
		s, n := 0.0, 0
		for _, x := range b {
			if y := v(x); !math.IsNaN(y) {
				s += y
				n++
			}
		}
		if n == 0 {
			return math.NaN()
		}
		return round(s/float64(n), 0)
	}
	for i, b := range buckets {
		ts[i] = b[len(b)-1].t
		if step == 1 {
			points[i], dna[i] = b[0].p, b[0].d
		} else {
			points[i] = avg(b, func(p pt) float64 { return p.p })
			dna[i] = avg(b, func(p pt) float64 { return p.d })
		}
	}
	return map[string]any{"session": session, "interval": prodEveryS * step, "t": ts, "points": points, "dna": dna}
}

type span [2]float64

func (h *History) powerJSON(mins float64) map[string]any {
	now := unixNow()
	cut := now - mins*60 - powerEveryS*4
	h.mu.Lock()
	i := sort.Search(len(h.power), func(i int) bool { return h.power[i].T >= cut })
	raw := append([]powerRow(nil), h.power[i:]...) // the rows are never changed in place, so sharing their maps is safe
	session := h.session
	h.mu.Unlock()
	samples := make([]powerRow, 0, len(raw))
	for _, r := range raw {
		if len(r.G) > 0 {
			samples = append(samples, r)
		}
	}
	buckets, step := window(samples, func(r powerRow) float64 { return r.T }, mins, maxPoints)

	// spans: [[from, to], ...]: times no more than maxGap apart are one span, half a sample wider at each end
	spans := func(times []float64, maxGap float64) []span {
		out := []span{}
		for _, t := range times {
			if n := len(out); n > 0 && t-out[n-1][1] <= maxGap {
				out[n-1][1] = t
			} else {
				out = append(out, span{t, t})
			}
		}
		if n := len(out); n > 0 && now-out[n-1][1] <= maxGap { // still going: up to the edge of the chart
			out[n-1][1] = now + powerEveryS
		}
		for i := range out {
			out[i] = span{out[i][0] - powerEveryS/2.0, out[i][1] + powerEveryS/2.0}
		}
		return out
	}
	const gap = powerEveryS * 3.5 // a missed reading or two isn't a gap
	times := func(rows []powerRow, k string) []float64 {
		out := make([]float64, 0, len(rows))
		for _, r := range rows {
			if _, ok := r.G[k]; k == "" || ok {
				out = append(out, r.T)
			}
		}
		return out
	}
	keys := map[string]bool{}
	for _, r := range samples {
		for k := range r.G {
			keys[k] = true
		}
	}
	groupCov := make(map[string][]span, len(keys))
	for k := range keys {
		groupCov[k] = spans(times(samples, k), gap)
	}
	coverage := map[string]any{"all": spans(times(samples, ""), gap), "host": spans(times(raw, ""), hostGapS), "groups": groupCov}

	var rows []powerRow
	if step == 1 {
		rows = make([]powerRow, len(buckets))
		for i, b := range buckets {
			rows[i] = b[0]
		}
	} else { // average each bucket; fuse = tripped at any point in it
		sameKeys := func(a, b map[string][]float64) bool {
			if len(a) != len(b) {
				return false
			}
			for k := range a {
				if _, ok := b[k]; !ok {
					return false
				}
			}
			return true
		}
		var subs [][]powerRow
		for _, bucket := range buckets {
			subs = append(subs, nil)
			for _, s := range bucket {
				cur := subs[len(subs)-1]
				if len(cur) > 0 && (s.T-cur[len(cur)-1].T > gap || !sameKeys(s.G, cur[len(cur)-1].G)) {
					subs = append(subs, nil)
				}
				subs[len(subs)-1] = append(subs[len(subs)-1], s)
			}
		}
		rows = make([]powerRow, 0, len(subs))
		for _, b := range subs {
			row := map[string][]float64{}
			ks := map[string]bool{}
			for _, s := range b {
				for k := range s.G {
					ks[k] = true
				}
			}
			for k := range ks {
				var sum [7]float64
				fuse, n := math.Inf(-1), 0
				capSum, caps := 0.0, 0
				for _, s := range b {
					v, ok := s.G[k]
					if !ok || len(v) < 8 {
						continue
					}
					n++
					for i := 0; i < 7; i++ {
						sum[i] += v[i]
					}
					fuse = max(fuse, v[7])
					if len(v) > 8 { // older samples have no battery capacity
						capSum += v[8]
						caps++
					}
				}
				if n == 0 {
					continue
				}
				v := make([]float64, 0, 9)
				for i := 0; i < 7; i++ {
					v = append(v, round(sum[i]/float64(n), 2))
				}
				v = append(v, fuse)
				if caps > 0 {
					v = append(v, round(capSum/float64(caps), 2))
				}
				row[k] = v
			}
			rows = append(rows, powerRow{b[len(b)-1].T, row})
		}
	}
	fields := [...]string{"prod", "cons", "cap", "max", "batt", "battIn", "battOut", "fuse", "battCap"}
	groups := map[string]map[string]nums{}
	ts := make(nums, len(rows))
	for i, r := range rows {
		ts[i] = r.T
		for k, v := range r.G {
			g := groups[k]
			if g == nil {
				g = make(map[string]nums, len(fields))
				for _, f := range fields {
					g[f] = nanNums(len(rows))
				}
				groups[k] = g
			}
			for j, x := range v {
				if j < len(fields) {
					g[fields[j]][i] = x
				}
			}
		}
	}
	return map[string]any{"session": session, "interval": powerEveryS * step, "t": ts, "groups": groups, "coverage": coverage}
}

type prodSeries struct {
	P nums `json:"p"`
	C nums `json:"c"`
}

func (h *History) prodJSON(mins float64) map[string]any {
	h.mu.Lock()
	buckets, step := window(h.prod, func(r prodRow) float64 { return r.T }, mins, maxPoints)
	session := h.session
	var rows []prodRow
	if step == 1 {
		rows = make([]prodRow, len(buckets))
		for i, b := range buckets {
			rows[i] = b[0]
		}
	} else {
		rows = make([]prodRow, len(buckets))
		for i, b := range buckets {
			it, gen := map[string][2]float64{}, map[string]float64{}
			for _, s := range b {
				for k, pc := range s.Items {
					a := it[k]
					a[0] += pc[0]
					a[1] += pc[1]
					it[k] = a
				}
				for k, v := range s.Gen {
					gen[k] += v
				}
			}
			n := float64(len(b))
			for k, a := range it {
				it[k] = [2]float64{round(a[0]/n, 3), round(a[1]/n, 3)}
			}
			for k, v := range gen {
				gen[k] = round(v/n, 2)
			}
			rows[i] = prodRow{b[len(b)-1].T, it, gen}
		}
	}
	h.mu.Unlock()
	itemsOut, gen := map[string]*prodSeries{}, map[string]nums{}
	ts := make(nums, len(rows))
	for i, r := range rows {
		ts[i] = r.T
		for k, pc := range r.Items {
			a := itemsOut[k]
			if a == nil {
				a = &prodSeries{make(nums, len(rows)), make(nums, len(rows))}
				itemsOut[k] = a
			}
			a.P[i], a.C[i] = pc[0], pc[1]
		}
		for k, v := range r.Gen {
			g := gen[k]
			if g == nil {
				g = make(nums, len(rows))
				gen[k] = g
			}
			g[i] = v
		}
	}
	return map[string]any{"session": session, "interval": prodEveryS * step, "t": ts, "items": itemsOut, "gen": gen}
}

// recorder: power every 5 s, production / extractors / sink points every 15 s, saved every minute.
func recorder(stop <-chan struct{}) {
	var lastProd, lastSave time.Time
	for {
		t0 := time.Now()
		recordOnce(t0, &lastProd)
		if t0.Sub(lastSave) >= saveEveryS*time.Second {
			lastSave = t0
			hist.save()
		}
		select {
		case <-stop:
			return
		case <-time.After(max(500*time.Millisecond, powerEveryS*time.Second-time.Since(t0))):
		}
	}
}

func recordOnce(t0 time.Time, lastProd *time.Time) {
	// FRM down, a session loading, a cut-off or odd reply: just a gap in the chart
	if !blocked["getSessionInfo"] {
		s, err := frmJSON[SessionInfo]("getSessionInfo", 30, true)
		if err != nil {
			hist.addPower(nil)
			return
		}
		hist.checkSession(s.SessionName)
	}
	groups, err := frmJSON[[]PowerGroup]("getPower", -1, true)
	if err != nil {
		hist.addPower(nil)
		return
	}
	hist.addPower(groups)
	if t0.Sub(*lastProd) < prodEveryS*time.Second {
		return
	}
	*lastProd = t0
	fac, err1 := frmJSON[[]Obj]("getFactory", -1, true)
	ext, err2 := frmJSON[[]Obj]("getExtractor", -1, true)
	gens, err3 := frmJSON[[]Obj]("getGenerators", -1, true)
	if err1 != nil || err2 != nil || err3 != nil {
		return
	}
	gen := map[string]float64{}
	for i := range gens {
		gen[gens[i].Name] += generatorOutput(&gens[i])
	}
	ps, err := frmJSON[[]Amount]("getProdStats", -1, true)
	if err != nil {
		ps = nil
	}
	hist.addProd(productionTotals(fac, ext, gens, ps), gen)
	hist.addExtractors(ext)
	dna := 0.0
	if e, err := frmJSON[[]SinkTotal]("getExplorationSink", -1, true); err == nil && len(e) > 0 {
		dna = e[0].TotalPoints
	}
	s, err := frmJSON[[]SinkTotal]("getResourceSink", -1, true)
	if err != nil || len(s) == 0 {
		return
	}
	hist.addSink(s[0].TotalPoints, dna)
}
