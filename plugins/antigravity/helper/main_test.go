package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestRefreshLockedSelectsOAuthClient(t *testing.T) {
	legacySecret, err := base64.StdEncoding.DecodeString(clientSecretB64)
	if err != nil {
		t.Fatalf("decode legacy secret: %v", err)
	}
	unifiedSecret, err := base64.StdEncoding.DecodeString(unifiedClientSecretB64)
	if err != nil {
		t.Fatalf("decode unified secret: %v", err)
	}

	cases := []struct {
		name       string
		unified    bool
		wantID     string
		wantSecret string
	}{
		{
			name:       "legacy",
			unified:    false,
			wantID:     oauthClientID,
			wantSecret: string(legacySecret),
		},
		{
			name:       "unified",
			unified:    true,
			wantID:     unifiedOAuthClientID,
			wantSecret: string(unifiedSecret),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var got url.Values
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, err := io.ReadAll(r.Body)
				if err != nil {
					t.Errorf("read body: %v", err)
				}
				got, err = url.ParseQuery(string(body))
				if err != nil {
					t.Errorf("parse form: %v", err)
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"access_token":"new-access","refresh_token":"new-refresh","expires_in":3600}`))
			}))
			defer srv.Close()

			prev := tokenEndpoint
			tokenEndpoint = srv.URL
			defer func() { tokenEndpoint = prev }()

			tm := &tokenManager{
				client:  newOAuthClient(nil),
				refresh: "old-refresh",
				unified: tc.unified,
			}
			if err := tm.refreshLocked(context.Background()); err != nil {
				t.Fatalf("refreshLocked: %v", err)
			}
			if got.Get("grant_type") != "refresh_token" {
				t.Fatalf("grant_type = %q, want refresh_token", got.Get("grant_type"))
			}
			if got.Get("client_id") != tc.wantID {
				t.Fatalf("client_id = %q, want %q", got.Get("client_id"), tc.wantID)
			}
			if got.Get("client_secret") != tc.wantSecret {
				t.Fatalf("client_secret mismatch for %s", tc.name)
			}
			if got.Get("refresh_token") != "old-refresh" {
				t.Fatalf("refresh_token = %q, want old-refresh", got.Get("refresh_token"))
			}
			if tm.access != "new-access" || tm.refresh != "new-refresh" || tm.expiry.IsZero() {
				t.Fatalf("token fields not updated: access=%q refresh=%q expiry=%v", tm.access, tm.refresh, tm.expiry)
			}
		})
	}
}

func TestStoredTokenUnifiedJSON(t *testing.T) {
	cases := []struct {
		raw  string
		want bool
	}{
		{`{"token":{"access_token":"a"},"auth_method":"consumer"}`, false},
		{`{"token":{"access_token":"a"},"auth_method":"consumer","unified":false}`, false},
		{`{"token":{"access_token":"a"},"auth_method":"consumer","unified":true}`, true},
	}
	for _, tc := range cases {
		var tok storedToken
		if err := json.Unmarshal([]byte(tc.raw), &tok); err != nil {
			t.Fatalf("unmarshal %s: %v", tc.raw, err)
		}
		if tok.Unified != tc.want {
			t.Fatalf("Unified = %v for %s, want %v", tok.Unified, tc.raw, tc.want)
		}
	}
}
