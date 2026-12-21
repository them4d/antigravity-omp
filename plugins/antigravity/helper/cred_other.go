//go:build !windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
)

func readCredentialJSON() ([]byte, error) {
	candidates := []string{}
	if dir := os.Getenv("ANTIGRAVITY_GEMINI_DIR"); dir != "" {
		candidates = append(candidates, filepath.Join(dir, "antigravity-cli", "antigravity-oauth-token"))
	}
	if home, err := os.UserHomeDir(); err == nil {
		candidates = append(candidates, filepath.Join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"))
	}
	for _, candidate := range candidates {
		if data, err := os.ReadFile(candidate); err == nil {
			return data, nil
		}
	}
	return nil, fmt.Errorf("antigravity credential file not found")
}
