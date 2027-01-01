//go:build js

package main

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"syscall/js"
	_ "unsafe" // go:linkname
)

var (
	host       = js.Global().Get("agyHost")
	uint8Array = js.Global().Get("Uint8Array")
)

// crypto/tls sees no AES instructions on wasm and would offer ChaCha20 first; agy
// offers AES-GCM first.
//
//go:linkname hasAESGCMHardwareSupport crypto/tls.hasAESGCMHardwareSupport
var hasAESGCMHardwareSupport bool

func init() { hasAESGCMHardwareSupport = true }

func bytesToGo(v js.Value) []byte {
	b := make([]byte, v.Length())
	js.CopyBytesToGo(b, v)
	return b
}

func bytesToJS(b []byte) js.Value {
	v := uint8Array.New(len(b))
	js.CopyBytesToJS(v, b)
	return v
}

func hostOS() string   { return host.Get("os").String() }
func hostArch() string { return host.Get("arch").String() }

func hostRoots() *x509.CertPool {
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM([]byte(host.Call("roots").String()))
	return pool
}

func readCredentialJSON() ([]byte, error) {
	result := host.Call("readCredential")
	if message := result.Get("error"); !message.IsUndefined() {
		return nil, errors.New(message.String())
	}
	return bytesToGo(result.Get("bytes")), nil
}

func serve(handle func(inMsg)) {
	host.Call("serve", js.FuncOf(func(_ js.Value, args []js.Value) any {
		msg := args[0]
		str := func(name string) string {
			if v := msg.Get(name); !v.IsUndefined() {
				return v.String()
			}
			return ""
		}
		m := inMsg{
			ID:           int64(msg.Get("id").Int()),
			Op:           str("op"),
			Body:         str("body"),
			Endpoint:     str("endpoint"),
			TrajectoryID: str("trajectoryId"),
			Retry:        msg.Get("retry").Truthy(),
		}
		if target := msg.Get("target"); !target.IsUndefined() {
			m.Target = int64(target.Int())
		}
		go handle(m)
		return nil
	}))
	select {}
}

func emit(msg map[string]any) {
	if b, ok := msg["bytes"].([]byte); ok {
		msg["bytes"] = bytesToJS(b)
	}
	host.Call("emit", msg)
}

type hostConn struct {
	net.Conn
	socket js.Value
}

func (c hostConn) Write(b []byte) (int, error) {
	c.socket.Call("write", bytesToJS(b))
	return len(b), nil
}

func (c hostConn) Close() error {
	c.socket.Call("destroySoon") // flushes pending writes first
	return c.Conn.Close()
}

func dialHost(ctx context.Context, network, addr string) (net.Conn, error) {
	hostname, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	connected := make(chan struct{})
	readable := make(chan struct{}, 1)
	closed := make(chan string, 1)
	var onConnect, onReadable, onClose js.Func
	onConnect = js.FuncOf(func(js.Value, []js.Value) any {
		close(connected)
		return nil
	})
	onReadable = js.FuncOf(func(js.Value, []js.Value) any {
		select {
		case readable <- struct{}{}:
		default:
		}
		return nil
	})
	onClose = js.FuncOf(func(_ js.Value, args []js.Value) any {
		closed <- args[0].String()
		close(readable)
		onConnect.Release()
		onReadable.Release()
		onClose.Release()
		return nil
	})
	socket := host.Call("dial", hostname, port, onConnect, onReadable, onClose)
	select {
	case <-connected:
	case reason := <-closed:
		return nil, fmt.Errorf("dial %s %s: %s", network, addr, reason)
	case <-ctx.Done():
		socket.Call("destroy")
		return nil, ctx.Err()
	}
	local, remote := net.Pipe()
	go func() {
		defer remote.Close()
		for range readable {
			for chunk := socket.Call("read"); !chunk.IsNull(); chunk = socket.Call("read") {
				if _, err := remote.Write(bytesToGo(chunk)); err != nil {
					return
				}
			}
		}
	}()
	return hostConn{local, socket}, nil
}
