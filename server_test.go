package main

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRoundLikePython(t *testing.T) {
	for _, c := range []struct {
		v    float64
		n    int
		want float64
	}{{2.675, 2, 2.67}, {0.5, 0, 0}, {1.5, 0, 2}, {2.5, 0, 2}, {-0.4, 0, 0}, {1.005, 2, 1}, {123.456, 1, 123.5},
		{math.NaN(), 2, 0}, {math.Inf(1), 0, 0}} {
		if got := round(c.v, c.n); got != c.want || math.Signbit(got) {
			t.Errorf("round(%v, %d) = %v, want %v", c.v, c.n, got, c.want)
		}
	}
}

func TestNumsJSON(t *testing.T) {
	b, _ := json.Marshal(nums{1, math.NaN(), 2.5, 1e21, 1e-7, 0})
	if string(b) != "[1,null,2.5,1e+21,1e-7,0]" {
		t.Errorf("got %s", b)
	}
}

func TestOrderedJSON(t *testing.T) {
	b, _ := json.Marshal(ordered{{"b", 2}, {"a", 1}})
	if string(b) != `{"b":2,"a":1}` {
		t.Errorf("got %s", b)
	}
}

func TestTier(t *testing.T) {
	for name, want := range map[string]int{"Conveyor Belt Mk.5": 5, "Pipeline Mk.2": 2, "Pipeline": 1, "": 1, "Mk.x": 1, "Conveyor Lift Mk.6": 6} {
		if got := tier(name); got != want {
			t.Errorf("tier(%q) = %d, want %d", name, got, want)
		}
	}
}

// A belt network carries what the buildings feeding it make, not what the ones it feeds make.
func TestBeltItems(t *testing.T) {
	belt := func(id, from, to string) Obj {
		return Obj{ID: id, Name: "Conveyor Belt Mk.1", Location0: &Vec{}, Location1: &Vec{}, ConnectedTo0: &from, ConnectedTo1: &to}
	}
	segs := []Obj{belt("b1", "smelter1", "merger"), belt("b2", "smelter2", "merger"), belt("b3", "merger", "constructor"), belt("b4", "constructor", "")}
	buildings := []building{{'p', "Smelter", "smelter1", box{}}, {'p', "Smelter", "smelter2", box{}}, {'p', "Constructor", "constructor", box{}}}
	gives := map[string][]string{"smelter1": {"Iron Ingot"}, "smelter2": {"Copper Ingot", "Iron Ingot"}, "constructor": {"Iron Rod"}}
	// and its machines' rates are what they make of that at its start and take of it at its end
	rates := map[string]map[string][4]float64{"smelter1": {"Iron Ingot": {20, 30, 0, 0}, "Iron Ore": {0, 0, 20, 30}}, "smelter2": {"Iron Ingot": {5, 30, 0, 0}},
		"constructor": {"Iron Rod": {10, 15, 0, 0}, "Iron Ingot": {10, 15, 0, 0}, "Copper Ingot": {0, 0, 4, 8}, "Wire": {0, 0, 9, 9}}}
	_, _, nets := networks("belt", segs, []Obj{{ID: "merger"}}, buildings, nil, gives, rates)
	if len(nets) != 2 || !slices.Equal(nets[0].Items, []string{"Iron Ingot", "Copper Ingot"}) || !slices.Equal(nets[1].Items, []string{"Iron Rod"}) {
		t.Fatalf("belt items: %+v", nets)
	}
	type flows = map[string]map[string]*[3]float64 // item -> kind of machine -> now, at most, how many
	want := func(what string, got, want flows) {
		if !reflect.DeepEqual(got, want) {
			g, _ := json.Marshal(got)
			w, _ := json.Marshal(want)
			t.Errorf("%s: %s, want %s", what, g, w)
		}
	}
	want("belt producers", nets[0].Prod, flows{"Iron Ingot": {"Smelter": {25, 60, 2}}})
	want("belt consumers", nets[0].Cons, flows{"Copper Ingot": {"Constructor": {4, 8, 1}}})
	want("second belt producers", nets[1].Prod, flows{"Iron Rod": {"Constructor": {10, 15, 1}}})
	want("second belt consumers", nets[1].Cons, nil)
	// storage, stations and sinks have no rate: a network says which kinds put things on it and which it takes them to
	segs = []Obj{belt("b1", "box", "splitter"), belt("b2", "splitter", "sink"), belt("b3", "splitter", "constructor")}
	buildings = append(buildings, building{'o', "Storage Container", "box", box{}}, building{'o', "AWESOME Sink", "sink", box{}})
	_, _, nets = networks("belt", segs, []Obj{{ID: "splitter"}}, buildings, nil, map[string][]string{"box": {"Wood"}}, nil)
	if len(nets) != 1 || !slices.Equal(nets[0].From, []string{"Storage Container"}) || !slices.Equal(nets[0].To, []string{"AWESOME Sink"}) {
		t.Fatalf("belt ends: %+v", nets)
	}
	// a pipe has no direction: its machines make or take the fluid in it
	pipe := Obj{ID: "p", Name: "Pipeline Mk.1", Fluid: "Water", Location0: &Vec{}, Location1: &Vec{}, ConnectedTo0: ptr("constructor"), ConnectedTo1: ptr("smelter1")}
	rates = map[string]map[string][4]float64{"smelter1": {"Water": {50, 120, 0, 0}, "Fuel": {1, 1, 1, 1}}, "constructor": {"Water": {0, 0, 45, 90}}}
	if _, _, nets = networks("pipe", []Obj{pipe}, nil, buildings, nil, nil, rates); len(nets) != 1 {
		t.Fatalf("pipe networks: %+v", nets)
	}
	want("pipe producers", nets[0].Prod, flows{"Water": {"Smelter": {50, 120, 1}}})
	want("pipe consumers", nets[0].Cons, flows{"Water": {"Constructor": {45, 90, 1}}})
	pipe.ConnectedTo1 = ptr("box") // a pipe flows either way: a buffer on it may give or take
	if _, _, nets = networks("pipe", []Obj{pipe}, nil, buildings, nil, nil, rates); len(nets) != 1 || !slices.Equal(nets[0].From, []string{"Storage Container"}) || !slices.Equal(nets[0].To, nets[0].From) {
		t.Fatalf("pipe ends: %+v", nets)
	}
}

func TestAcceptsGzip(t *testing.T) {
	for h, want := range map[string]bool{"gzip, deflate, br": true, "br": false, "gzip;q=0": false, "gzip;q=0.5": true, "": false, "deflate, GZIP": true} {
		r := httptest.NewRequest("GET", "/", nil)
		r.Header.Set("Accept-Encoding", h)
		if got := acceptsGzip(r); got != want {
			t.Errorf("%q: %v, want %v", h, got, want)
		}
	}
}

// a bottleneck is a piece slower than another whose whole load it carries: not after a splitter, nor before a merger
func TestBottleneck(t *testing.T) {
	joiners := []Obj{{ID: "split", Name: "Conveyor Splitter"}, {ID: "split2", Name: "Smart Splitter"}, {ID: "merge", Name: "Conveyor Merger"},
		{ID: "cross", Name: "Pipeline Junction"}, {ID: "cross2", Name: "Pipeline T-Junction"}, {ID: "pump", Name: "Pipeline Pump Mk.2"}}
	mk := func(name string) func(n, id, from, to string) Obj {
		return func(n, id, from, to string) Obj {
			return Obj{ID: id, Name: name + n, Location0: &Vec{}, Location1: &Vec{}, ConnectedTo0: &from, ConnectedTo1: &to}
		}
	}
	b, p := mk("Conveyor Belt Mk."), mk("Pipeline Mk.")
	for _, c := range []struct {
		name, kind string
		want       float64
		segs       []Obj
	}{
		{"manifold", "belt", 0, []Obj{b("6", "in", "", "split"), b("6", "on", "split", ""), b("1", "stub", "split", "machine")}},
		{"its last splitter", "belt", 0, []Obj{b("6", "in", "", "split"), b("1", "stub", "split", "machine")}},
		{"slow trunk", "belt", 480, []Obj{b("6", "in", "", "split"), b("1", "stub", "split", "machine"), b("4", "mid", "split", "split2"), b("6", "on", "split2", "")}},
		{"slow before a splitter", "belt", 120, []Obj{b("2", "in", "machine", "split"), b("4", "on", "split", "")}},
		{"slow lift", "belt", 120, []Obj{b("5", "a", "", "lift"), mk("Conveyor Lift Mk.")("2", "lift", "a", "c"), b("5", "c", "lift", "")}},
		{"slow end", "belt", 270, []Obj{b("5", "a", "", "z"), b("3", "z", "a", "")}},
		{"slow start", "belt", 270, []Obj{b("3", "a", "", "z"), b("5", "z", "a", "")}},
		{"merging onto a trunk", "belt", 0, []Obj{b("1", "stub", "machine", "merge"), b("4", "in", "", "merge"), b("5", "on", "merge", "")}},
		{"slow after a merger", "belt", 480, []Obj{b("1", "stub", "machine", "merge"), b("5", "in", "", "merge"), b("4", "on", "merge", "")}},
		{"load balancer", "belt", 0, []Obj{b("5", "in", "", "split"), b("3", "l", "split", "merge"), b("3", "r", "split", "merge"), b("5", "on", "merge", "")}},
		{"slow in a balancer's branch", "belt", 270, []Obj{b("5", "in", "", "split"), b("5", "l", "split", "l2"), b("3", "l2", "l", "merge"), b("5", "r", "split", "merge"), b("5", "on", "merge", "")}},
		{"slow pipe", "pipe", 300, []Obj{p("2", "a", "", "z"), p("1", "z", "c", "a"), p("2", "c", "", "z")}},
		{"slow pipe past a pump", "pipe", 300, []Obj{p("2", "a", "", "pump"), p("1", "z", "machine", "pump")}},
		{"pipe manifold", "pipe", 0, []Obj{p("2", "in", "", "cross"), p("2", "on", "cross", ""), p("1", "stub", "machine", "cross")}},
		{"slow pipe trunk", "pipe", 300, []Obj{p("2", "in", "", "cross"), p("1", "mid", "cross2", "cross"), p("2", "on", "cross2", "")}},
	} {
		_, _, nets := networks(c.kind, c.segs, joiners, nil, nil, nil, nil)
		got := 0.0
		if len(nets) == 1 && nets[0].Cap != nil {
			got = *nets[0].Cap
		}
		if len(nets) != 1 || got != c.want {
			t.Errorf("%s: %d networks, bottleneck %v, want %v", c.name, len(nets), got, c.want)
		}
	}
	// which sides of it are faster, and how fast
	for _, c := range []struct {
		name, kind string
		want       []int
		segs       []Obj
	}{
		{"before", "belt", []int{5, 0}, []Obj{b("3", "z", "a", ""), b("5", "a", "", "z")}},
		{"after", "belt", []int{0, 5}, []Obj{b("3", "a", "", "z"), b("5", "z", "a", "")}},
		{"both", "belt", []int{4, 6}, []Obj{b("2", "m", "a", "c"), b("4", "a", "", "m"), b("6", "c", "m", "")}},
		{"none", "belt", nil, []Obj{b("5", "a", "", "z"), b("5", "z", "a", "")}},
		{"pipe trunk", "pipe", []int{2, 2}, []Obj{p("1", "mid", "cross2", "cross"), p("2", "in", "", "cross"), p("2", "on", "cross2", "")}},
	} {
		if out, _, _ := networks(c.kind, c.segs, joiners, nil, nil, nil, nil); fmt.Sprint(out[0].FS) != fmt.Sprint(c.want) {
			t.Errorf("%s: faster pieces %v, want %v", c.name, out[0].FS, c.want)
		}
	}
	// … or a belt that carries less than the machines before it can make or the ones after it can take
	buildings := []building{{'p', "Miner Mk.3", "miner", box{}}, {'o', "Storage Container", "store", box{}}, {'p', "Smelter", "s1", box{}}, {'p', "Smelter", "s2", box{}}, {'p', "Smelter", "s3", box{}}, {'p', "Smelter", "small", box{}}}
	gives := map[string][]string{"miner": {"Ore"}, "store": {"Ore"}}
	takes := map[string][4]float64{"Ore": {0, 0, 300, 300}}
	rates := map[string]map[string][4]float64{"miner": {"Ore": {480, 480, 0, 0}}, "s1": takes, "s2": takes, "s3": takes, "small": {"Ore": {0, 0, 100, 100}}}
	manifold := func(from string) []Obj {
		return []Obj{b("5", "in", from, "split"), b("1", "stub1", "split", "s1"), b("5", "on", "split", "split2"), b("1", "stub2", "split2", "s2"), b("1", "stub3", "split2", "s3")}
	}
	for _, c := range []struct {
		name string
		want [][2]float64 // per piece: the machines before it make, the ones after it take
		segs []Obj
	}{
		{"miner into storage", [][2]float64{{480, 0}}, []Obj{b("3", "a", "miner", "store")}},
		{"miner into a machine that takes less", [][2]float64{{0, 0}}, []Obj{b("3", "a", "miner", "small")}},
		{"storage into a machine", [][2]float64{{0, 300}}, []Obj{b("3", "a", "store", "s1")}},
		{"manifold from storage", [][2]float64{{0, 900}, {0, 300}, {0, 0}, {0, 300}, {0, 300}}, manifold("store")},
		{"manifold from a miner", [][2]float64{{0, 0}, {0, 300}, {0, 0}, {0, 300}, {0, 300}}, manifold("miner")},
		{"merging onto a trunk", [][2]float64{{480, 0}, {0, 0}, {0, 0}}, []Obj{b("1", "stub", "miner", "merge"), b("5", "in", "store", "merge"), b("5", "on", "merge", "s1")}},
	} {
		out, _, _ := networks("belt", c.segs, joiners, buildings, nil, gives, rates)
		for i, s := range out {
			if got := [2]float64{s.Mk, s.Tk}; len(out) != len(c.want) || got != c.want[i] || s.BN != (got != [2]float64{}) {
				t.Errorf("%s: %s: makes, takes %v (bottleneck %v), want %v", c.name, c.segs[i].ID, got, s.BN, c.want[i])
			}
		}
	}
	// … or a pipe that carries less than has to get through it, where there is no way around it
	buildings = []building{{'p', "Oil Extractor", "well", box{}}, {'p', "Refinery", "r1", box{}}, {'p', "Refinery", "r2", box{}}, {'o', "Fluid Buffer", "tank", box{}}}
	rates = map[string]map[string][4]float64{"well": {"Oil": {600, 600, 0, 0}}, "r1": {"Oil": {0, 0, 300, 300}}, "r2": {"Oil": {0, 0, 300, 300}}}
	oil := func(o Obj) Obj { o.Fluid = "Oil"; return o }
	for _, c := range []struct {
		name string
		want []float64 // per piece: what has to get through it, if that is more than it carries
		segs []Obj
	}{
		{"extractor into two refineries", []float64{600, 0, 0}, []Obj{p("1", "in", "well", "cross"), p("1", "a", "cross", "r1"), p("1", "b", "cross", "r2")}},
		{"big enough", []float64{0, 0, 0}, []Obj{p("2", "in", "well", "cross"), p("1", "a", "cross", "r1"), p("1", "b", "cross", "r2")}},
		{"two pipes side by side", []float64{0, 0, 0, 0, 0}, []Obj{p("2", "in", "well", "cross"), p("1", "l", "cross", "cross2"), p("1", "r", "cross", "cross2"), p("1", "a", "cross2", "r1"), p("1", "b", "cross2", "r2")}},
		{"extractor into a buffer", []float64{0}, []Obj{p("1", "in", "well", "tank")}},
		{"refinery beside the extractor", []float64{0, 0, 0}, []Obj{p("2", "in", "well", "cross"), p("1", "a", "cross", "r1"), p("1", "on", "cross", "r2")}},
	} {
		for i := range c.segs {
			c.segs[i] = oil(c.segs[i])
		}
		out, _, _ := networks("pipe", c.segs, joiners, buildings, nil, nil, rates)
		for i, s := range out {
			if len(out) != len(c.want) || s.Mk != c.want[i] || s.Mk > 0 && !s.BN {
				t.Errorf("%s: %s: %v has to get through (bottleneck %v), want %v", c.name, c.segs[i].ID, s.Mk, s.BN, c.want[i])
			}
		}
	}
}

// The release download is checked before anything is written.
func TestZipFiles(t *testing.T) {
	sha := strings.Repeat("a", 40)
	mk := func(files map[string]string) []byte {
		var b bytes.Buffer
		z := zip.NewWriter(&b)
		for n, d := range files {
			w, _ := z.Create(n)
			w.Write([]byte(d))
		}
		z.Close()
		return b.Bytes()
	}
	got, err := zipFiles(mk(map[string]string{"top/VERSION": sha + "\n", "top/js/a.js": "x"}), sha)
	if err != nil || len(got) != 2 || string(got["js/a.js"].data) != "x" || string(got["VERSION"].data) != sha+"\n" {
		t.Fatalf("good zip: %v %v", got, err)
	}
	for _, bad := range []map[string]string{{"top/VERSION": strings.Repeat("b", 40)}, {"top/VERSION": sha, "top/../evil.py": "x"},
		{"top/VERSION": sha, "other/x": "x"}, {"top/VERSION": sha, "top/.git/config": "x"}, {"top/VERSION": sha, "top/.update-files": "x"},
		{"top/VERSION": sha, "top/a\\b": "x"}, {"top/VERSION": sha, "top/c:x": "x"}} {
		if _, err := zipFiles(mk(bad), sha); err == nil {
			t.Errorf("accepted a bad zip: %v", bad)
		}
	}
	if _, err := zipFiles([]byte("not a zip"), sha); err == nil {
		t.Error("accepted something that isn't a zip")
	}
}

func TestSwapExe(t *testing.T) {
	dir := t.TempDir()
	target, newer := filepath.Join(dir, "prog"), filepath.Join(dir, "prog.new")
	os.WriteFile(target, []byte("old"), 0o755)
	os.WriteFile(newer, []byte("new"), 0o755)
	undo, err := swapExe(target, newer)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(target); string(b) != "new" {
		t.Fatalf("after swap: %s", b)
	}
	if err := undo(); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(target); string(b) != "old" {
		t.Fatalf("after undo: %s", b)
	}
}

func TestHistoryRoundTrip(t *testing.T) {
	root = t.TempDir()
	defer func() { root = "" }()
	now := float64(time.Now().Unix())
	raw := `{"session":"S","power":[[` + ftoa(now-10) + `,{"0":[1,2,3,4,5,6,7,0]}],[` + ftoa(now-5) + `,{}]],` +
		`"prod":[[` + ftoa(now-15) + `,{"Iron Ore":[1.5,0]},{"Coal-Powered Generator":75}]],"sink":[[` + ftoa(now-15) + `,100,0]]}`
	os.WriteFile(filepath.Join(root, "history.json"), []byte(raw), 0o644)
	h := &History{ext: map[string][]extRow{}}
	h.load()
	if h.session == nil || *h.session != "S" || len(h.power) != 2 || len(h.prod) != 1 || len(h.sink) != 1 {
		t.Fatalf("loaded %+v", h)
	}
	if err := h.save(); err != nil {
		t.Fatal(err)
	}
	var a, b any
	json.Unmarshal([]byte(raw), &a)
	saved, _ := os.ReadFile(filepath.Join(root, "history.json"))
	json.Unmarshal(saved, &b)
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	if !bytes.Equal(ja, jb) {
		t.Fatalf("saved differently:\n%s\n%s", ja, jb)
	}
	h.checkSession("Other") // a different save: its history doesn't belong on the same chart
	if len(h.power) != 0 || *h.session != "Other" {
		t.Fatal("session change kept the history")
	}
}

func ftoa(v float64) string { return string(appendFloat(nil, v)) }

func TestAddPowerGlitches(t *testing.T) {
	h := &History{ext: map[string][]extRow{}}
	h.addPower([]PowerGroup{{CircuitGroupID: 1, PowerProduction: 100, PowerConsumed: 50, PowerCapacity: 200, BatteryPercent: 40}})
	// a reading of all zeros (no fuse) right after a real one is a glitch: dropped
	h.addPower([]PowerGroup{{CircuitGroupID: 1}})
	if g := h.power[1].G; len(g) != 0 {
		t.Fatalf("all-zero glitch kept: %v", g)
	}
	// one value at 0 while running: the previous value is kept
	h.addPower([]PowerGroup{{CircuitGroupID: 1, PowerProduction: 120, PowerConsumed: 0, PowerCapacity: 200, BatteryPercent: 40}})
	if v := h.power[2].G["1"]; v[1] != 50 || v[0] != 120 {
		t.Fatalf("zero glitch not smoothed: %v", v)
	}
	// a tripped fuse is real
	h.addPower([]PowerGroup{{CircuitGroupID: 1, FuseTriggered: true}})
	if v := h.power[3].G["1"]; v[7] != 1 || v[0] != 0 {
		t.Fatalf("fuse: %v", v)
	}
}

func TestStaticAndRoutes(t *testing.T) {
	root = t.TempDir()
	defer func() { root = "" }()
	os.MkdirAll(filepath.Join(root, "js"), 0o755)
	page := strings.Repeat("<p>FICSIT</p>", 500)
	os.WriteFile(filepath.Join(root, "index.html"), []byte(page), 0o644)
	os.WriteFile(filepath.Join(root, "js", "a.js"), []byte("let a = 1;"), 0o644)
	os.WriteFile(filepath.Join(root, "secret.txt"), []byte("no"), 0o644)
	h := handler()
	get := func(path, enc string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", path, nil)
		if enc != "" {
			r.Header.Set("Accept-Encoding", enc)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if w := get("/", ""); w.Code != 200 || w.Body.String() != page || w.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("/: %d %q", w.Code, w.Header())
	}
	w := get("/", "gzip")
	if w.Header().Get("Content-Encoding") != "gzip" || string(gunzip(t, w.Body.Bytes())) != page {
		t.Fatal("/ gzipped")
	}
	if w := get("/js/a.js", "gzip"); w.Code != 200 || w.Body.String() != "let a = 1;" { // small: not worth gzipping
		t.Fatalf("a.js: %d %s", w.Code, w.Body)
	}
	for _, p := range []string{"/secret.txt", "/js/../secret.txt", "/history.json", "/api/getNothing", "/js/A.js"} {
		if w := get(p, ""); w.Code != 404 || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s: %d", p, w.Code)
		}
	}
	if w := get("/img/icons/nothing-here.png", ""); w.Code != 200 || w.Header().Get("Content-Type") != "image/svg+xml" ||
		w.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("icon fallback: %d %v", w.Code, w.Header())
	}
	r := httptest.NewRequest("POST", "/update", nil)
	r.RemoteAddr = "192.168.1.50:5000"
	rw := httptest.NewRecorder()
	h.ServeHTTP(rw, r)
	if rw.Code != 403 || !strings.Contains(rw.Body.String(), "computer running") {
		t.Errorf("POST /update from the LAN: %d %s", rw.Code, rw.Body)
	}
	r = httptest.NewRequest("POST", "/update", nil)
	r.RemoteAddr = "127.0.0.1:5000"
	rw = httptest.NewRecorder()
	h.ServeHTTP(rw, r)
	if rw.Code != 403 || !strings.Contains(rw.Body.String(), "X-Ficsit-Update") {
		t.Errorf("POST /update without the header: %d %s", rw.Code, rw.Body)
	}
}

func gunzip(t *testing.T, b []byte) []byte {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	out, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// A running machine that reads 0 for one tick is asked for again; one that keeps reading 0 only once.
func TestMomentaryZero(t *testing.T) {
	m := func(id string, on bool, rate int) string {
		b, _ := json.Marshal(map[string]any{"ID": id, "IsProducing": on, "production": []any{map[string]any{"CurrentProd": rate, "MaxProd": 60}}})
		return string(b)
	}
	fine := "[" + m("a", true, 50) + "," + m("b", true, 0) + "," + m("off", false, 0) + "]"
	blip := "[" + m("a", true, 0) + "," + m("b", true, 0) + "," + m("off", false, 0) + "]"
	other := "[" + m("a", true, 50) + "," + m("b", true, 0) + "," + m("c", true, 0) + "]"
	var answers []string
	asked := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, answers[min(asked, len(answers)-1)])
		asked++
	}))
	defer srv.Close()
	old := frmURL
	frmURL, *zeroIDs["getFactory"] = srv.URL, map[string]bool{}
	defer func() { frmURL, *zeroIDs["getFactory"] = old, map[string]bool{} }()
	for i, c := range []struct {
		answers []string
		want    string
		asked   int
	}{{[]string{fine}, fine, 2}, {[]string{fine}, fine, 1}, {[]string{blip, fine}, fine, 2}, {[]string{fine}, fine, 1}, {[]string{blip, blip}, blip, 2}, {[]string{blip}, blip, 1},
		{[]string{fine}, fine, 1}, {[]string{blip, other, fine}, fine, 3}} {
		answers, asked = c.answers, 0
		_, raw, _ := fetchFRM("getFactory")
		if got := string(steady("getFactory", raw)); got != c.want || asked != c.asked {
			t.Errorf("%d: asked %d times, want %d; got %s", i, asked, c.asked, got)
		}
	}
}

// Only a machine that runs without a circuit shows the No Power rule is on.
func TestPowerFree(t *testing.T) {
	m := func(class string, on bool, circuit any) []Obj {
		pi := map[string]any{}
		if circuit != nil {
			pi["CircuitID"] = circuit
		}
		b, _ := json.Marshal([]any{map[string]any{"ClassName": class, "IsProducing": on, "PowerInfo": pi}})
		var l []Obj
		if err := json.Unmarshal(b, &l); err != nil {
			t.Fatal(err)
		}
		return l
	}
	for _, c := range []struct {
		l    []Obj
		want bool
	}{{m("Build_SmelterMk1_C", true, -1), true}, {m("Build_SmelterMk1_C", false, -1), false}, {m("Build_SmelterMk1_C", true, 0), false},
		{m("Build_SmelterMk1_C", true, nil), false}, {m("Build_FrackingExtractor_C", true, -1), false}} {
		if got := powerFree(nil, c.l); got != c.want {
			t.Errorf("%+v: %v", c.l[0], got)
		}
	}
}

// Asked every second, an endpoint that takes a while answers with something new every second, not every other one; and
// those who waited for an answer that was on its way share it.
func TestEverySecond(t *testing.T) {
	n := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n++
		time.Sleep(300 * time.Millisecond)
		fmt.Fprintf(w, "[%d]", n)
	}))
	defer srv.Close()
	old := frmURL
	frmURL = srv.URL
	defer func() { frmURL = old; clear(cache); clear(last) }()
	t0 := time.Now()
	a := frm("getPower", -1)
	time.Sleep(time.Until(t0.Add(time.Second)))
	if b := frm("getPower", -1); string(a.body.Raw) == string(b.body.Raw) {
		t.Fatal("a second later: the same answer again")
	}
	go frm("getPlayer", 0)
	time.Sleep(100 * time.Millisecond)
	if frm("getPlayer", 0); n != 3 {
		t.Fatalf("asked %d times, not once for the two waiting for it", n-2)
	}
}

// Machines and extractors coming in at the same moment, as they do for a page that shows both (this ended the program).
func TestAtOnce(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "[]") }))
	defer srv.Close()
	old := frmURL
	frmURL = srv.URL
	defer func() { frmURL = old; clear(cache); clear(last) }()
	var wg sync.WaitGroup
	for _, ep := range []string{"getFactory", "getExtractor"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 2000 {
				frm(ep, 0)
			}
		}()
	}
	wg.Wait()
}

// A picture that wasn't downloaded redirects to the wiki when wiki-images.json has it, else gets the placeholder.
func TestMissingImageRedirectsToWiki(t *testing.T) {
	root = t.TempDir()
	defer func() { root = ""; wikiImages = map[string]string{} }()
	os.WriteFile(filepath.Join(root, "wiki-images.json"), []byte(`{"/img/icons/iron-plate.png": "https://satisfactory.wiki.gg/images/Iron_Plate.png"}`), 0o644)
	loadWikiImages()
	os.MkdirAll(filepath.Join(root, "img"), 0o755)
	os.WriteFile(filepath.Join(root, "img", "truck.png"), []byte("png"), 0o644)
	h := handler()
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w
	}
	if w := get("/img/icons/iron-plate.png"); w.Code != 302 || w.Header().Get("Location") != "https://satisfactory.wiki.gg/images/Iron_Plate.png" {
		t.Errorf("missing icon: %d %v", w.Code, w.Header())
	}
	if w := get("/img/truck.png"); w.Code != 200 || w.Body.String() != "png" { // a local file wins
		t.Errorf("local picture: %d %s", w.Code, w.Body)
	}
	if w := get("/img/icons/not-on-the-wiki.png"); w.Code != 200 || w.Header().Get("Content-Type") != "image/svg+xml" {
		t.Errorf("unknown icon: %d %v", w.Code, w.Header())
	}
}

func TestWikiIndex(t *testing.T) {
	images := map[string]string{"/img/truck.png": "Truck.png", "/img/icons/coal.png": "Coal.png", "/img/icons/gone.png": "Gone.png"}
	got, err := wikiIndex(images, map[string]string{"Truck.png": "https://satisfactory.wiki.gg/images/Truck.png", "Coal.png": "https://satisfactory.wiki.gg/images/Coal.png"})
	if err != nil || len(got) != 2 || got["/img/icons/coal.png"] != "https://satisfactory.wiki.gg/images/Coal.png" {
		t.Fatalf("%v %v", got, err)
	}
	for _, bad := range []string{"http://satisfactory.wiki.gg/images/Truck.png", "https://evil.example/images/Truck.png",
		"https://satisfactory.wiki.gg/wiki/Truck.png", "https://satisfactory.wiki.gg/images/T\nruck.png", "https://satisfactory.wiki.gg/images/Trück.png"} {
		if _, err := wikiIndex(map[string]string{"/img/truck.png": "Truck.png"}, map[string]string{"Truck.png": bad}); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

// Same tiles and URLs as the Python version's tools/map_tiles.py.
func TestTileURL(t *testing.T) {
	for texture, want := range map[string]int{"calculator-game": 1425, "interactive-game": 1364, "interactive-terrain": 1364, "calculator-realistic": 1425} {
		n := 0
		for z := 1; z <= 6; z++ {
			ylo, yhi := tileRange(texture, z, false)
			xlo, xhi := tileRange(texture, z, true)
			n += (yhi - ylo) * (xhi - xlo)
		}
		if n != want {
			t.Errorf("%s: %d tiles, want %d", texture, n, want)
		}
	}
	calc, inter := "https://static.satisfactory-calculator.com/imgMap/", "https://satisfactoryinteractivemap.com/tiles/"
	for _, c := range []struct {
		texture string
		z, x, y int
		want    string
	}{
		{"calculator-game", 3, 0, 0, calc + "gameLayer/Stable/3/0/0.webp"},
		{"calculator-game", 3, 4, 4, calc + "gameLayer/Stable/3/4/4.webp"},
		{"calculator-game", 3, 5, 4, ""},
		{"calculator-game", 4, 9, 8, calc + "gameLayer/Stable/4/9/8.webp"},
		{"calculator-game", 4, 0, 1, ""},
		{"calculator-realistic", 6, 36, 35, calc + "realisticLayer/Stable/6/36/35.webp"},
		{"interactive-terrain", 5, 31, 0, inter + "terrain/5/0/31.webp"},
		{"interactive-game", 1, 1, 1, inter + "game/1/1/1.webp"},
		{"interactive-game", 6, 0, 0, ""},
		{"interactive-game", 2, 4, 0, ""},
		{"calculator-game", 2, 0, 0, ""},
		{"bogus", 3, 1, 1, ""},
	} {
		if got := tileURL(c.texture, c.z, c.x, c.y); got != c.want {
			t.Errorf("%s %d/%d/%d: %q, want %q", c.texture, c.z, c.y, c.x, got, c.want)
		}
	}
}

// A downloaded tile is served, any other tile in range redirects to its source, the rest are 404s.
func TestMapTileRoute(t *testing.T) {
	root = t.TempDir()
	defer func() { root = "" }()
	tile := []byte("RIFF\x04\x00\x00\x00WEBP")
	os.MkdirAll(filepath.Join(root, "map-tiles", "interactive-game", "2", "1"), 0o755)
	os.WriteFile(filepath.Join(root, "map-tiles", "interactive-game", "2", "1", "3.webp"), tile, 0o644)
	if !validMapTile(filepath.Join(root, "map-tiles", "interactive-game", "2", "1", "3.webp")) || validWebp(tile[:11]) {
		t.Error("validWebp")
	}
	h := handler()
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w
	}
	if w := get("/map-tiles/interactive-game/2/1/3.webp"); w.Code != 200 || w.Body.String() != string(tile) ||
		w.Header().Get("Content-Type") != "image/webp" || w.Header().Get("Cache-Control") != "max-age=86400" {
		t.Errorf("local tile: %d %v", w.Code, w.Header())
	}
	if w := get("/map-tiles/calculator-game/4/8/9.webp"); w.Code != 302 ||
		w.Header().Get("Location") != "https://static.satisfactory-calculator.com/imgMap/gameLayer/Stable/4/9/8.webp" {
		t.Errorf("redirect: %d %v", w.Code, w.Header())
	}
	for _, p := range []string{"/map-tiles/calculator-game/2/0/0.webp", "/map-tiles/bogus/3/1/1.webp", "/map-tiles/../4/1/1.webp",
		"/map-tiles/interactive-game/7/0/0.webp", "/map-tiles/interactive-game/2/1/3.png", "/map-tiles/interactive-game/2/100/3.webp", "/map.avif"} {
		if w := get(p); w.Code != 404 {
			t.Errorf("%s: %d", p, w.Code)
		}
	}
}
