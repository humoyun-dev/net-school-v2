# B04 · Windows x64 talaba paketi

`NetSchool-Student-Setup.exe` ichida `NetSchool-Student.msi` va fayllar manifesti bor. MSI talaba oynasi, media jarayoni va .NET 10 runtime’ini `%ProgramFiles%\NetSchool Student` ichiga o‘rnatadi. Umumiy Start menyusidan talaba oynasi oddiy foydalanuvchi sessiyasida ochiladi.

`Service\NetSchool.Service.exe` SCM’da `NetSchoolStudent` nomi bilan `LocalSystem`, avtomatik start, DACL bilan qayd etiladi va o‘rnatishda ishga tushadi; 1/1/5 s recovery’ni xizmat Running bo‘lgach o‘zi qo‘yadi. Go helper turgan kompyuterda xizmat o‘zi o‘tishni bajaradi. [Xizmat](../../../native/dotnet/NetSchool.Service/README.md#go-helperdan-otish-va-ozini-yangilash-task-18) · [Talaba oynasi](../../../native/dotnet/NetSchool.Student.Windows/README.md)

### O‘zini yangilash uchun reliz

1. `sequence` publish DAN OLDIN tanlanadi (har relizda oshadi).
2. `NETSCHOOL_UPDATE_PUBLIC_KEY` (xom 32 bayt, base64) va `NETSCHOOL_UPDATE_SEQUENCE` bilan `publish-student.sh`.
3. MSI versiyasi ham har relizda oshishi shart: yangilash va qaytish shunga tayanadi.
4. MSI imzolanadi, zip ichiga faqat shu `NetSchool-Student.msi` qo‘yiladi va `.nsu` o‘sha `sequence`, `arch: amd64`, `os: windows` bilan yig‘iladi. Bu qadamlarning hammasini `scripts/release-dotnet.mjs` (`prepare --update-pubkey`, `bundle`) bajaradi: `sequence` ni `prepare` tanlaydi.

### Sinalgan mahalliy fayllar

`out/0.1.5/` ichida katta tayanch kadrlarni qabul qilish tuzatilgan Windows x64 paketi bor. `0.1.4` bilan solishtirilganda MSI tarkibidagi 507 fayldan faqat `NetSchool.Media.exe` o‘zgardi. Takroriy yig‘ishda MSI va manifest baytma-bayt mos keldi. Mahalliy tarqatma imzosiz. [1080p kadrni tekshirish](../../../native/media/README.md#katta-1080p-tayanch-kadri)

Tarmoqsiz Wine 10 x64 sinovida `0.1.4 → 0.1.5 → 0.1.4` o‘tishi bajarildi. Yangiroq paket o‘rnatilganida bevosita past versiyaga tushish rad etildi. `0.1.5` o‘chirilgach, asl `0.1.4` MSI barcha 507 faylni tikladi. Sun’iy qurilma profili saqlandi, yakuniy o‘chirishda xizmat qaydi qolmadi.

`out/0.1.4/` ichida yangi talaba oynasi bilan yig‘ilgan imzosiz Setup.exe, MSI va manifest bor. MSI dan chiqarilgan 507 ta fayl Windows x64 publish bilan mos keldi. Ikki mustaqil yig‘ishda MSI va manifest bir xil chiqdi. [Talaba oynasining chizish sinovi](../../../native/dotnet/NetSchool.Student.Windows/README.md#sinov)

`out/0.1.3/` ichida `NetSchool-Student-Setup.exe`, `NetSchool-Student.msi` va `manifest.json` bor. 505 faylli imzosiz mahalliy paket o‘qituvchining `0.1.4` talqini bilan kech qo‘shilgan talaba uchun yangilangan qabul qiluvchini ishlatadi. [Sinf sinovi](../../../native/media/README.md#kech-qoshilgan-tomoshabinlar)

#### 0.1.1 o‘rnatish sinovi

| `out/lab/` ichidagi yo‘l | Bayt | SHA-256 |
| --- | ---: | --- |
| `bootstrap/NetSchool-Student-Setup.exe` | 191 145 035 | `6330f3555e0aa66020ef55e285969c861b01e02a2be545473ba5a02b17dc5904` |
| `current/NetSchool-Student.msi` | 117 499 904 | `5bb67749b952019ce37a82097ae42f3733340dc852c5083b4eb2714443ba22de` |

Ikkala fayl ham `0.1.1` laboratoriya yig‘ilmasiga tegishli. Tashkilot imzosi qo‘yilgach, imzolangan fayllar uchun yangi xeshlar olinadi.

## Bir qadamli o‘rnatish

Administrator buyruq satrida (cmd) yoki GPO startup `.cmd` skriptida (SYSTEM). PowerShell’da `start` boshqa buyruq, u yerda ishlamaydi:

```bat
start /wait "" NetSchool-Student-Setup.exe --hub https://hub.school.lan --token nsk_... --ca hub-ca.pem
```

`--hub` berilsa oyna ochilmaydi: Setup MSI ni o‘rnatadi (shu reliz o‘rnatilgan bo‘lsa o‘tkazadi), so‘ng o‘rnatilgan `NetSchool.Service.exe setup` ni chaqiradi. Token unga faqat stdin orqali beriladi, `NETSCHOOL_ENROLL_TOKEN` dan ham olinadi. Qo‘shimcha bayroqlar: `--force`, `--no-meshagent`, `--quiet`, `--recordings C|D`, `--replace-legacy`, `--name <kompyuter nomi>`. Argumentsiz ochilsa o‘rnatuvchi oynasi chiqadi ([ko‘rsatma](../../../docs/install/windows.md)). Nisbiy `--ca` avval Setup.exe turgan papkadan qidiriladi. Chiqish kodlari: 0 tayyor, 1 bog‘lash qo‘lda, 2 foydalanish yoki administrator emas, 3 hub/TLS/tarmoq, 4 token rad etildi, 5 MeshAgent, 6 NetSchool o‘rnatilmadi, 3010 qayta yuklash kerak. `--replace-legacy` bo‘lmasa Go helper turgan kompyuterda bir qadamli o‘rnatish hech narsa o‘zgartirmaydi (6): u yerda MSI panelning P2g amali bilan o‘rnatiladi. Faqat Electron Companion bo‘lsa, MSI o‘rnatiladi, lekin ro‘yxatdan o‘tilmaydi va xizmat sozlanmaydi (6).

`--token` Setup.exe buyruq satrida ko‘rinadi (jarayon auditi yoqilgan bo‘lsa jurnalga ham tushadi). Qisqa muddatli, `maxDevices` chegarali xona tokenidan foydalaning.

O‘chirish (Sozlamalar > Ilovalar yoki `msiexec /x`) NetSchool qo‘ygan cheklovlarni qaytaradi. Qaytarish faqat LocalSystem hisobida ishlaydi: uni Windows Installer chaqiradi, qo‘lda yurgizilmaydi. Qaytarib bo‘lmasa, o‘chirish bekor bo‘ladi. [Tafsilot](../../../native/dotnet/NetSchool.Service/README.md#royxatdan-otish-ornatish-va-ochirish-task-17)

## Mahalliy yig‘ish

Repo ildizidan bajaring. `out/payload` uchun yangi yoki bo‘sh katalog kerak. Birinchi yig‘ishda Docker obrazlari, Go modullari va NuGet paketlari yuklanadi. MSI yig‘ish va uni tekshirish tarmoqsiz bajariladi.

```sh
recipe="$PWD/packaging/windows/student"
out="$recipe/out"
mkdir -p "$out/lab"
docker build --target sdk -t netschool-student-b04-sdk - < "$recipe/Dockerfile"
docker build -t netschool-teacher-pack:b04 packaging/windows/teacher
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -w /repo \
  -v "$PWD:/repo:ro" -v "$out:/out" netschool-student-b04-sdk \
  sh packaging/windows/student/publish-student.sh /out/payload
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$PWD/packaging/windows:/recipe:ro" -v "$out/payload:/payload:ro" -v "$out/lab:/out" \
  netschool-teacher-pack:b04 sh /recipe/student/check-build.sh /payload /out
```

`lab/current` asl publish’dan yig‘ilgan `0.1.1` ni saqlaydi. `lab/previous` ichidagi `0.1.0` — yangilashni tekshirish uchun bitta fayli o‘zgargan va bitta qo‘shimcha fayli bor sinov nusxasi. Windows x64 Setup uchun umumiy C# loyiha ishlatiladi. `StudentPackageDir` rolni yig‘ish vaqtida belgilaydi.

```sh
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$PWD/native/dotnet:/source:ro" -v "$out/lab:/packages" netschool-student-b04-sdk sh -ec '
    mkdir /tmp/src
    tar -C /source --exclude=bin --exclude=obj -cf - NetSchool.Setup NetSchool.Setup.Preflight | tar -C /tmp/src -xf -
    dotnet publish /tmp/src/NetSchool.Setup -c Release -r win-x64 --self-contained true \
      -p:StudentPackageDir=/packages/current -o /packages/bootstrap -warnaserror'
python3 packaging/windows/teacher/check-bundle.py --role student "$out/lab/current" "$out/lab/bootstrap"
```

## Imzolangan reliz (E02)

Talaba juftligi ham o‘qituvchinikidek `scripts/release-dotnet.mjs --role student` bilan tayyorlanadi, imzolanadi va tekshiriladi. Qadamlar va imzolash muhiti [o‘qituvchi README](../teacher/README.md#skript-bilan-e02) da. `prepare` shu katalogdagi `publish-student.sh` ni ishlatadi. `prepare --version` publish konteyneriga `NETSCHOOL_VERSION` bo‘lib ham beriladi: xizmat hubga (panelda "Helper …") aynan MSI versiyasini yuboradi. Fayl versiyasi o‘zgarmaydi. `publish-student.sh` qo‘lda chaqirilganda shu o‘zgaruvchisiz hisobotda `1.0.0` chiqadi. `--source-rev <rev>` shu revdagi commitning `git archive` daraxtidan yig‘adi (qaytaruvchi reliz). `--update-pubkey` Ed25519 ochiq kalitini (base64, 32 bayt) va `prepare` tanlagan tartib raqamini publish konteyneriga beradi (`NETSCHOOL_UPDATE_PUBLIC_KEY`, `NETSCHOOL_UPDATE_SEQUENCE`). Usiz yig‘ilgan relizdan `bundle` `.nsu` yasamaydi.

`verify` oxirida `scripts/migration/package-scan.sh` ishlaydi. Imzolangan MSI dan `.nsu` (`bundle`): `NETSCHOOL_UPDATE_LAB_KEY` (vaqtinchalik kalit) yoki `--release` bilan `~/.netschool/update-signing.key`. `bundle --release` uchun `verify --release` argumentlari (`--publisher-sha256`, `--ca`, `--tsa-ca`, kerak bo‘lsa `--crl`, `--tsa-crl`) qayta beriladi. Zip ichidagi a’zo nomi `NetSchool-Student.msi`.

## Mahalliy tekshiruv

Wine sinovi alohida, tarmoqsiz x64 konteynerda ishlaydi. U imzosiz Setup rad etilishini tekshiradi. So‘ng MSI tranzaksiyalarida ikki versiya orasidagi fayllarni, sun’iy Companion profilini va SCM qaydini solishtiradi.

```sh
docker build --platform linux/amd64 --target wine -t netschool-student-b04-wine - < "$recipe/Dockerfile"
docker run --rm --init --platform linux/amd64 --network none --cap-drop ALL --security-opt=no-new-privileges \
  -v "$out/lab:/packages:ro" -v "$out/payload:/payload:ro" -v "$recipe/check-wine.sh:/check.sh:ro" \
  netschool-student-b04-wine timeout 150s xvfb-run -a sh /check.sh /packages /payload
```

`check-build.sh` `lab/wine/` ga xizmatni ishga tushirmaydigan nusxalar ham yozadi: Wine 10 .NET xizmatini ishga tushira olmaydi va o‘rnatish bekor bo‘lardi. Tarqatiladigan MSI o‘zgarmaydi.

Ikkita haqiqiy laboratoriya versiyasini solishtirishda `check-wine.sh PAKETLAR JORIY_PAYLOAD OLDINGI_PAYLOAD` shaklidan foydalaning. Har ikkala payload katalogining ildizida `NetSchool.Student.exe` va `Service/` bo‘ladi. Sinov N−1 ning har bir faylini o‘rnatilgach va tiklangach tekshiradi. N olib tashlanganda SCM qaydi o‘chishi, profil va qo‘shni fayl saqlanishi kerak.

Hub bilan birga tekshirish uchun macOS yoki Linux’da lokal Docker va yuqoridagi Wine obrazidan foydalaning. `$lab` ichida `previous/` va `current/` tegishli MSI kataloglariga, `bootstrap/` joriy Setup katalogiga, `previous-payload/` va `current-payload/` o‘sha versiyalarning tekshirilgan to‘liq fayllariga ishora qilsin. Repo ildizidan bajaring.

```sh
NETSCHOOL_B04_RECOVERY_LAB="$lab" pnpm exec vitest run --project companion-e2e apps/companion/e2e/student-recovery.e2e.ts
```

Sinov mahalliy HTTPS hubda bitta vaqtinchalik Companion qurilmasini ro‘yxatdan o‘tkazadi. Tiklashdan keyin `ProgramData` dan qaytgan profil bilan keyingi dars xabarini oladi. O‘qituvchi so‘rovida ayni qurilma uchun `acknowledged` ko‘rinishi kerak. Har bir sinov o‘z kaliti va CA sertifikatini yaratadi.

Windows qabuli uchun bir martalik, domenga ulanmagan Windows x64 VM nusxasida PowerShell 7.2+ va mahalliy administrator bilan quyidagi sinov bajariladi. `$packages` ichiga ayni `lab` katalogi ko‘chiriladi. Sinov toza o‘rnatish, SYSTEM xizmati, xato tranzaksiyasidan qaytish, yangilash, quyi versiyani rad etish hamda N ni olib tashlab asl N−1 paketini qayta o‘rnatishni tekshiradi.

```powershell
./packaging/windows/teacher/check-unsigned.ps1 -Role Student -Packages $packages
./packaging/windows/student/check-windows.ps1 -Packages $packages -DisposableVM
```

Wine 10 da alohida tranzaksiya sinovi N yangilanishini ko‘rdi. Qaytish so‘rovi muvaffaqiyat kodi bergach N−1 ning belgisi tiklanmadi. Wine 10 ning `MsiEndTransaction` funksiyasi qaytishni bajarmaydi. Shu sababli ushbu natija bilan Windows’da tranzaksiya qabulini yopib bo‘lmaydi. [Wine 10 manbasi](https://github.com/wine-mirror/wine/blob/wine-10.0/dlls/msi/msi.c#L4018-L4044) · [Windows Installer tranzaksiyasi](https://learn.microsoft.com/en-us/windows/win32/api/msi/nf-msi-msiendtransaction)

## Imzolash va qabul

Tashkilot avval MSI ni imzolaydi. Umumiy `stage-msi.py --role student` orqali uni asl publish va manifest bilan tekshirib, yangi katalogga tayyorlang. Setup’ni shu katalog bilan qayta yig‘ing, `-p:PublisherSha256` orqali tasdiqlangan noshir izini bering va yakuniy EXE ni shu noshir bilan imzolang. Windows’da `--verify-only` ichki MSI va Setup uchun imzo, noshir hamda mahsulotni tekshiradi. [Imzolash bosqichlari](../teacher/README.md)

Oflayn Windows x64 qabulida umumiy `check-signed.ps1` skriptiga `-Role Student`, yakuniy talaba EXE va MSI yo‘llari hamda reliz egasi alohida tasdiqlagan uchta SHA-256 qiymatini bering. [Buyruq namunasi](../teacher/README.md#windowsda-oflayn-tekshiruv)

O‘rnatishdan avval Setup mavjud Companion profili, `NetSchoolHelper` va `Mesh Agent` qaydlarini tekshiradi. O‘rnatishdan keyin profil, eski xizmatlar, yangi xizmatning hisobi va aniq bajariladigan fayli hamda o‘rnatilgan paket fayllari tekshiriladi. Profilga tegishli fayllar MSI tarkibiga kirmaydi. Reliz qabulida oldindan ro‘yxatga olingan talaba qurilmasi yangilash va tiklashdan so‘ng o‘sha ID bilan birinchi dars xabarini tasdiqlashi kerak. [Imzolangan avvalgi paketni tiklash](../teacher/README.md#yakunlangan-yangilanishdan-qaytish) [Profil tekshiruvi](../../../native/dotnet/NetSchool.Setup.Preflight/README.md) · [Windows Installer xizmat jadvallari](https://learn.microsoft.com/en-us/windows/win32/msi/serviceinstall-table)
