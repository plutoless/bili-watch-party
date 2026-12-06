package main

import (
	"errors"
	"os"
	"strconv"
	"strings"
)

type clockSample struct {
	domain string
	ns     uint64
}

type openingClock func() (clockSample, error)

func selectClock(source string) openingClock {
	if source == "--linux-boottime" {
		return linuxClock
	}
	// Explicit file source is solely for the protected deterministic fixture.
	return func() (clockSample, error) {
		data, err := os.ReadFile(source)
		if err != nil {
			return clockSample{}, err
		}
		domain, ns, ok := strings.Cut(string(data), " ")
		if !ok || domain == "" {
			return clockSample{}, errors.New("invalid logical clock sample")
		}
		reading, err := strconv.ParseUint(ns, 10, 64)
		return clockSample{domain: domain, ns: reading}, err
	}
}
