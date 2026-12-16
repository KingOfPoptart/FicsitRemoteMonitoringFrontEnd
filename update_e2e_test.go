package main

// End-to-end tests for the updater (updater.go + the /update routes).
//
// A fake GitHub API and a throwaway "upstream" git repo stand in for GitHub, so nothing touches the real repo, GitHub
// or a running monitor. Each test copy of the monitor runs as a real ficsit-monitor program on a free port, with FRM
// pointed at nothing. Release downloads are built from the upstream repo the way the GitHub Action builds them.
//
//	go test -run TestUpdate -v            # everything (a few minutes: it builds the program for each release)
//	FICSIT_TEST_KEEP=1 go test -run TestUpdate -v   # keep the temp folder with each server's console output
//
// Covers: git and zip copies; up to date / update available / release notes; click-to-update (POST /update) and
// --auto-update; the restart handing over to the new version; a broken release being undone; GitHub unreachable or
// rate-limited (console line only, site keeps working); copies that mustn't be updated (uncommitted changes, another
// branch, own commits); only this machine can start an update; files the repo doesn't ship stay untouched; a release
// whose download for this system isn't built yet; the last Python version updating itself to the Go one (through
// server.py, the launcher) and then on to the next Go release.

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const testRepo = "test/monitor"

func goTool() string {
	if p, err := exec.LookPath("go"); err == nil {
		return p
	}
	return filepath.Join(runtime.GOROOT(), "bin", "go")
}

func mustRun(t testing.TB, dir string, name string, args ...string) string {
	t.Helper()
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	hideWindow(cmd)
	var o, e bytes.Buffer
	cmd.Stdout, cmd.Stderr = &o, &e
	if err := cmd.Run(); err != nil {
		t.Fatalf("%s %s: %v\n%s", name, strings.Join(args, " "), err, e.String())
	}
	return strings.TrimSpace(o.String())
}

func tgit(t testing.TB, dir string, args ...string) string {
	t.Helper()
	return mustRun(t, dir, "git", args...)
}

func freePort(t testing.TB) int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

func fetch(method, url string, headers map[string]string, timeout time.Duration) (int, []byte, error) {
	req, _ := http.NewRequest(method, url, nil)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := (&http.Client{Timeout: timeout}).Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	return resp.StatusCode, b, err
}

func waitFor[T any](t testing.TB, timeout time.Duration, what string, f func() (T, bool)) T {
	t.Helper()
	end := time.Now().Add(timeout)
	var last T
	for time.Now().Before(end) {
		v, ok := f()
		if ok {
			return v
		}
		last = v
		time.Sleep(300 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s (last: %+v)", what, last)
	return last
}

// ---- fake GitHub ----------------------------------------------------------------------------------------------

type fakeRelease struct {
	Tag        string
	Body       string
	Draft      bool
	Prerelease bool
	NoAsset    bool // the GitHub Action hasn't built its downloads yet
}

type fakeGitHub struct {
	t        testing.TB
	up, tmp  string
	mu       sync.Mutex
	releases []*fakeRelease // newest first
	mode     string         // ok | ratelimit | error | garbage
	port     int
	url      string
	srv      *http.Server
	builds   map[string][]byte // release download per commit
}

func newFakeGitHub(t testing.TB, up, tmp string) *fakeGitHub {
	g := &fakeGitHub{t: t, up: up, tmp: tmp, mode: "ok", port: freePort(t), builds: map[string][]byte{}}
	g.url = fmt.Sprintf("http://127.0.0.1:%d", g.port)
	g.online()
	return g
}

func (g *fakeGitHub) online() {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", g.port))
	if err != nil {
		g.t.Fatal(err)
	}
	g.srv = &http.Server{Handler: http.HandlerFunc(g.serve)}
	go g.srv.Serve(ln)
}

func (g *fakeGitHub) offline() { g.srv.Close() } // nothing listening: connection refused, like no network

func (g *fakeGitHub) release(tag, body string) *fakeRelease {
	g.mu.Lock()
	defer g.mu.Unlock()
	r := &fakeRelease{Tag: tag, Body: body}
	g.releases = append([]*fakeRelease{r}, g.releases...)
	return r
}

func (g *fakeGitHub) drop(tag string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	var keep []*fakeRelease
	for _, r := range g.releases {
		if r.Tag != tag {
			keep = append(keep, r)
		}
	}
	g.releases = keep
}

func gitOut(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	hideWindow(cmd)
	b, err := cmd.Output()
	return strings.TrimSpace(string(b)), err
}

func (g *fakeGitHub) send(w http.ResponseWriter, code int, v any) {
	b, ok := v.([]byte)
	if !ok {
		b, _ = json.Marshal(v)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	w.Write(b)
}

func (g *fakeGitHub) serve(w http.ResponseWriter, r *http.Request) {
	if g.serveDownloads(w, r) {
		return
	}
	g.mu.Lock()
	mode := g.mode
	rels := append([]*fakeRelease(nil), g.releases...)
	g.mu.Unlock()
	switch mode {
	case "ratelimit":
		g.send(w, 403, map[string]string{"message": "API rate limit exceeded"})
		return
	case "error":
		g.send(w, 500, map[string]string{"message": "oops"})
		return
	case "garbage":
		w.Header().Set("Content-Type", "text/html")
		w.Write([]byte("<html>not json</html>"))
		return
	}
	rest, ok := strings.CutPrefix(r.URL.Path, "/repos/"+testRepo+"/")
	if !ok {
		g.send(w, 404, map[string]string{"message": "Not Found"})
		return
	}
	switch {
	case rest == "releases":
		out := []map[string]any{}
		for _, rel := range rels {
			assets := []map[string]string{}
			if !rel.NoAsset {
				assets = append(assets, map[string]string{"name": assetName, "browser_download_url": g.url + "/download/" + rel.Tag + "/" + assetName},
					map[string]string{"name": "ficsit-monitor-plan9-mips.zip", "browser_download_url": g.url + "/nope"})
			}
			out = append(out, map[string]any{"tag_name": rel.Tag, "name": "Release " + rel.Tag, "body": rel.Body, "draft": rel.Draft,
				"prerelease": rel.Prerelease, "html_url": "https://example.invalid/" + rel.Tag, "published_at": "2026-11-02T00:00:00Z",
				"zipball_url": g.url + "/repos/" + testRepo + "/zipball/" + rel.Tag, "assets": assets})
		}
		g.send(w, 200, out)
	case rest == "tags":
		out := []map[string]any{}
		tags, _ := gitOut(g.up, "tag", "--sort=-creatordate")
		for _, tg := range strings.Fields(tags) {
			sha, _ := gitOut(g.up, "rev-parse", tg+"^{commit}")
			out = append(out, map[string]any{"name": tg, "commit": map[string]string{"sha": sha}})
		}
		g.send(w, 200, out)
	case strings.HasPrefix(rest, "compare/"):
		a, b, _ := strings.Cut(strings.TrimPrefix(rest, "compare/"), "...")
		sa, err1 := gitOut(g.up, "rev-parse", a+"^{commit}")
		sb, err2 := gitOut(g.up, "rev-parse", b+"^{commit}")
		if err1 != nil || err2 != nil {
			g.send(w, 404, map[string]string{"message": "Not Found"})
			return
		}
		anc := func(x, y string) bool { _, err := gitOut(g.up, "merge-base", "--is-ancestor", x, y); return err == nil }
		status := "diverged"
		switch {
		case sa == sb:
			status = "identical"
		case anc(sa, sb):
			status = "ahead"
		case anc(sb, sa):
			status = "behind"
		}
		g.send(w, 200, map[string]string{"status": status})
	case strings.HasPrefix(rest, "zipball/"): // GitHub's "Source code (zip)": what the Python updater downloads
		tag := strings.TrimPrefix(rest, "zipball/")
		sha, _ := gitOut(g.up, "rev-parse", tag+"^{commit}")
		cmd := exec.Command("git", "archive", "--format=zip", "--prefix=test-monitor-"+sha[:7]+"/", tag)
		cmd.Dir = g.up
		hideWindow(cmd)
		data, _ := cmd.Output()
		w.Header().Set("Content-Type", "application/zip")
		w.Write(data)
	default:
		g.send(w, 404, map[string]string{"message": "Not Found"})
	}
}

// buildDownload: what the GitHub Action publishes for a release: the source (VERSION filled in) and the program.
func (g *fakeGitHub) buildDownload(tag string) ([]byte, error) {
	sha, err := gitOut(g.up, "rev-parse", tag+"^{commit}")
	if err != nil {
		return nil, err
	}
	g.mu.Lock()
	if b, ok := g.builds[sha]; ok {
		g.mu.Unlock()
		return b, nil
	}
	g.mu.Unlock()
	cmd := exec.Command("git", "archive", "--format=zip", tag)
	cmd.Dir = g.up
	hideWindow(cmd)
	src, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(g.tmp, "build-"+sha[:10])
	os.RemoveAll(dir)
	if err := unzipTo(src, dir, ""); err != nil {
		return nil, err
	}
	b := exec.Command(goTool(), "build", "-trimpath", "-o", binaryName, ".")
	b.Dir = dir
	b.Env = append(os.Environ(), "CGO_ENABLED=0")
	hideWindow(b)
	if out, err := b.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("go build %s: %v\n%s", tag, err, out)
	}
	exe, err := os.ReadFile(filepath.Join(dir, binaryName))
	if err != nil {
		return nil, err
	}
	zr, _ := zip.NewReader(bytes.NewReader(src), int64(len(src)))
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	prefix := strings.TrimSuffix(assetName, ".zip") + "/"
	for _, f := range zr.File {
		if strings.HasSuffix(f.Name, "/") {
			continue
		}
		rc, _ := f.Open()
		data, _ := io.ReadAll(rc)
		rc.Close()
		h := &zip.FileHeader{Name: prefix + f.Name, Method: zip.Deflate}
		h.SetMode(f.Mode())
		fw, _ := zw.CreateHeader(h)
		fw.Write(data)
	}
	h := &zip.FileHeader{Name: prefix + binaryName, Method: zip.Deflate}
	h.SetMode(0o755)
	fw, _ := zw.CreateHeader(h)
	fw.Write(exe)
	zw.Close()
	g.mu.Lock()
	g.builds[sha] = buf.Bytes()
	g.mu.Unlock()
	return buf.Bytes(), nil
}

func (g *fakeGitHub) serveDownloads(w http.ResponseWriter, r *http.Request) bool {
	rest, ok := strings.CutPrefix(r.URL.Path, "/download/")
	if !ok {
		return false
	}
	tag, name, _ := strings.Cut(rest, "/")
	if name != assetName {
		g.send(w, 404, map[string]string{"message": "Not Found"})
		return true
	}
	data, err := g.buildDownload(tag)
	if err != nil {
		g.send(w, 500, map[string]string{"message": err.Error()})
		return true
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Write(data)
	return true
}

func unzipTo(data []byte, dir, stripTop string) error {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return err
	}
	for _, f := range zr.File {
		name := f.Name
		if stripTop != "" {
			_, name, _ = strings.Cut(name, "/")
		}
		if name == "" || strings.HasSuffix(name, "/") {
			continue
		}
		p := filepath.Join(dir, filepath.FromSlash(name))
		os.MkdirAll(filepath.Dir(p), 0o755)
		rc, err := f.Open()
		if err != nil {
			return err
		}
		b, _ := io.ReadAll(rc)
		rc.Close()
		mode := f.Mode().Perm()
		if mode == 0 {
			mode = 0o644
		}
		if err := os.WriteFile(p, b, mode); err != nil {
			return err
		}
	}
	return nil
}

// ---- the world: upstream repo, fake GitHub, copies of the monitor ---------------------------------------------

type world struct {
	t       *testing.T
	tmp, up string
	gh      *fakeGitHub
	servers []*server
}

func copyTree(t testing.TB, src, dst string, rels []string) {
	for _, rel := range rels {
		s := filepath.Join(src, filepath.FromSlash(rel))
		if st, err := os.Stat(s); err != nil || !st.Mode().IsRegular() {
			continue
		}
		if err := copyFile(s, filepath.Join(dst, filepath.FromSlash(rel))); err != nil {
			t.Fatal(err)
		}
	}
}

func initRepo(t testing.TB, dir string) {
	tgit(t, dir, "init", "-q", "-b", "main")
	tgit(t, dir, "config", "user.email", "t@example.invalid")
	tgit(t, dir, "config", "user.name", "test")
	tgit(t, dir, "config", "core.autocrlf", "false")
}

// newWorld: this working copy's files as they are now (tracked + new, not ignored), as release v1.0.
func newWorld(t *testing.T) *world {
	src, _ := os.Getwd()
	tmp, err := os.MkdirTemp("", "ficsit-update-test-")
	if err != nil {
		t.Fatal(err)
	}
	tmp, _ = filepath.EvalSymlinks(tmp)
	w := &world{t: t, tmp: tmp, up: filepath.Join(tmp, "upstream")}
	os.MkdirAll(w.up, 0o755)
	copyTree(t, src, w.up, strings.Split(tgit(t, src, "ls-files", "-co", "--exclude-standard"), "\n"))
	os.MkdirAll(filepath.Join(w.up, "docs"), 0o755)
	os.WriteFile(filepath.Join(w.up, "docs", "old-note.txt"), []byte("dropped in v1.2\n"), 0o644)
	os.WriteFile(filepath.Join(w.up, "release.txt"), []byte("v1.0\n"), 0o644)
	initRepo(t, w.up)
	tgit(t, w.up, "add", "-A")
	tgit(t, w.up, "commit", "-q", "-m", "v1.0")
	tgit(t, w.up, "tag", "v1.0")
	w.startGitHub()
	w.gh.release("v1.0", "First release")
	return w
}

func (w *world) startGitHub() { w.gh = newFakeGitHub(w.t, w.up, w.tmp) }

// publish: commit a change upstream, tag it and publish a release.
func (w *world) publish(tag, body string, change func(up string)) *fakeRelease {
	os.WriteFile(filepath.Join(w.up, "release.txt"), []byte(tag+"\n"), 0o644)
	if change != nil {
		change(w.up)
	}
	tgit(w.t, w.up, "add", "-A")
	tgit(w.t, w.up, "commit", "-q", "-m", tag)
	tgit(w.t, w.up, "tag", tag)
	return w.gh.release(tag, body)
}

func (w *world) unpublish(tag, resetTo string) { // pull a broken release (as you would on GitHub)
	w.gh.drop(tag)
	tgit(w.t, w.up, "tag", "-d", tag)
	tgit(w.t, w.up, "reset", "-q", "--hard", resetTo)
}

func buildIn(t testing.TB, dir string) {
	t.Helper()
	b := exec.Command(goTool(), "build", "-trimpath", "-o", binaryName, ".")
	b.Dir = dir
	b.Env = append(os.Environ(), "CGO_ENABLED=0")
	hideWindow(b)
	if out, err := b.CombinedOutput(); err != nil {
		t.Fatalf("go build in %s: %v\n%s", dir, err, out)
	}
}

func (w *world) gitCopy(name, tag string) string {
	d := filepath.Join(w.tmp, name)
	tgit(w.t, w.tmp, "clone", "-q", w.up, name)
	tgit(w.t, d, "config", "core.autocrlf", "false")
	tgit(w.t, d, "reset", "-q", "--hard", tag)
	buildIn(w.t, d)
	return d
}

func (w *world) zipCopy(name, tag string) string {
	d := filepath.Join(w.tmp, name)
	data, err := w.gh.buildDownload(tag)
	if err != nil {
		w.t.Fatal(err)
	}
	if err := unzipTo(data, d, "top"); err != nil {
		w.t.Fatal(err)
	}
	return d
}

type server struct {
	w        *world
	copy     string
	port     int
	url      string
	log      string
	logf     *os.File
	proc     *exec.Cmd
	exited   chan struct{}
	mu       sync.Mutex
	pids     map[int]bool
	exitCode int
}

func (w *world) env(firstCheck float64) []string {
	env := []string{}
	for _, e := range os.Environ() {
		if !strings.HasPrefix(strings.ToUpper(e), "FICSIT_") {
			env = append(env, e)
		}
	}
	return append(env, "FICSIT_UPDATE_REPO="+testRepo, "FICSIT_UPDATE_API="+w.gh.url, "FICSIT_UPDATE_GIT="+w.up,
		"FICSIT_UPDATE_FIRST_CHECK_S="+strconv.FormatFloat(firstCheck, 'f', -1, 64),
		"FICSIT_SHORTCUT_DIRS="+filepath.Join(w.tmp, "shortcuts"),
		"PATH="+filepath.Dir(goTool())+string(os.PathListSeparator)+os.Getenv("PATH"), "PYTHONUNBUFFERED=1")
}

// serve starts a copy (its program, or with python: its server.py) and waits for it to answer.
func (w *world) serve(copyDir string, args []string, host string, firstCheck float64, python string) *server {
	s := &server{w: w, copy: copyDir, port: freePort(w.t), pids: map[int]bool{}, exited: make(chan struct{})}
	s.url = fmt.Sprintf("http://127.0.0.1:%d", s.port)
	s.log = filepath.Join(w.tmp, fmt.Sprintf("%s-%d.log", filepath.Base(copyDir), s.port))
	s.logf, _ = os.OpenFile(s.log, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	all := append([]string{"--port", strconv.Itoa(s.port), "--host", host, "--frm", "http://127.0.0.1:9"}, args...)
	if python != "" {
		s.proc = exec.Command(python, append([]string{filepath.Join(copyDir, "server.py")}, all...)...)
	} else {
		s.proc = exec.Command(filepath.Join(copyDir, binaryName), all...)
	}
	s.proc.Dir, s.proc.Env = copyDir, w.env(firstCheck)
	s.proc.Stdout, s.proc.Stderr = s.logf, s.logf
	if err := s.proc.Start(); err != nil {
		w.t.Fatal(err)
	}
	s.pids[s.proc.Process.Pid] = true
	go func() { s.proc.Wait(); s.exitCode = s.proc.ProcessState.ExitCode(); close(s.exited) }()
	w.servers = append(w.servers, s)
	waitFor(w.t, 60*time.Second, filepath.Base(copyDir)+" server to start", func() (error, bool) {
		_, err := s.status()
		return err, err == nil
	})
	return s
}

type status struct {
	Mode      string        `json:"mode"`
	Version   string        `json:"version"`
	Commit    string        `json:"commit"`
	Latest    *string       `json:"latest"`
	Available bool          `json:"available"`
	Blocked   *string       `json:"blocked"`
	Notes     []releaseNote `json:"notes"`
	Error     *string       `json:"error"`
	State     string        `json:"state"`
	Message   string        `json:"message"`
	Boot      string        `json:"boot"`
	PID       int           `json:"pid"`
	CanApply  bool          `json:"canApply"`
	Auto      bool          `json:"auto"`
	Server    string        `json:"server"`
}

func (s *server) status() (status, error) {
	var st status
	code, b, err := fetch("GET", s.url+"/update/status", nil, 3*time.Second)
	if err != nil {
		return st, err
	}
	if code != 200 {
		return st, fmt.Errorf("HTTP %d", code)
	}
	if err := json.Unmarshal(b, &st); err != nil {
		return st, err
	}
	s.mu.Lock()
	s.pids[st.PID] = true
	s.mu.Unlock()
	return st, nil
}

func (s *server) mustStatus() status {
	s.w.t.Helper()
	st, err := s.status()
	if err != nil {
		s.w.t.Fatal(err)
	}
	return st
}

func (s *server) post(path string, header bool) (int, map[string]any) {
	h := map[string]string{}
	if header {
		h["X-Ficsit-Update"] = "1"
	}
	code, b, err := fetch("POST", s.url+path, h, 60*time.Second)
	if err != nil {
		s.w.t.Fatal(err)
	}
	var m map[string]any
	json.Unmarshal(b, &m)
	return code, m
}

func (s *server) check() status {
	s.w.t.Helper()
	code, m := s.post("/update/check", true)
	if code != 200 {
		s.w.t.Fatalf("check: %d %v", code, m)
	}
	return s.mustStatus()
}

func (s *server) pageOK() bool {
	code, b, err := fetch("GET", s.url+"/", nil, 5*time.Second)
	return err == nil && code == 200 && bytes.Contains(b, []byte("FICSIT"))
}

func (s *server) output() string {
	b, _ := os.ReadFile(s.log)
	return string(b)
}

func killPID(pid int) {
	if p, err := os.FindProcess(pid); err == nil {
		p.Kill()
	}
}

// kill: an update restarts the server as a new process (and --auto-update can do it again at any time), so keep
// stopping whatever answers on this port until nothing does.
func (s *server) kill() {
	for i := 0; i < 20; i++ {
		s.mu.Lock()
		for pid := range s.pids {
			killPID(pid)
		}
		s.mu.Unlock()
		time.Sleep(300 * time.Millisecond)
		if _, err := s.status(); err != nil {
			break
		}
	}
	s.logf.Close()
}

// leftovers: PIDs of processes still running from this test's temp folder (servers restarted by an update included).
func (w *world) leftovers() []int {
	var out []byte
	if runtime.GOOS == "windows" {
		cmd := exec.Command("powershell", "-NoProfile", "-Command",
			"Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -and $_.CommandLine.Contains($env:T)) -or ($_.ExecutablePath -and $_.ExecutablePath.Contains($env:T)) } | ForEach-Object { $_.ProcessId }")
		cmd.Env = append(os.Environ(), "T="+filepath.Base(w.tmp))
		hideWindow(cmd)
		out, _ = cmd.Output()
	} else {
		out, _ = exec.Command("pgrep", "-f", filepath.Base(w.tmp)).Output()
	}
	var pids []int
	for _, f := range strings.Fields(string(out)) {
		if n, err := strconv.Atoi(f); err == nil && n != os.Getpid() {
			pids = append(pids, n)
		}
	}
	return pids
}

func (w *world) close() {
	for _, s := range w.servers {
		s.kill()
	}
	for i := 0; i < 3; i++ { // anything that slipped through
		pids := w.leftovers()
		if len(pids) == 0 {
			break
		}
		for _, p := range pids {
			killPID(p)
		}
		time.Sleep(time.Second)
	}
	w.gh.srv.Close()
	if os.Getenv("FICSIT_TEST_KEEP") != "" || w.t.Failed() {
		w.t.Logf("temp folder: %s", w.tmp)
		return
	}
	for i := 0; i < 10 && os.RemoveAll(w.tmp) != nil; i++ {
		time.Sleep(500 * time.Millisecond)
	}
}

func readFile(t testing.TB, p string) string {
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }

func waitUpdated(t *testing.T, s *server, oldBoot, version string) status {
	t.Helper()
	st := waitFor(t, 120*time.Second, "the new server ("+version+")", func() (status, bool) {
		st, err := s.status()
		return st, err == nil && st.Boot != oldBoot && st.State == "idle"
	})
	if st.Version != version {
		t.Fatalf("version %q, want %q", st.Version, version)
	}
	return st
}

func waitFailed(t *testing.T, s *server, what string) status {
	t.Helper()
	return waitFor(t, 120*time.Second, what, func() (status, bool) {
		st, err := s.status()
		return st, err == nil && st.State == "failed"
	})
}

func check(t *testing.T, ok bool, format string, args ...any) {
	t.Helper()
	if !ok {
		t.Fatalf(format, args...)
	}
}

// broken: a release whose program stops at once (exit code 3).
func broken(up string) {
	p := filepath.Join(up, "main.go")
	b, _ := os.ReadFile(p)
	os.WriteFile(p, bytes.Replace(b, []byte("func main() {\n"), []byte("func main() {\n\tos.Exit(3)\n"), 1), 0o644)
}

// ---- the tests ----------------------------------------------------------------------------------------------------

func TestUpdate(t *testing.T) {
	if testing.Short() {
		t.Skip("end-to-end: builds the program several times")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("needs git")
	}
	w := newWorld(t)
	defer w.close()
	steps := []struct {
		name string
		f    func(*testing.T, *world)
	}{
		{"git_up_to_date", testGitUpToDate}, {"git_update_flow", testGitUpdateFlow}, {"git_own_commits", testGitOwnCommits},
		{"github_unreachable", testGitHubUnreachable}, {"git_broken_release_rolls_back", testGitBrokenRelease},
		{"zip_auto_update", testZipAutoUpdate}, {"zip_update_and_rollback", testZipUpdateAndRollback},
		{"zip_download_not_built_yet", testZipNotBuiltYet}, {"only_this_machine", testOnlyThisMachine},
		{"port_in_use", testPortInUse}, {"no_leftovers", testNoLeftovers},
	}
	for _, s := range steps {
		if !t.Run(s.name, func(t *testing.T) { w.t = t; s.f(t, w) }) {
			w.t = t
			return // the steps build on each other's releases
		}
	}
	w.t = t
}

func testGitUpToDate(t *testing.T, w *world) {
	c := w.gitCopy("git-current", "v1.0")
	s := w.serve(c, nil, "127.0.0.1", 3600, "")
	st := s.check()
	check(t, st.Mode == "git" && st.Version == "v1.0" && st.Latest != nil && *st.Latest == "v1.0", "%+v", st)
	check(t, !st.Available && st.Error == nil, "%+v", st)
	check(t, st.Server == "go", "server %q", st.Server)
	r := w.gh.release("v9.9", "a draft") // drafts and pre-releases never count
	r.Draft = true
	r = w.gh.release("v9.8", "a pre-release")
	r.Prerelease = true
	st = s.check()
	check(t, !st.Available && *st.Latest == "v1.0", "%+v", st)
	w.gh.drop("v9.9")
	w.gh.drop("v9.8")
}

func testGitUpdateFlow(t *testing.T, w *world) {
	c := w.gitCopy("git-main", "v1.0")
	os.MkdirAll(filepath.Join(c, "map-tiles", "1", "0"), 0o755) // files the repo doesn't ship
	os.WriteFile(filepath.Join(c, "map-tiles", "1", "0", "0.webp"), []byte("map tile"), 0o644)
	os.MkdirAll(filepath.Join(c, "img"), 0o755)
	os.WriteFile(filepath.Join(c, "img", "x.png"), []byte("icon"), 0o644)
	os.WriteFile(filepath.Join(c, "history.json"), []byte(`{"session": null, "power": [], "prod": [], "sink": []}`), 0o644)
	s := w.serve(c, nil, "127.0.0.1", 3600, "")
	w.publish("v1.1", "Faster maps\n- thing one", func(up string) {
		os.WriteFile(filepath.Join(up, "js", "added.js"), []byte("// new in v1.1\n"), 0o644)
	})
	st := s.check()
	check(t, st.Available && *st.Latest == "v1.1" && st.Blocked == nil, "%+v", st)
	check(t, len(st.Notes) == 1 && st.Notes[0].Tag == "v1.1" && strings.Contains(st.Notes[0].Body, "Faster maps"), "%+v", st.Notes)
	check(t, strings.Contains(s.output(), "v1.1 is out"), "no 'v1.1 is out' line:\n%s", s.output())

	// needs the header (another website's page can't send it)
	code, j := s.post("/update", false)
	check(t, code == 403, "%d %v", code, j)

	// uncommitted changes: left alone
	readme := filepath.Join(c, "README.md")
	os.WriteFile(readme, []byte(readFile(t, readme)+"local edit\n"), 0o644)
	st = s.check()
	check(t, st.Available && st.Blocked != nil && strings.Contains(*st.Blocked, "uncommitted"), "%+v", st)
	code, j = s.post("/update", true)
	check(t, code == 409 && strings.Contains(fmt.Sprint(j["error"]), "uncommitted"), "%d %v", code, j)
	tgit(t, c, "checkout", "-q", "--", "README.md")

	// another branch: left alone
	tgit(t, c, "switch", "-q", "-c", "feature")
	st = s.check()
	check(t, st.Blocked != nil && strings.Contains(*st.Blocked, "branch feature"), "%+v", st)
	tgit(t, c, "switch", "-q", "main")
	tgit(t, c, "branch", "-q", "-D", "feature")

	// untracked files are fine
	os.WriteFile(filepath.Join(c, "scratch.txt"), []byte("mine"), 0o644)
	st = s.check()
	check(t, st.Available && st.Blocked == nil, "%+v", st)

	old := st.Boot
	code, j = s.post("/update", true)
	check(t, code == 202 && j["started"] == true, "%d %v", code, j)
	st = waitUpdated(t, s, old, "v1.1")
	check(t, !st.Available, "%+v", st)
	check(t, strings.TrimSpace(readFile(t, filepath.Join(c, "release.txt"))) == "v1.1" && fileExists(filepath.Join(c, "js", "added.js")), "files not updated")
	check(t, tgit(t, c, "rev-parse", "HEAD") == tgit(t, w.up, "rev-parse", "v1.1^{commit}"), "HEAD isn't v1.1")
	check(t, tgit(t, c, "symbolic-ref", "--short", "HEAD") == "main", "not on main")
	check(t, readFile(t, filepath.Join(c, "map-tiles", "1", "0", "0.webp")) == "map tile" && readFile(t, filepath.Join(c, "img", "x.png")) == "icon", "unshipped files touched")
	check(t, readFile(t, filepath.Join(c, "scratch.txt")) == "mine", "untracked file touched")
	check(t, fileExists(filepath.Join(c, "laststate.json.gz")), "state wasn't saved before the restart")
	check(t, tgit(t, c, "status", "--porcelain", "--untracked-files=no") == "", "copy not clean after the update")
	select { // the old server exited
	case <-s.exited:
	case <-time.After(10 * time.Second):
		t.Fatal("the old server didn't exit")
	}
	check(t, s.exitCode == 0, "old server exit code %d", s.exitCode)
	check(t, s.pageOK(), "page broken after the update")
	check(t, strings.Contains(s.output(), "took over"), "no 'took over' line:\n%s", s.output())
	waitFor(t, 30*time.Second, "the old program to be cleaned up", func() ([]string, bool) {
		m, _ := filepath.Glob(filepath.Join(c, binaryName+".old*"))
		return m, len(m) == 0
	})
}

func testGitOwnCommits(t *testing.T, w *world) {
	c := w.gitCopy("git-ahead", "v1.0")
	tgit(t, c, "config", "user.email", "t@example.invalid")
	tgit(t, c, "config", "user.name", "test")
	os.WriteFile(filepath.Join(c, "mine.txt"), []byte("local work"), 0o644)
	tgit(t, c, "add", "mine.txt")
	tgit(t, c, "commit", "-q", "-m", "local work")
	s := w.serve(c, nil, "127.0.0.1", 3600, "")
	st := s.check()
	check(t, st.Available && st.Blocked != nil && strings.Contains(*st.Blocked, "own commits"), "%+v", st)
	// a working copy ahead of the latest release (a developer's): nothing to do
	c2 := w.gitCopy("git-dev", "v1.1")
	tgit(t, c2, "config", "user.email", "t@example.invalid")
	tgit(t, c2, "config", "user.name", "test")
	os.WriteFile(filepath.Join(c2, "mine.txt"), []byte("next release"), 0o644)
	tgit(t, c2, "add", "mine.txt")
	tgit(t, c2, "commit", "-q", "-m", "work")
	st = w.serve(c2, nil, "127.0.0.1", 3600, "").check()
	check(t, !st.Available && st.Blocked == nil, "%+v", st)
}

func testGitHubUnreachable(t *testing.T, w *world) {
	c := w.gitCopy("git-offline", "v1.0")
	s := w.serve(c, nil, "127.0.0.1", 3600, "")
	for _, m := range []struct{ mode, words string }{{"offline", "can't reach GitHub"}, {"ratelimit", "HTTP 403"},
		{"error", "HTTP 500"}, {"garbage", "unexpected"}} {
		if m.mode == "offline" {
			w.gh.offline()
		} else {
			w.gh.mu.Lock()
			w.gh.mode = m.mode
			w.gh.mu.Unlock()
		}
		st := s.check()
		check(t, st.Error != nil && strings.Contains(*st.Error, m.words), "%s: %+v", m.mode, st.Error)
		check(t, st.State == "idle", "%+v", st)
		check(t, s.pageOK(), "page broke while GitHub was unreachable")
		code, _, _ := fetch("GET", s.url+"/js/update.js", nil, 5*time.Second)
		check(t, code == 200, "update.js %d", code)
		check(t, strings.Contains(s.output(), "[update] check failed: "+*st.Error), "no console line:\n%s", s.output())
		code, j := s.post("/update", true) // nothing known to update to
		check(t, code == 409, "%d %v", code, j)
		if m.mode == "offline" {
			w.gh.online()
		}
		w.gh.mu.Lock()
		w.gh.mode = "ok"
		w.gh.mu.Unlock()
	}
	st := s.check() // back online: the error clears
	check(t, st.Error == nil && st.Available, "%+v", st)
}

func testGitBrokenRelease(t *testing.T, w *world) {
	c := w.gitCopy("git-rollback", "v1.1")
	s := w.serve(c, nil, "127.0.0.1", 3600, "")
	w.publish("v1.3", "broken", broken)
	st := s.check()
	check(t, st.Available && *st.Latest == "v1.3", "%+v", st)
	boot := st.Boot
	code, j := s.post("/update", true)
	check(t, code == 202, "%d %v", code, j)
	st = waitFailed(t, s, "the update to fail")
	check(t, st.Boot == boot, "a different server answered")
	check(t, strings.Contains(st.Message, "went back") && strings.Contains(st.Message, "exit code 3"), "%s", st.Message)
	check(t, tgit(t, c, "rev-parse", "HEAD") == tgit(t, w.up, "rev-parse", "v1.1^{commit}"), "HEAD isn't back on v1.1")
	check(t, strings.TrimSpace(readFile(t, filepath.Join(c, "release.txt"))) == "v1.1", "files not back")
	check(t, tgit(t, c, "status", "--porcelain", "--untracked-files=no") == "", "copy not clean")
	check(t, s.pageOK(), "page broken")
	select {
	case <-s.exited:
		t.Fatal("the old server stopped")
	default:
	}
	// the program is the old one again: a restart still works
	s.kill()
	s2 := w.serve(c, nil, "127.0.0.1", 3600, "")
	check(t, s2.mustStatus().Version == "v1.1", "program after the rollback isn't v1.1")
	w.unpublish("v1.3", "v1.1")
}

func testZipAutoUpdate(t *testing.T, w *world) {
	c := w.zipCopy("zip-auto", "v1.0")
	check(t, strings.TrimSpace(readFile(t, filepath.Join(c, "VERSION"))) == tgit(t, w.up, "rev-parse", "v1.0^{commit}"), "export-subst didn't fill VERSION")
	os.MkdirAll(filepath.Join(c, "map-tiles", "1", "0"), 0o755)
	os.WriteFile(filepath.Join(c, "map-tiles", "1", "0", "0.webp"), []byte("map tile"), 0o644)
	os.WriteFile(filepath.Join(c, "history.json"), []byte(`{"session": null, "power": [], "prod": [], "sink": []}`), 0o644)
	s := w.serve(c, []string{"--auto-update"}, "127.0.0.1", 1, "")
	st := waitUpdated(t, s, s.mustStatus().Boot, "v1.1") // nobody clicked anything
	check(t, st.Mode == "zip" && st.Auto && !st.Available, "%+v", st)
	check(t, strings.TrimSpace(readFile(t, filepath.Join(c, "release.txt"))) == "v1.1" && fileExists(filepath.Join(c, "js", "added.js")), "files not updated")
	check(t, readFile(t, filepath.Join(c, "map-tiles", "1", "0", "0.webp")) == "map tile", "map tiles touched")
	check(t, fileExists(filepath.Join(c, ".update-files")) && fileExists(filepath.Join(c, "docs", "old-note.txt")), "manifest / old note")
	check(t, strings.Contains(s.output(), "auto-updating"), "no auto-updating line")
}

func testZipUpdateAndRollback(t *testing.T, w *world) {
	c := w.zipCopy("zip-main", "v1.1")
	s := w.serve(c, nil, "127.0.0.1", 3600, "")
	// v1.2 drops a file. A zip copy that never updated has no list of the files it got, so it can't know to remove
	// it yet; the next release after that can.
	st := s.check()
	check(t, !st.Available && st.Version == "v1.1", "%+v", st)
	w.publish("v1.2", "Drops old-note", func(up string) { os.Remove(filepath.Join(up, "docs", "old-note.txt")) })
	st = s.check()
	check(t, st.Available && *st.Latest == "v1.2", "%+v", st)
	code, j := s.post("/update", true)
	check(t, code == 202, "%d %v", code, j)
	waitUpdated(t, s, st.Boot, "v1.2")
	check(t, strings.TrimSpace(readFile(t, filepath.Join(c, "release.txt"))) == "v1.2", "not v1.2")
	check(t, fileExists(filepath.Join(c, ".update-files")), "no manifest")
	check(t, fileExists(filepath.Join(c, "docs", "old-note.txt")), "no file list before this update: nothing is removed")
	w.publish("v1.2.1", "Drops another", func(up string) { os.Remove(filepath.Join(up, "js", "added.js")) })
	st = s.check()
	code, j = s.post("/update", true)
	check(t, code == 202, "%d %v", code, j)
	waitUpdated(t, s, st.Boot, "v1.2.1")
	check(t, !fileExists(filepath.Join(c, "js", "added.js")), "a file the release dropped wasn't removed")
	check(t, fileExists(filepath.Join(c, "docs", "old-note.txt")), "only files the last update wrote may be removed")

	// a broken release: undone, files back as they were
	before := map[string]string{}
	for _, f := range []string{"main.go", "release.txt", "VERSION", binaryName} {
		before[f] = readFile(t, filepath.Join(c, f))
	}
	w.publish("v1.3", "broken", broken)
	st = s.check()
	boot := st.Boot
	code, _ = s.post("/update", true)
	check(t, code == 202, "%d", code)
	st = waitFailed(t, s, "the zip update to fail")
	check(t, st.Boot == boot && strings.Contains(st.Message, "went back"), "%+v", st)
	for f, b := range before {
		check(t, readFile(t, filepath.Join(c, f)) == b, "%s wasn't restored", f)
	}
	check(t, !fileExists(filepath.Join(c, "js", "added.js")), "added.js came back")
	check(t, s.pageOK() && st.Version == "v1.2.1", "%+v", st)
	w.unpublish("v1.3", "v1.2.1")
}

func testZipNotBuiltYet(t *testing.T, w *world) {
	c := w.zipCopy("zip-pending", "v1.2.1")
	s := w.serve(c, nil, "127.0.0.1", 3600, "")
	r := w.publish("v1.4", "Still building", nil)
	r.NoAsset = true
	st := s.check()
	check(t, !st.Available && *st.Latest == "v1.2.1" && st.Error == nil, "offered a release with no download: %+v", st)
	check(t, strings.Contains(s.output(), "v1.4 has no download for "+platform), "no 'no download yet' line:\n%s", s.output())
	r.NoAsset = false // the Action has finished
	st = s.check()
	check(t, st.Available && *st.Latest == "v1.4", "%+v", st)
}

func testOnlyThisMachine(t *testing.T, w *world) {
	conn, err := net.Dial("udp", "10.255.255.255:1") // this machine's LAN address (no packets are sent)
	if err != nil {
		t.Skip("no LAN address")
	}
	lan := conn.LocalAddr().(*net.UDPAddr).IP.String()
	conn.Close()
	if strings.HasPrefix(lan, "127.") {
		t.Skip("no LAN address")
	}
	c := w.gitCopy("git-lan", "v1.0")
	s := w.serve(c, nil, "0.0.0.0", 3600, "")
	code, b, err := fetch("POST", fmt.Sprintf("http://%s:%d/update/check", lan, s.port), map[string]string{"X-Ficsit-Update": "1"}, 10*time.Second)
	check(t, err == nil && code == 403 && bytes.Contains(b, []byte("computer running")), "%d %s %v", code, b, err)
	code, b, _ = fetch("GET", fmt.Sprintf("http://%s:%d/update/status", lan, s.port), nil, 10*time.Second)
	var st status
	json.Unmarshal(b, &st)
	check(t, code == 200 && !st.CanApply, "%d %s", code, b)
	check(t, s.mustStatus().CanApply, "loopback can't apply")
}

func testPortInUse(t *testing.T, w *world) {
	// a second copy on a port that's taken must fail, not quietly share it
	c := w.gitCopy("git-port", "v1.0")
	s := w.serve(c, nil, "127.0.0.1", 3600, "")
	cmd := exec.Command(filepath.Join(c, binaryName), "--port", strconv.Itoa(s.port), "--no-update-check", "--frm", "http://127.0.0.1:9")
	cmd.Dir = c
	var e bytes.Buffer
	cmd.Stderr = &e
	err := cmd.Run()
	check(t, err != nil && strings.Contains(e.String(), "in use"), "second copy: %v %s", err, e.String())
	check(t, s.pageOK(), "first copy broken")
}

func testNoLeftovers(t *testing.T, w *world) {
	for _, s := range w.servers {
		s.kill()
	}
	w.servers = nil
	time.Sleep(time.Second)
	check(t, len(w.leftovers()) == 0, "servers still running after being stopped: %v", w.leftovers())
}

// TestUpdateFromPython: a copy of the last Python version (v1.4.1, from this repo's history) updates itself to the
// Go version with its own updater: it copies the release's source over itself and starts `python server.py`, which
// is now the launcher: it downloads the program and starts it, and the Go server takes over. Then the Go updater
// takes it on to the next release. Needs Python and the v1.4.1 tag (FICSIT_TEST_PY_REF to use another).
func TestUpdateFromPython(t *testing.T) {
	if testing.Short() {
		t.Skip("end-to-end")
	}
	python := ""
	for _, p := range []string{"python3", "python", "py"} {
		if path, err := exec.LookPath(p); err == nil {
			python = path
			break
		}
	}
	if python == "" {
		t.Skip("needs Python")
	}
	src, _ := os.Getwd()
	ref := envOr("FICSIT_TEST_PY_REF", "v1.4.1")
	if _, err := gitOut(src, "rev-parse", ref+"^{commit}"); err != nil {
		t.Skipf("no %s in this repo", ref)
	}
	tmp, _ := os.MkdirTemp("", "ficsit-update-py-")
	tmp, _ = filepath.EvalSymlinks(tmp)
	w := &world{t: t, tmp: tmp, up: filepath.Join(tmp, "upstream")}
	os.MkdirAll(w.up, 0o755)
	// upstream: the Python version as v1.4.1, then this working copy as v2.0.0
	cmd := exec.Command("git", "archive", "--format=zip", ref)
	cmd.Dir = src
	data, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	unzipTo(data, w.up, "")
	// git archive filled VERSION in with the real v1.4.1 commit: put the placeholder back for this repo's own archives
	os.WriteFile(filepath.Join(w.up, "VERSION"), []byte("$Format:%H$\n"), 0o644)
	initRepo(t, w.up)
	tgit(t, w.up, "add", "-A")
	tgit(t, w.up, "commit", "-q", "-m", "python")
	tgit(t, w.up, "tag", "v1.4.1")
	w.startGitHub()
	defer w.close()
	r := w.gh.release("v1.4.1", "The last Python version")
	r.NoAsset = true
	files := strings.Split(tgit(t, src, "ls-files", "-co", "--exclude-standard"), "\n")
	for _, f := range strings.Split(tgit(t, w.up, "ls-files"), "\n") { // the Go version drops the Python updater etc.
		os.Remove(filepath.Join(w.up, filepath.FromSlash(f)))
	}
	copyTree(t, src, w.up, files)
	tgit(t, w.up, "add", "-A")
	tgit(t, w.up, "commit", "-q", "-m", "go")
	tgit(t, w.up, "tag", "v2.0.0")
	w.gh.release("v2.0.0", "Now a Go program")

	steps := []struct {
		name string
		f    func(*testing.T, *world, string)
	}{{"zip_click_then_go_update", testPyZipClick}, {"zip_auto_then_go_auto", testPyZipAuto}, {"git_then_go_git", testPyGit}}
	for _, st := range steps {
		if !t.Run(st.name, func(t *testing.T) { w.t = t; st.f(t, w, python) }) {
			w.t = t
			return
		}
	}
	w.t = t
}

// pyCopy: the Python copy, as the "Source code (zip)" download of v1.4.1, with history and a map
func pyCopy(t *testing.T, w *world, name string) string {
	c := filepath.Join(w.tmp, name)
	cmd := exec.Command("git", "archive", "--format=zip", "--prefix=x/", "v1.4.1")
	cmd.Dir = w.up
	data, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	unzipTo(data, c, "x")
	addUserFiles(c)
	return c
}

func addUserFiles(c string) {
	os.WriteFile(filepath.Join(c, "map.avif"), []byte("game art"), 0o644)
	hist := `{"session":"Test","power":[[` + strconv.FormatInt(time.Now().Unix()-60, 10) + `,{"0":[1,2,3,4,5,6,7,0,9]}]],"prod":[],"sink":[]}`
	os.WriteFile(filepath.Join(c, "history.json"), []byte(hist), 0o644)
}

// goTookOver: the Go server answers now, on version, with the user's files intact
func goTookOver(t *testing.T, s *server, st status, c, mode string) {
	t.Helper()
	check(t, st.Server == "go" && st.Mode == mode, "the Go server didn't take over: %+v", st)
	check(t, fileExists(filepath.Join(c, binaryName)), "no program in the folder")
	check(t, readFile(t, filepath.Join(c, "map.avif")) == "game art", "map.avif touched")
	code, b, _ := fetch("GET", s.url+"/hist/power?mins=60", nil, 5*time.Second)
	check(t, code == 200 && bytes.Contains(b, []byte(`"Test"`)), "history lost: %s", b)
	check(t, s.pageOK(), "page broken")
}

func testPyZipClick(t *testing.T, w *world, python string) {
	c := pyCopy(t, w, "py-zip")
	lnk := filepath.Join(w.tmp, "shortcuts", "Programs", "FICSIT Monitor.lnk")
	if runtime.GOOS == "windows" { // like the Start menu shortcut the setup instructions made
		makeShortcut(t, lnk, python, `"`+filepath.Join(c, "server.py")+`" --auto-update`, c)
	}
	s := w.serve(c, nil, "127.0.0.1", 3600, python)
	st := s.check()
	check(t, st.Server == "" && st.Mode == "zip" && st.Version == "v1.4.1", "not the Python server on v1.4.1: %+v", st)
	check(t, st.Available && *st.Latest == "v2.0.0", "%+v", st)
	code, j := s.post("/update", true)
	check(t, code == 202, "%d %v", code, j)
	st = waitUpdated(t, s, st.Boot, "v2.0.0")
	goTookOver(t, s, st, c, "zip")
	pyGone(t, c, true)
	if runtime.GOOS == "windows" {
		target, args, dir := readShortcut(t, lnk)
		check(t, strings.EqualFold(target, filepath.Join(c, binaryName)) && args == "--auto-update" && strings.EqualFold(dir, c),
			"shortcut not changed to start the program: %q %q %q", target, args, dir)
	}
	check(t, strings.Contains(s.output(), "[launcher] downloading "+assetName), "the launcher didn't download the program:\n%s", s.output())

	// and on to the next Go release, with the Go updater (the program replaces itself while running)
	w.publish("v2.0.1", "Next", func(up string) {
		os.WriteFile(filepath.Join(up, "js", "added.js"), []byte("// new in v2.0.1\n"), 0o644)
	})
	st = s.check()
	check(t, st.Available && *st.Latest == "v2.0.1", "%+v", st)
	code, j = s.post("/update", true)
	check(t, code == 202, "%d %v", code, j)
	st = waitUpdated(t, s, st.Boot, "v2.0.1")
	check(t, st.Server == "go" && fileExists(filepath.Join(c, "js", "added.js")), "%+v", st)
	check(t, !fileExists(filepath.Join(c, "server.py")) || runtime.GOOS != "windows", "the update brought server.py back")
	check(t, s.pageOK(), "page broken")
	// starting it again (what the changed shortcut does) runs the new program
	s.kill()
	s2 := w.serve(c, nil, "127.0.0.1", 3600, "")
	check(t, s2.mustStatus().Version == "v2.0.1", "restart isn't v2.0.1")
}

// pyGone: the Python files the Go version doesn't need are gone. server.py, the launcher, goes too in a downloaded copy
// on Windows (once the shortcuts that start it start the program instead); a git checkout keeps it (the repo has it).
func pyGone(t *testing.T, c string, launcherGone bool) {
	t.Helper()
	launcherGone = launcherGone && runtime.GOOS == "windows"
	waitFor(t, 60*time.Second, "the Python leftovers to be cleaned up", func() ([]string, bool) {
		var left []string
		for _, f := range []string{"updater.py", "tests/test_update.py", "tools/fetch_assets.py", "tools/generate_items.py",
			"__pycache__", "tests/__pycache__", "tests"} {
			if fileExists(filepath.Join(c, filepath.FromSlash(f))) {
				left = append(left, f)
			}
		}
		if launcherGone && fileExists(filepath.Join(c, "server.py")) {
			left = append(left, "server.py")
		}
		return left, len(left) == 0
	})
	if !launcherGone {
		check(t, fileExists(filepath.Join(c, "server.py")), "server.py was removed")
	}
}

func powershell(t *testing.T, script string, env ...string) string {
	t.Helper()
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; "+script)
	cmd.Env = append(os.Environ(), env...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("powershell: %v\n%s", err, out)
	}
	return strings.TrimSpace(string(out))
}

func makeShortcut(t *testing.T, lnk, target, args, dir string) {
	os.MkdirAll(filepath.Dir(lnk), 0o755)
	powershell(t, `$l = (New-Object -ComObject WScript.Shell).CreateShortcut($env:L); $l.TargetPath = $env:T; $l.Arguments = $env:A; $l.WorkingDirectory = $env:D; $l.Save()`,
		"L="+lnk, "T="+target, "A="+args, "D="+dir)
}

func readShortcut(t *testing.T, lnk string) (target, args, dir string) {
	out := powershell(t, `$l = (New-Object -ComObject WScript.Shell).CreateShortcut($env:L); $l.TargetPath; $l.Arguments; $l.WorkingDirectory`, "L="+lnk)
	parts := strings.Split(strings.ReplaceAll(out, "\r", ""), "\n")
	for len(parts) < 3 {
		parts = append(parts, "")
	}
	return strings.TrimSpace(parts[0]), strings.TrimSpace(parts[1]), strings.TrimSpace(parts[2])
}

// testPyZipAuto: an installed copy started with --auto-update (like the Start menu shortcut): nobody clicks anything
func testPyZipAuto(t *testing.T, w *world, python string) {
	c := pyCopy(t, w, "py-auto")
	s := w.serve(c, []string{"--auto-update"}, "127.0.0.1", 1, python)
	st := waitUpdated(t, s, s.mustStatus().Boot, "v2.0.1")
	goTookOver(t, s, st, c, "zip")
	check(t, st.Auto, "not --auto-update any more: %+v", st)
	pyGone(t, c, true)
	// the Go version installs the next release by itself too
	w.publish("v2.0.2", "Auto", nil)
	s.kill()
	s2 := w.serve(c, []string{"--auto-update"}, "127.0.0.1", 1, "")
	st = waitUpdated(t, s2, s2.mustStatus().Boot, "v2.0.2")
	check(t, st.Server == "go" && st.Auto && s2.pageOK(), "%+v", st)
	check(t, strings.Contains(s2.output(), "auto-updating"), "no auto-updating line")
}

// testPyGit: a git checkout of the Python version (a developer's, or a git clone install): Python's updater
// fast-forwards it, the launcher builds the program with Go, and from then on the Go updater does both.
func testPyGit(t *testing.T, w *world, python string) {
	c := filepath.Join(w.tmp, "py-git")
	tgit(t, w.tmp, "clone", "-q", w.up, "py-git")
	tgit(t, c, "config", "core.autocrlf", "false")
	tgit(t, c, "reset", "-q", "--hard", "v1.4.1")
	addUserFiles(c)
	s := w.serve(c, nil, "127.0.0.1", 3600, python)
	st := s.check()
	check(t, st.Server == "" && st.Mode == "git" && st.Available && st.Blocked == nil, "%+v", st)
	code, j := s.post("/update", true)
	check(t, code == 202, "%d %v", code, j)
	st = waitUpdated(t, s, st.Boot, "v2.0.2")
	goTookOver(t, s, st, c, "git")
	check(t, tgit(t, c, "status", "--porcelain", "--untracked-files=no") == "", "copy not clean after the update")
	pyGone(t, c, false)
	w.publish("v2.0.3", "Git", func(up string) {
		os.WriteFile(filepath.Join(up, "js", "git.js"), []byte("// new in v2.0.3\n"), 0o644)
	})
	st = s.check()
	check(t, st.Available && st.Blocked == nil, "%+v", st)
	code, j = s.post("/update", true)
	check(t, code == 202, "%d %v", code, j)
	st = waitUpdated(t, s, st.Boot, "v2.0.3")
	check(t, st.Server == "go" && fileExists(filepath.Join(c, "js", "git.js")), "%+v", st)
	check(t, tgit(t, c, "rev-parse", "HEAD") == tgit(t, w.up, "rev-parse", "v2.0.3^{commit}"), "HEAD isn't v2.0.3")
	check(t, s.pageOK(), "page broken")
}
