package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	jsPath   = regexp.MustCompile(`^/js/[a-z0-9-]+\.js$`)
	imgPath  = regexp.MustCompile(`^/img/(icons/)?[a-z0-9-]+\.png$`)
	reqLog   = log.New(os.Stderr, "", 0)
	noLogFor = []string{"/api/", "/hist/", "/sinks", "/hypertubes", "/update/status", "/live"} // polling would flood the console
)

const iconFallback = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="12" fill="#8993a4" fill-opacity=".12" stroke="#8993a4" stroke-width="1.5"/><text x="16" y="24" fill="#8993a4" font-family="Arial,sans-serif" font-size="23" font-weight="600" text-anchor="middle">?</text></svg>`

// wikiImages: image path (/img/x.png, /img/icons/x.png) -> its satisfactory.wiki.gg URL, from wiki-images.json (written
// by fetch-assets, even with --skip-images), so a picture that wasn't downloaded here redirects to the wiki instead of
// showing the question mark.
var wikiImages = map[string]string{}

func loadWikiImages() {
	raw, err := os.ReadFile(filepath.Join(root, "wiki-images.json"))
	if err != nil {
		log.Print(`note: wiki-images.json missing - run "ficsit-monitor fetch-assets" (or with --skip-images) so missing icons can redirect to the wiki`)
		return
	}
	m := map[string]string{}
	if err := json.Unmarshal(raw, &m); err != nil {
		log.Printf(`wiki-images.json couldn't be loaded (%v) - missing icons fall back to ?; run "ficsit-monitor fetch-assets" to rebuild it`, err)
		return
	}
	wikiImages = m
}

func init() {
	mime.AddExtensionType(".webp", "image/webp")
	mime.AddExtensionType(".js", "text/javascript; charset=utf-8")
	mime.AddExtensionType(".json", "application/json")
}

// statusWriter remembers the status for the request log.
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

// Unwrap: for live(), which takes over the connection
func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = 200
	}
	return w.ResponseWriter.Write(b)
}

func handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sw := &statusWriter{ResponseWriter: w}
		route(sw, r)
		quiet := false
		for _, p := range noLogFor {
			quiet = quiet || strings.HasPrefix(r.URL.Path, p)
		}
		if !quiet { // like Python's http.server: 127.0.0.1 - - [15/Dec/2026 14:20:00] "GET / HTTP/1.1" 200 -
			host, _, _ := net.SplitHostPort(r.RemoteAddr)
			reqLog.Printf("%s - - [%s] \"%s %s %s\" %d -", host, time.Now().Format("02/Jan/2006 15:04:05"), r.Method,
				r.URL.RequestURI(), r.Proto, sw.status)
		}
	})
}

func route(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path
	if r.Method == http.MethodPost {
		postUpdate(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		sendError(w, http.StatusNotImplemented)
		return
	}
	switch {
	case strings.HasPrefix(p, "/api/"):
		proxy(w, r, p[len("/api/"):])
	case p == "/live":
		live(w, r)
	case p == "/logistics":
		logistics(w, r)
	case p == "/sinks":
		serveCached(w, r, sinksCache)
	case p == "/hypertubes":
		serveCached(w, r, hyperCache)
	case p == "/hist/extractors":
		sendValue(w, r, hist.extractorsJSON())
	case p == "/hist/power" || p == "/hist/production" || p == "/hist/sink":
		mins := 60.0
		if v, err := strconv.Atoi(r.URL.Query().Get("mins")); err == nil {
			mins = float64(max(1, min(keepS/60, v)))
		}
		switch p {
		case "/hist/power":
			sendValue(w, r, hist.powerJSON(mins))
		case "/hist/production":
			sendValue(w, r, hist.prodJSON(mins))
		default:
			sendValue(w, r, hist.sinkJSON(mins))
		}
	case p == "/update/status":
		sendValue(w, r, upd.status(isLocal(r)))
	case strings.HasPrefix(p, "/map-tiles/"):
		serveMapTile(w, r, p)
	case p == "/" || p == "/index.html" || p == "/items.json" || jsPath.MatchString(p) || imgPath.MatchString(p):
		serveFile(w, r, p)
	default:
		sendError(w, http.StatusNotFound)
	}
}

func sendError(w http.ResponseWriter, code int) {
	h := w.Header()
	h.Set("Content-Type", "text/plain; charset=utf-8")
	h.Set("Cache-Control", "no-store") // never let the browser cache an error (e.g. an icon fetched later)
	w.WriteHeader(code)
	fmt.Fprintf(w, "%d %s\n", code, http.StatusText(code))
}

func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		v, params, _ := strings.Cut(part, ";")
		if !strings.EqualFold(strings.TrimSpace(v), "gzip") {
			continue
		}
		if q, ok := strings.CutPrefix(strings.TrimSpace(params), "q="); ok {
			f, err := strconv.ParseFloat(q, 64)
			return err == nil && f > 0
		}
		return true
	}
	return false
}

// sendBody: a JSON reply, gzipped when the client takes it.
func sendBody(w http.ResponseWriter, r *http.Request, status int, b *Body, headers map[string]string) {
	h := w.Header()
	for k, v := range headers {
		h.Set(k, v)
	}
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", "no-store")
	data := b.Raw
	if len(data) >= gzipMin {
		h.Add("Vary", "Accept-Encoding")
		if acceptsGzip(r) {
			h.Set("Content-Encoding", "gzip")
			data = b.Gzipped()
		}
	}
	h.Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		w.Write(data)
	}
}

func sendValue(w http.ResponseWriter, r *http.Request, v any) {
	b, err := marshal(v)
	if err != nil {
		sendBody(w, r, 500, newBody(jsonError(err.Error())), nil)
		return
	}
	sendBody(w, r, 200, newBody(b), nil)
}

func proxy(w http.ResponseWriter, r *http.Request, ep string) {
	if !allowed[ep] {
		sendError(w, http.StatusNotFound)
		return
	}
	maxAge := -1.0 // ?max_age=N: an older copy is fine (e.g. the Overview reusing what the history recorder fetched)
	if v, err := strconv.ParseFloat(r.URL.Query().Get("max_age"), 64); err == nil && !isNaN(v) {
		maxAge = min(60, v)
	}
	rep := frm(ep, maxAge)
	var headers map[string]string
	if rep.stale != 0 { // X-Stale: FRM isn't answering and this is what it last said (unix time); X-Down-Since: when it stopped
		down := frmDownSince()
		if down == 0 {
			down = rep.stale
		}
		headers = map[string]string{"X-Stale": fmt.Sprintf("%.0f", rep.stale), "X-Down-Since": fmt.Sprintf("%.0f", down)}
	}
	sendBody(w, r, rep.status, rep.body, headers)
}

func isNaN(v float64) bool { return v != v }

func logistics(w http.ResponseWriter, r *http.Request) {
	logi.Lock()
	if r.URL.Query().Has("bg") && r.URL.Query().Get("bg") == "1" {
		logi.bg = time.Now()
	} else {
		logi.fg = time.Now()
	}
	if logisticsDue() {
		wake(logi.wake)
	}
	b, t := logi.json, logi.t
	logi.Unlock()
	if b == nil {
		sendBody(w, r, 503, newBody([]byte(`{"error":"belts and pipes not ready yet"}`)), nil)
		return
	}
	sendBody(w, r, 200, b, map[string]string{"X-Age": strconv.Itoa(int(time.Since(t).Seconds()))})
}

func serveCached(w http.ResponseWriter, r *http.Request, c *cachedJSON) {
	b, err := c.get()
	if err != nil { // FRM down or loading
		sendBody(w, r, 502, newBody(jsonError(err.Error())), nil)
		return
	}
	sendBody(w, r, 200, b, nil)
}

// ---- static files -----------------------------------------------------------------------------------------
// Served from the monitor's folder (so edits to the page show up on reload, and the updater can replace them).
// Text files are kept gzipped in memory, keyed by size and modification time.

type staticEntry struct {
	mod  time.Time
	size int64
	gz   []byte
}

var (
	staticMu    sync.Mutex
	staticCache = map[string]*staticEntry{}
)

func serveFile(w http.ResponseWriter, r *http.Request, p string) {
	if p == "/" {
		p = "/index.html"
	}
	full := filepath.Join(root, filepath.FromSlash(strings.TrimPrefix(p, "/")))
	f, err := os.Open(full)
	if err != nil {
		if u := wikiImages[p]; u != "" && imgPath.MatchString(p) { // not fetched here: the wiki has it
			h := w.Header()
			h.Set("Location", u)
			h.Set("Cache-Control", "max-age=86400")
			h.Set("Content-Length", "0")
			w.WriteHeader(http.StatusFound)
			return
		}
		if imgPath.MatchString(p) {
			h := w.Header()
			h.Set("Content-Type", "image/svg+xml")
			h.Set("Cache-Control", "no-store")
			h.Set("Content-Length", strconv.Itoa(len(iconFallback)))
			w.WriteHeader(200)
			if r.Method != http.MethodHead {
				io.WriteString(w, iconFallback)
			}
			return
		}
		sendError(w, http.StatusNotFound)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.IsDir() {
		sendError(w, http.StatusNotFound)
		return
	}
	h := w.Header()
	if strings.HasPrefix(p, "/map-tiles/") || strings.HasPrefix(p, "/img/") {
		h.Set("Cache-Control", "max-age=86400")
	} else { // page, scripts, items.json: always revalidate so edits show up
		h.Set("Cache-Control", "no-cache")
	}
	ctype := mime.TypeByExtension(filepath.Ext(full))
	if ctype == "" {
		ctype = "application/octet-stream"
	}
	h.Set("Content-Type", ctype)
	text := strings.HasPrefix(ctype, "text/") || strings.HasPrefix(ctype, "application/json")
	if !text || st.Size() < gzipMin {
		http.ServeContent(w, r, "", st.ModTime(), f)
		return
	}
	h.Add("Vary", "Accept-Encoding")
	if !acceptsGzip(r) {
		http.ServeContent(w, r, "", st.ModTime(), f)
		return
	}
	staticMu.Lock()
	e := staticCache[full]
	staticMu.Unlock()
	if e == nil || !e.mod.Equal(st.ModTime()) || e.size != st.Size() {
		raw, err := io.ReadAll(f)
		if err != nil {
			sendError(w, http.StatusInternalServerError)
			return
		}
		e = &staticEntry{st.ModTime(), st.Size(), gzipBytes(raw)}
		staticMu.Lock()
		staticCache[full] = e
		staticMu.Unlock()
	}
	etag := fmt.Sprintf(`"%x-%x-gz"`, st.ModTime().UnixNano(), st.Size())
	h.Set("ETag", etag)
	h.Set("Last-Modified", st.ModTime().UTC().Format(http.TimeFormat))
	if inm := r.Header.Get("If-None-Match"); inm != "" && strings.Contains(inm, etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	if ims, err := http.ParseTime(r.Header.Get("If-Modified-Since")); err == nil && r.Header.Get("If-None-Match") == "" &&
		!st.ModTime().Truncate(time.Second).After(ims) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Encoding", "gzip")
	h.Set("Content-Length", strconv.Itoa(len(e.gz)))
	w.WriteHeader(200)
	if r.Method != http.MethodHead {
		w.Write(e.gz)
	}
}

// ---- updates ----------------------------------------------------------------------------------------------

func isLocal(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func postUpdate(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path
	if p != "/update" && p != "/update/check" {
		sendError(w, http.StatusNotFound)
		return
	}
	io.Copy(io.Discard, io.LimitReader(r.Body, 1<<16))
	// Only from this machine. The custom header can't be sent by another website's page without a CORS preflight
	// (which this server never allows), so a site you visit can't start one either.
	if !isLocal(r) {
		sendBody(w, r, 403, newBody([]byte(`{"error":"updates can only be started on the computer running the monitor"}`)), nil)
		return
	}
	if r.Header.Get("X-Ficsit-Update") != "1" {
		sendBody(w, r, 403, newBody([]byte(`{"error":"missing X-Ficsit-Update header"}`)), nil)
		return
	}
	if p == "/update/check" {
		upd.check()
		sendValue(w, r, upd.status(true))
		return
	}
	ok, reason := upd.startApply(false)
	code := 202
	if !ok {
		code = 409
	}
	var errv any
	if reason != "" {
		errv = reason
	}
	sendValue2(w, r, code, map[string]any{"started": ok, "error": errv})
}

func sendValue2(w http.ResponseWriter, r *http.Request, code int, v any) {
	b, _ := marshal(v)
	sendBody(w, r, code, newBody(b), nil)
}
