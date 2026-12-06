package main

import (
	"encoding/json"
	"io"
	"time"
)

// Scratch diagnostics can be dropped. No authority or control response waits
// for the diagnostic consumer, including when the child is closing.
func startDiagnostics(output io.Writer) (chan<- message, func()) {
	queue := make(chan message, 64)
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		encoder := json.NewEncoder(output)
		for {
			select {
			case entry := <-queue:
				if encoder.Encode(entry) != nil {
					return
				}
			case <-stop:
				for len(queue) > 0 {
					if encoder.Encode(<-queue) != nil {
						return
					}
				}
				return
			}
		}
	}()
	return queue, func() {
		close(stop)
		select {
		case <-done:
		case <-time.After(10 * time.Millisecond):
		}
	}
}
