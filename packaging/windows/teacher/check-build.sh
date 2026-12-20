#!/bin/sh
# Sinov oldingi paketni biroz o‘zgartiradi; joriy paket asl publish katalogidan yig‘iladi.
set -eu
recipe=$(dirname "$0")
payload=$1
results=$2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$payload" "$work/previous"
printf '\n' >> "$work/previous/NetSchool.Teacher.deps.json"
printf 'B04\n' > "$work/previous/b04-old-only.txt"

python3 "$recipe/build.py" "$work/previous" 0.1.0 "$results/previous"
python3 "$recipe/verify.py" "$work/previous" "$results/previous"
python3 "$recipe/build.py" "$payload" 0.1.1 "$results/current"
python3 "$recipe/verify.py" "$payload" "$results/current"
python3 "$recipe/build.py" "$payload" 0.1.1 "$work/repeat"
for file in NetSchool-Teacher.msi NetSchool-Teacher-Setup.exe manifest.json; do
    cmp "$results/current/$file" "$work/repeat/$file"
done
echo "Takroriy yig‘ilishda MSI, Setup va manifest baytma-bayt bir xil."
