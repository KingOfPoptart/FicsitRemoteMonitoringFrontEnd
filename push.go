package main

import (
	"bufio"
	"bytes"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// ---- /live: replies pushed to the page over one WebSocket -----------------------------------------------------
// Instead of fetching the same paths over and over, the page says which it shows and how often it wants them
// ({"sub":{"/api/getFactory":5000}}, the whole list each time) and gets a message whenever one's reply has changed: only
// what's different from the last one it got for that path (see diff). {"get":path} asks for one reply now, the same way.
// Every reply is the one route() gives over HTTP, so a path works the same here as there, and FRM is asked no more
// often. Pages wanting the same path share one feed. A page that can't connect just polls (js/poll.js).
//
// A message to the page is binary: the length of the JSON head (2 bytes), the head, then the data (see liveHead).
// An empty one every pingEvery says the connection is still there.

const (
	pingEvery    = 15 * time.Second
	minPush      = time.Second
	maxLivePaths = 100 // a page has about 40
)

type liveHead struct {
	Path    string            `json:"p"`
	Status  int               `json:"s"`
	Headers map[string]string `json:"h,omitempty"`
	Patch   bool              `json:"d,omitempty"` // the data is a patch for the last reply for this path (whatever its ?query)
	Gzip    bool              `json:"z,omitempty"`
	Size    int               `json:"n"` // of the reply
}

// liveReply: what route() answered; shared by every page that gets it.
type liveReply struct {
	status  int
	headers map[string]string
	body    *Body
	id      uint64
	mu      sync.Mutex
	patches map[uint64]*Body // from an earlier reply (by its id: a pointer would keep every reply there ever was)
}

var liveID atomic.Uint64

// replyWriter keeps a reply instead of sending it.
type replyWriter struct {
	h      http.Header
	status int
	buf    bytes.Buffer
}

func (w *replyWriter) Header() http.Header         { return w.h }
func (w *replyWriter) WriteHeader(code int)        { w.status = code }
func (w *replyWriter) Write(b []byte) (int, error) { return w.buf.Write(b) }

func liveFetch(path string) *liveReply {
	w := &replyWriter{h: http.Header{}, status: 200}
	func() {
		defer func() {
			if e := recover(); e != nil { // (what net/http does for a request of its own)
				reqLog.Printf("/live %s: %v", path, e)
				w = &replyWriter{h: http.Header{}, status: http.StatusInternalServerError}
			}
		}()
		r, err := http.NewRequest(http.MethodGet, path, nil)
		if err != nil {
			sendError(w, http.StatusBadRequest)
			return
		}
		route(w, r)
	}()
	rep := &liveReply{status: w.status, headers: map[string]string{}, body: newBody(w.buf.Bytes()),
		id: liveID.Add(1), patches: map[uint64]*Body{}}
	for k := range w.h {
		if strings.HasPrefix(k, "X-") {
			rep.headers[k] = w.h.Get(k)
		}
	}
	return rep
}

// same: nothing new for a page that has old (X-Age only says how old an unchanged reply is)
func (rep *liveReply) same(old *liveReply) bool {
	if old == nil || rep.status != old.status || !bytes.Equal(rep.body.Raw, old.body.Raw) {
		return false
	}
	a, b := maps.Clone(rep.headers), maps.Clone(old.headers)
	delete(a, "X-Age")
	delete(b, "X-Age")
	return maps.Equal(a, b)
}

// message: rep for a page whose last reply for the path was base (nil: none)
func (rep *liveReply) message(path string, base *liveReply) []byte {
	head := liveHead{Path: path, Status: rep.status, Headers: rep.headers, Size: len(rep.body.Raw)}
	body := rep.body
	if base != nil {
		rep.mu.Lock()
		p, ok := rep.patches[base.id]
		if !ok {
			p = newBody(diff(base.body.Raw, rep.body.Raw))
			rep.patches[base.id] = p
		}
		rep.mu.Unlock()
		if len(p.Raw) < len(body.Raw) {
			head.Patch, body = true, p
		}
	}
	data := body.Raw
	if gz := body.Gzipped(); gz != nil && len(gz) < len(data) {
		head.Gzip, data = true, gz
	}
	h, _ := json.Marshal(head)
	return append(append(binary.BigEndian.AppendUint16(nil, uint16(len(h))), h...), data...)
}

// diff: what turns a into b, as [n][n bytes to put in] [where to go on in a, from where the last copy ended][how many
// bytes to copy from there] and so on (varints, the "where" a signed one). Replies are JSON that's mostly the same from
// one to the next, so this is a few numbers whatever the reply looks like, with nothing to know about each kind.
func diff(a, b []byte) []byte {
	const N = 16 // shorter matches aren't worth a copy
	if bytes.Equal(a, b) {
		return binary.AppendUvarint(binary.AppendUvarint([]byte{0}, 0), uint64(len(b)))
	}
	at := make(map[[N]byte]int, len(a)/N)
	for i := len(a)/N*N - N; i >= 0; i -= N {
		at[[N]byte(a[i:])] = i
	}
	var out []byte
	done, pos := 0, 0 // how much of b is written, and where in a the last copy ended
	for j := 0; j+N <= len(b); {
		from := -1
		for d := 0; d <= 12 && from < 0; d++ { // usually only a value changed, to one about as long: just past it
			p := pos + j - done + (d+1)/2*(1-d%2*2)
			if p >= pos && p+N <= len(a) && bytes.Equal(a[p:p+N], b[j:j+N]) {
				from = p
			}
		}
		if from < 0 {
			p, ok := at[[N]byte(b[j:])]
			if !ok {
				j++
				continue
			}
			from = p
		}
		for j > done && from > 0 && a[from-1] == b[j-1] {
			j--
			from--
		}
		n := N
		for j+n < len(b) && from+n < len(a) && a[from+n] == b[j+n] {
			n++
		}
		out = append(binary.AppendUvarint(out, uint64(j-done)), b[done:j]...)
		out = binary.AppendUvarint(binary.AppendVarint(out, int64(from-pos)), uint64(n))
		j += n
		done, pos = j, from+n
	}
	if done < len(b) {
		out = append(binary.AppendUvarint(out, uint64(len(b)-done)), b[done:]...)
	}
	return out
}

// ---- feeds: a path some page wants, fetched as often as the page that wants it most often does

type feedSub struct {
	every time.Duration
	next  time.Time
}

type feed struct {
	subs map[*liveConn]*feedSub
	wake chan struct{}
}

var (
	feedMu sync.Mutex // guards feeds and every feed's subs
	feeds  = map[string]*feed{}
)

func (f *feed) run(path string) {
	for {
		feedMu.Lock()
		if len(f.subs) == 0 {
			delete(feeds, path)
			feedMu.Unlock()
			return
		}
		var next time.Time
		for _, s := range f.subs {
			if next.IsZero() || s.next.Before(next) {
				next = s.next
			}
		}
		feedMu.Unlock()
		if wait := time.Until(next); wait > 0 {
			select {
			case <-f.wake:
			case <-time.After(wait):
			}
			continue
		}
		rep := liveFetch(path)
		now := time.Now()
		feedMu.Lock()
		for c, s := range f.subs {
			if s.next.Sub(now) > s.every/4 { // (nearly due: along with the others, instead of a fetch of its own)
				continue
			}
			c.queue(path, rep, false)
			if s.next = s.next.Add(s.every); s.next.Before(now) {
				s.next = now.Add(s.every)
			}
		}
		feedMu.Unlock()
	}
}

// feedNow: path has something new for the pages that want it (what the server works out by itself, see logistics)
func feedNow(path string) {
	feedMu.Lock()
	defer feedMu.Unlock()
	if f := feeds[path]; f != nil {
		for _, s := range f.subs {
			s.next = time.Now()
		}
		wake(f.wake)
	}
}

// subscribe: from now on c wants these paths (path -> every how many ms), and no others.
func (c *liveConn) subscribe(want map[string]float64) {
	feedMu.Lock()
	defer feedMu.Unlock()
	for path, f := range feeds {
		if _, ok := want[path]; !ok && f.subs[c] != nil {
			delete(f.subs, c)
			wake(f.wake)
		}
	}
	for path, ms := range want {
		every := max(minPush, time.Duration(min(ms, 3600e3))*time.Millisecond)
		f := feeds[path]
		if f == nil {
			f = &feed{map[*liveConn]*feedSub{}, make(chan struct{}, 1)}
			feeds[path] = f
			go f.run(path)
		}
		now := time.Now()
		if s := f.subs[c]; s == nil {
			f.subs[c] = &feedSub{every, now}
		} else {
			if every < s.every {
				s.next = now // the page is on screen again: what it has is old
			}
			s.every = every
		}
		wake(f.wake)
	}
}

// ---- a page's connection

type liveOut struct {
	rep   *liveReply
	asked bool // it's waiting for it, changed or not
}

type liveConn struct {
	net.Conn
	mu    sync.Mutex
	out   map[string]liveOut // what's still to be sent: only the latest for each path, however slow the connection
	order []string
	ready chan struct{}
	gone  chan struct{}
}

func (c *liveConn) queue(path string, rep *liveReply, asked bool) {
	c.mu.Lock()
	o, ok := c.out[path]
	if !ok {
		c.order = append(c.order, path)
	}
	c.out[path] = liveOut{rep, asked || o.asked}
	c.mu.Unlock()
	wake(c.ready)
}

func livePath(p string) bool {
	u, err := url.Parse(p)
	return err == nil && u.Host == "" && len(p) < 200 && (strings.HasPrefix(u.Path, "/api/") || strings.HasPrefix(u.Path, "/hist/") ||
		u.Path == "/logistics" || u.Path == "/sinks" || u.Path == "/hypertubes")
}

// sameSite: the page asking is this server's own (browsers let any site open a WebSocket to any other, and read it)
func sameSite(r *http.Request) bool {
	u, err := url.Parse(r.Header.Get("Origin"))
	return err == nil && strings.EqualFold(u.Host, r.Host)
}

func live(w http.ResponseWriter, r *http.Request) {
	key := r.Header.Get("Sec-WebSocket-Key")
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") || r.Header.Get("Sec-WebSocket-Version") != "13" || key == "" {
		sendError(w, http.StatusUpgradeRequired)
		return
	}
	if !sameSite(r) {
		sendError(w, http.StatusForbidden)
		return
	}
	nc, rw, err := http.NewResponseController(w).Hijack()
	if err != nil {
		sendError(w, http.StatusInternalServerError)
		return
	}
	defer nc.Close()
	nc.SetDeadline(time.Time{})
	sum := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	if _, err := io.WriteString(nc, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "+
		base64.StdEncoding.EncodeToString(sum[:])+"\r\n\r\n"); err != nil {
		return
	}
	c := &liveConn{Conn: nc, out: map[string]liveOut{}, ready: make(chan struct{}, 1), gone: make(chan struct{})}
	go c.send()
	defer close(c.gone)
	defer c.subscribe(nil)
	for {
		nc.SetReadDeadline(time.Now().Add(4 * pingEvery)) // the browser answers each ping
		msg, err := readMessage(rw.Reader)
		if err != nil {
			return
		}
		var q struct {
			Sub map[string]float64
			Get string
		}
		if len(msg) == 0 {
			continue
		}
		if json.Unmarshal(msg, &q) != nil || len(q.Sub) > maxLivePaths || q.Get != "" && !livePath(q.Get) {
			return
		}
		for p := range q.Sub {
			if !livePath(p) {
				return
			}
		}
		if q.Get != "" {
			go func() { c.queue(q.Get, liveFetch(q.Get), true) }()
		}
		if q.Sub != nil {
			c.subscribe(q.Sub)
		}
	}
}

// send writes what's queued, each as a change to what this page was last sent.
func (c *liveConn) send() {
	defer c.Close()
	sent, base := map[string]*liveReply{}, map[string]*liveReply{} // by path, and by path without its ?query
	ping := time.NewTicker(pingEvery)
	defer ping.Stop()
	for {
		select {
		case <-c.gone:
			return
		case <-ping.C: // one the browser answers itself, and one the page sees
			if c.write(9, nil) != nil || c.write(2, nil) != nil {
				return
			}
			continue
		case <-c.ready:
		}
		for {
			c.mu.Lock()
			if len(c.order) == 0 {
				c.mu.Unlock()
				break
			}
			path := c.order[0]
			c.order = c.order[1:]
			o := c.out[path]
			delete(c.out, path)
			c.mu.Unlock()
			if !o.asked && o.rep.same(sent[path]) {
				continue
			}
			bare, _, _ := strings.Cut(path, "?")
			if c.write(2, o.rep.message(path, base[bare])) != nil {
				return
			}
			if len(sent) > maxLivePaths {
				clear(sent)
			}
			sent[path], base[bare] = o.rep, o.rep
		}
	}
}

// ---- WebSocket frames (RFC 6455); written by send() only

func (c *liveConn) write(op byte, data []byte) error {
	h := []byte{0x80 | op}
	switch n := len(data); {
	case n < 126:
		h = append(h, byte(n))
	case n < 1<<16:
		h = binary.BigEndian.AppendUint16(append(h, 126), uint16(n))
	default:
		h = binary.BigEndian.AppendUint64(append(h, 127), uint64(n))
	}
	c.SetWriteDeadline(time.Now().Add(time.Minute))
	_, err := (&net.Buffers{h, data}).WriteTo(c.Conn)
	return err
}

// readMessage: the next text message, or nothing for a pong. Anything unexpected is an error, which ends the connection.
func readMessage(r *bufio.Reader) ([]byte, error) {
	var msg []byte
	for {
		var h [2]byte
		if _, err := io.ReadFull(r, h[:]); err != nil {
			return nil, err
		}
		op, n := h[0]&15, int(h[1]&127)
		if n == 126 {
			var l [2]byte
			if _, err := io.ReadFull(r, l[:]); err != nil {
				return nil, err
			}
			n = int(binary.BigEndian.Uint16(l[:]))
		}
		if h[1]&0x80 == 0 || n == 127 || op == 8 || len(msg)+n > 1<<16 {
			return nil, errors.New("closed")
		}
		b := make([]byte, 4+n)
		if _, err := io.ReadFull(r, b); err != nil {
			return nil, err
		}
		for i := range n {
			b[4+i] ^= b[i%4]
		}
		if op > 8 { // a pong (or a ping, which browsers don't send): it says the page is there
			if msg == nil {
				return nil, nil
			}
			continue
		}
		msg = append(msg, b[4:]...)
		if h[0]&0x80 != 0 {
			return msg, nil
		}
	}
}
