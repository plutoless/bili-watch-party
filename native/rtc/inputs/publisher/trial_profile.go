package main

import (
	"bytes"
	"encoding/json"
	"io"
)

type productProfileClaim struct {
	ID         string          `json:"id"`
	StartupID  string          `json:"startupId"`
	Generation int             `json:"generation"`
	Binding    json.RawMessage `json:"binding"`
}

// Recompute the existing app commitment over its exact canonical JSON.
// An echoed startup ID alone cannot attest which profile it covered.
func (claim productProfileClaim) matchesGrant(authority localStartupInput) bool {
	if localProfilePrefix+digest(claim.Binding) != authority.ID {
		return false
	}
	var fields []json.RawMessage
	if json.Unmarshal(claim.Binding, &fields) != nil || len(fields) != 8 {
		return false
	}
	// The leading fields carry room, attempt, epoch and host revision. Each
	// process also checks the values it independently consumes on this side.
	for i, value := range []any{authority.Generation, authority.Domain, authority.ExpiryNS, claim.ID} {
		expected, _ := json.Marshal(value)
		if !bytes.Equal(fields[i+4], expected) {
			return false
		}
	}
	return true
}

func verifiedProfileID(authority localStartupInput) string {
	var claim productProfileClaim
	decoder := json.NewDecoder(bytes.NewReader(authority.Profile))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&claim) != nil || decoder.Decode(new(any)) != io.EOF ||
		claim.StartupID != authority.ID || claim.Generation != authority.Generation || !claim.matchesGrant(authority) {
		return ""
	}
	return claim.ID
}

func trialOpeningRecordCount(authority localStartupInput, input localNativeInput) int {
	id := verifiedProfileID(authority)
	if rawOpeningTrial {
		if aspect, _ := verifiedRawPlan(id); aspect != "" && input.Width == rawWidth && input.Height == rawHeight {
			return p1OpeningRecords
		}
		return 0
	}
	return fixtureOpeningRecordCount(id, input)
}
