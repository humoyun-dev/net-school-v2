#!/bin/sh
# Repo ichidagi manbadan ikki mustaqil win-x64 publish yig‘adi. Bitta bo‘sh yoki yangi chiqish katalogi kerak.
# O‘zini yangilash (ADR 0021): NETSCHOOL_UPDATE_PUBLIC_KEY va NETSCHOOL_UPDATE_SEQUENCE ikkalasi birga. Raqam publish
# DAN OLDIN tanlanadi va aynan shu qiymat `.nsu` manifestiga yoziladi (bundle.mjs).
# NETSCHOOL_VERSION (X.Y.Z): MSI versiyasi, xizmat va oyna hubga shuni yuboradi; berilmasa 1.0.0.
set -eu
if [ "$#" -ne 1 ] || [ -z "$1" ]; then
    echo "Foydalanish: sh publish-student.sh OUTPUT" >&2
    exit 2
fi
key=${NETSCHOOL_UPDATE_PUBLIC_KEY:-}
sequence=${NETSCHOOL_UPDATE_SEQUENCE:-}
version=${NETSCHOOL_VERSION:-}
if [ -n "$version" ]; then
    printf '%s' "$version" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' || { echo "NETSCHOOL_VERSION X.Y.Z bo‘lishi kerak." >&2; exit 2; }
fi
if [ -n "$key$sequence" ]; then
    if [ -z "$key" ] || [ -z "$sequence" ]; then
        echo "NETSCHOOL_UPDATE_PUBLIC_KEY va NETSCHOOL_UPDATE_SEQUENCE birga beriladi." >&2
        exit 2
    fi
    printf '%s' "$key" | grep -Eqx '[A-Za-z0-9+/]{43}=' || { echo "Yangilanish ochiq kaliti xom 32 bayt base64 bo‘lishi kerak." >&2; exit 2; }
    printf '%s' "$sequence" | grep -Eqx '[1-9][0-9]{0,17}' || { echo "Yangilanish tartib raqami musbat butun son bo‘lishi kerak." >&2; exit 2; }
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
    native/dotnet/NetSchool.Student.Windows native/dotnet/NetSchool.Media.Windows \
    native/dotnet/NetSchool.Service native/dotnet/NetSchool.Device native/media \
    scripts/poc/applocker/rules.xml
tar -C "$work/src" -xf "$work/source.tar"
cd "$work/src/native/dotnet"
dotnet publish NetSchool.Student.Windows/NetSchool.Student.Windows.csproj \
    -c Release -r win-x64 --self-contained true "-p:PathMap=$work/src=/_/src" \
    ${version:+"-p:InformationalVersion=$version"} -o "$stage"
dotnet publish NetSchool.Service/NetSchool.Service.csproj \
    -c Release -r win-x64 --self-contained true "-p:PathMap=$work/src=/_/src" \
    "-p:UpdatePublicKey=$key" "-p:UpdateSequence=$sequence" ${version:+"-p:InformationalVersion=$version"} -o "$stage/Service"
# build.py shu fayldan MSI ga NETSCHOOLSEQUENCE yozadi.
if [ -n "$sequence" ]; then printf '%s' "$sequence" > "$stage/Service/update.sequence"; fi

for file in NetSchool.Student.exe NetSchool.Student.dll NetSchool.Media.exe \
            NetSchool.Media.Windows.dll NetSchool.Student.runtimeconfig.json coreclr.dll hostpolicy.dll \
            Service/NetSchool.Service.exe Service/NetSchool.Service.dll Service/NetSchool.Service.runtimeconfig.json \
            Service/coreclr.dll Service/hostpolicy.dll; do
    test -s "$stage/$file" || { echo "Publish tarkibida fayl yetishmaydi: $file" >&2; exit 1; }
done
# Bir fayl tizimida aynan OUTPUT nomidagi butun katalogni bitta rename bilan joylaymiz.
# Parallel yig‘ilish OUTPUT ni oldin to‘ldirsa, mv uni almashtira olmaydi.
mv "$stage" "$parent/"
echo "Talaba oynasi va xizmati yig‘ildi: $output"
