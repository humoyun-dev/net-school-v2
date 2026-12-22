#!/usr/bin/env bash
# Alohida LiveKit, vaqtinchalik CA va ikkita haqiqiy sidecar jarayoni.
set -euo pipefail

usage() {
  echo "test-interop.sh [--nest|--large-au|--classroom [--rooms N] [--seconds S] [--url wss://HOST[:PORT] --ca CA.pem --lab-hub [--admin-url URL]]]" >&2
  exit 2
}
refuse() { echo "test-interop.sh: $1" >&2; exit 2; }

mode=${1:-}
rooms=1 seconds=6 url= ca= admin= labHub=
if [[ "$mode" == --classroom ]]; then
  shift
  while [[ $# -gt 0 ]]; do
    if [[ $1 == --lab-hub ]]; then labHub=1; shift; continue; fi
    [[ $# -ge 2 && -n $2 ]] || usage
    case $1 in
      --rooms) rooms=$2 ;;
      --seconds) seconds=$2 ;;
      --url) url=$2 ;;
      --ca) ca=$2 ;;
      --admin-url) admin=$2 ;;
      *) usage ;;
    esac
    shift 2
  done
  [[ $rooms =~ ^[1-9][0-9]{0,2}$ && $seconds =~ ^[1-9][0-9]{0,4}$ ]] || usage
elif [[ $# -gt 1 || ( -n "$mode" && "$mode" != --nest && "$mode" != --large-au ) ]]; then
  usage
fi
if [[ -n "$url" ]]; then
  # Tashqi LiveKit: xona va ishtirokchilar haqiqiy serverda ochiladi.
  [[ $url =~ ^wss://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || refuse "--url wss://HOST[:PORT] bo'lishi kerak"
  [[ -n "$labHub" ]] || refuse "--url bilan --lab-hub majburiy: yuklama darslarga xalaqit beradi, faqat jonli dars yo'q sinov yoki maqsadli serverda yurgizing"
  [[ -f "$ca" && -r "$ca" ]] || refuse "--ca: CA fayli o'qilmadi (TLS tekshiruvi o'chirilmaydi)"
  [[ -n "${LIVEKIT_API_KEY:-}" && -n "${LIVEKIT_API_SECRET:-}" ]] || refuse "LIVEKIT_API_KEY va LIVEKIT_API_SECRET muhit o'zgaruvchilari kerak (export)"
  [[ -z "$admin" || $admin =~ ^(https://[A-Za-z0-9.-]+|http://(127\.0\.0\.1|localhost))(:[0-9]+)?$ ]] ||
    refuse "--admin-url https:// yoki loopback http:// bo'lishi kerak"
  ca=$(cd "$(dirname "$ca")" && pwd)/$(basename "$ca")
elif [[ -n "$ca$admin$labHub" ]]; then
  usage
fi

cd "$(dirname "$0")"
mounts=(-v "$PWD:/src:ro")
repo=$(cd ../.. && pwd)
if [[ "$mode" == --nest ]]; then mounts+=(-v /repo); fi

# Sinf yukini faqat alohida so'ralganda yig'amiz. Limitlar shu rejimdagi har bir konteynerga tegishli.
lifetime=infinity
tags=
sfuShell=(-c)
cpus=4 memory=3g pids=768 testLimit=100 sfuLimit=120
if [[ "$mode" == --classroom ]]; then
  # Go sinovi: ctx 60 s + har xonaga 10 s + yuklama; ustiga LateJoin va tozalash.
  testLimit=$((150 + 10 * rooms + seconds))
  sfuLimit=$((testLimit + 30))
  # Har xonada 31 ta media jarayoni (mashqda ~0.4 GiB va ~260 oqim); birinchi 3 GiB ga Go yig'ilishi kiradi.
  pids=$((768 * rooms))
  memory=$((rooms > 2 ? 2 + rooms / 2 : 3))g
  # Tashqi server: yuklama mashinasi ajratilgan, SFU bu yerda emas.
  if [[ -n "$url" ]]; then cpus=0 memory=0 pids=-1; fi
  cpus=${B02_CPUS:-$cpus} memory=${B02_MEMORY:-$memory}
fi
if [[ "$mode" == --classroom || "$mode" == --large-au ]]; then
  lifetime=$((380 + testLimit))
  tags=classroom
  sfuShell=(-c "exec timeout $sfuLimit /bin/sh -c \"\$1\"" sh)
fi
launch() {
  local action=$1
  shift
  if [[ "$mode" == --classroom || "$mode" == --large-au ]]; then
    docker "$action" --cpus="$cpus" --memory="$memory" --memory-swap="$memory" --pids-limit="$pids" "$@"
  else
    docker "$action" "$@"
  fi
}

network=
client=
server=
encoder=
cleanup() {
  local status=$? cleanup_failed=0 container
  for container in "$server" "$client" "$encoder"; do
    if [[ -n "$container" ]]; then
      docker rm -fv "$container" >/dev/null || cleanup_failed=1
    fi
  done
  if [[ -n "$network" ]]; then
    docker network rm "$network" >/dev/null || cleanup_failed=1
  fi
  if [[ "$status" -eq 0 ]]; then status=$cleanup_failed; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

clientNetwork=host
if [[ -z "$url" ]]; then
  network=$(docker network create --internal "b02-test-$$-$RANDOM")
  clientNetwork=bridge
fi
client=$(launch run -d --network "$clientNetwork" "${mounts[@]}" -w /src -e GOTOOLCHAIN=local golang:1.26.12@sha256:32e4116251cf38ec753a68834050bf4c973d3fd6678ffc02a0d932d1bcd4b0f3 sleep "$lifetime")
docker exec "$client" sh -ec '
  go version
  go mod download
  go mod verify
  go build -mod=readonly -o /tmp/b02-media .
  go test -mod=readonly -tags "$1" -c -o /tmp/b02-tests .
' sh "$tags"
if [[ "$mode" == --nest ]]; then
  # Test manbalari va muzlatilgan lockfile alohida volume’da. Host node_modules ishlatilmaydi.
  sources=(package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json
    apps/api/{package.json,tsconfig.json,drizzle,src,test/support,test/migration/media-interop.ts})
  for pkg in contracts domain meshcentral-adapter session-gateway test-support; do
    sources+=("packages/$pkg"/{package.json,tsconfig.json,src})
  done
  sources+=(native/helper/{go.mod,go.sum,cmd/netschool-watch,internal/hub})
  COPYFILE_DISABLE=1 tar -C "$repo" -cf - "${sources[@]}" | docker run --rm -i --volumes-from "$client" -w /repo \
    node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 sh -ec '
      tar -xf -
      cp /usr/local/bin/node /repo/node
      npm exec --yes --package="$(node -p "require(\"./package.json\").packageManager")" -- pnpm install --frozen-lockfile
    '
  docker exec -w /repo/native/helper "$client" go test -mod=readonly -c -o /tmp/b02-watch-tests ./cmd/netschool-watch
fi
# Ulanish ma’lumotlari yaratilishidan oldin internetga chiqadigan tarmoqni uzamiz.
if [[ -z "$url" ]]; then
  docker network connect "$network" "$client"
  docker network disconnect bridge "$client"
fi

encoder=$(launch create --network none mwader/static-ffmpeg@sha256:a8090df5f5608daef387e1b2e93b98aaacb4d92153ad904e7d715c725724fca4)
for tool in ffmpeg ffprobe; do
  docker cp "$encoder:/$tool" - | docker exec -i "$client" tar -xf - -C /usr/local/bin
done
if [[ -n "$url" ]]; then
  docker cp "$ca" "$client:/tmp/lk-ca.pem"
else
# Ichki sinov CA va LiveKit.
docker exec "$client" sh -ec '
  cd /dev/shm
  umask 077
  openssl rand -hex 32 > b02-secret
  openssl req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=B02-test-CA -keyout ca.key -out ca.pem -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign 2>/dev/null
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=B02 -keyout peer.key -out peer.csr 2>/dev/null
  echo "subjectAltName=IP:127.0.0.1" >ext
  echo "extendedKeyUsage=serverAuth" >>ext
  openssl x509 -req -in peer.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 1 -extfile ext -out peer.pem
  openssl verify -x509_strict -purpose sslserver -verify_ip 127.0.0.1 -CAfile ca.pem peer.pem
'
server=$(launch run -d --network "$network" --network-alias b02-sfu --read-only --entrypoint /bin/sh \
  livekit/livekit-server@sha256:25cd902de7cacbd5f1f779f6a6ac1eae20ba8f56b0935934ce6b0ab80d1e3d20 \
  "${sfuShell[@]}" 'while [ ! -f /dev/shm/ready ]; do sleep .1; done; exec /livekit-server --config /dev/shm/b02.yaml')

# Bo‘sh STUN ro‘yxatida LiveKit ommaviy server qo‘shadi. Loopback manzili bu yo‘lni yopadi.
docker exec "$client" cat /dev/shm/b02-secret | docker exec -i "$server" sh -ec '
  umask 077
  read -r secret
  cat >/dev/shm/b02.yaml <<YAML
port: 7880
rtc:
  node_ip: $(hostname -i)
  use_external_ip: false
  stun_servers: ["127.0.0.1:9"]
  tcp_port: 7881
  udp_port: 7882
room:
  auto_create: false
keys:
  b02test: $secret
logging:
  level: error
YAML
  touch /dev/shm/ready
'
fi
if [[ "$mode" == --classroom || "$mode" == --large-au ]]; then
  guard=B02_TEST_CLASSROOM=1
  selector='^TestClassroom(LateJoin)?$'
  if [[ "$mode" == --large-au ]]; then
    guard=B02_TEST_LARGE_AU=1
    selector='^TestLargeAURecovery$'
  elif [[ "$rooms" != 1 || "$seconds" != 6 || -n "$url" ]]; then
    selector='^TestClassroom$'
  fi
  settings=(-e "$guard" -e B02_ROOMS="$rooms" -e B02_SECONDS="$seconds")
  if [[ -n "$url" ]]; then
    export B02_LIVEKIT_URL=$url B02_LIVEKIT_ADMIN_URL=$admin
    # Kalit qiymati argv ga chiqmaydi: faqat o'zgaruvchi nomi beriladi.
    settings+=(-e B02_LIVEKIT_URL -e B02_LIVEKIT_ADMIN_URL -e LIVEKIT_API_KEY -e LIVEKIT_API_SECRET -e SSL_CERT_FILE=/tmp/lk-ca.pem)
  fi
  docker exec "${settings[@]}" -e B02_TEST_DIR=/dev/shm -e B02_TEST_BIN=/tmp/b02-media "$client" sh -ec '
    [ -n "${B02_LIVEKIT_URL:-}" ] ||
      curl --silent --fail --max-time 2 --retry-connrefused --retry 6 --retry-max-time 10 http://b02-sfu:7880 >/dev/null
    exec /tmp/b02-tests -test.run "$1" -test.v -test.timeout "$2"
  ' sh "$selector" "${testLimit}s"
  exit
fi
docker exec -e B02_TEST_DIR=/dev/shm -e B02_TEST_BIN=/tmp/b02-media "$client" sh -ec '
  curl --silent --fail --retry-connrefused --retry 6 http://b02-sfu:7880 >/dev/null
  exec /tmp/b02-tests -test.skip "^Test(NestMedia|Classroom(LateJoin)?)$" -test.v -test.timeout 150s
'
if [[ "$mode" == --nest ]]; then
  # Nest va Go bitta loopback’da. Haqiqiy /rtc upgrade yo‘lida qo‘shimcha proksi yo‘q.
  docker exec -w /repo/apps/api -e B02_TEST_NEST=1 -e B02_TEST_DIR=/dev/shm -e B02_TEST_BIN=/tmp/b02-media \
    "$client" /repo/node --import tsx test/migration/media-interop.ts
fi
