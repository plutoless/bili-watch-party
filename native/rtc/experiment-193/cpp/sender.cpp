// Throwaway disconnected sender for #193. No credentials or join path.
#include "IAgoraService.h"
#include "NGIAgoraRtcConnection.h"
#include "NGIAgoraLocalUser.h"
#include "NGIAgoraAudioTrack.h"
#include "NGIAgoraVideoTrack.h"
#include "NGIAgoraMediaNodeFactory.h"
#include "NGIAgoraMediaNode.h"
#include <algorithm>
#include <array>
#include <chrono>
#include <cstdio>
#include <fstream>
#include <stdexcept>
#include <thread>
#include <vector>

using namespace std::chrono;
using namespace agora;
using namespace agora::rtc;
using Clock = steady_clock;
using Block = std::array<unsigned char,960>;
constexpr int pictureBytes = 1280*720*3/2;

void require(bool ok, const char* what) {
    if (!ok) throw std::runtime_error(what);
}
long long us(Clock::duration d) { return duration_cast<microseconds>(d).count(); }

struct Call {
    long long pts, due, begin, end;
    int code, queue, sent, dropped; long long ready;
};

void run(base::IAgoraService* service, const std::string& mode) {
    const bool resume = mode == "resume-hold" || mode == "resume-replay";
    const bool hold = mode == "hold" || mode == "resume-hold";
    const bool shortRun = mode == "normal" || hold;
    const bool replay = mode == "replay" || mode == "resume-replay";
    require(shortRun || replay || mode == "long", "invalid run mode");
    std::string prefix = shortRun ? "short" : "long";
    std::ifstream pcm(prefix+".pcm", std::ios::binary), yuv(prefix+".i420", std::ios::binary);
    require(pcm && yuv, "missing decoded inputs");
    std::vector<Call> audio(shortRun ? 602 : 5000), video(shortRun ? 144 : 1200);
    std::ifstream trace("deadlines.us");
    long long last = -1;
    for (size_t i=0; i<audio.size(); ++i) {
        auto& a=audio[i];
        a.pts=a.due=i*10000;
        if (hold && i==200) a.due=5000000;
        if (replay) {
            require((trace>>a.due) && a.due>=last && a.due>=a.pts && a.due<51000000, "invalid deadlines");
            last=a.due;
        }
    }
    if (replay) require((trace>>std::ws).eof(), "extra deadlines");

    RtcConnectionConfiguration cfg;
    cfg.autoSubscribeAudio=cfg.autoSubscribeVideo=false;
    cfg.clientRoleType=CLIENT_ROLE_BROADCASTER;
    cfg.channelProfile=CHANNEL_PROFILE_LIVE_BROADCASTING;
    auto conn=service->createRtcConnection(cfg);
    auto factory=service->createMediaNodeFactory();
    require(conn && factory && conn->getLocalUser(), "connection/factory");
    auto user=conn->getLocalUser();
    AudioEncoderConfiguration ac;
    ac.audioProfile=AUDIO_PROFILE_MUSIC_STANDARD;
    require(!user->setAudioEncoderConfiguration(ac) && !user->setAudioScenario(AUDIO_SCENARIO_DEFAULT), "audio profile");
    auto sound=factory->createAudioPcmDataSender();
    auto picture=factory->createVideoFrameSender();
    require(sound && picture, "senders");
    auto at=service->createCustomAudioTrack(sound);
    auto vt=service->createCustomVideoTrack(picture);
    require(at && vt, "tracks");
    at->setAudioFrameSendDelayMs(10);
    at->setMaxBufferedAudioFrameNumber(100000);
    VideoEncoderConfiguration vc;
    vc.codecType=VIDEO_CODEC_H264;
    vc.dimensions=VideoDimensions(1280,720);
    vc.frameRate=30;
    vc.bitrate=vc.minBitrate=-1;
    vc.degradationPreference=DISABLED;
    require(!vt->setVideoEncoderConfiguration(vc), "encoder");
    require(!at->setEnabled(true) && !vt->setEnabled(true), "enable");
    require(!user->publishVideo(vt) && !user->publishAudio(at), "publish");
    std::this_thread::sleep_for(250ms);

    Block block{};
    std::vector<unsigned char> bytes(pictureBytes,128);
    std::fill_n(bytes.begin(),1280*720,16);
    media::base::ExternalVideoFrame frame;
    frame.format=media::base::VIDEO_PIXEL_I420;
    frame.stride=1280;
    frame.height=720;
    frame.buffer=bytes.data();
    auto push=[&]{return sound->sendAudioPcmData(block.data(),0,0,480,TWO_BYTES_PER_SAMPLE,1,48000);};
    auto warm=Clock::now();
    for (int i=0; i<110; ++i) {
        std::this_thread::sleep_until(warm+i*10ms);
        require(push()==0,"warm audio");
        if (i%10==0) require(!picture->sendVideoFrame(frame),"warm video");
    }
    std::this_thread::sleep_until(warm+1100ms);
    auto baseStats=at->GetStats();
    auto offset=static_cast<long long>(baseStats.sent_audio_frames)+baseStats.buffered_pcm_data_list_size;
    timespec origin{};
    require(clock_gettime(CLOCK_BOOTTIME,&origin)==0,"clock");
    const auto start=Clock::now();
    auto elapsed=[&]{return us(Clock::now()-start);};
    auto progress=[&]{return std::max(0LL,at->GetStats().sent_audio_frames-offset);};
    auto deadline=start+(shortRun?12s:56s);
    bool audioOK=true, videoOK=true;
    std::thread a([&]{
        long long shift=0;
        for (auto& row: audio) {
            block.fill(0);
            pcm.read(reinterpret_cast<char*>(block.data()),block.size());
            if (pcm.gcount()!=960 && !(&row==&audio.back() && pcm.gcount()>0 && pcm.eof())) {
                audioOK=false;
                break;
            }
            row.ready=elapsed();
            // The recorded arrivals are earliest allowed times, including any burst.
            // Optional comparison: when the following block is already due, move
            // the remaining PCM timeline forward instead of sending both at once.
            std::this_thread::sleep_until(start+microseconds(std::max(row.due,row.pts+shift)));
            row.begin=elapsed();
            if (resume && row.begin>=row.pts+shift+10000) shift=row.begin-row.pts;
            row.code=push();
            row.end=elapsed();
            auto s=at->GetStats();
            row.sent=static_cast<long long>(s.sent_audio_frames)-offset;
            row.queue=s.buffered_pcm_data_list_size;
            row.dropped=s.dropped_audio_frames-baseStats.dropped_audio_frames;
            if (row.code || row.dropped) { audioOK=false; break; }
        }
    });
    std::thread v([&]{
        for (size_t i=0; i<video.size(); ++i) {
            auto& row=video[i];
            row.pts=row.due=i*1000000/24;
            if (!yuv.read(reinterpret_cast<char*>(bytes.data()),bytes.size())) {videoOK=false; break;}
            row.ready=elapsed();
            std::this_thread::sleep_until(start+microseconds(row.due));
            // Match control E for continuous, gapless input from PTS zero.
            while ((row.sent=progress())*10000LL < row.pts) {
                if (Clock::now()>deadline) {videoOK=false; return;}
                std::this_thread::sleep_for(microseconds(std::min(10000LL,row.pts-row.sent*10000LL)));
            }
            row.begin=elapsed();
            row.code=picture->sendVideoFrame(frame);
            row.end=elapsed();
            if (row.code) {videoOK=false; break;}
        }
    });
    a.join();
    v.join();
    while (progress() < static_cast<long long>(audio.size()) && Clock::now()<deadline)
        std::this_thread::sleep_for(5ms);
    auto end=at->GetStats();
    auto duration=elapsed();
    user->unpublishVideo(vt);
    user->unpublishAudio(at);
    vt->setEnabled(false);
    at->setEnabled(false);
    printf("ORIGIN,%lld\n",origin.tv_sec*1000000LL+origin.tv_nsec/1000);
    for (auto rows: {&audio,&video})
        for (const auto& r: *rows)
            printf("CALL,%c,%lld,%lld,%lld,%lld,%d,%d,%d,%d,%lld\n",rows==&audio?'a':'v',
                   r.pts,r.due,r.begin,r.end,r.code,r.queue,r.sent,r.dropped,r.ready);
    require(audioOK && videoOK && end.buffered_pcm_data_list_size==0 &&
            end.dropped_audio_frames==baseStats.dropped_audio_frames &&
            end.sent_audio_frames-offset==static_cast<long long>(audio.size()),"incomplete calls/drain");
    printf("PASS,%s,%zu,%zu,%lld\n",mode.c_str(),audio.size(),video.size(),duration);
}

int main(int argc,char** argv) {
    if(argc!=2) return 2;
    auto service=createAgoraService();
    if(!service) return 1;
    int rc=0;
    try {
        base::AgoraServiceConfiguration cfg;
        cfg.appId="00000000000000000000000000000000";
        cfg.enableAudioDevice=false;
        cfg.enableAudioProcessor=cfg.enableVideo=true;
        cfg.audioScenario=AUDIO_SCENARIO_DEFAULT;
        require(!service->initialize(cfg),"initialize");
        run(service,argv[1]);
    } catch (const std::exception& e) {
        fprintf(stderr,"FAIL: %s\n",e.what());
        rc=1;
    }
    service->release();
    return rc;
}
