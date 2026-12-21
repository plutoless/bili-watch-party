"""Compare completed disconnected runs. Input files contain timing only."""
import csv, json, sys, re
from pathlib import Path

def check(label, lines):
    def values(prefix):
        return [l.split(',') for l in lines if l.startswith(prefix+',')]
    [(tag,epoch)] = values("ORIGIN")
    [(tag,mode,na,nv,elapsed)]=values("PASS")
    assert (mode,na,nv)==('long','5000','1200')
    epoch=int(epoch)
    wake=[json.loads(l[9:]) for l in lines if l.startswith("TRACE193 ")]
    windows=[(r['due']-epoch,r['at']-epoch) for r in wake if r['at']-r['due']>40000]
    assert wake and wake[0]['at']<epoch and wake[-1]['at']>epoch+49000000
    output=[]
    assert len(values('CALL'))==6200
    for lane, count in [('a',5000),('v',1200)]:
        rows=[list(map(int,r[2:])) for r in values('CALL') if r[1]==lane]
        assert len(rows)==count
        for i,(pts,due,start,end,rc,q,sent,dropped,ready) in enumerate(rows):
            assert pts==due==(i*10000 if lane=='a' else i*1000000//24)
            assert ready<=start<=end and rc==dropped==0 and start>=due-50
            assert lane=='a' or sent*10000>=pts
            if i:assert rows[i-1][3]<=ready
        intervals=[(x[2],y[2]) for x,y in zip(rows,rows[1:])]
        calls=[(r[2],r[3]) for r in rows]
        def slow(pairs,t):return [(b,e) for b,e in pairs if e-b>t]
        def ms(x):return round(x/1000,1)
        stalls=slow(intervals,100000)
        longcalls=slow(calls,50000)
        def overlap(b,e):return sum(max(0,min(e,d)-max(b,c)) for c,d in windows)
        q=[r[5] for i,r in enumerate(rows,1) if i==1 or i%10==0]
        gap=max(intervals,key=lambda z:z[1]-z[0])
        i=intervals.index(gap)
        x,y=rows[i],rows[i+1]
        output.append([label,lane,len(stalls),ms(gap[1]-gap[0]),ms(sum(e-b for b,e in stalls)),
            len(longcalls),ms(max(e-b for b,e in calls)),ms(sum(e-b for b,e in longcalls)),ms(sum(overlap(b,e) for b,e in longcalls)),
            ms(max(r[2]-r[0] for r in rows)), max(q)*10 if lane=='a' else '', q[-1]*10 if lane=='a' else '',
            ms(gap[0]),ms(x[3]-x[2]),ms(y[8]-x[3]),ms(y[2]-y[8]),ms(overlap(*gap)),ms(int(elapsed))])
    return output

def runs(path):
    text=Path(path).read_text()
    if 'START,' not in text:
        yield path,text.splitlines()
        return
    for m in re.finditer(r'^START,([1-4]-(?:go|cpp)send)\n(.*?)^DONE,\1$',text,re.M|re.S):
        yield m[1],m[2].splitlines()

header=['run','lane','gaps_over_100ms','max_gap_ms','long_gaps_total_ms',
        'calls_over_50ms','max_call_ms','slow_calls_total_ms','slow_overlap_ms',
        'max_late_ms','sample_peak_ms','sample_last_ms','gap_start_ms',
        'gap_call_ms','gap_read_and_stats_ms','gap_wait_ms','gap_wake_overlap_ms','total_ms']
if __name__=='__main__':
    writer=csv.writer(sys.stdout)
    writer.writerow(header)
    for path in sys.argv[1:]:
        for label,lines in runs(path):writer.writerows(check(label,lines))
