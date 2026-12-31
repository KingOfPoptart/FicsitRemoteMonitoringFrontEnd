package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// ---- FRM access with a short cache --------------------------------------------------------------------------

var allowed = setOf("getFactoryCart", "getVehicles", "getTruckStation", "getVehiclePaths", "getTrains", "getTrainStation",
	"getTrainRails", "getDrone", "getDroneStation",
	"getFactory", "getExtractor", "getGenerators", "getPower", "getPowerUsage", "getSwitches", "getSessionInfo",
	"getBelts", "getLifts", "getSplitterMerger", "getStorageInv", "getFluidBuffer", "getCrateInv", "getPipes", "getPipeJunctions", "getPump",
	"getCables", "getPowerPoles",
	"getProdStats", "getSpaceElevator", "getHUBTerminal", "getTradingPost", "getSchematics", "getResearchTrees",
	"getResourceSink", "getPlayer", "getWorldInv", "getCloudInv", "getArtifacts", "getPowerSlug", "getDropPod", "getResourceNode",
	"getRecipes", "getResourceSinkBuilding", "getExplorationSink", "getSinkList",
	"getHypertube", "getHyperEntrance", "getHyperJunctions")

// blocked: never forwarded to FRM (comma-separated in $FRM_BLOCK): for an endpoint that crashes the game on a
// mismatched mod build.
var blocked = map[string]bool{}

var frmURL = "http://localhost:8080"

const (
	cacheS        = 0.9 // (pages ask for the small ones every second)
	lastSaveS     = 300
	offlineRetryS = 5
)

// Big replies are kept a little longer, so tabs, other pages and the recorder fetching them at different moments share
// one request. 4 s, not 5: tabs poll these every 5 s and should still get a fresh copy each time.
var slowCache = map[string]float64{"getFactory": 4, "getExtractor": 4, "getGenerators": 4, "getPowerUsage": 4, "getCables": 4,
	"getPowerPoles": 4, "getStorageInv": 4, "getVehiclePaths": 4, "getBelts": 4, "getPipes": 4, "getResourceNode": 4, "getHypertube": 4}

func setOf(names ...string) map[string]bool {
	m := make(map[string]bool, len(names))
	for _, n := range names {
		m[n] = true
	}
	return m
}

// Body: a reply body, compressed (once, on first use) for clients that take gzip. One FRM answer is shared by every
// page asking within the cache time, so it's compressed once for all of them.
type Body struct {
	Raw  []byte
	once sync.Once
	gz   []byte
}

func newBody(b []byte) *Body { return &Body{Raw: b} }

const gzipMin = 1400 // smaller than about one packet: not worth it

func (b *Body) Gzipped() []byte {
	if len(b.Raw) < gzipMin {
		return nil
	}
	b.once.Do(func() { b.gz = gzipBytes(b.Raw) })
	return b.gz
}

var gzPool = sync.Pool{New: func() any { w, _ := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed); return w }}

func gzipBytes(raw []byte) []byte {
	var buf bytes.Buffer
	buf.Grow(len(raw) / 5)
	w := gzPool.Get().(*gzip.Writer)
	w.Reset(&buf)
	w.Write(raw)
	w.Close()
	gzPool.Put(w)
	return buf.Bytes()
}

type cached struct {
	t      time.Time // asked for
	done   time.Time // came in
	status int
	body   *Body
}

type lastAnswer struct {
	t    float64 // unix time
	body *Body
}

var (
	cacheMu sync.Mutex
	cache   = map[string]cached{}
	epLocks = func() map[string]*sync.Mutex {
		m := map[string]*sync.Mutex{}
		for ep := range allowed {
			m[ep] = &sync.Mutex{}
		}
		return m
	}()

	// last known state: what FRM last answered, for when it's down
	lastMu    sync.Mutex
	last      = map[string]lastAnswer{}
	lastDirty bool

	netMu     sync.Mutex
	downSince float64 // unix time FRM last answered; 0 = FRM is up

	saveWake = make(chan struct{}, 1)
)

var frmClient = &http.Client{
	Timeout: 15 * time.Second,
	Transport: &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		DialContext:         (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     60 * time.Second,
	},
}

func unixNow() float64 { return float64(time.Now().UnixNano()) / 1e9 }

func frmDownSince() float64 {
	netMu.Lock()
	defer netMu.Unlock()
	return downSince
}

func wake(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

func lastLoad() {
	f, err := os.Open(filepath.Join(root, "laststate.json.gz"))
	if err != nil {
		return
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		return
	}
	var data map[string][2]json.RawMessage
	if json.NewDecoder(zr).Decode(&data) != nil {
		return
	}
	lastMu.Lock()
	defer lastMu.Unlock()
	for ep, v := range data {
		var t float64
		var body string
		if !allowed[ep] || json.Unmarshal(v[0], &t) != nil || json.Unmarshal(v[1], &body) != nil {
			continue
		}
		last[ep] = lastAnswer{t, newBody([]byte(body))}
	}
}

// lastSave writes the last answers to laststate.json.gz ({endpoint: [unix time, body as a string]}, the same file the
// Python server wrote). force: even if nothing changed since the last save.
func lastSave(force bool) error {
	lastMu.Lock()
	if !lastDirty && !force {
		lastMu.Unlock()
		return nil
	}
	eps := make([]string, 0, len(last))
	snap := make(map[string]lastAnswer, len(last))
	for ep, a := range last {
		eps = append(eps, ep)
		snap[ep] = a
	}
	lastDirty = false
	lastMu.Unlock()
	sort.Strings(eps)

	p := filepath.Join(root, "laststate.json.gz")
	tmp := filepath.Join(root, "laststate.json.tmp")
	f, err := os.Create(tmp)
	if err != nil {
		return err
	}
	zw, _ := gzip.NewWriterLevel(f, 5)
	zw.Write([]byte("{"))
	for i, ep := range eps {
		if i > 0 {
			zw.Write([]byte(","))
		}
		k, _ := json.Marshal(ep)
		body, _ := json.Marshal(string(bytes.ToValidUTF8(snap[ep].body.Raw, []byte("�"))))
		zw.Write(k)
		fmt.Fprintf(zw, ":[%s,", appendFloat(nil, snap[ep].t))
		zw.Write(body)
		zw.Write([]byte("]"))
	}
	zw.Write([]byte("}"))
	err = zw.Close()
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, p)
}

func lastSaver() {
	for {
		select { // every few minutes, and at once when FRM goes down
		case <-saveWake:
		case <-time.After(lastSaveS * time.Second):
		}
		lastSave(false)
	}
}

// lastSnapshot: while FRM is up, every few minutes fetch whatever no page has asked for lately, so the saved last
// state covers every tab (not only the ones that happened to be open when the game server went down).
func lastSnapshot() {
	eps := make([]string, 0, len(allowed))
	for ep := range allowed {
		if !blocked[ep] {
			eps = append(eps, ep)
		}
	}
	sort.Strings(eps)
	for {
		time.Sleep(lastSaveS * time.Second)
		if frmDownSince() != 0 {
			continue
		}
		for _, ep := range eps {
			lastMu.Lock()
			t := last[ep].t
			lastMu.Unlock()
			if unixNow()-t >= lastSaveS {
				frm(ep, 60)
				if frmDownSince() != 0 {
					break
				}
				time.Sleep(200 * time.Millisecond) // spread the load on the game thread
			}
		}
	}
}

func frmDown(why string) {
	netMu.Lock()
	defer netMu.Unlock()
	if downSince != 0 {
		return
	}
	lastMu.Lock() // when FRM last answered (also right after this server restarts with FRM already down)
	t := 0.0
	for _, a := range last {
		t = max(t, a.t)
	}
	lastMu.Unlock()
	if t == 0 {
		t = unixNow()
	}
	downSince = t
	log.Printf("FRM not answering (%s) - serving the last known state", why)
	wake(saveWake)
}

// frmProber: while FRM is down, check every few seconds whether it's back (in the background, so no page waits on it).
func frmProber() {
	c := &http.Client{Timeout: 10 * time.Second, Transport: frmClient.Transport}
	for {
		time.Sleep(offlineRetryS * time.Second)
		if frmDownSince() == 0 {
			continue
		}
		resp, err := c.Get(frmURL + "/getPower")
		if err != nil {
			continue
		}
		_, err = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		if err != nil || resp.StatusCode/100 != 2 { // a 503 while a session loads isn't "back" yet
			continue
		}
		cacheMu.Lock()
		clear(cache) // nothing from before the gap counts as fresh
		cacheMu.Unlock()
		netMu.Lock()
		downSince = 0
		netMu.Unlock()
		log.Print("FRM is answering again")
	}
}

type reply struct {
	status int
	body   *Body
	stale  float64 // 0 for a live answer, else the unix time of the last answer FRM gave (served while it's down)
}

func jsonError(msg string, extra ...string) []byte {
	m := ordered{{"error", msg}}
	for i := 0; i+1 < len(extra); i += 2 {
		m = append(m, kv{extra[i], extra[i+1]})
	}
	b, _ := marshal(m)
	return b
}

// frm: an FRM endpoint's answer; concurrent callers share one request. maxAge < 0: the endpoint's usual cache time.
func frm(ep string, maxAge float64) reply {
	if blocked[ep] {
		return reply{503, newBody([]byte(`{"error":"endpoint blocked (FRM_BLOCK)"}`)), 0}
	}
	if maxAge < 0 {
		maxAge = cacheS
		if s, ok := slowCache[ep]; ok {
			maxAge = s
		}
	}
	came := time.Now()
	l := epLocks[ep]
	l.Lock()
	defer l.Unlock()
	cacheMu.Lock()
	hit, ok := cache[ep]
	cacheMu.Unlock()
	if ok && (time.Since(hit.t).Seconds() < maxAge || hit.done.After(came)) { // (or it came in while this one waited for it)
		return reply{hit.status, hit.body, 0}
	}
	lastMu.Lock()
	la, hasLast := last[ep]
	lastMu.Unlock()
	// FRM is down: never wait on it (a refused connection can take Windows a second or two): hand out the last
	// answer, or fail at once if there isn't one. frmProber() notices when it's back.
	if frmDownSince() != 0 {
		if hasLast {
			return reply{200, la.body, la.t}
		}
		return reply{502, newBody([]byte(`{"error":"FRM not answering, and there is no earlier answer for this yet"}`)), 0}
	}
	asked := time.Now() // its age counts from here: from when it came in, asking every second would get each answer twice
	status, raw, unreachable := fetchFRM(ep)
	if status == 200 && zeroIDs[ep] != nil {
		raw = steady(ep, raw)
	}
	if status == 200 { // errors aren't cached: once FRM is back, the next call should reach it
		b := newBody(raw)
		cacheMu.Lock()
		cache[ep] = cached{asked, time.Now(), 200, b}
		cacheMu.Unlock()
		lastMu.Lock()
		last[ep] = lastAnswer{unixNow(), b}
		lastDirty = true
		lastMu.Unlock()
		return reply{200, b, 0}
	}
	if unreachable != "" {
		frmDown(unreachable)
	}
	if hasLast { // FRM down, or this one endpoint failing: the last answer it gave
		return reply{200, la.body, la.t}
	}
	return reply{status, newBody(raw), 0}
}

// A running machine's productivity now and then reads 0 for a single tick, and its rates with it. With hundreds of
// machines a poll in thirty or so has one, which would show as stopped until the next poll.
// zeroIDs: by endpoint, the producing machines at 0 in its last answer. One that's there again really is at 0 (just
// built, say). Each is guarded by its endpoint's lock; the map around them never changes, as both can come in at once.
var zeroIDs = map[string]*map[string]bool{"getFactory": {}, "getExtractor": {}}

// steady: raw, or what FRM says when asked again, a few ticks later, if a machine in raw has such a 0. Up to twice: by
// then another machine can have one. Called with the endpoint's lock held.
func steady(ep string, raw []byte) []byte {
	for try := 0; ; try++ {
		zeros, news := zerosIn(raw), false
		for id := range zeros {
			news = news || !(*zeroIDs[ep])[id]
		}
		*zeroIDs[ep] = zeros
		if !news || try == 2 {
			return raw
		}
		time.Sleep(100 * time.Millisecond)
		status, again, _ := fetchFRM(ep)
		if status != 200 {
			return raw
		}
		raw = again
	}
}

// zerosIn: the IDs of the machines that are producing, at a rate of 0
func zerosIn(raw []byte) map[string]bool {
	var list []struct {
		ID          string
		IsProducing bool
		Production  []Amount `json:"production"`
	}
	ids := map[string]bool{}
	if json.Unmarshal(raw, &list) != nil {
		return ids
	}
	for _, m := range list {
		if m.IsProducing && len(m.Production) > 0 && m.Production[0].CurrentProd == 0 && m.Production[0].MaxProd > 0 {
			ids[m.ID] = true
		}
	}
	return ids
}

func fetchFRM(ep string) (status int, body []byte, unreachable string) {
	fail := func(err error) (int, []byte, string) {
		return 502, jsonError("FRM not reachable - is the game/server up and its web server started (/frm http start)?",
			"detail", err.Error()), err.Error()
	}
	resp, err := frmClient.Get(frmURL + "/" + ep)
	if err != nil {
		return fail(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return fail(err)
	}
	if resp.StatusCode/100 == 2 {
		return 200, raw, ""
	}
	if len(raw) == 0 {
		raw = []byte(`{"error":"FRM error"}`)
	}
	if resp.StatusCode == 503 { // e.g. FRM's 503 while a session loads
		return 503, raw, "HTTP 503"
	}
	return resp.StatusCode, raw, ""
}

// frmRaw: the endpoint's body; the last known answer while FRM is down, unless live (the history recorder: no fake
// samples).
func frmRaw(ep string, maxAge float64, live bool) ([]byte, error) {
	r := frm(ep, maxAge)
	if r.status != 200 {
		return nil, fmt.Errorf("%s: HTTP %d", ep, r.status)
	}
	if live && r.stale != 0 {
		return nil, fmt.Errorf("%s: FRM not answering", ep)
	}
	return r.body.Raw, nil
}

func frmJSON[T any](ep string, maxAge float64, live bool) (T, error) {
	var v T
	raw, err := frmRaw(ep, maxAge, live)
	if err != nil {
		return v, err
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		return v, fmt.Errorf("%s: %w", ep, err)
	}
	return v, nil
}

func frmList(ep string, maxAge float64) ([]Obj, error) { return frmJSON[[]Obj](ep, maxAge, false) }

func parseBlocked(s string) {
	for _, ep := range strings.Split(s, ",") {
		if ep = strings.TrimSpace(ep); ep != "" {
			blocked[ep] = true
		}
	}
}
