#!/usr/bin/env bash
# Toza yig'ish (E–H rejasi, Task 20 / H03): <rev> `git archive` bilan yangi Docker volume'iga chiqariladi va faqat o'sha
# nusxadan yig'iladi. Ish daraxtidagi node_modules, bin, obj yoki dist ishlatilmaydi, xost katalogi ulanmaydi.
#
#   clean-build.sh <rev> --out <json> --environment lab|clean-build --protocol results/<fayl>-manual.md \
#       --hub V --student V --teacher V
#
# Bosqichlar: node:24 (install, build:web, typecheck) -> golang:1.26.12 (hub) -> SDK 10.0.405 da win-x64 publish ikki marta
# -> teacher-pack obrazida student va teacher MSI (versiya --student/--teacher, x.y.z), xeshlar solishtiriladi ->
# electron-refs.sh. --out: M15/M16 dalili (MSI xeshlari conditions da); `lab` da faqat lab dalil katalogiga yoziladi.
# `clean-build` dalili macOS (Darwin) da rad etiladi: yakuniy yurish Linux mashinada bajariladi.
# Kod: faqat 0 muvaffaqiyat (yig'ildi va M15=M16=0). 1: xesh farq qildi yoki havola bor; 2: chaqirish yoki dalil xatosi;
# yiqilgan docker bosqichi o'z kodi bilan to'xtatadi va dalil yozilmaydi.
#
# Kerak: bash, git, docker, python3. Tarmoq: node va .NET bosqichlari paketlarni yuklaydi (NS_NETWORK, standart bridge;
# kesh to'liq bo'lsa `none`); teacher-pack obrazi layer keshi bo'lmasa apt uchun tarmoq talab qiladi. Go har doim oflayn:
# modul keshi NS_GOMOD volume'idan (standart netschool-gomod) faqat o'qiladi. Toza mashinada u oldindan to'ldiriladi:
#   docker run --rm -v netschool-gomod:/go/pkg/mod -v "$PWD:/src:ro" golang:1.26.12 \
#       sh -ec 'for d in apps/hub-go native/helper native/media; do (cd /src/$d && go mod download); done'
# NS_NUGET: NuGet keshi volume'i (standart netschool-nuget, bo'lmasa yaratiladi).
set -euo pipefail

usage() {
  echo "Foydalanish: clean-build.sh <rev> --out <json> --environment lab|clean-build --protocol results/<fayl>-manual.md --hub V --student V --teacher V" >&2
  exit 2
}
here=$(cd "$(dirname "$0")" && pwd)
rev= out= environment= protocol= hub= student= teacher=
while [ $# -gt 0 ]; do
  case $1 in
    --out | --environment | --protocol | --hub | --student | --teacher)
      [ $# -ge 2 ] || usage
      printf -v "${1#--}" '%s' "$2"
      shift 2
      ;;
    -*) usage ;;
    *)
      [ -z "$rev" ] || usage
      rev=$1
      shift
      ;;
  esac
done
# Arzon tekshiruvlar uzoq yig'ishdan oldin.
for value in "$rev" "$out" "$protocol" "$hub"; do [ -n "$value" ] || usage; done
case $environment in lab | clean-build) ;; *) usage ;; esac
case $protocol in results/*-manual.md) ;; *) usage ;; esac
for version in "$student" "$teacher"; do
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
done
[ ! -e "$out" ] || {
  echo "clean-build: $out mavjud, dalil ustidan yozilmaydi" >&2
  exit 2
}
root=$(git rev-parse --show-toplevel) || exit 2
sha=$(git -C "$root" rev-parse --verify -q "$rev^{commit}") || {
  echo "clean-build: revision topilmadi: $rev" >&2
  exit 2
}

network=${NS_NETWORK:-bridge}
gomod=${NS_GOMOD:-netschool-gomod}
nuget=${NS_NUGET:-netschool-nuget}
go_image=golang:1.26.12
sdk_image=mcr.microsoft.com/dotnet/sdk:10.0.405
docker volume inspect "$gomod" >/dev/null || {
  echo "clean-build: Go modul keshi volume'i yo'q: $gomod (skript sarlavhasiga qarang)" >&2
  exit 2
}
volume=nsclean-${sha:0:12}-$$
docker volume create "$volume" >/dev/null
trap 'docker volume rm "$volume" >/dev/null || echo "clean-build: volume qolib ketdi: $volume" >&2' EXIT

run() { docker run --rm --init -v "$volume:/work" "$@"; }
offline_go=(-v "$gomod:/modules:ro" -e GOMODCACHE=/modules -e GOCACHE=/tmp/go-cache -e GOPROXY=off -e GOTOOLCHAIN=local)

echo "== manba: $sha"
# Go vositasi volume'ga ko'chiriladi: SDK obrazida Go yo'q, MSBuild esa helper va media'ni Go bilan yig'adi.
git -C "$root" archive "$sha" |
  run -i --network none "$go_image" sh -ec 'mkdir /work/src /work/out; tar -x -C /work/src; cp -a /usr/local/go /work/goroot'

echo "== node: install, build:web, typecheck"
run --network "$network" -w /work/src -e CI=true -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 node:24 sh -ec \
  'corepack enable; pnpm install --frozen-lockfile; pnpm build:web; pnpm typecheck'

echo "== go: hub"
run --network none "${offline_go[@]}" -w /work/src/apps/hub-go "$go_image" \
  go build -mod=readonly -trimpath -o /work/out/hub ./cmd/hub

# Har o'tish yangi konteynerda va bir xil yo'ldan: oldingi bin/obj qayta ishlatilmaydi.
for pass in 1 2; do
  echo "== .NET win-x64 publish $pass/2"
  run --network "$network" "${offline_go[@]}" -v "$nuget:/root/.nuget/packages" \
    -e DOTNET_NOLOGO=1 -e DOTNET_CLI_TELEMETRY_OPTOUT=1 -e DOTNET_GENERATE_ASPNET_CERTIFICATE=false "$sdk_image" sh -ec '
      export PATH="/work/goroot/bin:$PATH"
      mkdir /tmp/src
      tar -C /work/src -cf - native packaging scripts/poc/applocker/rules.xml | tar -C /tmp/src -xf -
      NETSCHOOL_VERSION="$2" sh /tmp/src/packaging/windows/student/publish-student.sh "/work/out/student-$1"
      dotnet publish /tmp/src/native/dotnet/NetSchool.Teacher/NetSchool.Teacher.csproj -c Release -r win-x64 \
        --self-contained true -p:PathMap=/tmp/src=/_/src -o "/work/out/teacher-$1"' sh "$pass" "$student"
done

echo "== MSI: student va teacher, ikki martadan"
pack=$(git -C "$root" show "$sha:packaging/windows/teacher/Dockerfile" | docker build -q -)
sums=$(run --network none "$pack" sh -ec '
    recipe=/work/src/packaging/windows/teacher
    cd /work/out
    for n in 1 2; do
      python3 -B "$recipe/build.py" --role student "student-$n" "$1" "student-msi-$n" >&2
      python3 -B "$recipe/build.py" "teacher-$n" "$2" "teacher-msi-$n" >&2
    done
    sha256sum student-msi-1/NetSchool-Student.msi student-msi-2/NetSchool-Student.msi \
      teacher-msi-1/NetSchool-Teacher.msi teacher-msi-2/NetSchool-Teacher.msi' sh "$student" "$teacher")
printf '%s\n' "$sums"
# shellcheck disable=SC2046 # xeshlarda bo'shliq yo'q
set -- $(awk 'length($1) == 64 && $1 !~ /[^0-9a-f]/ { print $1 }' <<<"$sums")
if [ $# -ne 4 ] || [ "$1" != "$2" ] || [ "$3" != "$4" ]; then
  echo "clean-build: MSI xeshlari ikki yig'ishda teng emas yoki yo'q" >&2
  exit 1
fi

echo "== electron-refs"
bash "$here/electron-refs.sh" "$sha" --evidence "$out" --environment "$environment" --protocol "$protocol" \
  --hub "$hub" --student "$student" --teacher "$teacher" \
  --conditions "{\"studentMsiSha256\": \"$1\", \"teacherMsiSha256\": \"$3\"}"
