// Throwaway #169 probe. Does audio A reach the local sink before the gap ends?
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include "agora_service.h"
#include "agora_audio_track.h"

enum { SAMPLES = 480, INTRO = 1000, A = 2000, B = 3000, FOLLOW = 4000 };
static atomic_uint a_seen;

static int observe(AGORA_HANDLE unused, const audio_pcm_frame *frame) {
    (void)unused;
    unsigned a = 0, b = 0;
    if (frame->num_channels != 1 || frame->sample_rate_hz != 48000 ||
        frame->samples_per_channel > k_max_data_size_samples) abort();
    for (unsigned i = 0; i < frame->samples_per_channel; i++) {
        a += frame->data[i] == A;
        b += frame->data[i] == B;
    }
    atomic_fetch_add(&a_seen, a);
    printf("sink samples=%u A=%u B=%u\n", (unsigned)frame->samples_per_channel, a, b);
    return 1;
}

static void push(AGORA_HANDLE sender, int marker, int count, int pts) {
    int16_t pcm[SAMPLES];
    for (int i = 0; i < SAMPLES; i++) pcm[i] = i < count ? marker : 5000;
    int rc = agora_audio_pcm_data_sender_send(sender, pcm, 0, pts, count, 2, 1, 48000);
    printf("sent marker=%d samples=%d pts_ms=%d rc=%d\n", marker, count, pts, rc);
    if (rc) exit(2);
}

int main(int argc, char **argv) {
    if (argc != 4) return 1;
    int n = atoi(argv[1]), direct = atoi(argv[2]), clear = atoi(argv[3]);
    if (n < 1 || n > SAMPLES) return 1;
    setbuf(stdout, NULL);
    printf("case samples=%d direct=%d clear=%d\n", n, direct, clear);
    agora_service_config config = {
        .app_id = "00000000000000000000000000000000", .enable_audio_processor = 1,
        .channel_profile = 1, .area_code = 0xffffffff, .log_file_path = "/tmp/sdk.log",
        .log_file_size_kb = 2048, .log_level = 1
    };
    AGORA_HANDLE service = agora_service_create();
    if (!service || agora_service_initialize(service, &config)) return 2;
    AGORA_HANDLE factory = agora_service_create_media_node_factory(service);
    if (!factory) return 2;
    AGORA_HANDLE sender = agora_media_node_factory_create_audio_pcm_data_sender(factory);
    if (!sender) return 2;
    AGORA_HANDLE track = direct
        ? agora_service_create_direct_custom_audio_track_pcm(service, sender)
        : agora_service_create_custom_audio_track_pcm(service, sender);
    if (!track) return 2;
    agora_local_audio_track_set_send_delay_ms(track, 10);
    agora_local_audio_track_set_enabled(track, 1);
    agora_local_audio_track_set_max_bufferd_frame_number(track, 100000);
    audio_sink observer = {.on_audio_frame = observe};
    audio_sink_wants wants = {.samples_per_sec = 48000, .channels = 1};
    AGORA_HANDLE sink = agora_audio_sink_create(&observer);
    if (!sink || agora_audio_track_add_audio_sink(track, sink, &wants)) return 2;

    usleep(50000);
    for (int i = 0; i < 4; i++) {
        push(sender, INTRO, SAMPLES, 1000 + 10 * i);
        usleep(10000);
    }
    push(sender, A, n, 1040);
    if (clear) printf("clear result=%d\n", agora_local_audio_track_clear_sender_buffer(track));
    usleep(78000 + n * 1000000LL / 48000);
    printf("A before B=%u\n", atomic_load(&a_seen));
    int next = 1040 + 78 + n / 48;
    push(sender, B, SAMPLES, next);
    for (int i = 1; i <= 4; i++) {
        usleep(10000);
        push(sender, FOLLOW, SAMPLES, next + 10 * i);
    }
    usleep(150000);
    printf("A observed=%u of %d\n", atomic_load(&a_seen), n);
    agora_audio_track_remove_audio_sink(track, sink);
    agora_audio_sink_destroy(sink);
    agora_local_audio_track_set_enabled(track, 0);
    agora_local_audio_track_destroy(track);
    agora_audio_pcm_data_sender_destroy(sender);
    agora_media_node_factory_destroy(factory);
    return agora_service_release(service) != 0;
}
