#!/usr/bin/env bash
# M15 (yig'ish vositalari) va M16 (CI bosqichlari): Electron/WebView2 ga qolgan havolalar soni (E–H rejasi, Task 20).
#
#   electron-refs.sh [<rev>] [--evidence <json> --environment lab|clean-build --protocol results/<fayl>-manual.md \
#                             --hub V --student V --teacher V [--conditions <JSON>]]
#
# <rev> (standart HEAD) daraxtidagi fayllar qidiriladi; commit qilinmagan o'zgarish sanalmaydi.
# Ruxsat ro'yxati ham shu revisiondan: tests/migration/electron-refs-allow.txt, har qator `<glob> # <sabab>`.
# .github/ dagi topilma M16, qolgani M15 (bitta satr = bitta topilma). Vositaning o'z nomi havola hisoblanmaydi.
# `clean-build` dalili faqat ikkala MSI xeshi bilan yoziladi (ularni clean-build.sh beradi). `uname -s` conditions ga
# qo'shiladi, shuning uchun evidence.py ning lab belgisi qoidasi macOS (Darwin) dagi `clean-build` dalilini rad etadi.
# Kod: 0 ikkalasi ham 0; 1 havola bor; 2 qidirib yoki dalilni yozib bo'lmadi (bu «0» emas).
set -euo pipefail

usage() {
  echo "Foydalanish: electron-refs.sh [<rev>] [--evidence <json> --environment .. --protocol .. --hub V --student V --teacher V]" >&2
  exit 2
}
here=$(cd "$(dirname "$0")" && pwd)
rev=HEAD evidence= environment= protocol= hub= student= teacher= conditions='{}'
while [ $# -gt 0 ]; do
  case $1 in
    --evidence | --environment | --protocol | --hub | --student | --teacher | --conditions)
      [ $# -ge 2 ] || usage
      printf -v "${1#--}" '%s' "$2"
      shift 2
      ;;
    -*) usage ;;
    *)
      rev=$1
      shift
      ;;
  esac
done

root=$(git rev-parse --show-toplevel) || exit 2
sha=$(git -C "$root" rev-parse --verify -q "$rev^{commit}") || {
  echo "electron-refs: revision topilmadi: $rev" >&2
  exit 2
}
paths=(
  ':(glob)**/package.json' ':(glob)**/package-lock.json' ':(glob)**/pnpm-lock.yaml' ':(glob)**/packages.lock.json'
  ':(glob)**/*.csproj' ':(glob)**/*.props' ':(glob)**/*.targets' 'pnpm-workspace.yaml'
  '.github' ':(glob)**/scripts/**' 'packaging' ':(glob)**/Dockerfile*' ':(glob)**/*.Dockerfile'
)
if [ -z "$(git -C "$root" grep -l -e '' "$sha" -- "${paths[@]}")" ]; then
  echo "electron-refs: qidiruv doirasi bo'sh: $rev" >&2
  exit 2
fi
pattern='electron|test:e2e:companion|webview2'
rc=0
hits=$(git -C "$root" grep -n -a -i -E "$pattern" "$sha" -- "${paths[@]}") || rc=$?
[ "$rc" -le 1 ] || exit 2

allow=
if git -C "$root" cat-file -e "$sha:tests/migration/electron-refs-allow.txt" 2>/dev/null; then
  allow=$(git -C "$root" show "$sha:tests/migration/electron-refs-allow.txt") || exit 2
fi
if bad=$(grep -vE '^[[:space:]]*(#.*)?$|^[^[:space:]#]+[[:space:]]+#[[:space:]]*[^[:space:]]' <<<"$allow"); then
  printf "electron-refs: ruxsat ro'yxatida sababsiz qator: %s\n" "$bad" >&2
  exit 2
fi
allowed() {
  local glob rest
  while read -r glob rest; do
    case $glob in '' | '#'*) continue ;; esac
    # shellcheck disable=SC2254 # glob ataylab qo'shtirnoqsiz
    case $1 in $glob) return 0 ;; esac
  done <<<"$allow"
  return 1
}

m15=0
m16=0
while IFS= read -r hit; do
  [ -n "$hit" ] || continue
  hit=${hit#"$sha:"}
  path=${hit%%:*}
  text=${hit#*:*:}
  grep -qiE "$pattern" <<<"${text//electron-refs/}" || continue
  if allowed "$path"; then continue; fi
  case $path in
    .github/*) m16=$((m16 + 1)) ;;
    *) m15=$((m15 + 1)) ;;
  esac
  printf '%s\n' "${hit:0:200}"
done <<<"$hits"
echo "M15=$m15 M16=$m16"

if [ -n "$evidence" ]; then
  python3 -I -B - "$here" "$evidence" "$environment" "$protocol" "$hub" "$student" "$teacher" "$conditions" "$sha" \
    "$m15" "$m16" "$(uname -s)" <<'PY' || exit 2
import json
import re
import sys

sys.path.insert(0, sys.argv[1])
import evidence

out, environment, protocol, hub, student, teacher, conditions, rev, m15, m16, uname = sys.argv[2:]
try:
    conditions = {**json.loads(conditions), "rev": rev, "uname": uname}
    if environment == "clean-build" and not uname:
        sys.exit("electron-refs: `uname -s` bo'sh, clean-build muhiti isbotlanmadi")
    if environment == "clean-build" and not all(
            re.fullmatch(r"[0-9a-f]{64}", str(conditions.get(key))) for key in ("studentMsiSha256", "teacherMsiSha256")):
        sys.exit("electron-refs: clean-build dalili faqat clean-build.sh orqali yoziladi (MSI xeshlari yo'q)")
    evidence.write(out, environment=environment, protocol=protocol,
                   release={"hub": hub, "student": student, "teacher": teacher},
                   conditions=conditions,
                   steps=[{"id": i, "stat": "count", "value": int(v), "limit": 0, "unit": "ta"}
                          for i, v in (("M15", m15), ("M16", m16))])
except (ValueError, TypeError, OSError) as error:
    sys.exit(f"electron-refs: {error}")
PY
fi
[ $((m15 + m16)) -eq 0 ] || exit 1
