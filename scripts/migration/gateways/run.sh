#!/usr/bin/env bash
# F03: N ta Go shlyuzi va oldida HAProxy. Nest'siz. Faqat yuk sinovi (lab/staging bazasi) uchun, jonli hubga emas.
#   run.sh <N>
# Majburiy: HUB_BINARY DATABASE_URL TLS_CERT_FILE TLS_KEY_FILE TLS_CA_FILE PUBLIC_ORIGIN (https://<nom>:<port>, ingress manzili;
#   sertifikat shu nom uchun).
# Ixtiyoriy: HAPROXY (haproxy), GATEWAY_BIND (127.0.0.1:<port>; yuk mashinasi ulanishi uchun 0.0.0.0:<port>),
#   GATEWAY_BASE_PORT (9443), GATEWAY_MAXCONN (10000; har agent 2 ulanish), GATEWAY_PPROF_BASE_PORT (bo'lsa i-shlyuz
#   127.0.0.1:base+i-1 da pprof beradi), HUB_WORKERS_OWNER (go). Qolgan HUB_*, LIVEKIT_*, PG* muhiti shlyuzlarga o'tadi.
# stdout: `gateway <i> pid=.. addr=..`, `haproxy pid=..`, so'ng `tayyor: ...`. Signal kelguncha ishlaydi. Bitta jarayon o'lsa
# hammasini to'xtatib 1 bilan chiqadi: kam shlyuzli topologiya o'lchov bo'lib qolmasin.
set -euo pipefail

die() { echo "run.sh: $*" >&2; exit 2; }
[ "$#" -eq 1 ] || die "ishlatilishi: run.sh <shlyuzlar soni 1..16>"
count=$1
case "$count" in '' | *[!0-9]*) die "shlyuzlar soni 1..16" ;; esac
[ "$count" -ge 1 ] && [ "$count" -le 16 ] || die "shlyuzlar soni 1..16"
for name in HUB_BINARY DATABASE_URL TLS_CERT_FILE TLS_KEY_FILE TLS_CA_FILE PUBLIC_ORIGIN; do
  [ -n "${!name:-}" ] || die "$name kerak"
done
case "$PUBLIC_ORIGIN" in https://*) ;; *) die "PUBLIC_ORIGIN https://<nom>:<port> bo'lsin" ;; esac
authority=${PUBLIC_ORIGIN#https://}
host=${authority%%:*}
port=${authority#*:}
[ "$port" != "$authority" ] || port=443
haproxy=${HAPROXY:-haproxy}
command -v "$haproxy" >/dev/null || die "haproxy topilmadi (HAPROXY)"
bind=${GATEWAY_BIND:-127.0.0.1:$port}
base=${GATEWAY_BASE_PORT:-9443}
pprof_base=${GATEWAY_PPROF_BASE_PORT:-}
[ -z "$pprof_base" ] || [ $((pprof_base + count)) -le "$base" ] || [ $((base + count)) -le "$pprof_base" ] ||
  die "shlyuz va pprof portlari kesishadi (GATEWAY_BASE_PORT, GATEWAY_PPROF_BASE_PORT)"
maxconn=${GATEWAY_MAXCONN:-10000}
need=$((maxconn * 2 + 1000))
have=$(ulimit -n)
if [ "$have" != unlimited ] && [ "$have" -lt "$need" ]; then
  ulimit -n "$need" 2>/dev/null || die "ulimit -n $need kerak (hozir $have): GATEWAY_MAXCONN yoki tizim chegarasini o'zgartiring"
fi

umask 077
work=$(mktemp -d "${TMPDIR:-/tmp}/ns-gateways.XXXXXX")
pids=()
cleanup() {
  set +e
  trap '' INT TERM
  for pid in ${pids[@]+"${pids[@]}"}; do kill -TERM "$pid" 2>/dev/null; done
  for _ in $(seq 1 75); do
    alive=0
    for pid in ${pids[@]+"${pids[@]}"}; do kill -0 "$pid" 2>/dev/null && alive=1; done
    [ "$alive" = 0 ] && break
    sleep 0.2
  done
  for pid in ${pids[@]+"${pids[@]}"}; do kill -KILL "$pid" 2>/dev/null; done
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 0' INT TERM

{ cat "$TLS_CERT_FILE"; echo; cat "$TLS_KEY_FILE"; } >"$work/bundle.pem"
cat "$TLS_CA_FILE" >"$work/ca.pem"

# $1 manzilidagi healthz (TLS tekshiriladi), $2 jarayoni tirik turganda, 30 s gacha.
wait_healthy() {
  local address=$1 pid=$2 target=$3
  for _ in $(seq 1 150); do
    kill -0 "$pid" 2>/dev/null || die "jarayon ishga tushmadi ($address)"
    if curl -sf -o /dev/null --max-time 5 --cacert "$work/ca.pem" --connect-to "$host:$target:$address" \
      "https://$host:$target/api/v1/healthz"; then return 0; fi
    sleep 0.2
  done
  die "healthz 30 s da javob bermadi ($address)"
}

servers=""
pinned=""
lines=()
for i in $(seq 1 "$count"); do
  gateway_port=$((base + i - 1))
  pprof=""
  [ -z "$pprof_base" ] || pprof="127.0.0.1:$((pprof_base + i - 1))"
  HUB_ADDR="127.0.0.1:$gateway_port" HUB_PPROF_ADDR="$pprof" HUB_WORKERS_OWNER="${HUB_WORKERS_OWNER:-go}" \
    TRUSTED_PROXY_ADDRESSES=127.0.0.1 "$HUB_BINARY" >&2 &
  pids+=("$!")
  lines+=("gateway $i pid=$! addr=127.0.0.1:$gateway_port")
  servers="$servers  server gw$i 127.0.0.1:$gateway_port
"
  # Thumbnail yo'llari: faqat gw1, gw2 sovuq zaxira.
  if [ "$i" = 1 ]; then pinned="  server gw1 127.0.0.1:$gateway_port"; fi
  if [ "$i" = 2 ]; then
    pinned="$pinned
  server gw2 127.0.0.1:$gateway_port backup"
  fi
  wait_healthy "127.0.0.1:$gateway_port" "$!" "$gateway_port"
done

config=$(cat "$(dirname "$0")/haproxy.cfg.tmpl")
config=${config//@MAXCONN@/$maxconn}
config=${config//@HOST@/$host}
config=${config//@BIND@/$bind}
config=${config//@PINNED@/$pinned}
config=${config//@SERVERS@/$servers}
printf '%s\n' "$config" >"$work/haproxy.cfg"
(cd "$work" && exec "$haproxy" -db -f haproxy.cfg) >&2 &
pids+=("$!")
lines+=("haproxy pid=$! bind=$bind")
front=${bind%:*}
[ "$front" != 0.0.0.0 ] || front=127.0.0.1
wait_healthy "$front:${bind##*:}" "$!" "$port"

printf '%s\n' "${lines[@]}"
echo "tayyor: $count shlyuz, $PUBLIC_ORIGIN"
while sleep 1; do
  for pid in "${pids[@]}"; do
    kill -0 "$pid" 2>/dev/null || {
      echo "run.sh: jarayon $pid to'xtadi, topologiya yopiladi" >&2
      exit 1
    }
  done
done
