#!/bin/sh
# Lab N−1 paketida bitta fayl o‘zgaradi va bitta fayl qo‘shiladi. Joriy paket butun asl publish’dan yig‘iladi.
set -eu
if [ "$#" -ne 2 ]; then
    echo "Foydalanish: sh check-build.sh PAYLOAD RESULTS" >&2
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
