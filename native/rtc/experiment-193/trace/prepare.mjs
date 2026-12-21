// Operate only on the disposable copy created by trace/build.sh. Fail on drift.
import {readFileSync, writeFileSync} from 'node:fs';

function edit(file, changes) {
  let src = readFileSync(file, 'utf8');
  for (const [before, after] of changes) {
    if (src.split(before).length !== 2) throw new Error(`unexpected ${file}: ${before}`);
    src = src.replace(before, after);
  }
  writeFileSync(file, src);
}
edit('peer.go', [['type frame struct {', 'type frame struct {\n trace span']]);
edit('raw_media.go', [
  ['output chan<- frame, f frame) bool {', 'output chan<- frame, f frame) bool { f.trace.Decoded=traceNow()'],
  ['queue = append(queue, f)', 'f.trace.Queued=traceNow(); f.trace.Depth=len(queue)+1; queue = append(queue, f)']]);
edit('room_buffer.go', [
  ['f := *head', 'f := *head; f.trace.Ready=traceNow()'],
  ['if due > now {', 'f.trace.Wait=traceNow(); if due > now {'],
  ['result := p.submitFIFO', 'f.trace.Wake=traceNow(); result := p.submitFIFO'],
  ['completed, result := p.submitNative', 'f.trace.Dispatch=traceNow(); completed, result := p.submitNative'],
]);
edit('compare_test.go', [
  ['live := os.Getenv("LIVE") == "yes"', 'live := false; if direct193 || os.Getenv("LIVE")=="yes"{t.Fatal("disconnected decoded trace only")}'],
  ['clk, _ := p.clock()', 'epochBefore:=traceNow(); clk, _ := p.clock(); epochAfter:=traceNow()'],
  ['start := time.Now()', 'finishTrace:=traceRun(); start := time.Now()'],
  ['if s.Dropped != base.Dropped {', 'f.trace.PCMProgress=progress(); if s.Dropped != base.Dropped {'],
  ['rc := pub.calls.video(f)', 'rc := pictureTrace.push(f,pub.calls.video)'],
  ['rc := pub.calls.audio(f)', 'rc := soundTrace.push(f,pub.calls.audio)'],
  ['s := c.ProbePCM()\n\t\t\tfmt.Printf("AB a ', `query:=traceNow()
            s := c.ProbePCM()
            soundTrace.probe(query,s.Q,s.Sent-base.Sent,s.Miss-base.Miss,s.Dropped-base.Dropped)
            fmt.Printf("AB a `],
  ['if live {\n\t\ttimer := time.AfterFunc(106*time.Second', 'limited:=os.Getenv("TRACE_SECONDS")=="50"; if limited {\n timer := time.AfterFunc(50*time.Second'],
  ['if n := video.Load() + 1; !live || n%24 == 0 {', 'if n := video.Load() + 1; n%24 == 0 {'],
  ['p.playRawRoom(clk.ns, 0)', `p.playRawRoom(clk.ns, 0)
    elapsed:=time.Since(start)
    if e:=finishTrace(epochBefore,epochAfter);e!=nil{t.Fatal(e)}
    if limited{
      if refused.Load()!=0 || elapsed<50*time.Second || audio.Load()<1 || video.Load()<1 {t.Fatal("short or refused")}
      return
    }`],
]);
