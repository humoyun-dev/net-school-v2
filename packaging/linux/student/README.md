# B05 · Linux uchun NetSchool talaba oynasi

`netschool-student` paketi Avalonia oynasi va self-contained .NET 10 runtime’ni o‘rnatadi. Talaba menyudan **NetSchool Talaba**ni tanlaydi yoki `netschool-student`ni oddiy foydalanuvchi sifatida ishga tushiradi. Oyna mavjud `/opt/netschool/helper/netschool-helper version` javobini hamda `netschool-helper.service`ning mahalliy holatini alohida ko‘rsatadi. Hub sozlamasi va ulanishi noma’lum bo‘lib qoladi.

Tarkib ikki paketdan iborat. Amaldagi `netschool` paketi Companion, helper va enrollment uchun javob beradi. Qo‘shimcha `netschool-student` faqat `/opt/netschool-student/`, `/usr/bin/netschool-student` havolasi va `/usr/share/applications/netschool-student.desktop` yozuvini boshqaradi. Unda maintainer skripti yoki avtostart yo‘q. Helper o‘rnatish tartibi [ADR 0027](../../../docs/adr/0027-unix-helper.md) va [ADR 0029](../../../docs/adr/0029-unix-packages.md)da berilgan.

Hozirgi oynani ochish uchun grafik sessiyada X11 yoki XWayland talab qilinadi, Weston 13 va XWayland 23.2.6 bilan ishlashi tekshirilgan. [Wayland sinovi](../../../scripts/migration/test-student-wayland.sh)

## Paket yig‘ish

Repo ildizida Docker bilan bajaring. Builder NuGet paketlarini birinchi marta yuklaydi. Har bir RID uchun yangi publish katalogidan DEB, RPM va ikkalasiga umumiy SHA-256 manifest chiqadi.

```bash
recipe="$PWD/packaging/linux/student"
ui="$PWD/native/dotnet/NetSchool.Student.Unix"
mkdir -p "$recipe/out" "$recipe/.cache/nuget"
docker build --target builder -t netschool-student-builder "$recipe"

build_student() {
  docker run --rm -v "$recipe:/recipe:ro" -v "$1:/ui:ro" -v "$4:/out" \
    -v "$recipe/.cache/nuget:/root/.nuget/packages" netschool-student-builder \
    bash /recipe/build.sh /ui "$2" "$3" /out
}
for rid in linux-arm64 linux-x64; do build_student "$ui" "$rid" 0.1.1 "$recipe/out"; done
```

Paketga apphost, CoreCLR, Avalonia, Skia va shriftlarni shakllantiruvchi HarfBuzz kiradi. `StudentLinux.targets` SDK’ning ixtiyoriy LTTng diagnostika modulini publish va `.deps.json`dan chiqaradi. Bu modul sinov distributivlarida mavjud bo‘lmagan `liblttng-ust.so.0` ABI’ni talab qiladi. Grafik stek, tizim shriftlari, ICU va boshqa OS kutubxonalari uchun bog‘liqliklar DEB/RPM metadata’sida berilgan.

## Offline o‘rnatish va regressiya

Oldingi oynani `2715f1d` manbasidan `0.1.0` qilib yig‘ing. Yuqoridagi funksiyadan foydalaning. ARM64 uchun bitta `verify.sh` chaqiruvi Ubuntu va Fedora’ni tekshiradi. Xuddi shu tekshiruv `amd64` argumentini ham qabul qiladi.

```bash
mkdir -p "$recipe/work/baseline" "$recipe/work/previous"
git archive 2715f1d native/dotnet/NetSchool.Student.Unix | tar -x -C "$recipe/work/baseline"
old="$recipe/work/baseline/native/dotnet/NetSchool.Student.Unix"
for rid in linux-arm64 linux-x64; do build_student "$old" "$rid" 0.1.0 "$recipe/work/previous"; done
"$recipe/verify.sh" arm64 "$recipe/work/previous" 0.1.0 "$recipe/out" 0.1.1
"$recipe/verify.sh" amd64 "$recipe/work/previous" 0.1.0 "$recipe/out" 0.1.1
```

`verify.sh` Go 1.26.12 bilan repo’dagi helper’ni yig‘adi. Tayyorgarlik vaqtida APT/DNF toza bazaviy obraz uchun tranzaksiya qaramliklarini yuklaydi. Offline to‘plamga tegishli UI paketi hamda `out/offline-{deb,rpm}-{arm64,amd64}/` katalogi kiradi. Katalogda distributiv paketlari va `SHA256SUMS` bor. To‘plam bazaviy obraz, arxitektura va paket versiyasiga bog‘liq. Ularni almashtirganda yangi natija katalogida to‘plang.

Sinovda `docker run --network none` bilan ikki yangi konteyner ochiladi. Birinchisida APT yoki DNF faqat mahalliy fayllardan toza bazaga UI o‘rnatadi. `ldd` apphost, `createdump` va barcha `.so` bog‘lanishlarini tekshiradi. Ikkinchisida eski UI o‘rnatiladi, yangilanadi, so‘ng o‘chiriladi. Har ikki versiyada paket menejerining fayl ro‘yxati, o‘rnatilgan baytlar, rejimlar, egasi, havola va ELF64 mashina turi manifest bilan solishtiriladi. Oddiy foydalanuvchi `gio launch` orqali desktop yozuvini ochadi. `xdotool` Xvfb’dagi oynani topadi, Tesseract esa undan helper versiyasini va yangilangandan keyin xizmat holatini o‘qiydi.

## Tekshirilgan natija

| Docker bazasi | Arxitektura | Toza bazaga kerak bo‘lgan qo‘shimcha paketlar | Offline install → upgrade → remove, Xvfb |
| --- | --- | ---: | --- |
| Ubuntu 24.04 | arm64 | 131 | o‘tdi |
| Fedora 44 | aarch64 | 114 | o‘tdi |
| Ubuntu 24.04 | amd64 | 133 | o‘tdi |
| Fedora 44 | x86_64 | 115 | o‘tdi |

Har bir UI paketida 221 ta yo‘l tekshirildi. Ikkala versiya ham sinov uchun belgilangan haqiqiy helper versiyasini (`2026.12.21`) ko‘rsatdi. Yangilangan oynada systemd boshqaruvchisisiz konteyner uchun «xizmat boshqaruvchisi mavjud emas» chiqdi. UI olib tashlangach, launcher, desktop yozuvi va UI katalogi qolmadi. Helper hamda eski Companion katalogidagi sinov fayli xeshlari barcha bosqichlarda bir xil chiqdi. Testda enrollment profili yaratilmagan.

Bu natija .NET SDK 10.0.405, ARM64 Docker va x64 emulyatsiyasiga tegishli. Paketlar imzosiz. Haqiqiy maktab kompyuteri, ro‘yxatdan o‘tgan daemon, fizik x64 qurilma va to‘liq Companion almashtirilishi ushbu paket sinovining qamrovidan tashqarida.
