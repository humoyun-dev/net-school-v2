#!/bin/sh
# Repo ichidagi manbadan ikki mustaqil win-x64 publish yig‘adi. Bitta bo‘sh yoki yangi chiqish katalogi kerak.
set -eu
if [ "$#" -ne 1 ] || [ -z "$1" ]; then
    echo "Foydalanish: sh publish-teacher.sh OUTPUT" >&2
    exit 2
fi
root=$(CDPATH= cd "$(dirname "$0")/../../.." && pwd)
name=$(basename "$1")
case "$name" in .|..|/) echo "Chiqish katalogining nomini bering." >&2; exit 2 ;; esac
mkdir -p "$(dirname "$1")"
parent=$(CDPATH= cd "$(dirname "$1")" && pwd)
output="$parent/$name"
if [ -e "$output" ] || [ -L "$output" ]; then
    if [ -L "$output" ] || [ ! -d "$output" ] || [ -n "$(ls -A "$output")" ]; then
        echo "Chiqish katalogi bo‘sh bo‘lishi kerak: $output" >&2
        exit 1
    fi
fi
work=$(mktemp -d)
holder=$(mktemp -d "$parent/.publish.XXXXXXXX")
trap 'rm -rf "$holder" "$work"' EXIT
trap 'exit 1' HUP INT TERM
stage="$holder/$name"
mkdir "$stage" "$work/src"

# Oldingi bin/obj natijalarini olmasdan loyiha havolalari va Go modullari joylashuvini saqlaymiz.
tar -C "$root" --exclude=bin --exclude=obj --exclude=dist -cf "$work/source.tar" \
    native/dotnet/NetSchool.Teacher native/dotnet/NetSchool.Client native/dotnet/NetSchool.Media.Windows \
    native/dotnet/NetSchool.Device/Backoff.cs native/media
tar -C "$work/src" -xf "$work/source.tar"
cd "$work/src/native/dotnet"
dotnet publish NetSchool.Teacher/NetSchool.Teacher.csproj \
    -c Release -r win-x64 --self-contained true "-p:PathMap=$work/src=/_/src" -o "$stage"

for file in NetSchool.Teacher.exe NetSchool.Teacher.dll NetSchool.Media.exe NetSchool.Teacher.runtimeconfig.json \
            coreclr.dll hostpolicy.dll; do
    test -s "$stage/$file" || { echo "Publish tarkibida fayl yetishmaydi: $file" >&2; exit 1; }
done
# Bir fayl tizimida aynan OUTPUT nomidagi butun katalogni bitta rename bilan joylaymiz.
# Parallel yig‘ilish OUTPUT ni oldin to‘ldirsa, mv uni almashtira olmaydi.
mv "$stage" "$parent/"
echo "O‘qituvchi ilovasi yig‘ildi: $output"
