#!/usr/bin/env bash
# Alohida LiveKit, vaqtinchalik CA va ikkita haqiqiy sidecar jarayoni.
set -euo pipefail
cd "$(dirname "$0")"

mode=${1:-}
if [[ $# -gt 1 || ( -n "$mode" && "$mode" != --nest && "$mode" != --classroom && "$mode" != --large-au ) ]]; then echo "test-interop.sh [--nest|--classroom|--large-au]" >&2; exit 2; fi
mounts=(-v "$PWD:/src:ro")
repo=$(cd ../.. && pwd)
if [[ "$mode" == --nest ]]; then mounts+=(-v /repo); fi

# Sinf yukini faqat alohida so'ralganda yig'amiz. Limitlar shu rejimdagi har bir konteynerga tegishli.
lifetime=infinity
tags=
sfuShell=(-c)
if [[ "$mode" == --classroom || "$mode" == --large-au ]]; then
  lifetime=480
  tags=classroom
  sfuShell=(-c 'exec timeout 120 /bin/sh -c "$1"' sh)
fi
launch() {
  local action=$1
  shift
  if [[ "$mode" == --classroom || "$mode" == --large-au ]]; then
    docker "$action" --cpus=4 --memory=3g --memory-swap=3g --pids-limit=768 "$@"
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

network=$(docker network create --internal "b02-test-$$-$RANDOM")
client=$(launch run -d --network bridge "${mounts[@]}" -w /src -e GOTOOLCHAIN=local golang:1.26.12@sha256:32e4116251cf38ec753a68834050bf4c973d3fd6678ffc02a0d932d1bcd4b0f3 sleep "$lifetime")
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
docker network connect "$network" "$client"
docker network disconnect bridge "$client"

encoder=$(launch create --network none mwader/static-ffmpeg@sha256:a8090df5f5608daef387e1b2e93b98aaacb4d92153ad904e7d715c725724fca4)
for tool in ffmpeg ffprobe; do
  docker cp "$encoder:/$tool" - | docker exec -i "$client" tar -xf - -C /usr/local/bin
done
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
if [[ "$mode" == --classroom || "$mode" == --large-au ]]; then
  guard=B02_TEST_CLASSROOM=1
  selector='^TestClassroom(LateJoin)?$'
  if [[ "$mode" == --large-au ]]; then
    guard=B02_TEST_LARGE_AU=1
    selector='^TestLargeAURecovery$'
  fi
  docker exec -e "$guard" -e B02_TEST_DIR=/dev/shm -e B02_TEST_BIN=/tmp/b02-media "$client" sh -ec '
    curl --silent --fail --max-time 2 --retry-connrefused --retry 6 --retry-max-time 10 http://b02-sfu:7880 >/dev/null
    exec /tmp/b02-tests -test.run "$1" -test.v -test.timeout 100s
  ' sh "$selector"
  exit
fi
docker exec -e B02_TEST_DIR=/dev/shm -e B02_TEST_BIN=/tmp/b02-media "$client" sh -ec '
  curl --silent --fail --retry-connrefused --retry 6 http://b02-sfu:7880 >/dev/null
  exec /tmp/b02-tests -test.skip "^Test(NestMedia|Classroom(LateJoin)?)$" -test.v -test.timeout 90s
'
if [[ "$mode" == --nest ]]; then
  # Nest va Go bitta loopback’da. Haqiqiy /rtc upgrade yo‘lida qo‘shimcha proksi yo‘q.
  docker exec -w /repo/apps/api -e B02_TEST_NEST=1 -e B02_TEST_DIR=/dev/shm -e B02_TEST_BIN=/tmp/b02-media \
    "$client" /repo/node --import tsx test/migration/media-interop.ts
fi
