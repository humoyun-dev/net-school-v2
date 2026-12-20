#!/bin/bash
# Faqat tarmoqsiz paket sinovi. Kalit va holat tashlab yuboriladigan konteyner ichida.
set -euo pipefail
[[ -f /.dockerenv && $(id -u) == 0 && $# == 1 && -x /fixture/hub-fixture ]] || exit 2
helper=/opt/netschool/helper/netschool-helper
data=/var/lib/netschool
snapshot=$data/hub-status
[[ ! -e $data/helper && ! -e $snapshot && -f $data/companion/device.json ]]
work=$(mktemp -d)
cd "$work"
/fixture/hub-fixture >hub.log 2>&1 &
hub_pid=$!
helper_pid=
cleanup() {
  if [[ -n $helper_pid ]]; then
    kill -CONT "$helper_pid" 2>/dev/null || true
    kill "$helper_pid" 2>/dev/null || true
    wait "$helper_pid" || true
  fi
  kill "$hub_pid" 2>/dev/null || true
  wait "$hub_pid" || true
  rm -rf "$work"
}
trap cleanup EXIT
for i in {1..100}; do [[ -s origin ]] && break; sleep .1; done
origin=$(cat origin)
[[ $origin =~ ^https://127\.0\.0\.1:[0-9]+$ ]]
check_state() {
  local expected=$1
  for i in {1..220}; do
    if [[ $(runuser -u student -- "$helper" hub-status) == "$expected" ]]; then
      runuser -u student -- bash /recipe/check-window.sh "$expected" "$2"
      return
    fi
    kill -0 "$helper_pid"
    sleep .25
  done
  echo "Kutilgan hub holati chiqmadi: $expected" >&2
  return 1
}
"$helper" run >daemon.log 2>&1 &
helper_pid=$!
check_state config_unavailable "$1"
kill "$helper_pid"
wait "$helper_pid"
helper_pid=

echo 'b05-disposable-fixture' | "$helper" helper-key --token-stdin >/dev/null
"$helper" set-hub --device-id 10000000-0000-4000-8000-000000000005 --origin "$origin" --ca-stdin <hub.pem
sha256sum "$data/helper/"{device.json,helper.key,hub-ca.pem} >/tmp/b05-helper-before
if runuser -u student -- test -r "$data/helper/helper.key"; then exit 1; fi
"$helper" run >>daemon.log 2>&1 &
helper_pid=$!
check_state online "$1"
grep -q 'PUT status: 204' hub.log
touch reject
check_state report_failed "$1"
grep -q 'PUT status: 503' hub.log
# Daemon yozgan baytlar saqlanadi. Faqat mtime TTL chegarasidan orqaga suriladi.
kill -STOP "$helper_pid"
for i in {1..50}; do grep -q '^State:.*T' "/proc/$helper_pid/status" && break; sleep .1; done
grep -q '^State:.*T' "/proc/$helper_pid/status"
[[ $(stat -c '%u:%g:%a' "$snapshot") == 0:0:644 && $(cat "$snapshot") == report_failed ]]
touch -m -d '2 minutes ago' "$snapshot"
check_state unknown "$1"
cat hub.log
