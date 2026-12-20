// Isolated file sender. Reuse the verified MP4 descriptor and record format.
#define main original_reader_main
#include "../inputs/native/timed-reader.c"
#undef main

int main(void) {
    format = avformat_alloc_context();
    uint8_t *buf = av_malloc(32768);
    if (!format || !buf) return 2;
    AVIOContext *io = avio_alloc_context(buf, 32768, 0, NULL, read_source, NULL, seek_source);
    if (!io) return 2;
    format->pb = io;
    format->flags |= AVFMT_FLAG_CUSTOM_IO;
    check(avformat_open_input(&format, NULL, av_find_input_format("mov"), NULL), "MP4");
    origin_us = format->start_time == AV_NOPTS_VALUE ? 0 : format->start_time;
    int vi = av_find_best_stream(format, AVMEDIA_TYPE_VIDEO, -1, -1, NULL, 0);
    check(vi, "select H.264");
    video = format->streams[vi];
    if (video->codecpar->codec_id != AV_CODEC_ID_H264) return 3;
    check(av_bsf_alloc(av_bsf_get_by_name("h264_mp4toannexb"), &annexb), "Annex B");
    check(avcodec_parameters_copy(annexb->par_in, video->codecpar), "parameters");
    annexb->time_base_in = video->time_base;
    check(av_bsf_init(annexb), "filter");
    packet = av_packet_alloc();
    encoded = av_packet_alloc();
    if (!packet || !encoded) return 2;
    for (;;) {
        int r = av_read_frame(format, packet);
        if (r != AVERROR_EOF) {
            check(r, "read");
            if (packet->stream_index != vi) { av_packet_unref(packet); continue; }
        }
        check(av_bsf_send_packet(annexb, r == AVERROR_EOF ? NULL : packet), "submit");
        for (;;) {
            int v = av_bsf_receive_packet(annexb, encoded);
            if (v == AVERROR(EAGAIN)) break;
            if (v == AVERROR_EOF) return record('E', 0, 0, 0, NULL, 0);
            check(v, "receive");
            record('V', encoded->flags & AV_PKT_FLAG_KEY,
                timestamp_us(encoded->pts, annexb->time_base_out),
                timestamp_us(encoded->dts, annexb->time_base_out), encoded->data, encoded->size);
            av_packet_unref(encoded);
        }
    }
}
