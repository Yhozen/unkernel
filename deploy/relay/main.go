// SPDX-License-Identifier: MIT
// The site's second Wisp relay, in a Cloudflare Container (deploy/relay/README.md): the guest TCP
// connections the Worker's relay (deploy/wisp.ts) cannot open, because Workers' connect() cannot reach
// hosts Cloudflare serves. The same protocol and limits as deploy/wisp.ts (Wisp v1,
// https://github.com/MercuryWorkshop/wisp-protocol): one WebSocket, many TCP streams.
//
// Packet: type u8 | stream id u32 LE | payload.
//
//	CONNECT(1): stream type u8 (1 = TCP) | port u16 LE | host; DATA(2): bytes;
//	CONTINUE(3): buffer remaining u32 LE; CLOSE(4): reason u8
package main

import (
	"context"
	"encoding/binary"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

const (
	tConnect, tData, tContinue, tClose                                                  = 1, 2, 3, 4
	rNormal, rNetwork, rInvalid, rUnreachable, rTimeout, rRefused, rBlocked, rThrottled = 0x02, 0x03, 0x41, 0x42, 0x43, 0x44, 0x48, 0x49
	sTCP                                                                                = 1
	// Packets the client may send on a stream before it waits for CONTINUE.
	buffer         = 128
	maxPayload     = 65536 - 5
	maxStreams     = 64
	sessionBytes   = 4 << 30
	connectTimeout = 10 * time.Second
)

// Mail submission and relay: never through this relay.
var blockedPorts = map[int]bool{25: true, 465: true, 587: true, 2525: true}

// Addresses this relay must not reach (checked on the address actually dialed, after DNS).
func blockedIP(ip net.IP) bool {
	if ip4 := ip.To4(); ip4 != nil {
		a, b := ip4[0], ip4[1]
		return a == 0 || a == 10 || a == 127 || a >= 224 || (a == 100 && b >= 64 && b < 128) ||
			(a == 169 && b == 254) || (a == 172 && b >= 16 && b < 32) || (a == 192 && b == 168) || (a == 198 && (b == 18 || b == 19))
	}
	return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified()
}

var dialer = &net.Dialer{
	Timeout: connectTimeout,
	Control: func(network, address string, _ syscall.RawConn) error {
		host, _, err := net.SplitHostPort(address)
		if err != nil {
			return err
		}
		if ip := net.ParseIP(host); ip == nil || blockedIP(ip) {
			return errBlocked
		}
		return nil
	},
}

var errBlocked = errors.New("blocked address")

// Open WebSockets: the Worker's Durable Object asks (GET /sessions) before it lets the container sleep.
var sessions atomic.Int64

func packet(typ byte, id uint32, payload []byte) []byte {
	b := make([]byte, 5+len(payload))
	b[0] = typ
	binary.LittleEndian.PutUint32(b[1:], id)
	copy(b[5:], payload)
	return b
}

func u32(n int) []byte { b := make([]byte, 4); binary.LittleEndian.PutUint32(b, uint32(n)); return b }

type stream struct {
	conn    net.Conn
	in      chan []byte
	pending atomic.Int32
	once    sync.Once
}

type session struct {
	ws      *websocket.Conn
	ctx     context.Context
	cancel  context.CancelFunc
	wmu     sync.Mutex
	mu      sync.Mutex
	streams map[uint32]*stream
	bytes   atomic.Int64
}

func (s *session) send(b []byte) {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	if err := s.ws.Write(s.ctx, websocket.MessageBinary, b); err != nil {
		s.cancel()
	}
}

func (s *session) count(n int) {
	if s.bytes.Add(int64(n)) > sessionBytes {
		s.ws.Close(websocket.StatusPolicyViolation, "traffic limit")
		s.cancel()
	}
}

func (s *session) finish(id uint32, reason byte) {
	s.mu.Lock()
	st := s.streams[id]
	delete(s.streams, id)
	s.mu.Unlock()
	if st == nil {
		return
	}
	st.once.Do(func() {
		close(st.in)
		if st.conn != nil {
			st.conn.Close()
		}
	})
	s.send(packet(tClose, id, []byte{reason}))
}

func reasonOf(err error) byte {
	var ne net.Error
	switch {
	case errors.Is(err, errBlocked):
		return rBlocked
	case errors.As(err, &ne) && ne.Timeout():
		return rTimeout
	case errors.Is(err, syscall.ECONNREFUSED):
		return rRefused
	default:
		return rUnreachable
	}
}

func (s *session) open(id uint32, data []byte) {
	if len(data) < 9 {
		s.send(packet(tClose, id, []byte{rInvalid}))
		return
	}
	kind, port, host := data[5], int(binary.LittleEndian.Uint16(data[6:8])), string(data[8:])
	if kind != sTCP {
		s.send(packet(tClose, id, []byte{rInvalid}))
		return
	}
	h := strings.ToLower(strings.Trim(host, "[]"))
	if h == "" || port == 0 || blockedPorts[port] || h == "localhost" || strings.HasSuffix(h, ".localhost") || strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".internal") {
		s.send(packet(tClose, id, []byte{rBlocked}))
		return
	}
	s.mu.Lock()
	if _, dup := s.streams[id]; dup || len(s.streams) >= maxStreams {
		s.mu.Unlock()
		s.send(packet(tClose, id, []byte{rThrottled}))
		return
	}
	st := &stream{in: make(chan []byte, buffer*2)}
	s.streams[id] = st
	s.mu.Unlock()
	go func() {
		conn, err := dialer.DialContext(s.ctx, "tcp", net.JoinHostPort(h, itoa(port)))
		if err != nil {
			s.finish(id, reasonOf(err))
			return
		}
		s.mu.Lock()
		if s.streams[id] != st {
			s.mu.Unlock()
			conn.Close()
			return
		}
		st.conn = conn
		s.mu.Unlock()
		// page -> socket, in order; more credit after each quarter of the buffer
		go func() {
			n := 0
			for b := range st.in {
				if _, err := conn.Write(b); err != nil {
					s.finish(id, rNetwork)
					return
				}
				n++
				p := st.pending.Add(-1)
				if n%(buffer/4) == 0 {
					s.send(packet(tContinue, id, u32(max(0, buffer-int(p)))))
				}
			}
		}()
		// socket -> page
		buf := make([]byte, maxPayload)
		for {
			k, err := conn.Read(buf)
			if k > 0 {
				s.count(k)
				s.send(packet(tData, id, buf[:k]))
			}
			if err != nil {
				s.finish(id, rNormal)
				return
			}
		}
	}()
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b [6]byte
	i := len(b)
	for ; n > 0; n /= 10 {
		i--
		b[i] = byte('0' + n%10)
	}
	return string(b[i:])
}

func (s *session) write(id uint32, payload []byte) {
	s.mu.Lock()
	st := s.streams[id]
	s.mu.Unlock()
	if st == nil {
		return
	}
	s.count(len(payload))
	if int(st.pending.Add(1)) > cap(st.in) {
		s.finish(id, rThrottled) // the client ignored the flow control
		return
	}
	defer func() { recover() }() // closed by finish meanwhile
	st.in <- payload
}

func serve(w http.ResponseWriter, r *http.Request) {
	if !allowedOrigin(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true, CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return
	}
	ws.SetReadLimit(1 << 17)
	sessions.Add(1)
	defer sessions.Add(-1)
	ctx, cancel := context.WithCancel(r.Context())
	s := &session{ws: ws, ctx: ctx, cancel: cancel, streams: map[uint32]*stream{}}
	defer func() {
		cancel()
		s.mu.Lock()
		ids := make([]uint32, 0, len(s.streams))
		for id := range s.streams {
			ids = append(ids, id)
		}
		s.mu.Unlock()
		for _, id := range ids {
			s.finish(id, rNormal)
		}
		ws.CloseNow()
	}()
	s.send(packet(tContinue, 0, u32(buffer)))
	for {
		typ, data, err := ws.Read(ctx)
		if err != nil {
			return
		}
		if typ != websocket.MessageBinary || len(data) < 5 {
			continue
		}
		id := binary.LittleEndian.Uint32(data[1:5])
		switch data[0] {
		case tConnect:
			s.open(id, data)
		case tData:
			s.write(id, data[5:])
		case tClose:
			s.mu.Lock()
			st := s.streams[id]
			delete(s.streams, id)
			s.mu.Unlock()
			if st != nil {
				st.once.Do(func() {
					close(st.in)
					if st.conn != nil {
						st.conn.Close()
					}
				})
			}
		}
	}
}

// The page's origin (WISP_ORIGINS, comma-separated). The Worker in front checks it too.
func allowedOrigin(r *http.Request) bool {
	list := os.Getenv("WISP_ORIGINS")
	if list == "" {
		return true
	}
	o := r.Header.Get("Origin")
	for _, a := range strings.Split(list, ",") {
		if strings.TrimSpace(a) == o {
			return true
		}
	}
	return false
}

func main() {
	// An image without /etc/resolv.conf: Cloudflare's resolver.
	if _, err := os.Stat("/etc/resolv.conf"); err != nil {
		net.DefaultResolver = &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, network, "1.1.1.1:53")
		}}
	}
	addr := os.Getenv("ADDR")
	if addr == "" {
		addr = ":8080"
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/sessions" {
			w.Write([]byte(itoa(int(sessions.Load())) + "\n"))
			return
		}
		if r.Header.Get("Upgrade") == "" {
			w.Write([]byte("Wisp relay: WebSocket only\n"))
			return
		}
		serve(w, r)
	})
	log.Printf("wisp relay on %s", addr)
	log.Fatal(http.ListenAndServe(addr, mux))
}
