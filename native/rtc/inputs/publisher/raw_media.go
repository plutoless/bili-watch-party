package main

import (
	"bufio"
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

//go:embed raw-profile.json
var rawProfileManifest []byte

type decodedSourceProfile struct {
	SampleAspects        []string
	NativeVideo          bool
	PublisherInput       string
	WindowMS             uint64
	RoomPlaybackControls bool
}

func (p decodedSourceProfile) usesGenerationLifetime() bool {
	return p.PublisherInput == "decoded-fd" && p.WindowMS == 0
}

var rawProfile = func() decodedSourceProfile {
	var profile decodedSourceProfile
	if json.Unmarshal(rawProfileManifest, &profile) != nil {
		return decodedSourceProfile{}
	}
	return profile
}()

type rawSize struct{ width, height int }

func (s rawSize) allowed() bool {
	if !rawProfile.NativeVideo {
		return s == (rawSize{rawWidth, rawHeight})
	}
	return s.width >= 2 && s.height >= 2 && s.width%2 == 0 && s.height%2 == 0 &&
		max(s.width, s.height) <= 1280 && min(s.width, s.height) <= 720
}

func (s rawSize) bytes() int     { return s.width * s.height * 3 / 2 }
func (s rawSize) String() string { return fmt.Sprintf("%dx%d", s.width, s.height) }

type rawVideoPlan struct {
	aspect        string
	endPTS        int64
	displayEndPTS int64
	rawSize
}

func (s rawSize) binding(aspect string) string {
	binding := digest(rawProfileManifest) + "\n" + aspect
	if rawProfile.NativeVideo {
		binding += "\n" + s.String() + "\n" + os.Getenv("BILI_RAW_VIDEO_END")
		if displayEnd := os.Getenv("BILI_RAW_DISPLAY_END"); displayEnd != "" {
			binding += "\n" + displayEnd
		}
	}
	return binding
}

func (s rawSize) rawAspectForID(id string) string {
	for _, aspect := range rawProfile.SampleAspects {
		if digest([]byte(s.binding(aspect))) == id {
			return aspect
		}
	}
	return ""
}

type rawRecovery struct {
	PTS    int64 `json:"pts"`
	Sample int64 `json:"sample"`
}

func (s rawSize) rawRecoveryAspect(id, identity string, target rawRecovery) string {
	pts, ok := pcmPTS(target.Sample)
	if !ok || target.Sample <= 0 || pts <= 0 || pts != target.PTS || identity == "" {
		return ""
	}
	for _, aspect := range rawProfile.SampleAspects {
		binding := fmt.Sprintf("%s\nrecovery\n%s\n%d\n%d", s.binding(aspect), identity, target.PTS, target.Sample)
		if digest([]byte(binding)) == id {
			return aspect
		}
	}
	return ""
}

func (s rawSize) verifiedRawPlan(id string) (rawVideoPlan, *rawRecovery) {
	endValue := os.Getenv("BILI_RAW_VIDEO_END")
	end, err := strconv.ParseInt(endValue, 10, 64)
	if !s.allowed() || rawProfile.NativeVideo && (err != nil || end <= 0 || endValue != strconv.FormatInt(end, 10)) {
		return rawVideoPlan{}, nil
	}
	plan := rawVideoPlan{rawSize: s, endPTS: end, displayEndPTS: end}
	if display, present := os.LookupEnv("BILI_RAW_DISPLAY_END"); present {
		displayEnd, err := strconv.ParseInt(display, 10, 64)
		if !rawProfile.NativeVideo || err != nil || display != strconv.FormatInt(displayEnd, 10) ||
			displayEnd <= end || displayEnd-end > 2_000_000 {
			return rawVideoPlan{}, nil
		}
		plan.displayEndPTS = displayEnd
	}
	value, present := os.LookupEnv("BILI_RAW_RECOVERY")
	if !present {
		plan.aspect = s.rawAspectForID(id)
		return plan, nil
	}
	var target rawRecovery
	decoder := json.NewDecoder(strings.NewReader(value))
	decoder.DisallowUnknownFields()
	if len(value) > 128 || decoder.Decode(&target) != nil || decoder.Decode(new(any)) != io.EOF {
		return rawVideoPlan{}, nil
	}
	plan.aspect = s.rawRecoveryAspect(id, rawSourceIdentity(rawSourceFD), target)
	return plan, &target
}

const (
	rawSourceFD = 9
	rawWidth    = 852
	rawHeight   = 480
	// The SDK takes an integer encoder setting. Presentation is paced from
	// each source record's timestamp, independent of this nominal rate.
	rawFPS    = 30
	rawWindow = 8 * time.Second
)

const decoderCloseLimit = time.Second

var invalidRaw = errors.New("raw opening media refused")
var rawCloseUnconfirmed = errors.New("raw decoder closure unconfirmed")

type rawColor struct {
	primaries, transfer, matrix, level int
	rawSize
}

type rawPartial struct {
	sample int64
	count  int
	hash   string
}

// The producer records termination before closing frames, which publishes
// err and partial to this cursor. Only the consumer sets eof.
type rawLane struct {
	frames  <-chan frame
	err     error
	partial *rawPartial
	eof     bool
}

type rawMedia struct {
	wake                 <-chan struct{}
	interrupted          bool
	cancel               context.CancelFunc
	done                 chan struct{}
	ctx                  context.Context
	video, audio         rawLane
	failure              error
	lastPicturePTS       int64
	acceptedAudioEnd     int64 // Source samples only, excluding transport padding.
	coverageChanged      chan struct{}
	readyThrough         atomic.Int64 // Ordered, validated decoded picture frontier.
	pendingPicturePTS    int64        // Known next PTS while its pixels are pending.
	videoEndPTS          int64
	pictureInterval      int64
	nextVideo, nextAudio frame
	staged               [4]frame
	color                rawColor
	position             *rawRecovery
	authoredPacing       bool
	source               *os.File
}

var rawDecoderPath = "/usr/bin/ffmpeg"

func rawDecoder(ctx context.Context, source *os.File, seekPTS int64, args ...string) *exec.Cmd {
	input := []string{"-nostdin", "-hide_banner", "-nostats", "-xerror", "-threads", "1",
		"-filter_threads", "1", "-copyts", "-protocol_whitelist", "file", "-noautorotate",
		"-f", "mov", "-enable_drefs", "0", "-probesize", "262144", "-analyzeduration", "1000000"}
	if seekPTS > 0 {
		// Use the MOV index in source time and keep frames decoded before
		// the target so they can establish the authored covering interval.
		seconds := fmt.Sprintf("%d.%06d", seekPTS/1_000_000, seekPTS%1_000_000)
		input = append(input, "-seek_timestamp", "1", "-ss", seconds, "-noaccurate_seek")
	}
	input = append(input, "-i", "/proc/self/fd/3")
	cmd := exec.CommandContext(ctx, rawDecoderPath, append(input, args...)...)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
	cmd.ExtraFiles = []*os.File{source}
	rawDecoderLifetime(cmd)
	return cmd
}

func (m *rawMedia) coverThrough(pts int64) {
	m.readyThrough.Store(pts)
	select {
	case m.coverageChanged <- struct{}{}:
	default:
	}
}

type readAhead struct {
	records int
	spanUS  int64
}

// Read opportunistically up to the timestamp span or the record cap,
// whichever comes first. A single frame can straddle the time bound (VFR
// or an authored gap). The first record is available immediately.
func bufferRaw(ctx context.Context, input <-chan frame, output chan<- frame, limit readAhead, frontier *rawMedia) {
	defer close(output)
	queue := make([]frame, 0, limit.records)
	var color *rawColor
	for input != nil || len(queue) > 0 {
		read := input
		var write chan<- frame
		var head frame
		if n := len(queue); n > 0 {
			head = queue[0]
			write = output
			if n == limit.records || queue[n-1].pts-head.pts >= limit.spanUS {
				read = nil
			}
		}
		select {
		case <-ctx.Done():
			return
		case f, ok := <-read:
			if ok {
				if frontier != nil {
					if color == nil {
						color = f.color
					}
					if f.color == nil || *f.color != *color {
						// Leave validation failure to the ordered consumer.
						frontier = nil
					} else {
						frontier.coverThrough(f.pts)
					}
				}
				queue = append(queue, f)
			} else {
				if frontier != nil && frontier.video.err == nil && ctx.Err() == nil {
					// Only clean EOF establishes the final picture hold.
					frontier.coverThrough(frontier.videoEndPTS)
				}
				input = nil
			}
		case write <- head:
			copy(queue, queue[1:])
			queue[len(queue)-1] = frame{}
			queue = queue[:len(queue)-1]
		}
	}
}

func putRaw(ctx context.Context, output chan<- frame, f frame) bool {
	select {
	case output <- f:
		return true
	case <-ctx.Done():
		return false
	}
}

var videoInfo = regexp.MustCompile(`n:\s*(\d+)\s+pts:\s*(-?\d+).*\bfmt:(\S+)\s+sar:(\S+)\s+s:(\S+)`)
var colorInfo = regexp.MustCompile(`color_range:(\S+) color_space:(\S+) color_primaries:(\S+) color_trc:(\S+)`)

// Clean pipe exhaustion requires the reader to validate the whole stream
// and the owned decoder to exit successfully. Every other path reaps it.
func runRawDecoder(ctx context.Context, cmd *exec.Cmd, read func(io.Reader, io.Reader) error) (terminal error) {
	started, waited := false, false
	defer func() {
		if started {
			terminal = rawDecoderTerminal(ctx, terminal)
		}
		if started && !waited {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()

	data, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	log, err := cmd.StderrPipe()
	if err != nil {
		_ = data.Close()
		return err
	}
	if err := cmd.Start(); err != nil {
		_ = data.Close()
		_ = log.Close()
		return err
	}
	started = true
	if err := read(data, log); err != nil {
		return err
	}
	var extra [1]byte
	n, err := io.ReadFull(data, extra[:])
	if n != 0 {
		return fmt.Errorf("%w: unexpected data after raw decoder records", invalidRaw)
	}
	if err != io.EOF {
		return err
	}
	terminal = cmd.Wait()
	waited = true
	return terminal
}

func rawDecoderTerminal(ctx context.Context, err error) error {
	if errors.Is(err, invalidRaw) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		if status, ok := exit.Sys().(syscall.WaitStatus); ok &&
			(!status.Signaled() || status.Signal() != syscall.SIGKILL) {
			return err
		}
	}
	// A read/scan error or SIGKILL after cancellation may be the effect
	// of CommandContext closing the decoder, not an independent fault.
	if stopped := ctx.Err(); stopped != nil {
		return stopped
	}
	return err
}

var errTrimmedPicture = errors.New("covering picture precedes trim")

func readRawVideo(ctx context.Context, source *os.File, output chan<- frame, plan rawVideoPlan, target, seekPTS int64) error {
	// Keep a short pixel window before the target. Inspect every decoded PTS
	// before trim, even when its uncompressed picture stays inside FFmpeg.
	var trim int64
	if seekPTS > 0 {
		trim = max(0, min(target, plan.endPTS)-100_000)
	}
	read := func(start int64) error {
		filter := "settb=AVTB,showinfo@raw"
		if start > 0 {
			filter += fmt.Sprintf(",trim=start_pts=%d", start)
		}
		cmd := rawDecoder(ctx, source, seekPTS, "-an", "-sn", "-dn", "-map", "0:v:0",
			"-vf", filter, "-c:v", "rawvideo", "-pix_fmt", "+yuv420p",
			"-fps_mode", "passthrough", "-threads:v", "1", "-f", "rawvideo", "pipe:1")
		return runRawDecoder(ctx, cmd, func(data, log io.Reader) error {
			return decodeRawVideo(ctx, data, log, output, plan, target, seekPTS, start)
		})
	}
	err := read(trim)
	if err == errTrimmedPicture && ctx.Err() == nil {
		// A held picture can span the whole window. No frames have been
		// emitted yet. Recover its pixels using the original indexed read.
		return read(0)
	}
	return err
}

func decodeRawVideo(ctx context.Context, data, log io.Reader, output chan<- frame, plan rawVideoPlan, target, seekPTS, trim int64) error {
	const name = "showinfo@raw"
	lines := bufio.NewScanner(log)
	var parsed []string
	var count int64
	var previous int64 = -1
	var covering frame
	// A valid showinfo header precedes the (potentially slow) raw pipe
	// transfer. Give the preceding picture its exact end as soon as known.
	// Closing without a timestamp still requires a clean decoder EOF.
	var following chan int64
	defer func() {
		if following != nil {
			close(following)
		}
	}()
	var started bool
	wantSAR := strings.Replace(plan.aspect, ":", "/", 1)
	for lines.Scan() {
		line := lines.Text()
		if !strings.Contains(line, name) {
			continue
		}
		if info := videoInfo.FindStringSubmatch(line); info != nil {
			if parsed != nil {
				return invalidRaw
			}
			parsed = info
			continue
		}
		if strings.Contains(line, "color_range:") && parsed != nil {
			color, ok := parseRawColor(colorInfo.FindStringSubmatch(line))
			index, indexErr := strconv.ParseInt(parsed[1], 10, 64)
			pts, ptsErr := strconv.ParseInt(parsed[2], 10, 64)
			if !ok || indexErr != nil || ptsErr != nil || index != count ||
				pts <= previous || count == 0 && (seekPTS == 0 && pts != 0 || pts > target) ||
				parsed[3] != "yuv420p" || (parsed[4] != wantSAR && !(wantSAR == "1/1" && parsed[4] == "0/1")) ||
				parsed[5] != plan.String() {
				return invalidRaw
			}
			parsed = nil
			count++
			previous = pts
			if pts < trim {
				continue
			}
			if trim > 0 && pts > target && !started && covering.payload == nil {
				return errTrimmedPicture
			}
			if following != nil {
				following <- pts
				close(following)
				following = nil
			}
			pixels := covering.payload
			holding := target > 0 && pts <= target
			if !holding || pixels == nil {
				pixels = make([]byte, plan.bytes())
			}
			if _, err := io.ReadFull(data, pixels); err != nil {
				return err
			}
			color.rawSize = plan.rawSize
			current := frame{kind: 'V', pts: pts, aux: pts, payload: pixels, color: &color}
			if holding {
				covering = current
				continue
			}
			if !started && target > 0 {
				// Successive presentation timestamps give the covering
				// interval. Neither decoder preroll nor a guessed period is sent.
				covering.key = true
				if covering.payload == nil {
					return invalidRaw
				}
				if !putRaw(ctx, output, covering) {
					return ctx.Err()
				}
				covering = frame{}
				started = true
			}
			following = make(chan int64, 1)
			current.followingPTS = following
			current.key = !started
			if !putRaw(ctx, output, current) {
				return ctx.Err()
			}
			started = true
		}
	}
	if err := lines.Err(); err != nil {
		return err
	}
	if parsed == nil && count > 0 && previous < trim {
		return errTrimmedPicture
	}
	if parsed == nil && !started && covering.payload != nil && target < max(plan.endPTS, plan.displayEndPTS) {
		covering.key = true
		if !putRaw(ctx, output, covering) {
			return ctx.Err()
		}
		started = true
	}
	if parsed != nil || !started {
		return io.ErrUnexpectedEOF
	}
	return nil
}

func parseRawColor(fields []string) (rawColor, bool) {
	if len(fields) != 5 {
		return rawColor{}, false
	}
	rangeID, levelOK := map[string]int{"unknown": 0, "tv": 1, "pc": 2}[fields[1]]
	matrix, matrixOK := map[string]int{"unknown": 2, "bt709": 1, "fcc": 4, "bt470bg": 5, "smpte170m": 6, "smpte240m": 7, "bt2020nc": 9, "bt2020c": 10}[fields[2]]
	primaries, primariesOK := map[string]int{"unknown": 2, "bt709": 1, "bt470m": 4, "bt470bg": 5, "smpte170m": 6, "smpte240m": 7, "film": 8, "bt2020": 9}[fields[3]]
	transfer, transferOK := map[string]int{"unknown": 2, "bt709": 1, "gamma22": 4, "gamma28": 5, "smpte170m": 6, "smpte240m": 7, "linear": 8, "iec61966-2-1": 13, "bt2020-10": 14, "bt2020-12": 15, "smpte2084": 16, "arib-std-b67": 18}[fields[4]]
	return rawColor{primaries: primaries, transfer: transfer, matrix: matrix, level: rangeID}, levelOK && matrixOK && primariesOK && transferOK
}

var audioInfo = regexp.MustCompile(`n:\s*(\d+)\s+pts:\s*(-?\d+).*\bfmt:s16\s+channels:1\s+chlayout:mono\s+rate:48000\s+nb_samples:(\d+)`)

// Keep source time within a quarter of a 10 ms SDK block of the decoded
// sample count. Even the two extremes cannot conceal a missing or repeated
// block. The budget does not grow with playback duration.
const rawAudioTolerance = nativeSamples / 4

func rawAudioAligned(pts, sample int64) bool {
	offset := pts - sample
	return offset >= -rawAudioTolerance && offset <= rawAudioTolerance
}

func rawAudioPTS(timestamp string) (int64, bool) {
	pts, err := strconv.ParseInt(timestamp, 10, 64)
	return pts, err == nil && pts >= 0 && timestamp == strconv.FormatInt(pts, 10)
}

func readRawAudio(ctx context.Context, source *os.File, output chan<- frame) (*rawPartial, error) {
	return readRecoveryAudio(ctx, source, output, 0)
}

// Only exact, bound intermediates cross the existing encoded transport. The
// read-only source stays with this process and its two direct decoder children.
func openRawMedia(parent, startup context.Context, plan rawVideoPlan, position *rawRecovery) (*rawMedia, error) {
	if plan.aspect == "" || !plan.allowed() {
		return nil, invalidRaw
	}
	var stat syscall.Stat_t
	flags, _, flagErr := syscall.Syscall(syscall.SYS_FCNTL, rawSourceFD, syscall.F_GETFL, 0)
	if syscall.Fstat(rawSourceFD, &stat) != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFREG ||
		stat.Size <= 0 || flagErr != 0 || flags&syscall.O_ACCMODE != syscall.O_RDONLY {
		return nil, invalidRaw
	}
	syscall.CloseOnExec(rawSourceFD)
	source := os.NewFile(rawSourceFD, "admitted raw source")
	// The startup context carries the remaining Room grant. Bound standalone callers too.
	preparation, stop := context.WithTimeout(startup, openingPreparationLimit)
	defer stop()
	media, err := prepareRawMedia(parent, preparation, source, plan, position)
	if err != nil {
		_ = source.Close()
	} else {
		media.source = source
	}
	return media, err
}

// The peer owns the admitted descriptor. Replacing a decoder never replaces
// the file or closes the descriptor used by the next decoder.
func prepareRawMedia(parent, preparation context.Context, source *os.File, plan rawVideoPlan, position *rawRecovery) (*rawMedia, error) {
	if err := preparation.Err(); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(parent)
	video, audio := make(chan frame), make(chan frame)
	pictures, sound := make(chan frame), make(chan frame)
	media := &rawMedia{coverageChanged: make(chan struct{}, 1), cancel: cancel, done: make(chan struct{}), ctx: ctx, video: rawLane{frames: video}, audio: rawLane{frames: audio},
		position: position, videoEndPTS: max(plan.endPTS, plan.displayEndPTS), authoredPacing: rawProfile.usesGenerationLifetime()}
	var audioStart, targetPTS, videoSeekPTS int64
	if position != nil {
		targetPTS, audioStart = position.PTS, position.Sample
		if rawProfile.usesGenerationLifetime() {
			// Seek before the desired picture: H.264 packets can be
			// indexed in decode order ahead of their presentation time.
			const videoPreroll = int64(time.Second / time.Microsecond)
			videoTarget := targetPTS
			if plan.displayEndPTS > plan.endPTS && targetPTS >= plan.endPTS {
				// The PCM cursor stays at the requested sample. A fresh
				// receiver needs the last real picture once, even after
				// that track ends. Keep the two-block priming contract.
				if targetPTS > plan.displayEndPTS-20_000 {
					cancel()
					return nil, invalidRaw
				}
				videoTarget = plan.endPTS
			}
			videoSeekPTS = max(0, videoTarget-videoPreroll)
		}
	}
	var wg sync.WaitGroup
	wg.Add(4)
	picturesAhead, soundAhead := readAhead{8, 250_000}, readAhead{25, 250_000}
	if media.authoredPacing {
		picturesAhead, soundAhead = readAhead{30, 1_000_000}, readAhead{100, 1_000_000}
	}
	go func() { defer wg.Done(); bufferRaw(ctx, pictures, video, picturesAhead, media) }()
	go func() { defer wg.Done(); bufferRaw(ctx, sound, audio, soundAhead, nil) }()
	go func() {
		defer wg.Done()
		defer close(pictures)
		media.video.err = readRawVideo(ctx, source, pictures, plan, targetPTS, videoSeekPTS)
	}()
	go func() {
		defer wg.Done()
		defer close(sound)
		if position == nil {
			media.audio.partial, media.audio.err = readRawAudio(ctx, source, sound)
		} else {
			media.audio.partial, media.audio.err = readRecoveryAudio(ctx, source, sound, audioStart)
		}
	}()
	go func() { wg.Wait(); close(media.done) }()
	for i, lane := range []<-chan frame{video, audio, audio, video} {
		select {
		case f, ok := <-lane:
			if ok {
				media.staged[i] = f
				continue
			}
			if i == 3 && ctx.Err() == nil && media.video.err == nil && position != nil && targetPTS < max(plan.endPTS, plan.displayEndPTS) {
				media.video.eof = true
				continue
			}
		case <-preparation.Done():
		}
		ctx, cancel := context.WithTimeout(context.Background(), decoderCloseLimit)
		defer cancel()
		if !media.close(ctx) {
			return nil, rawCloseUnconfirmed
		}
		if err := preparation.Err(); err != nil {
			return nil, err
		}
		return nil, invalidRaw
	}
	first, next := media.staged[0], media.staged[3]
	if first.color == nil || !media.video.eof && (next.color == nil || *first.color != *next.color || targetPTS >= next.pts) ||
		first.pts > targetPTS ||
		media.staged[1].aux < audioStart || media.staged[1].aux-audioStart > maxAudioGap ||
		media.staged[2].aux < media.staged[1].aux+nativeSamples {
		ctx, cancel := context.WithTimeout(context.Background(), decoderCloseLimit)
		defer cancel()
		if !media.close(ctx) {
			return nil, rawCloseUnconfirmed
		}
		return nil, invalidRaw
	}
	media.color = *first.color
	media.lastPicturePTS = first.pts
	media.pictureInterval = next.pts - first.pts
	media.nextAudio, media.nextVideo = media.staged[2], media.staged[3]
	return media, nil
}

func (m *rawMedia) next(index int) (frame, bool) {
	if index == 1 {
		f := m.staged[0]
		m.staged[0] = frame{}
		return f, true
	}
	// On a positioned opening inside a gap, one or more pictures
	// can be due before the first real audio block.
	if m.staged[1].payload != nil {
		if !m.pictureAfter(m.staged[1].pts) && !m.fillHead(&m.video, &m.nextVideo, true) {
			return frame{}, false
		}
		if m.nextVideo.payload != nil && m.nextVideo.pts < m.staged[1].pts {
			f := m.nextVideo
			m.nextVideo = frame{}
			return f, true
		}
		f := m.staged[1]
		m.staged[1], m.staged[2], m.staged[3] = frame{}, frame{}, frame{}
		return f, true
	}
	// The last PCM block can span a picture boundary. The next sound
	// cannot precede that picture, even if its decoder is still busy.
	if pts, known := m.pictureHead(); known && pts < m.acceptedAudioEnd {
		if !m.fillHead(&m.video, &m.nextVideo, true) || m.video.eof {
			return frame{}, false
		}
		f := m.nextVideo
		m.nextVideo = frame{}
		return f, true
	}
	if !m.fillHead(&m.audio, &m.nextAudio, false) {
		return frame{}, false
	}
	// After the opening picture, give PCM the tie. A simultaneous
	// video call can easily outlast an entire 10 ms sound block.
	if (m.audio.eof || !m.pictureAfter(m.nextAudio.pts)) && !m.fillHead(&m.video, &m.nextVideo, true) {
		return frame{}, false
	}
	if m.video.eof && m.audio.eof {
		return frame{kind: 'E'}, true
	}
	if m.audio.eof || m.nextVideo.payload != nil && (m.nextVideo.pts < m.nextAudio.pts || !m.authoredPacing && m.nextVideo.pts == m.nextAudio.pts) {
		f := m.nextVideo
		m.nextVideo = frame{}
		return f, true
	}
	f := m.nextAudio
	m.nextAudio = frame{}
	return f, true
}

func (m *rawMedia) pictureHead() (int64, bool) {
	if m.nextVideo.payload != nil {
		return m.nextVideo.pts, true
	}
	return m.pendingPicturePTS, m.pendingPicturePTS != 0
}

func (m *rawMedia) pictureAfter(pts int64) bool {
	return m.nextVideo.payload == nil && m.pendingPicturePTS > pts
}

func (m *rawMedia) fillHead(lane *rawLane, head *frame, picture bool) bool {
	if lane.eof || head.payload != nil {
		return true
	}
	select {
	case <-m.ctx.Done():
		return false
	case <-m.wake:
		m.interrupted = true
		return false
	case f, open := <-lane.frames:
		if !open {
			// Cancellation can close the buffer before the producer exits.
			if m.ctx.Err() != nil {
				return false
			}
			if lane.err != nil {
				m.failure = lane.err
				return false
			}
			lane.eof = true
			return true
		}
		if picture && (f.color == nil || *f.color != m.color || m.pendingPicturePTS != 0 && m.pendingPicturePTS != f.pts) {
			m.failure = invalidRaw
			return false
		}
		if picture {
			m.pendingPicturePTS = 0
		}
		*head = f
		return true
	}
}

// Preserve the existing next-picture deadline. At clean picture EOF, use
// the last observed picture interval when no later picture can bound the slot.
func (m *rawMedia) paceEndPTS(f frame) (int64, bool) {
	if f.kind == 'V' {
		if f.pts > m.lastPicturePTS {
			m.pictureInterval = f.pts - m.lastPicturePTS
		}
		m.lastPicturePTS = f.pts
		if m.pendingPicturePTS > f.pts {
			return m.pendingPicturePTS, true
		}
		if f.followingPTS != nil && m.nextVideo.payload == nil {
			select {
			case <-m.ctx.Done():
				return 0, false
			case <-m.wake:
				m.interrupted = true
				return 0, false
			case pts, ok := <-f.followingPTS:
				if ok {
					m.pendingPicturePTS = pts
					return pts, true
				}
			}
		}
		if !m.fillHead(&m.video, &m.nextVideo, true) {
			return 0, false
		}
		if !m.video.eof {
			return m.nextVideo.pts, true
		}
		if m.videoEndPTS > 0 {
			return m.videoEndPTS, m.videoEndPTS > f.pts
		}
		if m.pictureInterval <= 0 || f.pts > math.MaxInt64-m.pictureInterval {
			return 0, false
		}
		return f.pts + m.pictureInterval, true
	}
	return pcmBlockEndPTS(f)
}

func pcmBlockEndPTS(f frame) (int64, bool) {
	samples := int64(len(f.payload) / 2)
	if f.kind != 'A' || samples == 0 || f.aux < 0 || f.aux > math.MaxInt64-samples {
		return 0, false
	}
	return pcmPTS(f.aux + samples)
}

func (s rawSize) rawHold(marked bool) []byte {
	luma := byte(16)
	pixels := bytes.Repeat([]byte{128}, s.bytes())
	for i := 0; i < s.width*s.height; i++ {
		pixels[i] = luma
	}
	if marked {
		for row := s.height * 110 / rawHeight; row < max(1, s.height*130/rawHeight); row++ {
			for x := s.width * 40 / rawWidth; x < max(1, s.width*72/rawWidth); x++ {
				pixels[row*s.width+x] = 92
			}
		}
	}
	return pixels
}

func (m *rawMedia) close(ctx context.Context) bool {
	m.cancel()
	select {
	case <-m.done:
		return true
	case <-ctx.Done():
		return false
	}
}

func rawProbe(sampleAspect string) int {
	media, err := openRawMedia(context.Background(), context.Background(), rawVideoPlan{aspect: sampleAspect, rawSize: rawSize{rawWidth, rawHeight}}, nil)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer media.source.Close()
	defer media.source.Close()
	fmt.Printf("raw source %dx%d pts %d,%d frame %s,%s pcm %d,%d %s,%s color %+v\n",
		rawWidth, rawHeight, media.staged[0].pts, media.staged[3].pts,
		digest(media.staged[0].payload), digest(media.staged[3].payload),
		media.staged[1].aux, media.staged[2].aux, digest(media.staged[1].payload),
		digest(media.staged[2].payload), media.color)
	ctx, cancel := context.WithTimeout(context.Background(), decoderCloseLimit)
	defer cancel()
	if !media.close(ctx) {
		return 1
	}
	return 0
}

// Until both heads are available, use the last confirmed source position.
// Known future heads preserve an authored gap without consuming stall time.
func (m *rawMedia) nextDuePTS(position int64) int64 {
	if m.nextAudio.payload == nil && !m.audio.eof {
		return position
	}
	pts := m.nextAudio.pts
	if m.pendingPicturePTS != 0 && (m.audio.eof || m.pendingPicturePTS < pts) {
		pts = m.pendingPicturePTS
	}
	if m.nextVideo.payload != nil && (m.audio.eof || m.nextVideo.pts < pts) {
		pts = m.nextVideo.pts
	}
	return max(position, pts)
}
