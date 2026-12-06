package main

import (
	"encoding/json"
	"io"
	"os"
	"strings"
)

// The opt-in local fixture writes synchronously on the control goroutine,
// exercising the same sink dependency as a noisy native API call.
func writeFixtureDiagnostics(cmd command) bool {
	if cmd.Op == "hello" {
		row := message{"event": "hello", "id": cmd.ID, "generation": 0, "incarnation": "vendor-stdout",
			"domain": cmd.Domain, "permitId": ""}
		if json.NewEncoder(os.Stdout).Encode(row) != nil || json.NewEncoder(os.Stderr).Encode(row) != nil {
			return false
		}
	}
	block := strings.Repeat("fixture diagnostic output\n", 4096)
	for _, stream := range []*os.File{os.Stdout, os.Stderr} {
		for i := 0; i < 16; i++ {
			if _, err := io.WriteString(stream, block); err != nil {
				return false
			}
		}
	}
	return true
}
