# Read the available private trace as individual frames, including a truncated final line.
def bounded_count: select(type == "number" and . >= 0 and . <= 2000 and floor == .);
def cap: [., 2000] | min;
def n($kind): map(select(.kind == $kind)) | length | cap;
[inputs | fromjson? | select(type == "object")] as $rows |
($rows | map(.kind) | index("first-failure")) as $index |
(if $index == null then {} else $rows[$index] end) as $first |
(if $index == null then $rows else $rows[:$index] end) as $prefix |
(($first.stage |
  select(IN("opening-reader","startup","hello","issue","release","seek","finish","retire","cleanup",
    "source-cleanup","verification"))) //
  ($prefix | map(select(.kind == "phase") | .phase |
    select(IN("fixture","component","preflight","synthetic-oracle","opening-reader","startup"))) | last) //
  "") as $firstStage |
(($first.code |
  select(IN("opening-reader-refused","child-error","child-closed","observation-timeout","protocol-refused",
    "stream-error","fd6-invalid","diagnostic-bound","credit-invalid","child-cleanup","source-cleanup",
    "verifier-rejected","predecessor-observed-past-cutover","predecessor-disposition-missing"))) //
  (if $phase == "first-witness" and $witnessExit == "124" then "timeout-origin-unverified"
   elif $phase == "first-witness" and $firstStage == "fixture" then "fixture-failed"
   elif $phase == "first-witness" then "witness-exit"
   else $phase + "-failed" end)) as $code |
($prefix | map(select(.kind == "fd6") | .row | select(type == "object"))) as $fd6 |
($prefix | map(select(.kind == "native-stderr") | .row | select(type == "object"))) as $diagnostics |
{result:"failed-or-indeterminate", $phase, $exit, $firstStage, $code, $witnessExit,
  witnessTraceSha256:$trace, proofPublisherSha256:$proof,
  container:{id:$id, state:$containerState,
    stopped:($containerState | IN("created","exited","dead","removed"))},
  counters:{
    fd6Replies:($prefix | n("fd6")),
    acceptedOpenings:($fd6 | map(select(.event == "sent" and .videoAccepted == true and .audioAccepted == true)) | length | cap),
    positionedAcks:($fd6 | map(select(.event == "controlled" and .id == 4 and .cursorId == 4 and .pts == 1200000 and .sample == 57600)) | length | cap),
    finishReceipts:($fd6 | map(select(.event == "playback-terminal")) | length | cap),
    retireReceipts:($fd6 | map(select(.event == "retired")) | length | cap),
    queued:($diagnostics | n("pace-queued")),
    paced:($diagnostics | n("paced")),
    dropped:($diagnostics | n("pace-dropped")),
    sdkReturns:($diagnostics | n("real-local-sdk"))
  },
  predecessor:($first.counts // {} |
    if type == "object" then with_entries(select(.key |
      IN("retainedOrdinal","observedPredecessor","provedPredecessor","firstUnexpectedOrdinal")) |
      .value |= bounded_count) else {} end)}
