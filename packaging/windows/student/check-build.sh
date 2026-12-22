#!/bin/sh
# Lab N−1 paketida bitta fayl o‘zgaradi va bitta fayl qo‘shiladi. Joriy paket butun asl publish’dan yig‘iladi.
set -eu
# Wine 10 .NET xizmatini ishga tushira olmaydi va StartServices xatosi butun tranzaksiyani bekor qiladi. Faqat Wine
# tranzaksiya sinovi uchun nusxa: ishga tushirish biti (1) olib tashlanadi. Tarqatiladigan MSI o‘zgarmaydi.
wine_copy() { # wine_copy MSI KATALOG
    mkdir -p "$2"
    cp "$1" "$2/NetSchool-Student.msi"
    msibuild "$2/NetSchool-Student.msi" -q "UPDATE \`ServiceControl\` SET \`Event\` = 162 WHERE \`ServiceControl\` = 'ControlStudent'"
}
# `wine`: reliz kataloglaridagi ikki MSI nusxasi (check-wine.sh release|rollback ning 4-argumenti).
if [ "${1:-}" = wine ] && [ "$#" -eq 4 ]; then
    wine_copy "$2" "$4/previous"
    wine_copy "$3" "$4/current"
    exit 0
fi
if [ "$#" -ne 2 ]; then
    echo "Foydalanish: sh check-build.sh PAYLOAD RESULTS" >&2
    echo "             sh check-build.sh wine N−1_MSI N_MSI CHIQISH" >&2
    exit 2
fi
recipe=$(CDPATH= cd "$(dirname "$0")/../teacher" && pwd)
payload=$1
results=$2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cp -R "$payload" "$work/previous"
printf '\n' >> "$work/previous/NetSchool.Student.deps.json"
printf 'B04\n' > "$work/previous/b04-old-only.txt"
python3 "$recipe/build.py" --role student "$work/previous" 0.1.0 "$results/previous"
python3 "$recipe/verify.py" --role student "$work/previous" "$results/previous"
python3 "$recipe/build.py" --role student "$payload" 0.1.1 "$results/current"
python3 "$recipe/verify.py" --role student "$payload" "$results/current"
python3 "$recipe/build.py" --role student "$payload" 0.1.1 "$work/repeat"
for file in NetSchool-Student.msi manifest.json; do
    cmp "$results/current/$file" "$work/repeat/$file"
done
echo "Talaba MSI va manifest takroriy yig‘ilishda baytma-bayt bir xil."
# Tarqatiladigan MSI ni yuqorida verify.py tekshirgan; bu yerda faqat Wine nusxalari.
for phase in previous current; do
    wine_copy "$results/$phase/NetSchool-Student.msi" "$results/wine/$phase"
done
