#!/usr/bin/env bash
# Fire an approved trigger once and show its receipt. Usage: run.sh [file|webhook]   (default: file)
#
# Approving is yours to do, in a terminal, after reading what it prints:
#   nexus trust "$(git rev-parse --show-toplevel)"
#   mkdir -p .nexus && cp examples/triggers/triggers.json .nexus/triggers.json && chmod 600 .nexus/triggers.json
#   nexus triggers approve
# This script starts a runner if none is running, triggers the event, waits for the job and prints its receipt.
set -euo pipefail

mode="${1:-file}"
nexus_bin="${NEXUS_BIN:-nexus}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(git rev-parse --show-toplevel)"
cd "$repo"
runner_pid=""
runner_log="$(mktemp)"
cleanup() {
  if [[ -n "$runner_pid" ]] && kill -0 "$runner_pid" 2>/dev/null; then
    kill -TERM "$runner_pid" 2>/dev/null || true
    wait "$runner_pid" 2>/dev/null || true
  fi
  rm -f "$runner_log"
}
trap cleanup EXIT

case "$mode" in
  file) id=example-readme; runner_args=() ;;
  webhook) id=example-hook; runner_args=(--webhook-port 0)
    : "${NEXUS_TRIGGER_EXAMPLE_HOOK:?set NEXUS_TRIGGER_EXAMPLE_HOOK to a secret of at least 16 characters, in the environment the runner is started from}" ;;
  *) echo "usage: run.sh [file|webhook]" >&2; exit 2 ;;
esac

if ! status="$("$nexus_bin" triggers status "$id")" || ! grep -qx "  may run: yes" <<<"$status"; then
  echo "$id is not approved here: read .nexus/triggers.json, then run \`nexus triggers approve\` in a terminal (see the top of this script)." >&2
  exit 3
fi

if ! "$nexus_bin" runner status >/dev/null 2>&1; then
  "$nexus_bin" runner serve --max-jobs 1 "${runner_args[@]}" >"$runner_log" 2>&1 &
  runner_pid=$!
  for _ in {1..300}; do
    if "$nexus_bin" runner status >/dev/null 2>&1; then break; fi
    if ! kill -0 "$runner_pid" 2>/dev/null; then cat "$runner_log" >&2; exit 1; fi
    sleep 0.1
  done
fi

# Parse one status response. Never combine a count from one firing with
# a job ID from another, or print an unrelated job when delivery fails.
uncertain() {
  echo "Cannot identify a fresh firing of $id: $1" >&2
  exit 1
}

read_firing() {
  grep -qx "  may run: yes" <<<"$status" || uncertain "trigger refused"
  grep -q "^  last recorded armed: yes" <<<"$status" || uncertain "trigger disarmed"
  local line fired_line="" refused_line=""
  local pattern='^  fired: ([1-9][0-9]{0,14}); last [^ ]+ job (job-[0-9a-f]{12}) event ((fc|wh)-[0-9a-f]{24})$'
  while IFS= read -r line; do
    case "$line" in
      "  fired:"*) [[ -z "$fired_line" ]] || uncertain "duplicate count"; fired_line=$line ;;
      "  refused:"*) [[ -z "$refused_line" ]] || uncertain "duplicate refusal"; refused_line=$line ;;
    esac
  done <<<"$status"
  if [[ "$fired_line" == "  fired: 0" ]]; then
    fired=0 job="" event=""
  elif [[ "$fired_line" =~ $pattern ]]; then
    fired=${BASH_REMATCH[1]} job=${BASH_REMATCH[2]} event=${BASH_REMATCH[3]}
    [[ "$mode:$event" == file:fc-* || "$mode:$event" == webhook:wh-* ]] || uncertain "wrong event kind"
  else
    uncertain "invalid firing status"
  fi
  [[ "$refused_line" =~ ^"  refused: "(0|[1-9][0-9]{0,14})("; last ".+)?$ ]] || uncertain "invalid refusal status"
  refused=${BASH_REMATCH[1]}
}

# Capture the armed baseline immediately before delivery.
# A webhook trigger is recorded as armed before its listener is written,
# so wait for that listener and take the firing baseline from the same snapshot.
ready=0
for _ in {1..300}; do
  status="$("$nexus_bin" triggers status "$id")" || uncertain "status unavailable"
  if grep -q "^  last recorded armed: yes" <<<"$status"; then
    if [[ "$mode" != webhook ]] || grep -Eq '^[[:space:]]*webhook: POST /hook/[^ ]+ on ' <<<"$status"; then
      ready=1
      break
    fi
  fi
  sleep 0.2
done
if [[ "$ready" != 1 ]]; then
  if [[ "$mode" == webhook ]] && grep -q "^  last recorded armed: yes" <<<"$status"; then
    uncertain "runner did not open the webhook listener"
  fi
  uncertain "runner did not arm the trigger"
fi
read_firing
prior_count=$fired prior_job=$job prior_event=$event prior_refused=$refused

if [[ "$mode" == file ]]; then
  printf 'Triggered by the example at %s.\n' "$(date -u +%FT%TZ)" >>README.md
else
  url="$(sed -n 's/^ *webhook: POST \(\/hook\/[^ ]*\) on \(.*\)$/http:\/\/\2\1/p' <<<"$status")"
  [[ -n "$url" ]] || { echo "the runner has no webhook listener open" >&2; exit 1; }
  node "$here/deliver.mjs" "$url" '{"event":"example"}'
fi

# Delivery returns no event ID. A single new job/event pair is the
# strongest evidence in status. Multiple firings are ambiguous.
for _ in {1..600}; do
  status="$("$nexus_bin" triggers status "$id")" || uncertain "status unavailable"
  read_firing
  [[ "$refused" == "$prior_refused" ]] || uncertain "refusal count changed"
  if (( fired == prior_count )); then
    [[ "$job" == "$prior_job" && "$event" == "$prior_event" ]] || uncertain "inconsistent status"
  elif (( fired == prior_count + 1 )); then
    [[ "$job" != "$prior_job" && "$event" != "$prior_event" ]] || uncertain "reused job or event"
    break
  else
    uncertain "concurrent firings or count reset"
  fi
  sleep 0.2
done
(( fired == prior_count + 1 )) || uncertain "delivery timed out"
echo "started $job"
"$nexus_bin" job logs --follow "$job" >/dev/null
"$nexus_bin" job status "$job"
printf '%s\n' "$status"
