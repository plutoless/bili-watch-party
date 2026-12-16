//go:build bili_decoded_production && agora_native && raw_opening_trial && linux && amd64 && !p1_opening_trial && !raw_offline_proof

package main

// This build admits only the decoded source and has no fixture profile.
var approvedP1VendorProfile *p1TrialProfile

func fixtureOpeningRecordCount(string, localNativeInput) int { return 0 }

func (n *neutralAuthority) neutralMedia() (warm, steady []byte, offsets []int, pcm []byte, fps uint64) {
	if n.raw == nil || n.p1Trial != nil {
		return nil, nil, nil, nil, 0
	}
	return n.raw.rawHold(false), n.raw.rawHold(true), []int{0, n.raw.bytes()}, make([]byte, nativePCMBytes), rawFPS
}
