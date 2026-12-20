# B05 · macOS ARM64 uchun NetSchool Student

Paket [Avalonia o‘quvchi oynasini](../../../native/dotnet/NetSchool.Student.Unix/) o‘zining .NET 10 runtime’i bilan `/Applications/NetSchool Student.app` manziliga joylash uchun yig‘iladi. Ilova identifikatori `uz.netschool.student.native`, PKG kvitansiyasi `uz.netschool.pkg.student.native`. Avvalgi Companion paketining kvitansiyasi `uz.netschool.pkg`. Mavjud helper alohida boshqariladi. Oyna o‘quvchi huquqida `/Library/NetSchool/helper/netschool-helper version` orqali versiyani va tizimning xizmat holatini o‘qiydi. Paketda enrollment, helper, launchd konfiguratsiyasi va o‘rnatish skriptlari yo‘q. [ADR 0029](../../../docs/adr/0029-unix-packages.md)

## Yig‘ish

Apple Silicon Mac’da Docker, ARM64 Python 3.9+ va Apple vositalari (`pkgbuild`, `pkgutil`, `codesign`, `otool`, `lipo`, `plutil`) kerak. Buyruqlarni repo ildizidan bajaring.

```sh
recipe=packaging/macos/student
"$recipe/build.sh" 0.1.0
python3 "$recipe/verify.py" "$recipe/out/0.1.0"
"$recipe/build.sh" 0.1.0 --compare
```

SDK 10 tasviri digest bilan, NuGet bog‘liqliklari `packages.lock.json` bilan mahkamlangan. Birinchi build uchun image va NuGet paketlari olinadi. Compose xizmati yoki mahalliy .NET o‘rnatish talab qilinmaydi. SDK loyihani vaqtinchalik katalogda yig‘adi. Hostda kesh va oraliq natijalar `out/work/` ichiga yoziladi. PKG o‘zida UI uchun zarur managed va native fayllarni olib yuradi.

| `out/0.1.0/` ichidagi natija | Vazifasi |
| --- | --- |
| `NetSchool Student.app` | Aqua sessiyasida alohida ishga tushirishga tayyor ilova |
| `NetSchool-Student-0.1.0-osx-arm64.pkg` | Shu ilovani saqlovchi, ko‘chirilmaydigan component package |
| `publish/` | SDK bergan self-contained `osx-arm64` fayllari |

Oddiy build yangi natijani avval alohida katalogda yig‘ib tekshiradi. Shu versiya avvaldan mavjud bo‘lsa, to‘liq kataloglar macOS’ning atomik `RENAME_SWAP` amali bilan almashadi. `--compare` esa vaqtinchalik ikkinchi buildni bajarib, ikkala PKGni chiqarib tekshiradi, keyin ikkala publish va imzolangan ilovaning fayl baytlari, Unix rejimi va havolalarini solishtiradi. U oldingi natijani joyida qoldiradi. `pkgbuild` arxiv metama’lumotlari sababli ikki PKGning tashqi SHA-256 qiymatlari farq qilishi mumkin.

## Paket tekshiruvi

- `pkgutil --expand-full` orqali PKG alohida katalogga ochiladi. `PackageInfo`dagi versiya, identifikator va `/Applications` manzili tekshiriladi. Payload ichida faqat bitta ilova bor. Ochilgan daraxtdagi har bir oddiy fayl SHA-256 bo‘yicha, katalog va fayl rejimlari hamda symlink manzillari asl .app bilan solishtiriladi. PKG egalik huquqlarini Apple’ning `recommended` tartibida belgilaydi.
- `*.deps.json` va `*.runtimeconfig.json` asosida runtime, managed va native fayllar asl publish bilan solishtiriladi. `Contents/MacOS` ichida imzolangan apphost va kirish DLL’iga bitta nisbiy havola bor. Apphost shu DLL’ning haqiqiy katalogidan runtime’ni izlaydi. Shu sabab kirish DLL’i, qolgan managed fayllar, konfiguratsiya, `libhostfxr`, `libhostpolicy`, CoreCLR va Avalonia native kutubxonalari **bitta fizik katalogda**, `Contents/SharedSupport/dotnet` ichida turadi. Native kutubxonalarning imzolari asl publish bilan bir xil. Yakuniy apphost imzosi Info.plist va to‘plam resurslarini muhrlaydi.
- [Oynasiz runtime tekshiruvi](check-host.py) chiqarilgan .app ichida kirish DLL’ining haqiqiy yo‘lini topadi. .NET hosting API orqali shu DLL uchun kontekst ochadi va runtime delegatini oladi. dyld ro‘yxatida hostfxr, hostpolicy va CoreCLR aynan shu katalogdan yuklangani tekshiriladi. Jarayon muhiti faqat `PATH` oladi. Ilovaning `Main` metodi chaqirilmaydi.
- `lipo` apphost faqat ARM64 ekanini va har bir Mach-O faylida ARM64 mavjudligini tekshiradi. `otool -arch arm64 -l` har bir native faylning macOS deployment target’i va dinamik kutubxona yo‘llarini tekshiradi. Paketda e’lon qilingan minimum **macOS 14.0**. Ushbu buildda Mach-O fayllarining eng yuqori minimumi **12.0**, paket yig‘ilgan va chiqarib tekshirilgan host **macOS 15.8.3 ARM64**. macOS 14 da oynani ishga tushirish alohida qabul sinovi. [.NET’ning macOS versiyalari jadvali](https://learn.microsoft.com/en-us/dotnet/core/install/macos#supported-versions)
- `codesign --verify --strict --all-architectures` orqali har bir native fayl, `codesign --verify --deep --strict` orqali ikkala .app tekshiriladi. Laboratoriya ilovasining tashqi imzosi ad-hoc. `pkgutil --check-signature` uchun aynan imzosiz PKG natijasi kutiladi. Developer ID Application, Developer ID Installer va notarizatsiya tarqatish bosqichida tasdiqlanadi.

Paketlash va oynasiz tekshiruv macOS ishonch sozlamalarini o‘zgartirmaydi. Aqua sessiyasida alohida [WindowServer sinovi](../../../scripts/migration/test-student-macos.swift) PKG’ni vaqtinchalik joyga ochadi, imzoni tekshiradi va Launch Services orqali shu nusxaning oynasini kuzatadi. Grafik sinovni repo ildizidan ishga tushirish buyrug‘i quyida.

```sh
swift scripts/migration/test-student-macos.swift \
  packaging/macos/student/out/0.1.0/NetSchool-Student-0.1.0-osx-arm64.pkg
```

## Fizik Mac’dagi Aqua sinovi

2026-12-21 kuni 02:02 da yig‘ilgan `0.1.0` PKG fizik Apple Silicon Mac’da (macOS 15.8.3) sinovdan o‘tdi. Kompyuterda .NET o‘rnatilmagan edi. Launch Services paketdan vaqtinchalik katalogga chiqarilgan ilovani standart sozlamalar bilan ochdi. WindowServer aynan shu jarayonga tegishli **420 × 217** o‘lchamli oynani qayd etdi.

Sinalgan `NetSchool-Student-0.1.0-osx-arm64.pkg` hajmi **44 479 799 bayt**, SHA-256 qiymati `59d83f144937e36bc2b69619462977b9f49fe329ef5e5c1c9e1e09e8eb8a806d`. Keyingi qabul sinovida aynan shu artefaktni tanlash uchun uning xeshini solishtiring.
