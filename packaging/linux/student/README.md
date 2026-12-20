# B05 · Linux uchun NetSchool talaba oynasi

`netschool-student` paketi Avalonia oynasi va self-contained .NET 10 runtime’ni o‘rnatadi. Talaba menyudan **NetSchool Talaba**ni tanlaydi yoki `netschool-student`ni oddiy foydalanuvchi sifatida ishga tushiradi. Oyna mavjud `/opt/netschool/helper/netschool-helper version` javobini hamda `netschool-helper.service`ning mahalliy holatini alohida ko‘rsatadi. 0.1.2 oynasi ochilganda va keyin har so‘rov tugaganidan 30 soniya o‘tgach, shu helper’ning `hub-status` javobidan hub sozlamasi va oxirgi hisobot natijasini o‘qiydi. 75 soniyadan eski holat, o‘qilmaydigan holat yoki eski helper ikkala hub qatorida «noma’lum» beradi.

Tarkib ikki paketdan iborat. Amaldagi `netschool` paketi Companion, helper va enrollment uchun javob beradi. Qo‘shimcha `netschool-student` faqat `/opt/netschool-student/`, `/usr/bin/netschool-student` havolasi va `/usr/share/applications/netschool-student.desktop` yozuvini boshqaradi. Unda maintainer skripti yoki avtostart yo‘q. Helper o‘rnatish tartibi [ADR 0027](../../../docs/adr/0027-unix-helper.md) va [ADR 0029](../../../docs/adr/0029-unix-packages.md)da berilgan.

Hozirgi oynani ochish uchun grafik sessiyada X11 yoki XWayland talab qilinadi, Weston 13 va XWayland 23.2.6 bilan ishlashi tekshirilgan. [Wayland sinovi](../../../scripts/migration/test-student-wayland.sh)

## Paket yig‘ish

Repo ildizida Docker bilan bajaring. Birinchi restore ikkala Linux RID uchun NuGet keshini to‘ldiradi. Tayyor kesh bilan publish tarmoqsiz bajariladi. Har bir RID uchun yangi publish katalogidan DEB, RPM va ikkalasiga umumiy SHA-256 manifest chiqadi.

```bash
recipe="$PWD/packaging/linux/student"
ui="$PWD/native/dotnet/NetSchool.Student.Unix"
mkdir -p "$recipe/out/0.1.2" "$recipe/.cache/nuget"
image=netschool-b05-builder:local
docker build --target builder -t "$image" "$recipe"

# Keshni birinchi marta to‘ldirish. Loyiha nusxasi vaqtinchalik konteynerga yoziladi.
docker run --rm -v "$ui:/ui:ro" -v "$recipe/.cache/nuget:/nuget" -e NUGET_PACKAGES=/nuget \
  -w /tmp "$image" bash -ec 'cp /ui/*.csproj .; for rid in linux-arm64 linux-x64; do dotnet restore -r "$rid"; done'

for rid in linux-arm64 linux-x64; do
  docker run --rm --network none --pull never -v "$recipe:/recipe:ro" -v "$ui:/ui:ro" \
    -v "$recipe/out/0.1.2:/out" -v "$recipe/.cache/nuget:/nuget:ro" \
    -e NUGET_PACKAGES=/nuget -e RestoreSources=/nuget -e NuGetAudit=false \
    "$image" bash /recipe/build.sh /ui "$rid" 0.1.2 /out
done
```

Paketga apphost, CoreCLR, Avalonia, Skia va shriftlarni shakllantiruvchi HarfBuzz kiradi. `StudentLinux.targets` SDK’ning ixtiyoriy LTTng diagnostika modulini publish va `.deps.json`dan chiqaradi. Bu modul sinov distributivlarida mavjud bo‘lmagan `liblttng-ust.so.0` ABI’ni talab qiladi. Grafik stek, tizim shriftlari, ICU va boshqa OS kutubxonalari uchun bog‘liqliklar DEB/RPM metadata’sida berilgan.

## Offline o‘rnatish va regressiya

0.1.1 DEB/RPM va ularning manifestlarini `out/`da saqlang. Har bir arxitektura uchun 0.1.2 paketlari `out/0.1.2/`dan olinadi. `verify.sh` odatda modul va distributiv keshlarini tayyorlaydi. Quyidagi usulda lokal obrazlar va tekshirilgan keshlar oldindan mavjud bo‘lishi kerak. Bir xil Ubuntu 24.04 va Fedora 44 bazalari hamda bir xil tizim qaramliklari uchun 0.1.1 ning offline paketlaridan foydalanish mumkin.

```bash
for arch in arm64 amd64; do
  for format in deb rpm; do
    d=offline-$format-$arch
    if [ ! -d "$recipe/out/0.1.2/$d" ]; then cp -R "$recipe/out/$d" "$recipe/out/0.1.2/$d"; fi
  done
  "$recipe/verify.sh" "$arch" "$recipe/out" 0.1.1 "$recipe/out/0.1.2" 0.1.2 --offline --hub-status
done
```

`--offline` rejimi oldindan tayyorlangan tasvirlar va keshlarni ishlatadi. Kerakli lokal tasvirlar: `golang:1.26.12`, `ubuntu:24.04`, `fedora:44` va har bir arxitektura uchun `netschool-student-{deb,rpm}-test:{arm64,amd64}`. Oxirgi ikkita tasvir shu katalogdagi Dockerfile’ning `deb-test` va `rpm-test` bosqichlaridan olinadi. Oldindan yig‘ilgan haqiqiy helper bilan tekshirish uchun `B05_TEST_HELPER`ni mos Linux arxitekturasining bajariladigan fayliga yo‘naltiring.

`verify.sh` Go 1.26.12 bilan repo’dagi helper’ni yig‘adi. Tayyorgarlik vaqtida APT/DNF toza bazaviy obraz uchun tranzaksiya qaramliklarini yuklaydi. Offline to‘plamga tegishli UI paketi hamda `out/offline-{deb,rpm}-{arm64,amd64}/` katalogi kiradi. Katalogda distributiv paketlari va `SHA256SUMS` bor. To‘plam bazaviy obraz, arxitektura va paket versiyasiga bog‘liq. Ularni almashtirganda yangi natija katalogida to‘plang.

Sinovda `docker run --network none` bilan ikki yangi konteyner ochiladi. Birinchisida APT yoki DNF faqat mahalliy fayllardan toza bazaga UI o‘rnatadi. `ldd` apphost, `createdump` va barcha `.so` bog‘lanishlarini tekshiradi. Ikkinchisida eski UI o‘rnatiladi, yangilanadi, eski paketga qaytariladi va o‘chiriladi. Har ikki versiyada paket menejerining fayl ro‘yxati, o‘rnatilgan baytlar, rejimlar, egasi, havola va ELF64 mashina turi manifest bilan solishtiriladi. Oddiy foydalanuvchi `gio launch` orqali desktop yozuvini ochadi. `xdotool` Xvfb’dagi oynani topadi, Tesseract esa undan helper versiyasini va yangilangandan keyin xizmat holatini o‘qiydi.

## 0.1.2 paketida hub holatini tekshirish

`--hub-status` sinovida avval root sifatida alohida konteyner ichida haqiqiy Go daemon ishga tushadi. Sozlama yo‘qligida `config_unavailable` kutiladi. Keyin faqat shu konteyner uchun helper kaliti, qurilma identifikatori va loopback TLS hub profili yaratiladi. Sinov serveri helper yuborgan status PUT so‘roviga dastlab HTTP 204, keyin 503 qaytaradi.

| Helper javobi | Oynadagi hub sozlamasi | Oynadagi ulanish |
| --- | --- | --- |
| `config_unavailable` | topilmadi yoki o‘qib bo‘lmadi | noma’lum |
| `online` | yuklangan | so‘nggi hisobot qabul qilindi |
| `report_failed` | yuklangan | so‘nggi hisobot muvaffaqiyatsiz |
| `unknown` | noma’lum | noma’lum |

Har bir holatda sinov `student` foydalanuvchisi sifatida avval o‘rnatilgan helper javobini tekshiradi, so‘ng desktop yozuvidan yangi oynani ochib, xususiy Xvfb tasviridagi yozuvlarni OCR orqali tekshiradi. Eskirish uchun daemon vaqtincha to‘xtatiladi va u yozgan 0644 holat faylining mtime’i ikki daqiqaga orqaga suriladi. Paket menejeri 0.1.1 ga qaytgandan keyin ham sintetik Companion enrollment fayli o‘qiladi. Uning egasi, rejimi va baytlari, qo‘shni helper binari hamda sintetik helper profilining xeshlari tekshiriladi. Bu sinov root huquqini faqat tashlab yuboriladigan konteynerda ishlatadi.

### 0.1.2 sinov natijasi

| Paket | Bazaviy tizim | Arxitektura | Offline qaramliklar | O‘rnatish, hub holatlari, rollback va o‘chirish |
| --- | --- | --- | ---: | --- |
| DEB | Ubuntu 24.04 | arm64 | 131 | o‘tdi |
| RPM | Fedora 44 | aarch64 | 114 | o‘tdi |
| DEB | Ubuntu 24.04 | amd64 | 133 | o‘tdi |
| RPM | Fedora 44 | x86_64 | 115 | o‘tdi |

To‘rtta sinovda helper versiyasi `netschool-dbb4a09.1797764351-57-gc8aee1a-dirty` edi. Snapshot vaqtini o‘qish tuzatilgach, Ubuntu arm64 da ayni DEB va `0.1.2-b05.2` helper bilan to‘liq sikl yana o‘tdi. Yakuniy helper SHA-256 qiymati `526b0c83bdcab7ba7124550761ceb8bf26c4d3ed78aed9b06bb2d4a5533f70ec`. Har o‘rnatish va rollbackdan so‘ng 221 ta yo‘l manifestga mos chiqdi. Sinovlar ARM64 Docker va x64 emulyatsiyasida, xizmat menejerisiz bajarildi.

Mahalliy yig‘ma `out/0.1.2/` ichida to‘rtta UI paketi, ikkita payload manifesti, to‘rtta offline katalog, `verification.log` va `SHA256SUMS` bor. `out/`dagi oldingi 0.1.1 paketlari rollback uchun saqlandi. Paketlar imzosiz.

## 0.1.0 → 0.1.1 sinovi

| Docker bazasi | Arxitektura | Toza bazaga kerak bo‘lgan qo‘shimcha paketlar | Offline install → upgrade → remove, Xvfb |
| --- | --- | ---: | --- |
| Ubuntu 24.04 | arm64 | 131 | o‘tdi |
| Fedora 44 | aarch64 | 114 | o‘tdi |
| Ubuntu 24.04 | amd64 | 133 | o‘tdi |
| Fedora 44 | x86_64 | 115 | o‘tdi |

Har bir UI paketida 221 ta yo‘l tekshirildi. Ikkala versiya ham sinov uchun belgilangan haqiqiy helper versiyasini (`2026.12.21`) ko‘rsatdi. Yangilangan oynada systemd boshqaruvchisisiz konteyner uchun «xizmat boshqaruvchisi mavjud emas» chiqdi. UI olib tashlangach, launcher, desktop yozuvi va UI katalogi qolmadi. Helper hamda eski Companion katalogidagi sinov fayli xeshlari barcha bosqichlarda bir xil chiqdi. Testda enrollment profili yaratilmagan.

Bu natija .NET SDK 10.0.405, ARM64 Docker va x64 emulyatsiyasiga tegishli. Paketlar imzosiz. Haqiqiy maktab kompyuteri, ro‘yxatdan o‘tgan daemon, fizik x64 qurilma va to‘liq Companion almashtirilishi ushbu paket sinovining qamrovidan tashqarida.
