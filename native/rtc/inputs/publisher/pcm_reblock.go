package main

import (
	"errors"
	"math"
)

const rawPCMBytes = 2048
const nativeSamples = nativePCMBytes / 2

type nativeRawEOF struct {
	rawSamples int
	remainder  frame
}

func (e nativeRawEOF) receipt() message {
	return message{"rawSamples": e.rawSamples, "remainderSamples": len(e.remainder.payload) / 2,
		"remainderFirstSample": e.remainder.aux, "remainderPts": e.remainder.pts, "remainderHash": digest(e.remainder.payload)}
}

// One merged reader cursor. The fixed storage covers four cached records or
// an incomplete audio packet and bounded decode-order video lookahead.
type nativeMedia struct {
	pull                        func() (frame, bool)
	pcm                         [4 * rawPCMBytes]byte
	pcmLen                      int
	packetSample, nextRawSample int64
	videos                      [p1OpeningRecords - 1]frame
	videoLimit                  int
	videoLen                    int
	watermark                   int64
	haveRaw, haveAudio, eof     bool
	failure                     error
	rawSamples                  int
	peakPCM, peakVideo          int
}

func pcmPTS(sample int64) (int64, bool) {
	// As in the reader, rescale from 48 kHz to microseconds, nearest with
	// signed half ties away from zero. Split before multiplying.
	seconds, remainder := sample/48000, sample%48000
	if seconds > math.MaxInt64/1_000_000 || seconds < math.MinInt64/1_000_000 {
		return 0, false
	}
	fraction := remainder * 1_000_000
	if fraction < 0 {
		fraction -= 24000
	} else {
		fraction += 24000
	}
	fraction /= 48000
	base := seconds * 1_000_000
	if (fraction > 0 && base > math.MaxInt64-fraction) || (fraction < 0 && base < math.MinInt64-fraction) {
		return 0, false
	}
	return base + fraction, true
}

func newNativeMedia(cached []frame, pull func() (frame, bool)) (*nativeMedia, error) {
	if len(cached) > defaultOpeningRecords && len(cached) != p1OpeningRecords {
		return nil, errors.New("too many cached raw records")
	}
	m := &nativeMedia{pull: pull, videoLimit: defaultOpeningRecords}
	if len(cached) == p1OpeningRecords {
		m.videoLimit = len(m.videos)
	}
	for _, f := range cached {
		if f.kind == 'E' {
			return nil, errors.New("raw EOF in the opening cache")
		}
		if err := m.add(f); err != nil {
			return nil, err
		}
	}
	return m, nil
}

func (m *nativeMedia) add(f frame) error {
	if f.kind == 'E' {
		m.eof = true
		return nil
	}
	due := f.pts
	if f.kind == 'V' {
		due = f.aux
	}
	if m.haveRaw && due < m.watermark {
		return errors.New("raw video/audio deadlines out of order")
	}
	switch f.kind {
	case 'V':
		if m.videoLen == m.videoLimit {
			return errors.New("native video lookahead capacity exceeded")
		}
		m.videos[m.videoLen] = f
		m.videoLen++
		m.peakVideo = max(m.peakVideo, m.videoLen)
	case 'A':
		size, samples := len(f.payload), int64(len(f.payload)/2)
		if size == 0 || size%2 != 0 || size > rawPCMBytes || f.aux > math.MaxInt64-samples {
			return errors.New("invalid raw PCM record")
		}
		if m.haveAudio && f.aux != m.nextRawSample {
			return errors.New("discontinuous raw PCM samples")
		}
		pts, valid := pcmPTS(f.aux)
		_, endValid := pcmPTS(f.aux + samples)
		if !valid || !endValid || pts != f.pts {
			return errors.New("invalid raw PCM timestamp")
		}
		if m.pcmLen+size > len(m.pcm) {
			return errors.New("native PCM lookahead capacity exceeded")
		}
		if !m.haveAudio {
			m.packetSample = f.aux
		}
		m.haveAudio, m.nextRawSample = true, f.aux+samples
		m.rawSamples += int(samples)
		copy(m.pcm[m.pcmLen:], f.payload)
		m.pcmLen += size
		m.peakPCM = max(m.peakPCM, m.pcmLen)
	default:
		return errors.New("invalid raw media record type")
	}
	m.haveRaw, m.watermark = true, due
	return nil
}

func (m *nativeMedia) firstPCM() frame {
	if m.pcmLen < nativePCMBytes {
		return frame{}
	}
	pts, _ := pcmPTS(m.packetSample) // The entire sampled interval was checked by add.
	return frame{kind: 'A', pts: pts, aux: m.packetSample, payload: append([]byte(nil), m.pcm[:nativePCMBytes]...)}
}

func (m *nativeMedia) next() (frame, error) {
	for m.failure == nil {
		pcmDue, _ := pcmPTS(m.packetSample)
		if m.videoLen > 0 && (m.pcmLen == 0 || m.videos[0].aux <= pcmDue || (m.eof && m.pcmLen < nativePCMBytes)) {
			v := m.videos[0]
			copy(m.videos[:], m.videos[1:m.videoLen])
			m.videoLen--
			m.videos[m.videoLen] = frame{}
			return v, nil
		}
		// Future video cannot precede the raw watermark. Cached audio at
		// equality can leave without an extra raw pull, preserving tie order
		// for video already observed at that deadline.
		if m.pcmLen >= nativePCMBytes && (m.eof || pcmDue <= m.watermark) {
			out := m.firstPCM()
			copy(m.pcm[:], m.pcm[nativePCMBytes:m.pcmLen])
			m.pcmLen -= nativePCMBytes
			m.packetSample += nativeSamples
			return out, nil
		}
		if m.eof {
			return frame{kind: 'E'}, nil
		}
		f, ok := m.pull()
		if !ok {
			m.failure = errors.New("raw media ended without framed EOF")
			break
		}
		m.failure = m.add(f)
	}
	return frame{}, m.failure
}

func (m *nativeMedia) remainder() frame {
	if !m.eof || m.pcmLen == 0 || m.pcmLen >= nativePCMBytes {
		return frame{}
	}
	pts, _ := pcmPTS(m.packetSample)
	return frame{kind: 'A', aux: m.packetSample, pts: pts, payload: append([]byte(nil), m.pcm[:m.pcmLen]...)}
}
