#!/bin/bash
# Faqat sinov konteynerida oddiy foydalanuvchi desktop yozuvidan haqiqiy oynani ochadi.
set -euo pipefail
[[ -f /.dockerenv && $(id -u) != 0 && $# == 1 ]] || exit 2
phase=$1
desktop=/usr/share/applications/netschool-student.desktop
desktop-file-validate "$desktop"
work=$(mktemp -d)
export DISPLAY=:93 XDG_RUNTIME_DIR="$work/runtime"
mkdir -m 700 "$XDG_RUNTIME_DIR"
Xvfb "$DISPLAY" -screen 0 1024x768x24 -nolisten tcp > "$work/xvfb.log" 2>&1 &
xserver=$!
trap 'kill "$xserver" 2>/dev/null || true; wait "$xserver" || true; rm -rf "$work"' EXIT
for i in {1..100}; do
  if xdotool getdisplaygeometry >/dev/null 2>&1; then break; fi
  sleep .1
done
gio launch "$desktop"
window=$(timeout 60 xdotool search --sync --onlyvisible --name '^NetSchool.*Talaba$' | head -1)
pid=$(xdotool getwindowpid "$window")
app=/opt/netschool-student/NetSchool.Student.Unix
[[ $(stat -c %u "/proc/$pid") == "$(id -u)" ]]
# Emulyatsiyada /proc/PID/exe tarjimonga tegishli bo‘lishi mumkin.
grep -Fq "$app" "/proc/$pid/maps"
grep -Fq '/opt/netschool-student/libcoreclr.so' "/proc/$pid/maps"
if command -v magick >/dev/null; then resize=(magick); else resize=(convert); fi
for i in {1..20}; do
  import -window "$window" "$work/window.png"
  "${resize[@]}" "$work/window.png" -resize 250% "$work/large.png"
  tesseract "$work/large.png" stdout --psm 6 2>/dev/null > "$work/text"
  if grep -Fq '2026.12.21' "$work/text"; then
    line=$(tr -s '[:space:]' ' ' < "$work/text")
    if [[ $phase == previous || $line == *'xizmat boshqaruvchisi mavjud emas'* ]]; then
      cat "$work/text"
      kill "$pid"
      exit 0
    fi
  fi
  sleep .25
done
cat "$work/text" >&2
exit 1
