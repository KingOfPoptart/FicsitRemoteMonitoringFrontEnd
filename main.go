// Command ficsit-monitor serves the FICSIT Monitor page, proxies Ficsit Remote Monitoring (FRM) so the browser has no
// CORS issues, and records power/production history so the charts have data from before the page was opened.
//
//	ficsit-monitor [--port 8090] [--host 127.0.0.1] [--frm http://localhost:8080] [--no-history] [--auto-update] [--no-update-check]
//	ficsit-monitor fetch-assets --game-dir <Satisfactory install>    (map image, vehicle pictures and icons; once)
//	ficsit-monitor generate-items --game-dir <Satisfactory install>  (items.json, after a game update)
//
//	/api/<endpoint>           -> <FRM URL>/<endpoint>   (responses cached 1 s, big ones 4 s, so several open pages don't multiply FRM load)
//	/hist/power?mins=60       power history per grid (sampled every 5 s, kept 24 h)
//	/hist/production?mins=60  produced/consumed per item and generation per generator type (sampled every 15 s, kept 24 h)
//	/hist/sink?mins=60        AWESOME Sink points per minute (from the running total, sampled every 15 s, kept 24 h)
//	/hist/extractors          each extractor's average output over the last 10 and 60 minutes (kept in memory only)
//	/sinks                    each AWESOME Sink and the machines whose belts lead into it (worked out at most once a minute)
//	/hypertubes               tube networks, entrances (power) and the open ends rides shoot out of (at most every 30 s)
//	/logistics                every belt, conveyor lift and pipe (tier, production / power) and their networks, plus pipe head
//	                          lift: pumps and pipe runs higher than their source can push (worked out every 60 s while a page
//	                          shows them, every 5 min for a page in the background, else not at all)
//	/live                     any of the above, pushed over a WebSocket as it changes (see push.go)
//	/update/status            this version, and whether a newer GitHub release is out (checked every 6 h; see updater.go)
//	POST /update              install it and restart (only from this machine); POST /update/check: check GitHub now
//
// By default it only listens on this machine (127.0.0.1). Use --host 0.0.0.0 to reach it from other devices on your
// network. The FRM URL can also be set with the FRM_URL environment variable.
// History is saved to history.json in the monitor's folder, so it survives a restart.
// When FRM stops answering (game server down, restarting, a session loading), every /api call gets the last answer FRM
// gave instead, marked with an X-Stale header (when it's from); the page then says it's showing the last known state.
// Those answers are saved to laststate.json.gz, so this works after a restart of this server too.
// Responses are gzipped for browsers that take it (every browser does), which matters most on a phone over Wi-Fi.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// root: the monitor's folder (index.html, js/, items.json, history.json…): where this program is, or for `go run`,
// the current folder.
var root string

func findRoot() string {
	has := func(d string) bool {
		_, err := os.Stat(filepath.Join(d, "index.html"))
		return err == nil
	}
	if exe, err := os.Executable(); err == nil {
		if real, err := filepath.EvalSymlinks(exe); err == nil {
			exe = real
		}
		if d := filepath.Dir(exe); has(d) {
			return d
		}
	}
	if wd, err := os.Getwd(); err == nil && has(wd) {
		return wd
	}
	if exe, err := os.Executable(); err == nil {
		return filepath.Dir(exe)
	}
	return "."
}

func main() {
	log.SetFlags(0)
	log.SetOutput(os.Stdout)
	root = findRoot()
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "fetch-assets":
			os.Exit(fetchAssetsMain(os.Args[2:]))
		case "generate-items":
			os.Exit(generateItemsMain(os.Args[2:]))
		}
	}
	fs := flag.NewFlagSet("ficsit-monitor", flag.ExitOnError)
	fs.Usage = func() {
		fmt.Fprintf(fs.Output(), "FICSIT monitor - a live dashboard for a Satisfactory world (Ficsit Remote Monitoring)\n\n"+
			"  ficsit-monitor [options]\n  ficsit-monitor fetch-assets --game-dir <Satisfactory install>\n"+
			"  ficsit-monitor generate-items --game-dir <Satisfactory install>\n\noptions:\n")
		fs.PrintDefaults()
	}
	port := fs.Int("port", 8090, "port to listen on")
	host := fs.String("host", "127.0.0.1", "interface to listen on (0.0.0.0 = all, for LAN access)")
	frmFlag := fs.String("frm", "", "FRM base URL (default: $FRM_URL or http://localhost:8080)")
	noHistory := fs.Bool("no-history", false, "don't record power/production history")
	autoUpdate := fs.Bool("auto-update", false, "install new GitHub releases by itself (default: the page offers them)")
	noUpdateCheck := fs.Bool("no-update-check", false, "never ask GitHub whether there's a newer release")
	fs.Parse(os.Args[1:])

	if v := os.Getenv("FRM_URL"); v != "" {
		frmURL = v
	}
	if *frmFlag != "" {
		frmURL = *frmFlag
	}
	frmURL = strings.TrimRight(frmURL, "/")
	parseBlocked(os.Getenv("FRM_BLOCK"))
	loadItems()
	loadWikiImages()
	if _, err := os.Stat(filepath.Join(root, "map.avif")); err != nil {
		log.Print(`note: map.avif missing - run "ficsit-monitor fetch-assets --game-dir <Satisfactory install>" for the map background`)
	}
	lastLoad()
	go lastSaver()
	go lastSnapshot()
	go frmProber()
	stopRecorder := make(chan struct{})
	if !*noHistory {
		hist.load()
		go recorder(stopRecorder)
	}
	go logisticsWorker()

	var saveOnce sync.Mutex
	saveState := func() { // before an update restarts the server (the new one loads these), and on exit
		saveOnce.Lock()
		defer saveOnce.Unlock()
		lastSave(true)
		if !*noHistory {
			hist.save()
		}
	}

	var srvMu sync.Mutex
	var srv *http.Server
	stopServer := func() {
		srvMu.Lock()
		s := srv
		srvMu.Unlock()
		if s == nil {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if s.Shutdown(ctx) != nil {
			s.Close()
		}
	}
	local := *host
	if local == "0.0.0.0" || local == "" || local == "::" {
		local = "127.0.0.1"
	}
	upd.configure(stopServer, saveState, "http://"+net.JoinHostPort(local, strconv.Itoa(*port)))
	upd.run(!*noUpdateCheck, *autoUpdate)

	// Ctrl+C, closing the window, logging off: save history and the last known state first
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sig
		close(stopRecorder)
		saveState()
		os.Exit(0)
	}()

	shown := *host
	if shown == "127.0.0.1" || shown == "0.0.0.0" {
		shown = "localhost"
	}
	log.Printf("FICSIT monitor %s on http://%s  (FRM: %s)", upd.version(), net.JoinHostPort(shown, strconv.Itoa(*port)), frmURL)

	addr := net.JoinHostPort(*host, strconv.Itoa(*port))
	resumed := false
	for {
		// started by an update, or serving again after one was undone: the old server may still be letting go of the port
		tries := 1
		if upd.restarted || resumed {
			tries = 60
		}
		var ln net.Listener
		var err error
		for ; tries > 0; tries-- {
			if ln, err = net.Listen("tcp", addr); err == nil {
				break
			}
			if tries > 1 {
				time.Sleep(500 * time.Millisecond)
			}
		}
		if err != nil {
			if isAddrInUse(err) {
				fmt.Fprintf(os.Stderr, "port %d is already in use (another copy of the monitor running?): use --port to pick another (%v)\n", *port, err)
			} else {
				fmt.Fprintln(os.Stderr, err)
			}
			os.Exit(1)
		}
		s := &http.Server{Handler: handler(), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 120 * time.Second,
			ErrorLog: log.New(discard{}, "", 0)}
		srvMu.Lock()
		srv = s
		srvMu.Unlock()
		if err := s.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		<-upd.resume // returns when an update hands over to the new version, which only comes back here when it was undone
		resumed = true
	}
}

type discard struct{}

func (discard) Write(b []byte) (int, error) { return len(b), nil }
