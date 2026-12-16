package main

// Update check and one-click update for the FICSIT monitor, from the project's GitHub releases.
//
// Only published releases count (not drafts or pre-releases); commits pushed to main without a release are never offered.
//   - A git checkout updates with `git merge --ff-only <release tag>` and rebuilds itself with `go build`. It's left
//     alone when it has uncommitted changes, its own commits, or is on a branch other than main (it's someone's
//     working copy), or when Go isn't installed.
//   - A copy installed from a release download takes the release's download for this system
//     (ficsit-monitor-<os>-<arch>.zip, built by the GitHub Action when the release is published) and copies its files
//     over this folder, the program included. VERSION says which commit it is. .update-files lists the files the last
//     update wrote, so the next one can remove files a release dropped.
//
// Files the repo doesn't ship (history.json, laststate.json.gz, map-tiles/, img/) are never touched.
//
// After updating, the server saves its state, starts the new version and exits. If the new version doesn't answer
// within restartWait, the update is undone and the old server carries on.
// A failed check (no network, GitHub down or rate-limited) only prints a line on the console; the site isn't affected.

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	updRepo       = envOr("FICSIT_UPDATE_REPO", "KingOfPoptart/FicsitRemoteMonitoringFrontEnd")
	updAPI        = strings.TrimRight(envOr("FICSIT_UPDATE_API", "https://api.github.com"), "/")
	updGitURL     = envOr("FICSIT_UPDATE_GIT", "https://github.com/"+updRepo+".git")
	updFirstCheck = time.Duration(envFloat("FICSIT_UPDATE_FIRST_CHECK_S", 20) * float64(time.Second))
)

const (
	checkEvery   = 6 * time.Hour
	retryEvery   = time.Hour        // after a failed check
	pendingEvery = 10 * time.Minute // the newest release has no download for this system yet (still being built)
	restartWait  = 30 * time.Second // how long the new server gets to answer before the update is undone
	maxZip       = 200 << 20
)

var (
	binaryName = "ficsit-monitor" + map[bool]string{true: ".exe", false: ""}[runtime.GOOS == "windows"]
	assetName  = fmt.Sprintf("ficsit-monitor-%s-%s.zip", runtime.GOOS, runtime.GOARCH)
	platform   = runtime.GOOS + "/" + runtime.GOARCH
	sha40      = regexp.MustCompile(`^[0-9a-f]{40}$`)
	ulog       = log.New(os.Stdout, "[update] ", 0)
)

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envFloat(k string, def float64) float64 {
	if v, err := strconv.ParseFloat(os.Getenv(k), 64); err == nil {
		return v
	}
	return def
}

type updateError string

func (e updateError) Error() string { return string(e) }

type httpStatusError int

func (e httpStatusError) Error() string { return "HTTP " + strconv.Itoa(int(e)) }

type badReply struct{ err error }

func (e badReply) Error() string { return e.err.Error() }

// why: a failed check or update, in one line.
func why(err error) string {
	var hs httpStatusError
	var br badReply
	var ue updateError
	var ne net.Error
	var ure *url.Error
	switch {
	case errors.As(err, &ue):
		return string(ue)
	case errors.As(err, &hs):
		if hs == 403 || hs == 429 {
			return fmt.Sprintf("GitHub said no (HTTP %d, probably its limit of 60 checks an hour; tries again later)", int(hs))
		}
		return fmt.Sprintf("GitHub answered HTTP %d", int(hs))
	case errors.As(err, &br):
		return fmt.Sprintf("GitHub sent something unexpected (%v)", br.err)
	case errors.As(err, &ure):
		return fmt.Sprintf("can't reach GitHub (%v)", ure.Err)
	case errors.As(err, &ne):
		return fmt.Sprintf("can't reach GitHub (%v)", ne)
	}
	return err.Error()
}

type releaseNote struct {
	Tag  string  `json:"tag"`
	Name string  `json:"name"`
	Date *string `json:"date"`
	URL  string  `json:"url"`
	Body string  `json:"body"`
}

type ghAsset struct {
	Name string `json:"name"`
	URL  string `json:"browser_download_url"`
}

type ghRelease struct {
	TagName     string    `json:"tag_name"`
	Name        string    `json:"name"`
	Body        string    `json:"body"`
	Draft       bool      `json:"draft"`
	Prerelease  bool      `json:"prerelease"`
	HTMLURL     string    `json:"html_url"`
	PublishedAt *string   `json:"published_at"`
	Assets      []ghAsset `json:"assets"`
}

func (r *ghRelease) asset() string {
	for _, a := range r.Assets {
		if a.Name == assetName {
			return a.URL
		}
	}
	return ""
}

// copyInfo: which version this copy is, and what GitHub has.
type copyInfo struct {
	mode, commit, version string
	latest                string
	available             bool
	blocked               string
	notes                 []releaseNote
	pending               bool // the newest release has no download for this system yet
}

type Updater struct {
	mu        sync.Mutex // guards the fields below
	enabled   bool
	auto      bool
	info      copyInfo
	checked   float64
	err       string
	state     string // idle | updating | restarting | failed
	message   string
	rel       struct{ tag, sha, asset string } // the latest release
	failed    map[string]bool                  // release commits whose update failed: --auto-update doesn't retry them
	work      sync.Mutex                       // one check or update at a time
	boot      string
	restarted bool

	stopServer func()
	save       func()
	url        string
	resume     chan struct{} // an update was undone: the server's main loop serves again
}

var upd = newUpdater()

func newUpdater() *Updater {
	u := &Updater{state: "idle", failed: map[string]bool{}, resume: make(chan struct{}, 1), enabled: true}
	// Set by the server that started this one after an update: this server answers /update/status with it, which tells
	// the old one the new one is up. Not passed on to whatever this one starts.
	u.boot = os.Getenv("FICSIT_BOOT")
	os.Unsetenv("FICSIT_BOOT")
	u.restarted = u.boot != ""
	if u.boot == "" {
		u.boot = randHex(8)
	}
	return u
}

func randHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// ---- git and GitHub -----------------------------------------------------------------------------------------

func runIn(dir string, timeout time.Duration, env []string, name string, args ...string) (stdout, stderr string, code int, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), env...)
	hideWindow(cmd)
	var o, e bytes.Buffer
	cmd.Stdout, cmd.Stderr = &o, &e
	err = cmd.Run()
	if ctx.Err() != nil {
		return o.String(), e.String(), -1, updateError(fmt.Sprintf("%s %s took too long", name, args[0]))
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return o.String(), e.String(), ee.ExitCode(), nil
	}
	if err != nil {
		if errors.Is(err, exec.ErrNotFound) {
			return "", "", -1, updateError(name + " isn't installed (or isn't on PATH)")
		}
		return "", "", -1, err
	}
	return o.String(), e.String(), 0, nil
}

func lastLine(s string) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	return strings.TrimSpace(lines[len(lines)-1])
}

func gitRaw(timeout time.Duration, args ...string) (string, string, int, error) {
	return runIn(root, timeout, []string{"GIT_TERMINAL_PROMPT=0"}, "git", args...)
}

func git(args ...string) (string, error) {
	return gitT(time.Minute, args...)
}

func gitT(timeout time.Duration, args ...string) (string, error) {
	out, errOut, code, err := gitRaw(timeout, args...)
	if err != nil {
		return "", err
	}
	if code != 0 {
		msg := errOut
		if strings.TrimSpace(msg) == "" {
			msg = out
		}
		l := lastLine(msg)
		if l == "" {
			l = "failed"
		}
		return "", updateError(fmt.Sprintf("git %s: %s", args[0], l))
	}
	return strings.TrimSpace(out), nil
}

func isAncestor(a, b string) bool {
	_, _, code, err := gitRaw(time.Minute, "merge-base", "--is-ancestor", a, b)
	return err == nil && code == 0
}

var ghClient = &http.Client{Timeout: 15 * time.Second}

func api(path string, v any) error {
	req, _ := http.NewRequest("GET", updAPI+path, nil)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "FICSIT-Monitor")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	resp, err := ghClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode/100 != 2 {
		return httpStatusError(resp.StatusCode)
	}
	if err := json.Unmarshal(body, v); err != nil {
		return badReply{err}
	}
	return nil
}

// ---- this copy ------------------------------------------------------------------------------------------------

func readText(p string) (string, bool) {
	b, err := os.ReadFile(p)
	if err != nil {
		return "", false
	}
	return string(b), true
}

// local: which version this copy is: mode (git / zip), commit, a readable version.
func local() (copyInfo, error) {
	if _, err := os.Stat(filepath.Join(root, ".git")); err == nil {
		commit, err := git("rev-parse", "HEAD")
		if err != nil {
			return copyInfo{}, err
		}
		v, err := git("describe", "--tags", "--always", "--dirty")
		if err != nil {
			return copyInfo{}, err
		}
		return copyInfo{mode: "git", commit: commit, version: v}, nil
	}
	txt, _ := readText(filepath.Join(root, "VERSION"))
	txt = strings.TrimSpace(txt)
	commit := ""
	if sha40.MatchString(txt) {
		commit = txt
	}
	tag, sha := "", ""
	if t, ok := readText(filepath.Join(root, ".update-tag")); ok {
		if f := strings.Fields(t); len(f) == 2 {
			tag, sha = f[0], f[1]
		}
	}
	version := "unknown"
	switch {
	case commit != "" && sha == commit:
		version = tag
	case commit != "":
		version = commit[:7]
	}
	return copyInfo{mode: "zip", commit: commit, version: version}, nil
}

// gitBlocker: why this git checkout shouldn't be updated ("" = fine).
func gitBlocker() (string, error) {
	branch, _, _, err := gitRaw(time.Minute, "symbolic-ref", "--quiet", "--short", "HEAD") // empty when detached
	if err != nil {
		return "", err
	}
	if b := strings.TrimSpace(branch); b != "" && b != "main" {
		return "this copy is on branch " + b + ", not main", nil
	}
	gitdir, err := git("rev-parse", "--absolute-git-dir")
	if err != nil {
		return "", err
	}
	for _, f := range []string{"MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"} {
		if _, err := os.Stat(filepath.Join(gitdir, f)); err == nil {
			return "this copy is in the middle of a merge or rebase", nil
		}
	}
	st, err := git("status", "--porcelain", "--untracked-files=no")
	if err != nil {
		return "", err
	}
	if st != "" {
		return "this copy has uncommitted changes", nil
	}
	if _, err := exec.LookPath("go"); err != nil {
		return "a git copy rebuilds itself with Go, which isn't installed (or isn't on PATH)", nil
	}
	return "", nil
}

// ---- checking ---------------------------------------------------------------------------------------------------

type relSHA struct {
	r   *ghRelease
	sha string
}

// checkInfo: ask GitHub for the latest release and compare it with this copy.
func (u *Updater) checkInfo() (copyInfo, error) {
	info, err := local()
	if err != nil {
		return info, err
	}
	var all []ghRelease
	if err := api("/repos/"+updRepo+"/releases?per_page=20", &all); err != nil {
		return info, err
	}
	var releases []*ghRelease
	for i := range all {
		if !all[i].Draft && !all[i].Prerelease {
			releases = append(releases, &all[i])
		}
	}
	if len(releases) == 0 {
		return info, nil
	}
	var tagList []struct {
		Name   string `json:"name"`
		Commit struct {
			SHA string `json:"sha"`
		} `json:"commit"`
	}
	if err := api("/repos/"+updRepo+"/tags?per_page=100", &tagList); err != nil {
		return info, err
	}
	tags := map[string]string{}
	for _, t := range tagList {
		tags[t.Name] = t.Commit.SHA
	}
	var rels []relSHA
	for _, r := range releases {
		if sha, ok := tags[r.TagName]; ok {
			rels = append(rels, relSHA{r, sha})
		}
	}
	if len(rels) == 0 {
		return info, updateError("the latest release's tag isn't on GitHub")
	}
	head := info.commit
	newer := func(sha string) bool { return sha != head } // the releases this copy doesn't have yet (worked out per mode below)

	if info.mode == "git" {
		latest := rels[0]
		info.latest = latest.r.TagName
		u.setRel(latest.r.TagName, latest.sha, "")
		if head != latest.sha {
			tag := latest.r.TagName
			if _, err := gitT(2*time.Minute, "fetch", "--quiet", "--no-tags", updGitURL, "+refs/tags/"+tag+":refs/tags/"+tag); err != nil {
				return info, err
			}
			got, err := git("rev-parse", "refs/tags/"+tag+"^{commit}")
			if err != nil {
				return info, err
			}
			if got != latest.sha {
				return info, updateError(tag + " from git isn't the commit GitHub's API says it is")
			}
			switch {
			case isAncestor(latest.sha, head): // this copy already has it (a working copy ahead of the release)
			case isAncestor(head, latest.sha):
				info.available = true
				if info.blocked, err = gitBlocker(); err != nil {
					return info, err
				}
			default:
				info.available = true
				info.blocked = "this copy has its own commits that aren't in " + tag
			}
			newer = func(sha string) bool { return sha != head && !isAncestor(sha, head) }
		}
	} else {
		for _, rs := range rels {
			if rs.sha == head {
				info.version = rs.r.TagName
				break
			}
		}
		// only releases with a download for this system count (the newest one's may still be building)
		var built []relSHA
		for _, rs := range rels {
			if rs.r.asset() != "" {
				built = append(built, rs)
			}
		}
		info.pending = len(built) == 0 || built[0].r != rels[0].r
		if info.pending && rels[0].sha != head {
			ulog.Printf("%s has no download for %s yet; looking again in %d minutes", rels[0].r.TagName, platform, int(pendingEvery.Minutes()))
		}
		rels = built
		if len(rels) == 0 {
			return info, nil
		}
		latest := rels[0]
		info.latest = latest.r.TagName
		u.setRel(latest.r.TagName, latest.sha, latest.r.asset())
		if head == "" {
			info.available = true
			info.blocked = "can't tell which version this copy is (no VERSION file): download the latest release from GitHub once by hand"
		} else if head != latest.sha {
			var cmp struct {
				Status string `json:"status"`
			}
			if err := api("/repos/"+updRepo+"/compare/"+head+"..."+latest.sha, &cmp); err != nil {
				var hs httpStatusError
				if !errors.As(err, &hs) || hs != 404 {
					return info, err
				}
				cmp.Status = "unknown" // a commit GitHub doesn't know: take the release anyway
			}
			info.available = cmp.Status != "behind" && cmp.Status != "identical"
		}
	}

	if info.available {
		for _, rs := range rels[:min(10, len(rels))] {
			if !newer(rs.sha) {
				break
			}
			body := strings.TrimSpace(rs.r.Body)
			if r := []rune(body); len(r) > 800 {
				body = string(r[:800])
			}
			name := rs.r.Name
			if name == "" {
				name = rs.r.TagName
			}
			info.notes = append(info.notes, releaseNote{rs.r.TagName, name, rs.r.PublishedAt, rs.r.HTMLURL, body})
		}
	}
	return info, nil
}

func (u *Updater) setRel(tag, sha, asset string) {
	u.mu.Lock()
	u.rel.tag, u.rel.sha, u.rel.asset = tag, sha, asset
	u.mu.Unlock()
}

// check: ask GitHub now. Never fails: a failure is a line on the console and the status's error. true = it worked.
func (u *Updater) check() bool {
	if !u.work.TryLock() { // an update (or another check) is running
		return false
	}
	defer u.work.Unlock()
	u.mu.Lock()
	wasLatest, wasAvailable := u.info.latest, u.info.available
	u.mu.Unlock()
	info, err := u.checkInfo()
	u.mu.Lock()
	defer u.mu.Unlock()
	if err != nil {
		u.err = why(err)
		ulog.Printf("check failed: %s", u.err)
		return false
	}
	u.info, u.err, u.checked = info, "", unixNow()
	if info.available && !(info.latest == wasLatest && wasAvailable) {
		msg := fmt.Sprintf("%s is out (this is %s)", info.latest, info.version)
		if info.blocked != "" {
			msg += "; not updating: " + info.blocked
		} else if !u.auto {
			msg += "; click Update in the page header to install it"
		}
		ulog.Print(msg)
	}
	return true
}

func nullIf(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func (u *Updater) status(localClient bool) map[string]any {
	u.mu.Lock()
	defer u.mu.Unlock()
	notes := u.info.notes
	if notes == nil {
		notes = []releaseNote{}
	}
	var checked any
	if u.checked != 0 {
		checked = u.checked
	}
	return map[string]any{"enabled": u.enabled, "auto": u.auto, "mode": nullIf(u.info.mode), "version": nullIf(u.info.version),
		"commit": nullIf(u.info.commit), "latest": nullIf(u.info.latest), "available": u.info.available,
		"blocked": nullIf(u.info.blocked), "notes": notes, "checked": checked, "error": nullIf(u.err), "state": u.state,
		"message": nullIf(u.message), "boot": u.boot, "pid": os.Getpid(), "canApply": localClient, "server": "go"}
}

// ---- updating ---------------------------------------------------------------------------------------------------

// startApply: start an update in the background. Returns (started, reason).
func (u *Updater) startApply(auto bool) (bool, string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	switch {
	case u.state == "updating" || u.state == "restarting":
		return false, "an update is already running"
	case !u.info.available:
		return false, "no update available"
	case u.info.blocked != "":
		return false, "not updating: " + u.info.blocked
	}
	u.state, u.message = "updating", "Updating to "+u.info.latest
	go u.apply(auto)
	return true, ""
}

func (u *Updater) fail(sha, msg string) {
	u.mu.Lock()
	if sha != "" {
		u.failed[sha] = true
	}
	u.state, u.message = "failed", msg
	u.mu.Unlock()
	ulog.Print(msg)
}

func (u *Updater) apply(auto bool) {
	u.work.Lock()
	info, err := u.checkInfo() // GitHub again, right before: what's latest now, and is this copy still OK to update
	u.mu.Lock()
	if err == nil {
		u.info, u.err, u.checked = info, "", unixNow()
	}
	rel := u.rel
	u.mu.Unlock()
	var undo func() error
	var exe string
	if err == nil && !info.available {
		err = updateError("no update available")
	} else if err == nil && info.blocked != "" {
		err = updateError("not updating: " + info.blocked)
	}
	if err == nil {
		prefix := ""
		if auto {
			prefix = "auto-"
		}
		ulog.Printf("%supdating %s -> %s", prefix, info.version, rel.tag)
		if info.mode == "git" {
			undo, exe, err = applyGit(rel.sha)
		} else {
			undo, exe, err = applyZip(rel.asset, rel.sha, rel.tag)
		}
	}
	u.work.Unlock()
	if err != nil {
		u.fail(rel.sha, "Update failed: "+why(err))
		return
	}
	u.restart(undo, exe, rel.tag, rel.sha)
}

// targetExe: where this copy's program lives (and the new one goes): this program, when it's in the monitor's folder,
// else (go run, or a copy started from elsewhere) <folder>/ficsit-monitor[.exe].
func targetExe() string {
	if exe, err := os.Executable(); err == nil {
		if real, err := filepath.EvalSymlinks(exe); err == nil {
			exe = real
		}
		if strings.EqualFold(filepath.Dir(exe), root) && strings.EqualFold(filepath.Base(exe), binaryName) {
			return exe
		}
	}
	return filepath.Join(root, binaryName)
}

func exists(p string) bool {
	_, err := os.Lstat(p)
	return err == nil
}

// retry: file operations on Windows can fail for a moment while something (a virus scanner, a page being served,
// a process that just ended) still has the file open.
func retry(f func() error) error {
	var err error
	for i := 0; i < 25; i++ {
		if err = f(); err == nil {
			return nil
		}
		time.Sleep(200 * time.Millisecond)
	}
	return err
}

// swapExe puts newFile in place of target. A running program can't be overwritten on Windows, but it can be renamed,
// so the old one moves aside to <target>.old first. Returns how to undo it.
func swapExe(target, newFile string) (func() error, error) {
	had := exists(target)
	old := target + ".old"
	if had {
		if exists(old) && os.Remove(old) != nil {
			old = target + ".old-" + randHex(4) // still in use (a previous version that hasn't quite exited)
		}
		if err := retry(func() error { return os.Rename(target, old) }); err != nil {
			os.Remove(newFile)
			return nil, err
		}
	}
	if err := retry(func() error { return os.Rename(newFile, target) }); err != nil {
		if had {
			os.Rename(old, target)
		}
		os.Remove(newFile)
		return nil, err
	}
	return func() error {
		if err := retry(func() error { return os.Remove(target) }); err != nil {
			return err
		}
		if had {
			return retry(func() error { return os.Rename(old, target) })
		}
		return nil
	}, nil
}

// cleanOldExe removes what swapExe moved aside, once the old program has exited.
func cleanOldExe() {
	for i := 0; i < 60; i++ {
		left := 0
		matches, _ := filepath.Glob(filepath.Join(root, binaryName+".old*"))
		for _, m := range matches {
			if os.Remove(m) != nil {
				left++
			}
		}
		if left == 0 {
			return
		}
		time.Sleep(2 * time.Second)
	}
}

// pythonLeftovers: files of the old Python version that this one doesn't use.
var pythonLeftovers = []string{"updater.py", "tests/test_update.py", "tools/fetch_assets.py", "tools/generate_items.py",
	"__pycache__", "tests/__pycache__", "tools/__pycache__"}

// tracked: git keeps this file here (a git checkout), so it's not ours to delete.
func tracked(rel string) bool {
	out, err := gitT(10*time.Second, "ls-files", "--", rel)
	return err == nil && out != ""
}

// cleanPython removes the Python version's leftovers (an update from it brings this program but can't know to delete
// them), and the empty tests/ folder they leave. Then server.py: the repo keeps it only so that copies of the Python
// version can update to this one (their updater restarts `python server.py`, which now starts this program). Once this
// program runs, shortcuts that start server.py are changed to start it directly, and server.py goes. Not in a git
// checkout, where all of these are the repo's business.
func cleanPython() {
	removed := 0
	for _, f := range pythonLeftovers {
		p := filepath.Join(root, filepath.FromSlash(f))
		if exists(p) && !tracked(f) && os.RemoveAll(p) == nil {
			removed++
		}
	}
	if os.Remove(filepath.Join(root, "tests")) == nil {
		removed++
	}
	if removed > 0 {
		ulog.Printf("removed %d files left over from the Python version", removed)
	}
	py := filepath.Join(root, "server.py")
	if !exists(py) || exists(filepath.Join(root, ".git")) || tracked("server.py") {
		return
	}
	exe := filepath.Join(root, binaryName)
	if !exists(exe) {
		return // started some other way (go run): nothing to point shortcuts at
	}
	changed, err := repointShortcuts(exe)
	if err != nil {
		ulog.Print(err)
		return
	}
	for _, c := range changed {
		ulog.Printf("shortcut %s now starts %s", c, binaryName)
	}
	if err := os.Remove(py); err == nil {
		ulog.Printf("removed server.py (the Python launcher): start %s instead", binaryName)
	}
}

func applyGit(sha string) (func() error, string, error) {
	prev, err := git("rev-parse", "HEAD")
	if err != nil {
		return nil, "", err
	}
	if _, err := gitT(2*time.Minute, "merge", "--ff-only", "--quiet", sha); err != nil {
		return nil, "", err
	}
	undoGit := func() error { _, err := git("reset", "--keep", prev); return err }
	exe := targetExe()
	tmp := exe + ".update-tmp"
	_, errOut, code, err := runIn(root, 10*time.Minute, []string{"CGO_ENABLED=0"}, "go", "build", "-trimpath", "-o", tmp, ".")
	if err == nil && code != 0 {
		err = updateError("the new version doesn't build: " + lastLine(errOut))
	}
	if err != nil {
		os.Remove(tmp)
		undoGit()
		return nil, "", err
	}
	undoExe, err := swapExe(exe, tmp)
	if err != nil {
		undoGit()
		return nil, "", err
	}
	return func() error {
		err1 := undoExe()
		err2 := undoGit()
		return errors.Join(err1, err2)
	}, exe, nil
}

var dlClient = &http.Client{Timeout: 5 * time.Minute}

func download(u string) ([]byte, error) {
	req, _ := http.NewRequest("GET", u, nil)
	req.Header.Set("User-Agent", "FICSIT-Monitor")
	req.Header.Set("Accept", "application/octet-stream")
	resp, err := dlClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return nil, httpStatusError(resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxZip+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxZip {
		return nil, updateError("the release download is too big")
	}
	return data, nil
}

type zfile struct {
	data []byte
	mode os.FileMode
}

// zipFiles: {relative path: file} from a release download (everything sits in one top folder), checked before
// anything is written: no paths out of the folder, nothing in the updater's own files, and VERSION is the release.
func zipFiles(data []byte, sha string) (map[string]zfile, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, updateError("the release download isn't a zip (" + err.Error() + ")")
	}
	top := ""
	files := map[string]zfile{}
	for _, f := range zr.File {
		if strings.HasSuffix(f.Name, "/") {
			continue
		}
		if top == "" {
			top = strings.SplitN(f.Name, "/", 2)[0] + "/"
		}
		rel, ok := strings.CutPrefix(f.Name, top)
		bad := !ok || rel == ""
		parts := strings.Split(rel, "/")
		for _, p := range parts {
			bad = bad || p == "" || p == "." || p == ".." || strings.ContainsAny(p, ":\\")
		}
		bad = bad || parts[0] == ".git" || parts[0] == ".update-backup" || parts[0] == ".update-files" || parts[0] == ".update-tag"
		if bad {
			return nil, updateError(fmt.Sprintf("the release zip has an unexpected file in it (%s)", f.Name))
		}
		rc, err := f.Open()
		if err != nil {
			return nil, updateError("the release zip is damaged (" + err.Error() + ")")
		}
		b, err := io.ReadAll(io.LimitReader(rc, maxZip+1))
		rc.Close()
		if err != nil {
			return nil, updateError("the release zip is damaged (" + err.Error() + ")")
		}
		mode := f.Mode().Perm()
		if mode == 0 {
			mode = 0o644
		}
		files[rel] = zfile{b, mode}
	}
	if strings.TrimSpace(string(files["VERSION"].data)) != sha {
		return nil, updateError("the downloaded zip isn't the release it should be (its VERSION doesn't match)")
	}
	return files, nil
}

func copyFile(src, dst string) error {
	b, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	st, err := os.Stat(src)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(dst, b, st.Mode().Perm()); err != nil {
		return err
	}
	return os.Chtimes(dst, st.ModTime(), st.ModTime())
}

func applyZip(assetURL, sha, tag string) (func() error, string, error) {
	if assetURL == "" {
		return nil, "", updateError("the release has no download for " + platform)
	}
	data, err := download(assetURL)
	if err != nil {
		return nil, "", err
	}
	files, err := zipFiles(data, sha)
	if err != nil {
		return nil, "", err
	}
	if _, ok := files[binaryName]; !ok {
		return nil, "", updateError("the release download has no " + binaryName + " in it")
	}
	if !exists(filepath.Join(root, "server.py")) {
		delete(files, "server.py") // the Python launcher, gone once nothing needs it (cleanPython): don't bring it back
	}
	manifest, tagFile, backup := filepath.Join(root, ".update-files"), filepath.Join(root, ".update-tag"), filepath.Join(root, ".update-backup")
	oldManifest, hadManifest := readText(manifest)
	oldTag, hadTag := readText(tagFile)
	isFile := func(rel string) bool {
		st, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel)))
		return err == nil && st.Mode().IsRegular()
	}
	removed := map[string]bool{}
	for _, f := range strings.Split(oldManifest, "\n") {
		f = strings.TrimSpace(f)
		if _, keep := files[f]; f != "" && !keep && isFile(f) {
			removed[f] = true
		}
	}
	os.RemoveAll(backup)
	var saved, created []string
	var undoExe func() error
	exe := targetExe()
	exeRel := ""
	if strings.EqualFold(filepath.Dir(exe), root) {
		exeRel = filepath.Base(exe)
	}
	undo := func() error {
		var errs []error
		if undoExe != nil {
			errs = append(errs, undoExe())
		}
		for _, rel := range saved {
			errs = append(errs, retry(func() error {
				return copyFile(filepath.Join(backup, filepath.FromSlash(rel)), filepath.Join(root, filepath.FromSlash(rel)))
			}))
		}
		for _, rel := range created {
			os.Remove(filepath.Join(root, filepath.FromSlash(rel)))
		}
		for _, x := range []struct {
			p   string
			old string
			had bool
		}{{manifest, oldManifest, hadManifest}, {tagFile, oldTag, hadTag}} {
			if x.had {
				errs = append(errs, os.WriteFile(x.p, []byte(x.old), 0o644))
			} else {
				os.Remove(x.p)
			}
		}
		return errors.Join(errs...)
	}
	all := make([]string, 0, len(files)+len(removed))
	for rel := range files {
		all = append(all, rel)
	}
	for rel := range removed {
		all = append(all, rel)
	}
	sort.Strings(all)
	err = func() error {
		for _, rel := range all { // keep a copy of everything about to change, to undo with
			if strings.EqualFold(rel, exeRel) && rel != "" {
				continue // the program is moved aside instead (it may be running)
			}
			if isFile(rel) {
				if err := copyFile(filepath.Join(root, filepath.FromSlash(rel)), filepath.Join(backup, filepath.FromSlash(rel))); err != nil {
					return err
				}
				saved = append(saved, rel)
			} else if _, ok := files[rel]; ok {
				created = append(created, rel)
			}
		}
		for _, rel := range all {
			f, ok := files[rel]
			if !ok {
				continue
			}
			p := filepath.Join(root, filepath.FromSlash(rel))
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				return err
			}
			tmp := p + ".update-tmp"
			mode := f.mode
			if rel == binaryName {
				mode = 0o755
			}
			if err := os.WriteFile(tmp, f.data, mode); err != nil {
				return err
			}
			if strings.EqualFold(rel, exeRel) && exeRel != "" {
				u, err := swapExe(p, tmp)
				if err != nil {
					return err
				}
				undoExe = u
				continue
			}
			if err := retry(func() error { return os.Rename(tmp, p) }); err != nil {
				os.Remove(tmp)
				return err
			}
		}
		for rel := range removed {
			if err := os.Remove(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
				return err
			}
		}
		names := make([]string, 0, len(files))
		for rel := range files {
			names = append(names, rel)
		}
		sort.Strings(names)
		if err := os.WriteFile(manifest, []byte(strings.Join(names, "\n")+"\n"), 0o644); err != nil {
			return err
		}
		return os.WriteFile(tagFile, []byte(tag+" "+sha+"\n"), 0o644)
	}()
	if err != nil {
		undo()
		return nil, "", err
	}
	return undo, filepath.Join(root, binaryName), nil
}

// restart hands over to the new version: save, stop serving, start it, wait for it to answer. Undo if it doesn't.
func (u *Updater) restart(undo func() error, exe, tag, sha string) {
	u.mu.Lock()
	u.state, u.message = "restarting", "Restarting with "+tag
	u.mu.Unlock()
	if u.save != nil {
		u.save()
	}
	if u.stopServer != nil {
		u.stopServer()
	}
	token := randHex(8)
	whyFailed := ""
	cmd := exec.Command(exe, os.Args[1:]...)
	cmd.Dir, _ = os.Getwd()
	env := []string{}
	for _, e := range os.Environ() {
		if !strings.HasPrefix(strings.ToUpper(e), "FICSIT_BOOT=") {
			env = append(env, e)
		}
	}
	cmd.Env = append(env, "FICSIT_BOOT="+token)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		whyFailed = fmt.Sprintf("couldn't start the new version (%v)", err)
	} else {
		exited := make(chan struct{})
		go func() { cmd.Wait(); close(exited) }()
		c := &http.Client{Timeout: 2 * time.Second}
		deadline := time.Now().Add(restartWait)
	wait:
		for {
			select {
			case <-exited:
				whyFailed = fmt.Sprintf("the new version stopped at start (exit code %d)", cmd.ProcessState.ExitCode())
				break wait
			default:
			}
			if time.Now().After(deadline) {
				whyFailed = fmt.Sprintf("the new version didn't answer within %d s", int(restartWait.Seconds()))
				break
			}
			if resp, err := c.Get(u.url + "/update/status"); err == nil {
				var st struct {
					Boot string `json:"boot"`
				}
				json.NewDecoder(resp.Body).Decode(&st)
				resp.Body.Close()
				if st.Boot == token {
					ulog.Printf("updated to %s; the new server took over (this one is done)", tag)
					os.Exit(0)
				}
			}
			time.Sleep(500 * time.Millisecond)
		}
		select {
		case <-exited:
		default:
			cmd.Process.Kill()
			<-exited
		}
	}
	back := "went back to the version before"
	if err := undo(); err != nil {
		back = fmt.Sprintf("and going back failed too (%v): fix it by hand", err)
	}
	u.fail(sha, fmt.Sprintf("Update to %s failed: %s; %s", tag, whyFailed, back))
	if info, err := local(); err == nil {
		u.mu.Lock()
		u.info.mode, u.info.commit, u.info.version = info.mode, info.commit, info.version
		u.mu.Unlock()
	}
	u.resume <- struct{}{} // the main loop serves again, with this (old) program still running
}

// ---- running ------------------------------------------------------------------------------------------------------

func (u *Updater) configure(stopServer, save func(), url string) {
	u.stopServer, u.save, u.url = stopServer, save, url
}

// run: check soon after start, then every few hours. Never fails.
func (u *Updater) run(enabled, auto bool) {
	u.mu.Lock()
	u.enabled, u.auto = enabled, auto
	u.mu.Unlock()
	go cleanOldExe()
	go cleanPython()
	go func() {
		if info, err := local(); err != nil {
			ulog.Printf("can't tell which version this is: %s", why(err))
		} else {
			u.mu.Lock()
			u.info.mode, u.info.commit, u.info.version = info.mode, info.commit, info.version
			u.mu.Unlock()
		}
		if !enabled {
			return
		}
		time.Sleep(updFirstCheck)
		for {
			ok := u.check()
			u.mu.Lock()
			apply := ok && auto && u.info.available && u.info.blocked == "" && !u.failed[u.rel.sha]
			pending := u.info.pending
			u.mu.Unlock()
			if apply {
				u.startApply(true)
			}
			switch {
			case !ok:
				time.Sleep(retryEvery)
			case pending:
				time.Sleep(pendingEvery)
			default:
				time.Sleep(checkEvery)
			}
		}
	}()
}

func (u *Updater) version() string {
	info, err := local()
	if err != nil || info.version == "" {
		return "(version unknown)"
	}
	return info.version
}
