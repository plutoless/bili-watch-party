// Scratch-only libav reader. FD 3 is the authorized MP4; each N pulls one record.
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <stdint.h>
#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
#include <libavcodec/avcodec.h>
#include <libavcodec/bsf.h>
#include <libavformat/avformat.h>
#include <libavutil/intreadwrite.h>
#include <libswresample/swresample.h>

static const AVRational sample_clock = {1, 48000};
static AVFormatContext *format;
static AVBSFContext *annexb;
static AVCodecContext *decoder;
static SwrContext *resampler;
static AVPacket *packet, *encoded;
static AVFrame *frame;
static AVStream *video, *audio;
static int64_t origin_us, next_sample = AV_NOPTS_VALUE;
static int64_t next_input_sample = AV_NOPTS_VALUE, previous_end = AV_NOPTS_VALUE;

// The original AAC clock is authoritative at discrete forward intervals.
// Do not mistake a growing offset from the sample count for a single jump.
static int short_gap(int64_t delta, int rate) {
    return (rate == 44100 || rate == 48000) && delta >= rate * 30 / 1000 && delta <= rate / 10;
}
static int input_eof, flushed, audio_eof, span_output;
static int64_t pcm_ordinal;
static int span_start;

static void check(int code, const char *step) {
    if (code >= 0) return;
    char message[AV_ERROR_MAX_STRING_SIZE];
    av_strerror(code, message, sizeof(message));
    fprintf(stderr, "%s: %s\n", step, message);
    exit(1);
}

static int read_source(void *opaque, uint8_t *buf, int size) {
    (void)opaque;
    ssize_t n;
    do { n = read(3, buf, size); } while (n < 0 && errno == EINTR);
    return n < 0 ? AVERROR(errno) : n ? (int)n : AVERROR_EOF;
}

static int64_t seek_source(void *opaque, int64_t offset, int whence) {
    (void)opaque;
    if (whence & AVSEEK_SIZE) {
        struct stat info;
        return fstat(3, &info) == 0 ? info.st_size : AVERROR(errno);
    }
    off_t result = lseek(3, offset, whence & ~AVSEEK_FORCE);
    return result < 0 ? AVERROR(errno) : result;
}

static int64_t timestamp_us(int64_t ts, AVRational tb) {
    if (ts == AV_NOPTS_VALUE) check(AVERROR_INVALIDDATA, "missing video timestamp");
    return av_rescale_q(ts, tb, AV_TIME_BASE_Q) - origin_us;
}

static int record(char kind, int key, int64_t pts, int64_t dts_or_sample,
                  const uint8_t *data, int size) {
    uint8_t header[24] = {(uint8_t)kind, (uint8_t)key};
    AV_WL32(header + 4, size);
    AV_WL64(header + 8, pts);
    AV_WL64(header + 16, dts_or_sample);
    if (fwrite(header, 1, sizeof(header), stdout) != sizeof(header) ||
        (size && fwrite(data, 1, size, stdout) != (size_t)size) || fflush(stdout))
        check(AVERROR(EIO), "record transport");
    return kind != 'E';
}

static int emit_audio(const AVFrame *decoded) {
    if (decoded) {
        if (decoded->best_effort_timestamp == AV_NOPTS_VALUE)
            check(AVERROR_INVALIDDATA, "missing decoded audio timestamp");
        AVRational input_clock = {1, decoder->sample_rate};
        int64_t at = av_rescale_q(decoded->best_effort_timestamp, audio->time_base, input_clock);
        // Match the publisher's quarter-block envelope, in source samples.
        // Advance the reference by the decoded length even across a PTS step.
        int64_t tolerance = av_rescale_q_rnd(120, sample_clock, input_clock, AV_ROUND_DOWN);
        if (at < 0 || at > INT64_MAX - decoded->nb_samples)
            check(AVERROR_INVALIDDATA, "invalid decoded AAC time");
        if (previous_end != AV_NOPTS_VALUE && short_gap(at - previous_end, decoder->sample_rate)) {
            // Drain the old filter before accepting any samples from the
            // next span. The pull-based opening relay only needs its first
            // complete block. It never submits the later PCM to the SDK.
            if (span_output) while (emit_audio(NULL)) {}
            swr_close(resampler);
            check(swr_init(resampler), "restart AAC resampler");
            next_input_sample = at;
            next_sample = AV_NOPTS_VALUE;
            span_start = 1;
        }
        previous_end = at + decoded->nb_samples;
        if (next_input_sample == AV_NOPTS_VALUE) next_input_sample = at;
        if (at < av_sat_sub64(next_input_sample, tolerance) || at > av_sat_add64(next_input_sample, tolerance) ||
            next_input_sample > INT64_MAX - decoded->nb_samples)
            check(AVERROR_INVALIDDATA, "discontinuous decoded AAC samples");
        next_input_sample += decoded->nb_samples;
        if (next_sample == AV_NOPTS_VALUE)
            next_sample = av_rescale_q(decoded->best_effort_timestamp, audio->time_base, sample_clock)
                        - av_rescale_q(origin_us, AV_TIME_BASE_Q, sample_clock);
    }
    if (next_sample == AV_NOPTS_VALUE) return 0;
    int inputs = decoded ? decoded->nb_samples : 0;
    int capacity = swr_get_out_samples(resampler, inputs);
    check(capacity, "resampling capacity");
    if (!capacity) return 0;
    uint8_t *pcm = av_malloc_array(capacity, 2);
    if (!pcm) check(AVERROR(ENOMEM), "PCM allocation");
    const uint8_t **input = decoded ? (const uint8_t **)decoded->extended_data : NULL;
    int samples = swr_convert(resampler, &pcm, capacity, input, inputs);
    check(samples, "resample AAC");
    if (samples) {
        if (span_output) {
            fprintf(stderr, "%s %" PRId64 " %" PRId64 " %d\n",
                    span_start ? "SPAN" : "PCM", pcm_ordinal++, next_sample, samples);
            span_start = 0;
            if (fwrite(pcm, 2, samples, stdout) != (size_t)samples || fflush(stdout))
                check(AVERROR(EIO), "PCM pipe");
        } else {
            record('A', 0, av_rescale_q(next_sample, sample_clock, AV_TIME_BASE_Q),
                   next_sample, pcm, samples * 2);
        }
        next_sample += samples;
    }
    av_free(pcm);
    return samples != 0;
}

static int next_record(void) {
    for (;;) {
        int code = av_bsf_receive_packet(annexb, encoded);
        if (code >= 0) {
            record('V', encoded->flags & AV_PKT_FLAG_KEY,
                   timestamp_us(encoded->pts, annexb->time_base_out),
                   timestamp_us(encoded->dts, annexb->time_base_out), encoded->data, encoded->size);
            av_packet_unref(encoded);
            return 1;
        }
        if (code != AVERROR(EAGAIN) && code != AVERROR_EOF) check(code, "Annex B filter");
        if (!audio_eof) {
            code = avcodec_receive_frame(decoder, frame);
            if (code >= 0) {
                int emitted = emit_audio(frame);
                av_frame_unref(frame);
                if (emitted) return 1;
                continue;
            }
            if (code == AVERROR_EOF) audio_eof = 1;
            else if (code != AVERROR(EAGAIN)) check(code, "AAC decode");
        }
        if (input_eof) {
            if (!flushed) {
                check(av_bsf_send_packet(annexb, NULL), "flush video");
                check(avcodec_send_packet(decoder, NULL), "flush AAC");
                flushed = 1;
                continue;
            }
            if (emit_audio(NULL)) return 1;
            return record('E', 0, 0, 0, NULL, 0);
        }
        code = av_read_frame(format, packet);
        if (code == AVERROR_EOF) { input_eof = 1; continue; }
        check(code, "read MP4 packet");
        if (packet->stream_index == video->index)
            check(av_bsf_send_packet(annexb, packet), "queue video packet");
        else if (packet->stream_index == audio->index)
            check(avcodec_send_packet(decoder, packet), "queue AAC packet");
        av_packet_unref(packet);
    }
}

static void open_decoder(void) {
    const AVCodec *aac = avcodec_find_decoder(AV_CODEC_ID_AAC);
    decoder = avcodec_alloc_context3(aac);
    if (!decoder) check(AVERROR(ENOMEM), "allocate AAC decoder");
    check(avcodec_parameters_to_context(decoder, audio->codecpar), "copy audio parameters");
    decoder->pkt_timebase = audio->time_base;
    check(avcodec_open2(decoder, aac, NULL), "open AAC");
    AVChannelLayout mono = AV_CHANNEL_LAYOUT_MONO;
    check(swr_alloc_set_opts2(&resampler, &mono, AV_SAMPLE_FMT_S16, 48000, &decoder->ch_layout,
          decoder->sample_fmt, decoder->sample_rate, 0, NULL), "allocate PCM resampler");
    check(swr_init(resampler), "initialize PCM resampler");
    packet = av_packet_alloc();

    frame = av_frame_alloc();
    if (!packet || !frame) check(AVERROR(ENOMEM), "allocate record scratch");
}

static int open_audio_index(void) {
    AVDictionary *options = NULL;
    av_dict_set(&options, "protocol_whitelist", "file", 0);
    av_dict_set(&options, "enable_drefs", "0", 0);
    av_dict_set(&options, "probesize", "262144", 0);
    av_dict_set(&options, "analyzeduration", "1000000", 0);
    check(avformat_open_input(&format, "/proc/self/fd/3", av_find_input_format("mov"), &options), "open AAC index");
    av_dict_free(&options);
    // Only the AAC index is needed here. Large opening pictures can consume
    // the entire probe budget before the decoder sees an audio packet.
    for (unsigned int i = 0; i < format->nb_streams; i++) {
        if (format->streams[i]->codecpar->codec_type != AVMEDIA_TYPE_AUDIO)
            format->streams[i]->discard = AVDISCARD_ALL;
    }
    check(avformat_find_stream_info(format, NULL), "read AAC frame size");
    int ai = av_find_best_stream(format, AVMEDIA_TYPE_AUDIO, -1, -1, NULL, 0);
    check(ai, "find AAC index");
    return ai;
}

// Read only the resident MOV index to choose the audio path. Continuous
// tracks retain the existing FFmpeg decoder and its indexed preroll.
static int audio_spans(const char *target) {
    char *end;
    errno = 0;
    int64_t start = strtoll(target, &end, 10);
    if (errno || *end || start < 0) return 1;
    int ai = open_audio_index();
    audio = format->streams[ai];
    AVCodecParameters *codec = audio->codecpar;
    int rate = codec->sample_rate, unit = codec->frame_size;
    if (codec->codec_id != AV_CODEC_ID_AAC || unit != 1024 || (rate != 44100 && rate != 48000)) return 3;
    AVRational input_clock = {1, rate};
    int entries = avformat_index_get_entries_count(audio);
    int64_t previous = AV_NOPTS_VALUE, first = 0, seek = 0, anchor = 0;
    int has_gap = 0, span = -1;
    int64_t preroll = av_rescale_q(FFMAX(start - 96000, 0), sample_clock, input_clock);
    for (int i = 0; i < entries; i++) {
        const AVIndexEntry *item = avformat_index_get_entry(audio, i);
        if (!item || item->timestamp == AV_NOPTS_VALUE) return 1;
        int64_t at = av_rescale_q(item->timestamp, audio->time_base, input_clock);
        if (previous != AV_NOPTS_VALUE && short_gap(av_sat_sub64(at, previous), rate)) {
            has_gap = 1;
            span = i;
        }
        if (span < 0 && at >= 0) span = i;
        // 147 AAC units at 44.1 kHz advance the output phase by an
        // integer number of samples. Decode a previous unit for overlap.
        if (i > 0 && span >= 0 && at > 0 && at <= preroll && (i - span) % 147 == 0) {
            // A small timestamp offset within a span is not a new clock
            // origin. Recover the same sample ordinal as sequential playback.
            int64_t base = avformat_index_get_entry(audio, span)->timestamp;
            anchor = av_sat_add64(av_rescale_q(base, audio->time_base, input_clock), (int64_t)(i - span) * unit);
            first = item->timestamp;
            seek = avformat_index_get_entry(audio, i-1)->timestamp;
        }
        previous = av_sat_add64(at, unit);
    }
    if (!has_gap) return 3;
    span_output = 1;
    open_decoder();
    decoder->err_recognition |= AV_EF_EXPLODE;
    if (first > 0) {
        check(av_seek_frame(format, audio->index, seek, AVSEEK_FLAG_BACKWARD), "seek AAC preroll");
        next_input_sample = anchor;
        next_sample = av_rescale_q(anchor, input_clock, sample_clock);
    }
    for (;;) {
        int result = av_read_frame(format, packet);
        if (result != AVERROR_EOF) {
            check(result, "read AAC packet");
            if (packet->stream_index != audio->index) {
                av_packet_unref(packet);
                continue;
            }
            if (packet->flags & AV_PKT_FLAG_CORRUPT) return 2;
        }
        check(avcodec_send_packet(decoder, result == AVERROR_EOF ? NULL : packet), "decode AAC packet");
        av_packet_unref(packet);
        for (;;) {
            int code = avcodec_receive_frame(decoder, frame);
            if (code == AVERROR_EOF || code == AVERROR(EAGAIN)) break;
            check(code, "receive AAC samples");
            if (frame->best_effort_timestamp == AV_NOPTS_VALUE || frame->flags & AV_FRAME_FLAG_CORRUPT) return 2;
            if (frame->best_effort_timestamp >= first) emit_audio(frame);
            av_frame_unref(frame);
        }
        if (result == AVERROR_EOF) break;
    }
    while (emit_audio(NULL)) {}
    return 0;
}

// Map the first decoded packet of an indexed AAC preroll back to its sample
// ordinal. The MOV index includes encoder priming (often a negative first DTS).
// Opening the inherited descriptor again keeps this lookup's cursor independent.
static int audio_preroll_offset(const char *position, const char *sample_pts) {
    char *end;
    errno = 0;
    int64_t pos = strtoll(position, &end, 10);
    if (errno || *end || pos < 0) return 1;
    int64_t pts = strtoll(sample_pts, &end, 10);
    if (errno || *end || pts < 0) return 1;
    int ai = open_audio_index();
    AVStream *stream = format->streams[ai];
    AVCodecParameters *codec = stream->codecpar;
    if (codec->codec_id != AV_CODEC_ID_AAC || codec->frame_size <= 0 || codec->sample_rate <= 0) return 1;
    const AVIndexEntry *first = avformat_index_get_entry(stream, 0);
    if (!first) return 1;
    int64_t seek = av_rescale_q(pts, sample_clock, stream->time_base);
    int index = av_index_search_timestamp(stream, seek, AVSEEK_FLAG_BACKWARD | AVSEEK_FLAG_ANY);
    // Rescaling the timestamp can put the lookup one entry before the packet.
    index = FFMAX(0, index);
    const AVIndexEntry *entry = avformat_index_get_entry(stream, index);
    if (entry && entry->pos != pos && index < INT_MAX)
        entry = avformat_index_get_entry(stream, ++index);
    if (!entry || entry->pos != pos) return 1;
    AVRational input_clock = {1, codec->sample_rate};
    int64_t origin = av_rescale_q(first->timestamp, stream->time_base, input_clock);
    int64_t samples = (int64_t)index * codec->frame_size;
    if (origin > INT64_MAX - samples) return 1;
    int64_t nominal = av_rescale_q(origin + samples, input_clock, sample_clock);
    int64_t actual = av_rescale_q(entry->timestamp, stream->time_base, sample_clock);
    if (nominal < 0 || actual < 0) return 1;
    printf("%" PRId64 "\n", actual - nominal);
    avformat_close_input(&format);
    return 0;
}

int main(int argc, char **argv) {
    if (argc == 3 && !strcmp(argv[1], "--audio-spans"))
        return audio_spans(argv[2]);
    if (argc == 4 && !strcmp(argv[1], "--audio-preroll-offset"))
        return audio_preroll_offset(argv[2], argv[3]);
    setvbuf(stdin, NULL, _IONBF, 0);
    format = avformat_alloc_context();
    uint8_t *io_buffer = av_malloc(32768);
    if (!format || !io_buffer) check(AVERROR(ENOMEM), "open MP4 buffer");
    AVIOContext *io = avio_alloc_context(io_buffer, 32768, 0, NULL, read_source, NULL, seek_source);
    if (!io) check(AVERROR(ENOMEM), "open file descriptor");
    format->pb = io;
    format->flags |= AVFMT_FLAG_CUSTOM_IO;
    check(avformat_open_input(&format, NULL, av_find_input_format("mov"), NULL), "open MP4 descriptor");
    origin_us = format->start_time == AV_NOPTS_VALUE ? 0 : format->start_time;
    int vi = av_find_best_stream(format, AVMEDIA_TYPE_VIDEO, -1, -1, NULL, 0);
    int ai = av_find_best_stream(format, AVMEDIA_TYPE_AUDIO, -1, -1, NULL, 0);
    check(vi, "choose video");
    check(ai, "choose audio");
    video = format->streams[vi];
    audio = format->streams[ai];
    if (video->codecpar->codec_id != AV_CODEC_ID_H264 || audio->codecpar->codec_id != AV_CODEC_ID_AAC)
        check(AVERROR_INVALIDDATA, "expected H.264/AAC");
    check(av_bsf_alloc(av_bsf_get_by_name("h264_mp4toannexb"), &annexb), "allocate Annex B filter");
    check(avcodec_parameters_copy(annexb->par_in, video->codecpar), "copy video parameters");
    annexb->time_base_in = video->time_base;
    check(av_bsf_init(annexb), "initialize Annex B filter");
    open_decoder();
    encoded = av_packet_alloc();
    if (!encoded) check(AVERROR(ENOMEM), "allocate video packet");
    int c;
    while ((c = fgetc(stdin)) == 'N' && next_record()) {}
    av_frame_free(&frame);
    av_packet_free(&encoded);
    av_packet_free(&packet);
    swr_free(&resampler);
    avcodec_free_context(&decoder);
    av_bsf_free(&annexb);
    avformat_close_input(&format);
    av_freep(&io->buffer);
    avio_context_free(&io);
    return c == EOF || c == 'N' ? 0 : 1;
}
