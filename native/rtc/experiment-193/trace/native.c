// Linked only into the disconnected trace executable. The SDK is unmodified.
#include "native.h"
#include "agora_media_node_factory.h"
#include <time.h>

static _Thread_local native_span span;
static int64_t micros(clockid_t id) {
    struct timespec ts;
    clock_gettime(id, &ts);
    return ts.tv_sec * 1000000LL + ts.tv_nsec / 1000;
}
int64_t boottime_us(void) { return micros(CLOCK_BOOTTIME); }
native_span last_push(void) {
    native_span result = span;
    span = (native_span){0};
    return result;
}

static void begin(void) {
    span.cpu = micros(CLOCK_THREAD_CPUTIME_ID);
    span.enter = boottime_us();
}
static int finish(int rc) {
    span.exit = boottime_us();
    span.cpu = micros(CLOCK_THREAD_CPUTIME_ID) - span.cpu;
    return rc;
}

extern __typeof__(agora_audio_pcm_data_sender_send) __real_agora_audio_pcm_data_sender_send;
extern __typeof__(agora_video_frame_sender_send) __real_agora_video_frame_sender_send;

int __wrap_agora_audio_pcm_data_sender_send(AGORA_HANDLE sender, const void *data,
        uint32_t capture, int64_t pts, uint32_t samples, uint32_t bytes,
        uint32_t channels, uint32_t rate) {
    begin();
    return finish(__real_agora_audio_pcm_data_sender_send(sender, data, capture,
                pts, samples, bytes, channels, rate));
}
int __wrap_agora_video_frame_sender_send(AGORA_HANDLE sender, const external_video_frame *frame) {
    begin();
    return finish(__real_agora_video_frame_sender_send(sender, frame));
}
