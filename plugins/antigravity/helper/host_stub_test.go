//go:build !js

package main

import (
	"context"
	"crypto/x509"
	"errors"
	"net"
	"runtime"
)

func hostOS() string                      { return runtime.GOOS }
func hostArch() string                    { return runtime.GOARCH }
func hostRoots() *x509.CertPool           { return nil }
func readCredentialJSON() ([]byte, error) { return nil, errors.New("no credential in tests") }
func serve(func(inMsg))                   {}
func emit(map[string]any)                 {}

func dialHost(ctx context.Context, network, addr string) (net.Conn, error) {
	return new(net.Dialer).DialContext(ctx, network, addr)
}
