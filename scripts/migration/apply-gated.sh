#!/usr/bin/env bash
# Tayyor o'chirishlarni (prep/* shoxlari) faqat yopilgan darvozalar ortidan qo'llaydi (E–H rejasi, Task 19).
#
#   apply-gated.sh <prep-shox> <darvoza>...
#
# Har darvoza uchun `node scripts/poc/criteria.mjs gate <g>`. Hammasi yopiq bo'lsagina `git merge --no-ff`.
# Kod: 0 merge qilindi; 1 darvoza ochiq yoki tekshirib bo'lmadi (merge yo'q); 2 chaqirish xatosi (merge yo'q).
set -euo pipefail

if [ $# -lt 2 ]; then
  echo "Foydalanish: apply-gated.sh <prep-shox> <darvoza>..." >&2
  exit 2
fi
branch=$1
shift
root=$(git rev-parse --show-toplevel) || exit 2
cd "$root"
git rev-parse --verify -q "refs/heads/$branch^{commit}" >/dev/null || {
  echo "apply-gated: lokal shox topilmadi: $branch" >&2
  exit 2
}
# Darvoza faqat commit qilingan dalilga tayanadi.
dirty=$(git status --porcelain -- docs/poc scripts/poc) || exit 1
if [ -n "$dirty" ]; then
  echo "apply-gated: docs/poc yoki scripts/poc da commit qilinmagan o'zgarish bor, merge qilinmadi:" >&2
  printf '%s\n' "$dirty" >&2
  exit 1
fi

open=0
for gate in "$@"; do
  out=$(node scripts/poc/criteria.mjs gate "$gate") || open=1
  printf '%s\n' "$out"
  # Kod 0 ning o'zi yetmaydi: tekshiruvchi darvozani «yopiq» deb aytishi shart.
  grep -qxF "gate $gate: yopiq" <<<"$out" || open=1
done
if [ "$open" -ne 0 ]; then
  echo "apply-gated: darvoza yopilgani tasdiqlanmadi, $branch merge qilinmadi" >&2
  exit 1
fi
git merge --no-ff --no-edit "$branch"
