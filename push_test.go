package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// patched is what the page does with a diff (patch in js/poll.js).
func patched(old, p []byte) []byte {
	var out []byte
	at := 0
	for len(p) > 0 {
		n, k := binary.Uvarint(p)
		out, p = append(out, p[k:k+int(n)]...), p[k+int(n):]
		if len(p) == 0 {
			break
		}
		d, k := binary.Varint(p)
		p, at = p[k:], at+int(d)
		n, k = binary.Uvarint(p)
		out, p, at = append(out, old[at:at+int(n)]...), p[k:], at+int(n)
	}
	return out
}

func TestDiff(t *testing.T) {
	rnd := rand.New(rand.NewSource(1))
	doc := func(n int) []byte {
		var b bytes.Buffer
		for i := range n {
			fmt.Fprintf(&b, `{"ID":"Build_%d","Name":"Smelter","Productivity":%.6f,"On":%v},`, i, rnd.Float64()*100, rnd.Intn(9) > 0)
		}
		return b.Bytes()
	}
	a := doc(400)
	changed := bytes.ReplaceAll(a, []byte("true"), []byte("false"))
	for name, c := range map[string][2][]byte{
		"same": {a, a}, "changed": {a, changed}, "other values": {a, doc(400)}, "longer": {a, doc(500)}, "shorter": {a, a[:9000]},
		"from nothing": {nil, a}, "to nothing": {a, nil}, "tiny": {[]byte("[]"), []byte("[1]")}, "moved": {a, append(bytes.Clone(a[9000:]), a[:9000]...)},
	} {
		p := diff(c[0], c[1])
		if !bytes.Equal(patched(c[0], p), c[1]) {
			t.Errorf("%s: the patch doesn't give the new reply", name)
		}
		if (name == "same" || name == "moved") && len(p) > 40 {
			t.Errorf("%s: a patch of %d bytes", name, len(p))
		}
	}
	for range 300 { // bits taken out, put in and moved about
		b := bytes.Clone(a[:rnd.Intn(4000)])
		for range rnd.Intn(8) {
			i, j := rnd.Intn(len(b)+1), rnd.Intn(len(a)-200)
			b = append(append(bytes.Clone(b[:i]), a[j:j+rnd.Intn(200)]...), b[min(len(b), i+rnd.Intn(60)):]...)
		}
		if !bytes.Equal(patched(a, diff(a, b)), b) {
			t.Fatal("the patch doesn't give the new reply")
		}
	}
}

// ---- a page's side of the connection

type livePage struct {
	t    *testing.T
	c    net.Conn
	r    *bufio.Reader
	base map[string][]byte
	size int // of the last message
}

func openLive(t *testing.T, srv *httptest.Server, origin string) (*livePage, int) {
	host := strings.TrimPrefix(srv.URL, "http://")
	c, err := net.Dial("tcp", host)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	fmt.Fprintf(c, "GET /live HTTP/1.1\r\nHost: %s\r\nOrigin: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"+
		"Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n", host, origin)
	r := bufio.NewReader(c)
	res, err := http.ReadResponse(r, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode == 101 && res.Header.Get("Sec-WebSocket-Accept") != "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" { // RFC 6455's example
		t.Error("wrong Sec-WebSocket-Accept")
	}
	return &livePage{t: t, c: c, r: r, base: map[string][]byte{}}, res.StatusCode
}

func (p *livePage) send(s string) {
	h := binary.BigEndian.AppendUint16([]byte{0x81, 0x80 | 126}, uint16(len(s)))
	h = append(h, 1, 2, 3, 4)
	for i := range len(s) {
		h = append(h, s[i]^byte(i%4+1))
	}
	p.c.Write(h)
}

// next: the next reply, or false when none comes in time
func (p *livePage) next(wait time.Duration) (liveHead, string, bool) {
	p.t.Helper()
	var head liveHead
	p.c.SetReadDeadline(time.Now().Add(wait))
	h := make([]byte, 2)
	if _, err := io.ReadFull(p.r, h); err != nil {
		return head, "", false
	}
	n := int(h[1])
	if n == 126 {
		l := make([]byte, 2)
		io.ReadFull(p.r, l)
		n = int(binary.BigEndian.Uint16(l))
	} else if n == 127 {
		l := make([]byte, 8)
		io.ReadFull(p.r, l)
		n = int(binary.BigEndian.Uint64(l))
	}
	b := make([]byte, n)
	if _, err := io.ReadFull(p.r, b); err != nil {
		p.t.Fatal(err)
	}
	p.size = n
	k := 2 + int(binary.BigEndian.Uint16(b))
	if err := json.Unmarshal(b[2:k], &head); err != nil {
		p.t.Fatal(err)
	}
	data, bare := b[k:], strings.Split(head.Path, "?")[0]
	if head.Gzip {
		data = gunzip(p.t, data)
	}
	if head.Patch {
		data = patched(p.base[bare], data)
	}
	if len(data) != head.Size {
		p.t.Fatalf("%s: %d bytes instead of %d", head.Path, len(data), head.Size)
	}
	p.base[bare] = data
	return head, string(data), true
}

func TestLive(t *testing.T) {
	logi.Lock()
	keep := logi.json
	set := func(s string) { logi.json, logi.t = newBody([]byte(s)), time.Now() }
	big := `{"belts":[` + strings.Repeat(`{"id":"Belt_1","n":12345},`, 2000) + `{}],"v":`
	set(big + "1}")
	logi.Unlock()
	defer func() { logi.Lock(); logi.json = keep; logi.Unlock() }()
	srv := httptest.NewServer(handler())
	defer srv.Close()

	if _, code := openLive(t, srv, "https://elsewhere.example"); code != 403 {
		t.Errorf("another site's page: %d", code)
	}
	if code, _, _ := fetch("GET", srv.URL+"/live", nil, 5*time.Second); code != 426 {
		t.Errorf("not a WebSocket: %d", code)
	}
	p, code := openLive(t, srv, srv.URL)
	if code != 101 {
		t.Fatal(code)
	}
	p.send(`{"sub":{"/logistics":1000}}`)
	if h, s, ok := p.next(3 * time.Second); !ok || h.Status != 200 || h.Patch || h.Path != "/logistics" || s != big+"1}" {
		t.Fatalf("first reply: %v %+v", ok, h)
	}
	p.send(`{"get":"/logistics?bg=1"}`) // asked for: sent though it's the same
	if h, s, ok := p.next(3 * time.Second); !ok || !h.Patch || h.Path != "/logistics?bg=1" || s != big+"1}" {
		t.Fatalf("asked for: %v %+v", ok, h)
	}
	logi.Lock()
	set(big + "2}")
	logi.Unlock()
	if h, s, ok := p.next(3 * time.Second); !ok || !h.Patch || s != big+"2}" || p.size > 200 {
		t.Fatalf("a change: %v %+v, %d bytes", ok, h, p.size)
	}
	p.send(`{"get":"/api/nope"}`)
	if h, _, ok := p.next(3 * time.Second); !ok || h.Status != 404 {
		t.Fatalf("an unknown one: %v %+v", ok, h)
	}
	if h, _, ok := p.next(2500 * time.Millisecond); ok {
		t.Fatalf("sent again though nothing changed: %+v", h)
	}

	p.send(`{"sub":{"/logistics":60000}}`)
	p.next(1500 * time.Millisecond) // (what the last subscription had due)
	logi.Lock()
	set(big + "3}")
	logi.Unlock()
	feedNow("/logistics")
	if _, s, ok := p.next(3 * time.Second); !ok || s != big+"3}" {
		t.Fatal("a new result waits for the page's next turn")
	}

	p, _ = openLive(t, srv, srv.URL)
	p.send(`{"sub":{"/logistics":1000}}`)
	p.next(3 * time.Second)
	p.send(`{"sub":{}}`)
	for i := 0; ; i++ {
		feedMu.Lock()
		f := feeds["/logistics"]
		n := 0
		if f != nil {
			n = len(f.subs)
		}
		feedMu.Unlock()
		if n <= 1 { // the first page's
			break
		}
		if i > 30 {
			t.Fatal("still subscribed")
		}
		time.Sleep(100 * time.Millisecond)
	}
	p.send(`{"get":"/index.html"}`)
	if _, _, ok := p.next(3 * time.Second); ok {
		t.Error("/live serves other paths")
	}
}
