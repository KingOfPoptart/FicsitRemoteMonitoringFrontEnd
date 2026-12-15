package main

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"math"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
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

func TestAcceptsGzip(t *testing.T) {
	for h, want := range map[string]bool{"gzip, deflate, br": true, "br": false, "gzip;q=0": false, "gzip;q=0.5": true, "": false, "deflate, GZIP": true} {
		r := httptest.NewRequest("GET", "/", nil)
		r.Header.Set("Accept-Encoding", h)
		if got := acceptsGzip(r); got != want {
			t.Errorf("%q: %v, want %v", h, got, want)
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
