//go:build windows

package main

import (
	"fmt"
	"syscall"
	"unsafe"
)

var (
	advapi32       = syscall.NewLazyDLL("advapi32.dll")
	procCredReadW  = advapi32.NewProc("CredReadW")
	procCredFree   = advapi32.NewProc("CredFree")
)

type credentialW struct {
	Flags              uint32
	Type               uint32
	TargetName         *uint16
	Comment            *uint16
	LastWritten        syscall.Filetime
	CredentialBlobSize uint32
	CredentialBlob     *byte
	Persist            uint32
	AttributeCount     uint32
	Attributes         uintptr
	TargetAlias        *uint16
	UserName           *uint16
}

const credTypeGeneric = 1

// readCredentialJSON returns the UTF-8 JSON blob stored in Windows Credential
// Manager for agy's unified consumer login.
func readCredentialJSON() ([]byte, error) {
	target, err := syscall.UTF16PtrFromString("gemini:antigravity-unified")
	if err != nil {
		return nil, err
	}
	var cred *credentialW
	ok, _, callErr := procCredReadW.Call(uintptr(unsafe.Pointer(target)), credTypeGeneric, 0, uintptr(unsafe.Pointer(&cred)))
	if ok == 0 {
		return nil, fmt.Errorf("CredReadW failed: %v", callErr)
	}
	defer procCredFree.Call(uintptr(unsafe.Pointer(cred)))
	if cred.CredentialBlob == nil || cred.CredentialBlobSize == 0 {
		return nil, fmt.Errorf("credential blob is empty")
	}
	blob := unsafe.Slice(cred.CredentialBlob, int(cred.CredentialBlobSize))
	out := make([]byte, len(blob))
	copy(out, blob)
	return out, nil
}
