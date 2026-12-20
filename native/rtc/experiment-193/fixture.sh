set -eu
cd /build/publisher
gcc-12 -O2 -std=c11 -Wall -Wextra -Werror $(pkg-config --cflags libavformat libavcodec libavutil libswresample) /rtc/experiment-193/video.c $(pkg-config --libs libavformat libavcodec libavutil libswresample) -o video
cp ../bundle/reader .
ffmpeg -y -v error -f lavfi -i 'testsrc2=size=1280x720:rate=24:duration=6' -f lavfi -i 'sine=frequency=400:sample_rate=44100:duration=6' -c:v libx264 -g 48 -bf 3 -threads 2 -pix_fmt yuv420p -color_primaries bt709 -color_trc bt709 -colorspace bt709 -preset veryfast -c:a aac -movflags +faststart av.mp4
ffmpeg -y -v error -i av.mp4 -an -c:v copy -bsf:v h264_mp4toannexb -f h264 ref.264
ffmpeg -y -v error -f lavfi -i color=c=black:s=1280x720:r=30 -frames:v 1 -c:v libx264 -threads 1 -pix_fmt yuv420p -preset ultrafast -tune zerolatency -f h264 hold.264
./video 3<av.mp4 >packets.bin
node --input-type=module <<'JS'
import {readFileSync} from "node:fs";
const b=readFileSync('packets.bin'),frames=[];
let last=-Infinity,pt=-1,inversions=0,keys=0
for(let n=0;n<b.length;){
 const k=b[n],s=b.readUInt32LE(n+4),pts=Number(b.readBigInt64LE(n+8)),dts=Number(b.readBigInt64LE(n+16));
 if(k===69)break;
 if(k!==86||dts<=last||(!n&&!b[n+1]))throw Error("invalid decode order");
 keys+=b[n+1];inversions+=+(pt>pts);pt=pts;last=dts;
 frames.push(b.subarray(n+24,n+24+s));n+=24+s;
}
if(frames.length!==144||!inversions||!Buffer.concat(frames).equals(readFileSync("ref.264")))throw Error("not identical")
console.log({identical:true,pictures:frames.length,inversions,keys})
JS
