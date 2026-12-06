package main

import (
	"bytes"
	"encoding/json"
	"regexp"
)

type parameterHashes struct{ SPS, PPS string }

type p1TrialProfile struct {
	Version, Width, Height, InitialRecordCount int
	Name                                       string
	WindowMS                                   uint64
	SourceParameters                           parameterHashes
	EncodedPrefix                              []struct {
		Ordinal      int
		PTSUs, DTSUs int64
		Key          bool
		SHA256       string
	}
	PCM struct {
		Ordinal, Samples int
		PTSUs, Sample    int64
		SHA256           string
	}
	Neutral struct {
		WarmupSHA256, MarkedSHA256, PCMSHA256 string
		parameterHashes
		Offsets []int
	}
}

var annexBStart = regexp.MustCompile("\\x00\\x00(?:\\x00)?\\x01")

func openingParameterHashes(au []byte) (parameterHashes, bool) {
	var found parameterHashes
	starts := annexBStart.FindAllIndex(au, -1)
	for i, start := range starts {
		end := len(au)
		if i+1 < len(starts) {
			end = starts[i+1][0]
		}
		nal := au[start[1]:end]
		if len(nal) == 0 {
			return parameterHashes{}, false
		}
		switch nal[0] & 31 {
		case 7:
			if found.SPS != "" || found.PPS != "" {
				return parameterHashes{}, false
			}
			found.SPS = digest(nal)
		case 8:
			if found.SPS == "" || found.PPS != "" {
				return parameterHashes{}, false
			}
			found.PPS = digest(nal)
		case 5:
			return found, found.SPS != "" && found.PPS != ""
		}
	}
	return parameterHashes{}, false
}

func loadP1VendorProfile(manifest, warm, steady, pcm []byte) *p1TrialProfile {
	var profile p1TrialProfile
	if json.Unmarshal(manifest, &profile) != nil || profile.Version != 1 || profile.Name != "p1-opening-trial" ||
		profile.InitialRecordCount != p1OpeningRecords || profile.WindowMS != 8000 || len(profile.EncodedPrefix) != p1OpeningRecords-1 ||
		profile.Neutral.WarmupSHA256 != digest(warm) || profile.Neutral.MarkedSHA256 != digest(steady) ||
		profile.Neutral.PCMSHA256 != digest(pcm) || !bytes.Equal(pcm, make([]byte, nativePCMBytes)) || len(warm) > 1024 {
		return nil
	}
	offsets := profile.Neutral.Offsets
	if len(offsets) != 33 || offsets[0] != 0 || offsets[len(offsets)-1] != len(steady) {
		return nil
	}
	for i := 1; i < len(offsets); i++ {
		if offsets[i] <= offsets[i-1] || offsets[i] > len(steady) || offsets[i]-offsets[i-1] > 1024 {
			return nil
		}
	}
	for _, key := range [][]byte{warm, steady[:offsets[1]]} {
		parameters, ok := openingParameterHashes(key)
		if !ok || parameters != profile.Neutral.parameterHashes || parameters.SPS == profile.SourceParameters.SPS ||
			parameters.PPS == profile.SourceParameters.PPS {
			return nil
		}
	}
	return &profile
}

func (profile *p1TrialProfile) matchesOpening(records []frame) bool {
	if len(records) != profile.InitialRecordCount {
		return false
	}
	for i, expected := range profile.EncodedPrefix {
		f := records[i]
		if expected.Ordinal != i+1 || f.kind != 'V' || f.key != expected.Key || f.pts != expected.PTSUs ||
			f.aux != expected.DTSUs || digest(f.payload) != expected.SHA256 {
			return false
		}
	}
	params, ok := openingParameterHashes(records[0].payload)
	pcm := records[len(records)-1]
	return ok && params == profile.SourceParameters && profile.PCM.Ordinal == len(records) && pcm.kind == 'A' && !pcm.key &&
		pcm.pts == profile.PCM.PTSUs && pcm.aux == profile.PCM.Sample && len(pcm.payload) == profile.PCM.Samples*2 &&
		digest(pcm.payload) == profile.PCM.SHA256
}
