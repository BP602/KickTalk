#!/usr/bin/env bash
# Queues heavy local commands across every checkout and worktree of this repository (Linux, needs flock).
#   scripts/test-lane.sh <command...>            exclusive: nothing else in a lane runs meanwhile. For runs that report
#                                                CPU or timing numbers, which parallel load distorts.
#   scripts/test-lane.sh --shared <command...>   overlaps other shared commands. For builds, unit tests and GUI specs
#                                                that only pass or fail.
# Exclusive is the default, so forgetting the flag costs time, not a wrong number. A waiting exclusive command goes
# before shared commands that arrive after it.
# Shared commands split the CPU threads, because by default each would start enough workers for the whole machine, and
# tests then fail on timeouts. The first one may use half the threads, later ones a quarter each, but 2 to 4. The command
# learns its share through VITEST_MAX_WORKERS and KT_JOBS (e2e specs at once); a value set by the caller wins. Exclusive
# commands get no limit.
# KT_LANE_DIR overrides where the lock files live.
set -euo pipefail

lane=exclusive
if [ "${1:-}" = --shared ]; then lane=shared; shift; fi
if [ $# -eq 0 ]; then echo 'usage: scripts/test-lane.sh [--shared] <command...>' >&2; exit 2; fi

# Already inside a lane: waiting for our own caller would never end.
if [ -n "${KT_LANE:-}" ]; then
  if [ "$KT_LANE" = shared ] && [ "$lane" = exclusive ]; then
    echo 'test-lane: an exclusive command cannot start inside a shared one' >&2
    exit 2
  fi
  exec "$@"
fi

if [ -z "${KT_LANE_DIR:-}" ]; then
  common=$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --path-format=absolute --git-common-dir)
  KT_LANE_DIR=$(dirname "$common")/.scratch/lanes
fi
mkdir -p "$KT_LANE_DIR"
started=$SECONDS

if [ "$lane" = shared ]; then
  threads=$(nproc)
  slots=$(( threads / 4 + 1 ))
  while :; do
    for (( slot = 1; slot <= slots; slot++ )); do
      exec 7> "$KT_LANE_DIR/slot-$slot"
      if flock -n 7; then break 2; fi
    done
    sleep 0.2
  done
  share=$(( threads / (slot == 1 ? 2 : 4) ))
  if [ "$slot" -gt 1 ] && [ "$share" -gt 4 ]; then share=4; fi
  if [ "$slot" -gt 1 ] && [ "$share" -lt 2 ]; then share=2; fi
  if [ "$share" -lt 1 ]; then share=1; fi
  export VITEST_MAX_WORKERS=${VITEST_MAX_WORKERS:-$share} KT_JOBS=${KT_JOBS:-$share}
fi

# Everyone passes the gate to reach the lane. An exclusive command holds it while the running shared ones finish, which
# keeps later arrivals behind it.
exec 8> "$KT_LANE_DIR/gate" 9> "$KT_LANE_DIR/lane"
flock 8
if [ "$lane" = shared ]; then flock -s 9; else flock 9; fi
exec 8>&-

echo "test-lane: $lane, waited $(( SECONDS - started ))s" >&2
# The command inherits the locks, so the kernel releases them when it ends, however it ends.
export KT_LANE=$lane
exec "$@"
