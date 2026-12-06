# Sourced by run.sh. The Docker endpoint and image identity are pinned there.
witness_state() {
  same_engine || return 1
  timeout --kill-after=2s 8s "${docker[@]}" inspect --type container "$id" >"$1" || return 1
  jq -er --arg id "$id" --arg image "$image" '
    select(length == 1) | .[0] | select(.Id == $id and .Image == $image) | .State |
    if .Running == true or .Restarting == true then "active"
    elif .Running == false and .Restarting == false and (.Status | IN("created","exited","dead"))
    then .Status else empty end
  ' "$1"
}

settle_failed_witness() {
  container_state=absent
  [[ -f $receipt/container.id ]] || return 0
  id=$(<"$receipt/container.id")
  if [[ ! $id =~ ^[0-9a-f]{64}$ ]]; then
    id=''
    container_state=unconfirmed
    return 0
  fi
  if [[ $removed == true ]]; then
    container_state=removed
    return 0
  fi
  local observed snapshot="$receipt/failure-container.json"
  observed=$(witness_state "$snapshot") || observed=unconfirmed
  if [[ $observed == active ]] && same_engine; then
    timeout --kill-after=2s 8s "${docker[@]}" stop --time 3 "$id" || true
    observed=$(witness_state "$snapshot") || observed=unconfirmed
    if [[ $observed == active ]] && same_engine; then
      timeout --kill-after=2s 8s "${docker[@]}" kill "$id" || true
      observed=$(witness_state "$snapshot") || observed=unconfirmed
    fi
  fi
  container_state=$observed
}
