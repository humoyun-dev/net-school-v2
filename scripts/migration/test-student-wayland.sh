#!/usr/bin/env bash
# B05: repo ildizidan bash scripts/migration/test-student-wayland.sh bilan takrorlanadi.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/student/checks"
cp "$root"/native/dotnet/NetSchool.Student.Unix/{*.cs,*.csproj} "$stage/student/"
cp "$root"/native/dotnet/NetSchool.Student.Unix/checks/{*.cs,*.csproj} "$stage/student/checks/"
cp -R "$root/native/helper" "$stage/helper"

docker build --iidfile "$stage/image" -f - "$stage" <<'DOCKERFILE'
FROM golang:1.26.12 AS helper
WORKDIR /src
COPY helper/ .
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath \
    -ldflags '-X github.com/humoyun-dev/net-school/native/helper/internal/version.Version=b05-wayland.1' \
    -o /out/netschool-helper ./cmd/netschool-helper && go version > /out/go-version

FROM mcr.microsoft.com/dotnet/sdk:10.0 AS student
WORKDIR /src
COPY student/ .
RUN dotnet publish checks/StudentUnixCheck.csproj -c Release -o /out

FROM mcr.microsoft.com/dotnet/sdk:10.0
RUN apt-get update -qq && apt-get install -y --no-install-recommends \
    weston xwayland wayland-utils x11-utils xdotool fonts-dejavu-core libice6 libsm6 \
    libxext6 libxrender1 libxi6 libxrandr2 libxcursor1 libgl1 && rm -rf /var/lib/apt/lists/*
COPY --from=helper /out/ /lab/helper/
COPY --from=student /out/ /lab/check/
USER app
DOCKERFILE

# Barcha grafik soketlar shu konteynerning /tmp katalogida. Hostdan hech narsa ulanmaydi.
docker run --rm -i --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  --tmpfs /tmp:rw,exec,nosuid,nodev,mode=1777 -e HOME=/tmp/lab-home \
  "$(cat "$stage/image")" timeout -k 2s 75s bash -seu -o pipefail <<'LAB'
ulimit -c 0
test "$(id -u)" -ne 0
mkdir -m 700 "$HOME"
export XDG_RUNTIME_DIR
XDG_RUNTIME_DIR=$(mktemp -d)
export XDG_SESSION_TYPE=wayland WAYLAND_DISPLAY=b05-lab LANG=C.UTF-8
unset DISPLAY
cd "$XDG_RUNTIME_DIR"
mkdir -pm 1777 /tmp/.X11-unix
cp /lab/helper/netschool-helper ./netschool-helper
check=(dotnet /lab/check/StudentUnixCheck.dll "$PWD/netschool-helper" b05-wayland.1)
. /etc/os-release
echo "$PRETTY_NAME · $(uname -m) · uid=$(id -u) · SDK $(dotnet --version)"
cat /lab/helper/go-version
dpkg-query -W weston xwayland
grep -m1 '"Avalonia.Desktop/' /lab/check/StudentUnixCheck.deps.json
./netschool-helper version

start_weston() {
  weston --no-config --backend=headless --renderer=pixman --socket="$WAYLAND_DISPLAY" \
    --idle-time=0 --log="$PWD/$1.log" "${@:2}" 2>"$1.stderr" &
  weston_pid=$!
  for ((i=0; i<100; i++)); do
    if [[ -S "$WAYLAND_DISPLAY" ]] && wayland-info > globals 2>/dev/null; then
      grep -m1 'xdg_wm_base' globals
      return
    fi
    kill -0 "$weston_pid" 2>/dev/null || break
    sleep 0.05
  done
  cat "$1.log" "$1.stderr" >&2
  return 1
}
trap 'kill "${weston_pid:-}" 2>/dev/null || true' EXIT

start_weston mixed --xwayland --debug
export DISPLAY
DISPLAY=$(sed -nE 's/.*[Ll]istening on display (:[0-9]+).*/\1/p' mixed.log | head -n 1)
if [[ -z "$DISPLAY" ]]; then cat mixed.log >&2; exit 1; fi
grep -i 'listening on display' mixed.log
timeout 5s xdpyinfo >/dev/null
"${check[@]}" > mixed-check.log 2>&1 &
app_pid=$!
# Aynan shu jarayonning ko‘rinadigan X oynasini topib, server qaytargan xossalarini o‘qiymiz.
# Tekshiruv ketma-ket besh oyna ochadi; xossalar o‘qilguncha oyna yopilsa, keyingisini kutamiz.
observed=false
for ((i=0; i<160; i++)); do
  if window=$(xdotool search --onlyvisible --all --pid "$app_pid" --class '^StudentUnixCheck$' 2>/dev/null | tail -1) &&
     xprop -id "$window" _NET_WM_PID _NET_WM_NAME WM_CLASS >props 2>/dev/null &&
     grep -Fxq "_NET_WM_PID(CARDINAL) = $app_pid" props &&
     xwininfo -id "$window" >attributes 2>/dev/null && grep -q 'Map State: IsViewable' attributes &&
     timeout 1s weston-debug scene-graph >scene 2>/dev/null && grep -q "role xwayland,.*top-level window 'NetSchool · Talaba'" scene; then
    cat props
    grep 'Map State:' attributes
    grep -F 'NetSchool · Talaba' scene
    observed=true
    break
  fi
  kill -0 "$app_pid" 2>/dev/null || break
  sleep 0.05
done
if [[ "$observed" != true ]]; then
  cat mixed-check.log mixed.log >&2
  [[ ! -f scene ]] || cat scene >&2
  exit 1
fi
if ! wait "$app_pid"; then cat mixed-check.log >&2; exit 1; fi
cat mixed-check.log
kill "$weston_pid"
wait "$weston_pid"

# Alohida kompozitorda XWayland yuklanmaydi. Boshqa xato yoki vaqt tugashi dalil hisoblanmaydi.
unset DISPLAY
export WAYLAND_DISPLAY=b05-pure
start_weston pure
status=0
timeout -k 2s 20s "${check[@]}" >pure-check.log 2>&1 || status=$?
cat pure-check.log
case "$status" in
  0) echo 'DISPLAY berilmagan Wayland sessiyasida oyna tekshiruvi o‘tdi.' ;;
  124|137) echo 'Wayland tekshiruvi vaqtida tugamadi.' >&2; exit 1 ;;
  *) grep -Fq 'XOpenDisplay failed' pure-check.log || exit "$status"
     echo "DISPLAY berilmagan sessiyada XOpenDisplay ishlamadi (kod $status)." ;;
esac
LAB
