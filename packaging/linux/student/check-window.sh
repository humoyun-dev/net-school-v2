#!/bin/bash
# Faqat sinov konteynerida oddiy foydalanuvchi desktop yozuvidan haqiqiy oynani ochadi.
set -euo pipefail
[[ -f /.dockerenv && $(id -u) != 0 && $# == 2 ]] || exit 2
phase=$1
# OCR kichik l va 1 raqamini almashtirishi mumkin, ayniqsa git xeshida.
version=$(printf '%s' "$2" | tr 'I1' 'll')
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
  # OCR tirnoq va satr ko‘chishini turlicha o‘qiydi; har ikki hub qatorini alohida tekshiramiz.
  line=$(tr '\n' ' ' <"$work/text" | sed -E "s/[’‘']//g; s/[[:space:]]+/ /g")
  compact=$(printf '%s' "$line" | tr -d '[:space:]' | tr 'I1' 'll')
  if [[ $compact != *"Versiya$version"* ]]; then
    sleep .25
    continue
  fi
  case $phase in
    previous|rollback) ;;
    current) [[ $line == *'xizmat boshqaruvchisi mavjud emas'* ]] || { sleep .25; continue; } ;;
    online) [[ $line == *'Hub sozlamasi'*'yuklangan'* && $line == *'Hubga ulanish'*'hisobot '[qg]'abul '[qg]'ilindi'* ]] || { sleep .25; continue; } ;;
    report_failed) [[ $line == *'Hub sozlamasi'*'yuklangan'* && $line == *'Hubga ulanish'*'hisobot muvaffa'[qg]'iyatsiz'* ]] || { sleep .25; continue; } ;;
    config_unavailable) [[ $line == *'Hub sozlamasi'*'topilmadi yoki'* && $line =~ Hubga\ ulanish.{1,8}nomalum ]] || { sleep .25; continue; } ;;
    unknown) [[ $line =~ Hub\ sozlamasi.{1,8}nomalum && $line =~ Hubga\ ulanish.{1,8}nomalum ]] || { sleep .25; continue; } ;;
    *) exit 2 ;;
  esac
  cat "$work/text"
  kill "$pid"
  exit 0
done
cat "$work/text" >&2
exit 1
