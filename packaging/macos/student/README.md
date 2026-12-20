# B05 · macOS ARM64 va x64 uchun NetSchool Student

Paket Avalonia talaba oynasi va .NET 10 runtime’ini `/Applications/NetSchool Student.app` manziliga joylaydi. Ilova identifikatori `uz.netschool.student.native`, PKG kvitansiyasi `uz.netschool.pkg.student.native`. Companion kvitansiyasi `uz.netschool.pkg`. Helper alohida boshqariladi. Talaba oynasi o‘z foydalanuvchisi nomidan `/Library/NetSchool/helper/netschool-helper version` va `hub-status` amallarini chaqiradi. Xizmatning holatini launchd’dan o‘qiydi. Eski helper bilan versiya ko‘rinadi, hub holati «noma’lum» qoladi. [Talaba oynasi](../../../native/dotnet/NetSchool.Student.Unix/) · [ADR 0029](../../../docs/adr/0029-unix-packages.md)

## Yig‘ish

Sinovdan o‘tgan yig‘ish muhiti — Apple Silicon Mac, Docker, ARM64 rejimida ishlaydigan `python3` (3.9+) va Apple vositalari (`pkgbuild`, `pkgutil`, `codesign`, `otool`, `lipo`, `plutil`). Apple Silicon’da x64 runtime tekshiruvi uchun Rosetta 2 va x86_64 rejimida ishlaydigan `/usr/bin/python3` kerak. Standart arxitektura `arm64`. Buyruqlarni repo ildizidan bajaring.

```sh
recipe=packaging/macos/student
"$recipe/build.sh" 0.1.2
python3 "$recipe/verify.py" "$recipe/out/0.1.2"
"$recipe/build.sh" 0.1.2 --compare

"$recipe/build.sh" 0.1.2 --arch x64
python3 "$recipe/verify.py" "$recipe/out/x64/0.1.2"
"$recipe/build.sh" 0.1.2 --arch x64 --compare
```

SDK 10 tasviri digest bilan, NuGet bog‘liqliklari `packages.lock.json` bilan mahkamlangan. SDK bir vaqtinchalik lock nusxasidan umumiy `net10.0` va tanlangan RID bo‘limlarini o‘qiydi. Har ikkala bo‘limdagi versiyalar va kontent xeshlari to‘liq saqlanadi. `RestoreLockedMode=true` bilan faqat kerakli RID tiklanadi. Birinchi build uchun tasvir va shu RID paketlari olinadi. Compose xizmati yoki mahalliy .NET o‘rnatish talab qilinmaydi. SDK loyihani vaqtinchalik katalogda yig‘adi. Hostda kesh va oraliq natijalar `out/work/` ichiga yoziladi. PKG o‘zida UI uchun zarur managed va native fayllarni olib yuradi.

ARM64 relizi `out/0.1.2/`, x64 relizi `out/x64/0.1.2/` katalogiga yoziladi.

| Reliz ichidagi natija | Vazifasi |
| --- | --- |
| `NetSchool Student.app` | Aqua sessiyasida alohida ishga tushirishga tayyor ilova |
| `NetSchool-Student-0.1.2-osx-{arm64,x64}.pkg` | Shu ilovani saqlovchi, ko‘chirilmaydigan component package |
| `publish/` | SDK bergan tanlangan RID uchun self-contained fayllar |

Oddiy build yangi natijani avval alohida katalogda yig‘ib tekshiradi. Shu versiya avvaldan mavjud bo‘lsa, to‘liq kataloglar macOS’ning atomik `RENAME_SWAP` amali bilan almashadi. `--compare` esa vaqtinchalik ikkinchi buildni bajarib, ikkala PKGni chiqarib tekshiradi, keyin ikkala publish va imzolangan ilovaning fayl baytlari, Unix rejimi va havolalarini solishtiradi. Har bir taqqoslash bitta arxitektura doirasida bajariladi. Avvalgi reliz o‘z joyida qoladi. `pkgbuild` arxiv metama’lumotlari sababli ikki PKGning tashqi SHA-256 qiymatlari farq qilishi mumkin.

ARM64 paketini `osx-x64` runtime va apphost paketlari yo‘q kesh bilan, Docker tarmog‘i o‘chirilgan holda takroriy yig‘ish ham o‘tdi. NuGet zaifliklar bazasiga ulana olmagani uchun `NU1900` ogohlantirishini chiqardi. ARM64 relizini Rosetta ichidan chaqirilgan verifikator bilan ham tekshirish mumkin:

```sh
/usr/bin/arch -x86_64 /usr/bin/python3 "$recipe/verify.py" "$recipe/out/0.1.2"
```

## Paket tekshiruvi

- `pkgutil --expand-full` orqali PKG alohida katalogga ochiladi. `PackageInfo`dagi versiya, identifikator va `/Applications` manzili tekshiriladi. Payload ichida faqat bitta ilova bor. Ochilgan daraxtdagi har bir oddiy fayl SHA-256 bo‘yicha, katalog va fayl rejimlari hamda symlink manzillari asl .app bilan solishtiriladi. PKG egalik huquqlarini Apple’ning `recommended` tartibida belgilaydi.
- `*.deps.json` va `*.runtimeconfig.json` asosida runtime, managed va native fayllar asl publish bilan solishtiriladi. `Contents/MacOS` ichida imzolangan apphost va kirish DLL’iga bitta nisbiy havola bor. Apphost shu DLL’ning haqiqiy katalogidan runtime’ni izlaydi. Shu sabab kirish DLL’i, qolgan managed fayllar, konfiguratsiya, `libhostfxr`, `libhostpolicy`, CoreCLR va Avalonia native kutubxonalari **bitta fizik katalogda**, `Contents/SharedSupport/dotnet` ichida turadi. Native kutubxonalarning imzolari asl publish bilan bir xil. Yakuniy apphost imzosi Info.plist va to‘plam resurslarini muhrlaydi.
- [Oynasiz runtime tekshiruvi](check-host.py) chiqarilgan .app ichida kirish DLL’ining haqiqiy yo‘lini topadi. .NET hosting API orqali shu DLL uchun kontekst ochadi va runtime delegatini oladi. dyld ro‘yxatida hostfxr, hostpolicy va CoreCLR aynan shu katalogdan yuklangani tekshiriladi. x64 paketida bu jarayon `/usr/bin/arch -x86_64 /usr/bin/python3`, ARM64 paketida `/usr/bin/arch -arm64` hamda `PATH` orqali topilgan ARM64 Python bilan ishga tushiriladi. Qaysi arxitekturadagi Python verifikatorni chaqirganidan qat’i nazar, kutubxonalar tegishli arxitekturada yuklanadi. Jarayon muhiti faqat `PATH` oladi. Ilovaning `Main` metodi chaqirilmaydi.
- `lipo` apphost faqat tanlangan arxitekturadan iboratligini va har bir Mach-O faylida tegishli `arm64` yoki `x86_64` qismi mavjudligini tekshiradi. `otool -arch` shu qismdagi `LC_BUILD_VERSION` qiymati va dinamik kutubxona yo‘llarini o‘qiydi. Eski x64 kutubxonalarida minimum `LC_VERSION_MIN_MACOSX` orqali olinadi. Paketda e’lon qilingan minimum **macOS 14.0**. Ushbu buildda Mach-O fayllarining eng yuqori minimumi **12.0**, paket yig‘ilgan va chiqarib tekshirilgan host **macOS 15.8.3 ARM64**. macOS 14 da oynani ishga tushirish alohida qabul sinovi. [.NET’ning macOS versiyalari jadvali](https://learn.microsoft.com/en-us/dotnet/core/install/macos#supported-versions)
- `codesign --verify --strict --all-architectures` orqali har bir native fayl, `codesign --verify --deep --strict` orqali ikkala .app tekshiriladi. Laboratoriya ilovasining tashqi imzosi ad-hoc. `pkgutil --check-signature` uchun aynan imzosiz PKG natijasi kutiladi. Developer ID Application, Developer ID Installer va notarizatsiya tarqatish bosqichida tasdiqlanadi.

Paketlash va oynasiz tekshiruv macOS ishonch sozlamalarini o‘zgartirmaydi. Aqua sessiyasida alohida [WindowServer sinovi](../../../scripts/migration/test-student-macos.swift) PKG’ni vaqtinchalik joyga ochadi, imzoni tekshiradi va Launch Services orqali shu nusxaning oynasini kuzatadi. Grafik sinovni repo ildizidan ishga tushirish buyrug‘i quyida.

```sh
swift scripts/migration/test-student-macos.swift \
  packaging/macos/student/out/0.1.2/NetSchool-Student-0.1.2-osx-arm64.pkg
swift scripts/migration/test-student-macos.swift \
  packaging/macos/student/out/x64/0.1.2/NetSchool-Student-0.1.2-osx-x64.pkg --window-created
```

Standart sinov ekranda ko‘rinadigan oynani talab qiladi. `--window-created` rejimi qulflangan sessiyada ham jarayonga tegishli 0-qatlam oynasi yaratilganini tekshiradi va uning ekranda ko‘rinish holatini alohida chiqaradi.

## 0.1.2 paketidagi hub holati

macOS 15.8.3 da ikkala PKGdan chiqarilgan ilova o‘zining .NET 10.0.16 runtime’ini yukladi. Launch Services ochgan har bir jarayon uchun WindowServer 420 × 217 oyna yaratildi deb qayd etdi. Sinov paytida oynalar ekranda ko‘rinmagan. Alohida sinovda aynan paketdagi `NetSchool.Student.Unix.dll` bilan to‘rt xil helper javobi bitta NSWindow’da ketma-ket tekshirildi. Oyna yopilgach, kutilayotgan so‘rov to‘xtadi. x64 natijalari Apple Silicon’da Rosetta 2 orqali olindi.

| PKG arxitekturasi | Bayt | SHA-256 |
| --- | ---: | --- |
| ARM64 | 44 482 718 | `2a0469b998500618e081517b50bf3f098f6083017263b1b7c8caacf31a466d17` |
| x64 | 46 695 081 | `ef9f3ed70f798a3b437fa7f00bc6e8f47fb69b13b45ab1abedf2927b6c8c57bd` |

Har ikkala takroriy yig‘mada ilova tarkibi, fayl rejimlari va havolalari bir xil chiqdi. Laboratoriya ilovalari ad-hoc imzolangan. Developer ID bilan imzolangan PKG, notarizatsiya va boshqariladigan Mac’da o‘rnatish alohida qabul qilinadi.

## Fizik Mac’dagi Aqua sinovi

2026-12-21 kuni 02:02 da yig‘ilgan `0.1.0` PKG fizik Apple Silicon Mac’da (macOS 15.8.3) sinovdan o‘tdi. Kompyuterda .NET o‘rnatilmagan edi. Launch Services paketdan vaqtinchalik katalogga chiqarilgan ilovani standart sozlamalar bilan ochdi. WindowServer aynan shu jarayonga tegishli **420 × 217** o‘lchamli oynani qayd etdi.

Sinalgan `NetSchool-Student-0.1.0-osx-arm64.pkg` hajmi **44 479 799 bayt**, SHA-256 qiymati `59d83f144937e36bc2b69619462977b9f49fe329ef5e5c1c9e1e09e8eb8a806d`. Keyingi qabul sinovida aynan shu artefaktni tanlash uchun uning xeshini solishtiring.

Keyingi sinovda Launch Services ikkala PKGdan chiqarilgan .app’ni mos arxitekturada ochdi: ARM64 tabiiy rejimda, x64 Rosetta 2 orqali ishladi. Qulflangan sessiyada ikkala jarayon uchun WindowServer 0-qatlamda **420 × 217** oynani qayd etdi (`--window-created` rejimida oyna ekranda ko‘rinmagani qayd etildi). Alohida x64 tekshiruvida haqiqiy x64 Go helper (`b05-x64.1`) bilan beshta NSWindow holati va parser/jarayon bo‘yicha 48 ta tekshiruv o‘tdi. Fizik Intel Mac alohida qabul sinovini talab qiladi.

Sinalgan `NetSchool-Student-0.1.0-osx-x64.pkg` hajmi **46 692 135 bayt**, SHA-256 qiymati `738099103cb3f1f21813a00698208b03d7fee7ad612dd7d321c447b4dfcb18ee`.
