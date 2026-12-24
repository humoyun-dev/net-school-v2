# B04 · Windows x64 o‘qituvchi paketi

`NetSchool-Teacher.msi` WPF o‘qituvchi ilovasi, media jarayoni va self-contained .NET kutubxonalarini o‘rnatadi. [NetSchool.Setup](../../../native/dotnet/NetSchool.Setup/NetSchool.Setup.csproj) C# dasturidan tashqi `NetSchool-Teacher-Setup.exe` yig‘iladi. O‘rnatgich MSI ni o‘z ichidan oladi. `0.1.1` dagi NSIS o‘rami tarixiy laboratoriya namunasi; yangi relizlarda C# o‘rnatgichi ishlatiladi.

Mahalliy Windows x64 talqini `out/0.1.10/` ichida. `0.1.9` bilan solishtirilganda 414 fayldan faqat `NetSchool.Media.exe` o‘zgardi. Katta tayanch kadrlar yuborilganda paketlar vaqt bo‘yicha taqsimlanadi. Oflayn Wine 10 sinovida 0.1.9 dan yangilash, bevosita quyi versiyani rad etish va 0.1.10 ni o‘chirib asl 0.1.9 MSI bilan tiklash tekshirildi. Ikkala paket ham imzosiz. [Media sinovi](../../../native/media/README.md#kech-qoshilgan-talabaga-katta-kadr-yuborish)

## Oddiy laboratoriya yig‘ilishi

Repo ildizidan bajaring. .NET 10 SDK, Go (versiya `native/media/go.mod` ichida), Docker va Python 3.11+ kerak. Teacher publish katalogi tayyor bo‘lsa, birinchi publish buyrug‘ini o‘tkazib yuboring. Build asboblari va win-x64 runtime paketlarini olishda tarmoq kerak bo‘lishi mumkin.

```sh
recipe="$PWD/packaging/windows/teacher"
lab="$recipe/out/lab-0.1.10"
payload="$PWD/native/dotnet/NetSchool.Teacher/bin/publish"
dotnet publish native/dotnet/NetSchool.Teacher -c Release -r win-x64 --self-contained true -o "$payload"
mkdir -p "$lab"
docker build -t netschool-teacher-pack:b04 "$recipe"
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$recipe:/recipe:ro" -v "$payload:/input:ro" -v "$lab:/out" \
  netschool-teacher-pack:b04 sh -ec 'python3 /recipe/build.py /input 0.1.10 /out/msi && python3 /recipe/verify.py /input /out/msi'
dotnet publish native/dotnet/NetSchool.Setup -c Release -r win-x64 --self-contained true \
  -p:TeacherPackageDir="$lab/msi" -o "$lab/bootstrap" -warnaserror
python3 "$recipe/check-bundle.py" "$lab/msi" "$lab/bootstrap"
```

`build.py` katalog tartibi, vaqt tamg‘alari va GUIDlarni barqaror belgilaydi. `msi/manifest.json` mahsulot va paket kodlarini, versiyani, MSI va publish fayllarining SHA-256 xeshlarini saqlaydi. `check-bundle.py` yagona x64 PE ichidan aynan shu manifest va MSI baytlarini tekshiradi. Laboratoriyada imzosiz MSI alohida sinov artefakti bo‘lib qoladi.

## Imzolangan reliz tartibi

1. Yuqoridagi retsept bilan MSI va manifestni tayyorlang, `verify.py` orqali asl publish bilan solishtiring. Ushbu asl juftlikni saqlang. Tashqi reliz jarayoni MSI nusxasini tashkilotning tasdiqlangan Authenticode sertifikati bilan imzolaydi. Kalit bu repo yoki CI ga berilmaydi.
2. Imzolashdan qaytgan faylni yangi katalogga tayyorlang. Quyidagi `$signed_msi` uning mutlaq yo‘li. Skript ikkala rol uchun MSI ichidagi kataloglar, ularning CLSID qiymatlari va imzoga tegishli bo‘lmagan barcha oqimlarni asl paket bilan solishtiradi. Chiqarilgan fayllar ham asl publish bilan mos kelishi kerak. Yangi manifestga imzolangan MSI ning xeshi yoziladi.
3. `$publisher_sha256` — reliz egasi mustaqil tasdiqlagan **noshirning barg sertifikati** DER baytlarining 64 belgili SHA-256 izi. Iz build vaqtida Setup ichiga kiritiladi. Sertifikat yangilansa yangi iz bilan qayta yig‘ish talab etiladi.

```sh
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$recipe:/recipe:ro" -v "$payload:/input:ro" -v "$lab:/out" \
  -v "$signed_msi:/signed/NetSchool-Teacher.msi:ro" netschool-teacher-pack:b04 \
  python3 /recipe/stage-msi.py /input /out/msi /signed/NetSchool-Teacher.msi /out/signed-msi
dotnet publish native/dotnet/NetSchool.Setup -c Release -r win-x64 --self-contained true \
  -p:TeacherPackageDir="$lab/signed-msi" -p:PublisherSha256="$publisher_sha256" \
  -o "$lab/release-bootstrap" -warnaserror
python3 "$recipe/check-bundle.py" "$lab/signed-msi" "$lab/release-bootstrap"
```

4. Tashqi reliz jarayoni yakuniy bir faylli Setup.exe ni **ayni sertifikat** bilan imzolaydi. Imzo qo‘yilgandan so‘ng `check-bundle.py` ni qaytaring. Windows x64 da quyidagi oflayn tekshiruv **0** qaytargandagina juftlik imzo darvozasidan o‘tadi. Tarqatishdan avval alohida toza Windows x64 mashinasida o‘rnatish va yangilash sinovi ham kerak.

### Skript bilan (E02)

Quyidagi 1–4-qadamlarni [`scripts/release-dotnet.mjs`](../../../scripts/release-dotnet.mjs) aynan takrorlaydi. Har qadam alohida ishga tushadi, shuning uchun token bilan imzolash boshqa mashinada bajarilishi mumkin. Katalog standart `~/.netschool/releases/<rol>-<versiya>`, `--dir` bilan almashtiriladi. Sertifikat, kalit va PIN repodan tashqarida turadi: istalgan git nusxasi (asosiy checkout va boshqa worktree ham) ichidagi yo‘l 2 kodi bilan rad etiladi. PKCS#11 modulga faqat shu repo taqiqlanadi (Homebrew katalogining o‘zi git nusxasi). `--ca`, `--crl`, `--tsa-ca` va `--tsa-crl` fayllari ham shu qoidada: ularni `/opt/homebrew` kabi git katalogidan tashqariga nusxalang.

`pkcs11` va `signtool` yo‘llari hali hech qachon ishga tushirilmagan: faqat argumentlari test bilan tekshirilgan. Birinchi haqiqiy yurish S1 sessiyasida.

```sh
r="node scripts/release-dotnet.mjs"; d="$HOME/.netschool/releases/teacher-0.2.0"
$r prepare --role teacher --version 0.2.0                  # 1: NuGet audit (tarmoqli restore), publish, MSI, manifest, verify.py (imzosiz)
mkdir "$d/signed" && cp "$d/unsigned/NetSchool-Teacher.msi" "$d/signed/"
$r sign "$d/signed/NetSchool-Teacher.msi"  --signer pkcs11 --release   # 2: MSI ni tashkilot sertifikati bilan
$r stage --role teacher --dir "$d" --publisher-sha256 "$publisher_sha256"            # 2–3: stage-msi.py, PublisherSha256 bilan Setup, check-bundle.py
$r sign "$d/setup/NetSchool-Teacher-Setup.exe"  --signer pkcs11 --release   # 4: Setup ni ayni sertifikat bilan
$r verify --role teacher --dir "$d" --release --publisher-sha256 "$publisher_sha256" \
  --ca "$ca_pem" --crl "$crl_pem" --tsa-ca "$tsa_ca_pem" --tsa-crl "$tsa_crl_pem"   # imzo, zanjir, barg izi, vaqt tamg‘asi, package-scan, release-manifest.json
```

`sign` uchun muhit: `pkcs11` — `NETSCHOOL_SIGN_PKCS11_MODULE`, `NETSCHOOL_SIGN_PKCS11_URI`, `NETSCHOOL_SIGN_CERT_CHAIN`, `NETSCHOOL_SIGN_TSA`; `signtool` (Windows) — `NETSCHOOL_SIGN_THUMBPRINT`, `NETSCHOOL_SIGN_TSA`; `lab` — `NETSCHOOL_SIGN_LAB_DIR`. PIN token oynasida kiritiladi yoki `NETSCHOOL_SIGN_PIN` orqali stdin’dan beriladi: argv va jurnalga tushmaydi, URI da `pin-value` rad etiladi. `sign --release` lab imzosini va RFC 3161 vaqt tamg‘asisiz (`NETSCHOOL_SIGN_TSA` yo‘q) imzoni rad etadi. Tashkilot sertifikatini sotib olish (qurilmali OV code signing) egasining qarori: bu repoda faraz qilinmaydi.

`stage` MSI imzosidagi barg sertifikatining DER SHA-256 izini chiqaradi. `--publisher-sha256` berilsa, u MSI dagisiga teng bo‘lishi shart. Izni reliz egasi paketlardan mustaqil kanal orqali tasdiqlasin: `--release` da u majburiy va MSI ichidan o‘qilganiga ishonilmaydi.

`verify` avval eski `release-manifest.json` ni o‘chiradi, muvaffaqiyatdan keyingina `{role, version, commit, signer: "org"|"lab", setupSha256, msiSha256, publisherSha256, timestamped, release}` yozadi. `--release` shartlari:

- `--publisher-sha256`, `--ca` va `--tsa-ca` berilgan, `NETSCHOOL_SIGN_LAB_DIR` berilmagan. `--ca` kod imzolash ildizi, `--tsa-ca` vaqt tamg‘asi xizmatining ildizi (ommaviy TSA odatda boshqa zanjirda). Ikkalasi ham ildiz sertifikat: `NETSCHOOL_SIGN_CERT_CHAIN` (imzolash zanjiri) o‘rnini bosmaydi.
- `prepare` toza daraxtda yoki `--source-rev` bilan qilingan. Tekshiruv paytida ham daraxt toza: o‘zgargan yoki untracked fayl bo‘lmasin.
- Imzo lab imzosi emas va RFC 3161 vaqt tamg‘asi tasdiqlanadi.
- `prepare` `--no-audit` siz bajarilgan. U publish loyihalari va Setup ni tarmoqli konteynerda faqat tiklab NuGet audit qiladi (audit ma’lumoti olinmasa to‘xtaydi), yig‘ish esa tarmoqsiz qoladi. `--no-audit` faqat lab yoki oflayn mashq uchun.

`prepare` ref ni emas, uning commit SHA sini yozadi. Toza daraxtda ham `git archive` shu commitidan yig‘iladi. Toza emas daraxt `+dirty` bilan belgilanadi va reliz bo‘lmaydi.

`.nsu` faqat talaba relizida: `prepare` ga `--update-pubkey <hubdagi UPDATE_PUBLIC_KEY>` beriladi, tartib raqami (`sequence`) shunda tanlanib `prepare.json` ga yoziladi va `bundle` aynan shuni ishlatadi.

`bundle --release` manifestga ishonmaydi: `verify --release` bilan bir xil argumentlarni talab qiladi, to‘liq tekshiruvni qayta bajaradi, zip qilinadigan baytlar xeshini manifest bilan solishtiradi va flot kalitini faqat shundan keyin o‘qiydi. Lab rejimi `~/.netschool/update-signing.key` ni (symlink va hardlink orqali ham) rad etadi.

Laboratoriya mashqi (Mac, Docker, vaqtinchalik «NetSchool LAB — not for release» CA): `sh packaging/windows/check-signing-lab.sh`. U ikkala rolni ham imzolab tekshiradi, Setup dagi bitta bayt o‘zgarganda `verify` yiqilishini, Wine’da `--verify-only` ichki MSI xeshini chiqarishini ko‘rsatadi va kalitlarni o‘chiradi. Bu fizik Windows qabuli o‘rnini bosmaydi (E07.imzo).

## Windows’da oflayn tekshiruv

Windows x64 sinov kompyuterini tarmoqdan uzing. Reliz egasidan paketlarga bog‘liq bo‘lmagan kanal orqali uchta SHA-256 qiymatini oling. Bular yakuniy Setup.exe, MSI va noshirning DER shaklidagi barg sertifikatiga tegishli. Repozitoriy ildizidan tekshiruvni ishga tushiring. Skript ikkala faylning xeshi va Authenticode imzosini tekshiradi. So‘ng Setup chiqaradigan ichki MSI xeshi va ikkala noshir izini solishtiradi. Muvaffaqiyat xabaridagi uchta xeshni qabul bayonnomasiga kiriting. [PowerShell imzo tekshiruvi](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/get-authenticodesignature?view=powershell-5.1)

```powershell
powershell -ExecutionPolicy Bypass -File .\packaging\windows\teacher\check-signed.ps1 -Role Teacher `
  -Setup "$release\NetSchool-Teacher-Setup.exe" -Msi "$release\NetSchool-Teacher.msi" `
  -SetupSha256 $setupSha256 -MsiSha256 $msiSha256 -PublisherSha256 $publisherSha256
```

Setup Windows x64 va eng kamida 10.0.17763 ni tekshiradi. MSI mahalliy profil ichidagi yangi tasodifiy katalogga chiqariladi. Katalog yaratilayotgandayoq himoyalangan DACL fayllarga joriy SID va SYSTEM uchun huquq beradi. Qayta yo‘naltirilgan katalog yo‘li rad etiladi. Tekshiruv va Windows Installer chaqiruvi tugaguncha MSI o‘qish uchun ochiq qoladi; yozish, nom almashtirish va o‘chirishga ulashish huquqi berilmaydi. Yakunda vaqtinchalik MSI va bo‘sh katalog o‘chiriladi.

SHA-256 mos kelgach, Setup va MSI uchun Windows Authenticode siyosati alohida ishlatiladi. Har ikkala WinVerifyTrust natijasi nol bo‘lishi va tasdiqlangan zanjirlarning barg sertifikatlari ichki noshir iziga teng kelishi kerak. Bekor qilish tekshiruvi mahalliy kesh bilan ishlaydi. Ishonch zanjiri yoki dolzarb bekor qilish ma’lumoti oflayn tasdiqlanmasa paket rad etiladi. Windows ishonch omborini muassasa boshqaradi. [WinVerifyTrust](https://learn.microsoft.com/en-us/windows/win32/api/wintrust/nf-wintrust-winverifytrust), [oflayn tekshiruv bayroqlari](https://learn.microsoft.com/en-us/windows/win32/api/wintrust/ns-wintrust-wintrust_data)

`--verify-only` imzolar tasdiqlansa MSI bazasini o‘qish rejimida ochib, mahsulot nomi, noshir, oila GUIDi, mahsulot GUIDi, versiya va `ALLUSERS` doirasini tekshiradi. Jarayon kodi **3** imzo yoki noshir rad etilganini, **1** boshqa tekshiruv xatosini bildiradi. Imzosiz laboratoriya nusxasida stdout da chiqarilgan MSI xeshi, stderr da Setup va MSI uchun WinVerifyTrust kodi kutiladi. Noshir izi berilmagan build o‘rnatishga ruxsat bera olmaydi.

## O‘rnatish va chegaralar

Oddiy ishga tushirishda foydalanuvchi tasdiqlagandan keyin Windows Installer tekshirilgan MSI ni joriy foydalanuvchiga o‘rnatadi. So‘ng ayni mahsulotning per-user qaydi, versiyasi va manifestdagi barcha o‘rnatilgan fayllar xeshi tekshiriladi. Muvaffaqiyat xabarida fayllar soni chiqadi. Qayta yuklash talab qilinsa kod **3010** saqlanadi. Darsga kirish keyin o‘qituvchi hisobi bilan hub orqali bajariladi.

Fayllar `%LOCALAPPDATA%\Programs\NetSchool Teacher` ichida, yorliq joriy foydalanuvchining Start menyusida. MSI komponent belgilarining nomlari `HKCU\Software\NetSchool\TeacherInstaller\Components` bilan chegaralangan. Yangi katta versiya shu mahsulot oilasining eski nusxasini MSI tranzaksiyasida almashtiradi. Quyi versiya bloklanadi. Olib tashlash Windows dasturlar ro‘yxati yoki `msiexec /x {ProductCode} /qn /norestart` orqali. Bo‘sh paket kataloglari, o‘z fayllari, yorlig‘i va nomlangan HKCU qiymatlari tozalanadi. Companion profili va xizmatlari ushbu jarayonga kirmaydi.

[Maxsus CI](../../../.github/workflows/teacher-installer.yml) Linux’da MSI takroriy yig‘ilishini, C# cross-publish va ichki MSI aynanligini tekshiradi. Windows vazifasi imzosiz Setup uchun ikkala imzo rad etilishini, xesh chiqishini va vaqtinchalik katalog tozalanganini tekshiradi. `check-windows.ps1 -Packages $packages` bevosita MSI bilan eski versiyani o‘rnatadi, yangilaydi va quyi versiya rad etilishini tekshiradi. So‘ng joriy mahsulotni olib tashlaydi, dastlab tekshirilgan eski MSI ni qayta o‘rnatadi va uning fayllari, yorlig‘i hamda joriy foydalanuvchi qaydini tekshiradi. Begona fayl va HKCU qiymati oxirgi olib tashlashdan keyin ham saqlanishi kerak. Imzolangan Setup orqali muvaffaqiyatli o‘rnatish, jismoniy oflayn Windows va haqiqiy N−1 dan yangilash hali reliz qabul dalilini talab qiladi.

### Yakunlangan yangilanishdan qaytish

Oflayn qabul qurilmasida joriy va avvalgi versiyaning imzolangan Setup/MSI juftliklarini tayyorlang. Har biriga tegishli xeshlar bilan `check-signed.ps1` ni bajaring. Avvalgi paket tekshiruvdan o‘tgach Windows dasturlar ro‘yxatidan aynan joriy NetSchool Teacher yoki Student versiyasini olib tashlang. Avvalgi versiyaning imzolangan Setup dasturini ishga tushiring va o‘rnatilgan versiyani tekshiring. Teacher uchun ayni foydalanuvchi hisobidan foydalaning. Student uchun hubga qayta ulangach avvalgi qurilma ID siga dars xabari yuboring va panelda tasdiq kelganini qayd eting.
