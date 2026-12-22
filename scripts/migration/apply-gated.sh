#!/usr/bin/env bash
# Tayyor o'chirishlarni (prep/* shoxlari) faqat yopilgan darvozalar ortidan qo'llaydi (E–H rejasi, Task 19).
#
#   apply-gated.sh <prep-shox> <darvoza>...
#
# Har darvoza uchun `node scripts/poc/criteria.mjs gate <g>` HEAD ning vaqtinchalik nusxasida (`git archive`) yurgiziladi:
# commit qilinmagan, untracked, ignored yoki skip-worktree fayl hisobga kirmaydi. Hammasi yopiq bo'lsagina `git merge --no-ff`.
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
# Boshlangan merge bo'lsa tegilmaydi: pastdagi --abort faqat shu skript boshlaganini bekor qilsin.
if git rev-parse -q --verify MERGE_HEAD >/dev/null; then
  echo "apply-gated: tugallanmagan merge bor, avval uni yakunlang yoki bekor qiling" >&2
  exit 1
fi

fail() {
  echo "apply-gated: $1, $branch merge qilinmadi" >&2
  exit 1
}
# Ish daraxtida boshlangan tahrir (masalan, qayta ochilgan, hali commit qilinmagan darvoza) ham merge'ni to'xtatadi.
dirty=$(git status --porcelain -- docs/poc scripts/poc) || fail "git status yiqildi"
if [ -n "$dirty" ]; then
  printf '%s\n' "$dirty" >&2
  fail "docs/poc yoki scripts/poc da commit qilinmagan o'zgarish bor"
fi
head=$(git rev-parse --verify HEAD) || fail "HEAD topilmadi"
copy=$(mktemp -d) || fail "vaqtinchalik katalog yaratilmadi"
trap 'rm -rf "$copy"' EXIT
entries=$(git ls-tree -r "$head" -- docs/poc scripts/poc) || fail "HEAD o'qilmadi"
# Symlink nusxadan tashqaridagi (commit qilinmagan) faylga olib chiqishi mumkin.
if grep -q '^120000 ' <<<"$entries"; then fail "docs/poc yoki scripts/poc da symlink bor"; fi
git archive "$head" docs/poc scripts/poc | tar -x -C "$copy" || fail "HEAD dan nusxa olinmadi"

open=0
for gate in "$@"; do
  # Fizik yo'ldan nisbiy chaqiriladi: criteria.mjs symlink yo'l orqali chaqirilsa (macOS da /var) jim 0 bilan chiqadi.
  out=$(cd "$copy" && cd "$(pwd -P)" && node scripts/poc/criteria.mjs gate "$gate") || open=1
  printf '%s\n' "$out"
  # Kod 0 ning o'zi yetmaydi: tekshiruvchi darvozani «yopiq» deb aytishi shart.
  grep -qxF "gate $gate: yopiq" <<<"$out" || open=1
done
[ "$open" -eq 0 ] || fail "darvoza yopilgani tasdiqlanmadi"
# refs/heads/: shu nomli tag shoxdan ustun olinmasin.
if ! git merge --no-ff --no-edit "refs/heads/$branch"; then
  if git rev-parse -q --verify MERGE_HEAD >/dev/null; then git merge --abort; fi
  fail "git merge bajarilmadi"
fi
