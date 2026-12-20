# B04 · Windows x64 o‘qituvchi o‘rnatgichi

`NetSchool-Teacher.msi` joriy foydalanuvchi uchun WPF ilovasini, media jarayonini va publish katalogidagi mahalliy .NET kutubxonalarini o‘rnatadi. `NetSchool-Teacher-Setup.exe` shu MSI faylini ichidan vaqtinchalik katalogga chiqarib, Windows Installer orqali ishga tushiradi va uning chiqish kodini qaytaradi. O‘rnatish manbai to‘liq mahalliy. Darsga kirish uchun keyin hub bilan ulanish kerak.

## Paketni yig‘ish

Repo ildizidan, tayyor **self-contained** win-x64 publish katalogi bilan:

```sh
recipe="$PWD/packaging/windows/teacher"
payload="$PWD/native/dotnet/NetSchool.Teacher/bin/publish"
docker build -t netschool-teacher-pack:b04 "$recipe"
mkdir -p "$recipe/out"
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$recipe:/recipe:ro" -v "$payload:/input:ro" -v "$recipe/out:/out" \
  netschool-teacher-pack:b04 python3 /recipe/build.py /input 0.1.1 /out/current
docker run --rm --network none \
  -v "$recipe:/recipe:ro" -v "$payload:/input:ro" \
  netschool-teacher-pack:b04 python3 /recipe/verify.py /input /recipe/out/current
```

`0.1.1` — laboratoriya paketining versiyasi. Reliz uchun uch qismli yangi MSI versiyasini bering. `out/current/manifest.json` mahsulot va paket GUIDlarini, har bir faylning nisbiy yo‘li va SHA-256 xeshini hamda ikki o‘rnatgichning xeshlarini saqlaydi. Publish katalogini boshidan olish uchun alohida [CI jarayoni](../../../.github/workflows/teacher-installer.yml) .NET SDK va media modulidagi Go versiyasini ishlatadi. SDK, Go modullari va yig‘ish konteynerini dastlab tayyorlashda tarmoq kerak bo‘lishi mumkin.

`wixl` WiX XML tavsifidan x64 MSI yaratadi va CAB arxivini ichiga joylaydi. `msibuild` paket kodini belgilaydi. NSIS foydalanuvchi vakolatida ishlaydigan Setup faylini yig‘adi. Bir xil kirish fayllari, versiya, retsept va yig‘ish muhiti uchun fayllar tartibi, vaqt tamg‘alari va GUIDlar takrorlanadi. Debian bazasi digest bilan, wixl/msitools va NSIS versiyalari Dockerfile ichida belgilangan. Uzoq muddat ayni asboblarni ishlatish uchun tayyor builder tasvirini ham saqlash kerak.

## O‘rnatish va yangilash doirasi

- Fayllar `%LOCALAPPDATA%\Programs\NetSchool Teacher` ichida. Start menyusining joriy foydalanuvchi dasturlari orasida bitta `NetSchool Teacher.lnk` o‘z ilovasiga ishora qiladi.
- Har faylning alohida MSI komponenti va barqaror GUIDi bor. Komponent belgilarining nomlari `HKCU\Software\NetSchool\TeacherInstaller\Components` bilan chegaralangan. Companion profilini ko‘chirish, xizmat o‘rnatish, sertifikat importi yoki ro‘yxatdan o‘tish amali paketga kirmaydi.
- O‘qituvchi dasturini yopib, Setup faylini odatdagidek oching. Jim o‘rnatish: `NetSchool-Teacher-Setup.exe /S` yoki `msiexec /i NetSchool-Teacher.msi /qn /norestart`. IT tarqatishida maqsad foydalanuvchisining sessiyasini ishlating.
- Kattaroq versiya shu mahsulot oilasining joriy foydalanuvchidagi eski nusxasini MSI tranzaksiyasi ichida olib tashlaydi. Quyi versiya va bir xil versiyadagi boshqa payload bloklanadi. Oldingi paketga qaytish uchun joriy nusxani Windows dasturlar ro‘yxatidan o‘chiring va saqlangan oldingi paketni o‘rnating. Barqaror N−1 reliz bilan qaytish mashqi hali kerak.
- Olib tashlash Windows dasturlar ro‘yxati yoki `msiexec /x {ProductCode} /qn /norestart` orqali. MSI o‘z fayllari, yorlig‘i va nomlangan HKCU qiymatlarini o‘chiradi. Faqat bo‘sh, paketga tegishli kataloglar tozalanadi. Yangilash va kataloglarni tozalash semantikasi: [RemoveExistingProducts](https://learn.microsoft.com/en-us/windows/win32/msi/removeexistingproducts-action), [RemoveFile](https://learn.microsoft.com/en-us/windows/win32/msi/removefile-table).

## Tekshiruvlar

1. **Linux konteyneri.** `check-build.sh /input /out` eski sinov paketiga bitta qo‘shimcha fayl va `deps.json` oxiriga bo‘sh qator qo‘shadi. Joriy paketni asl publish katalogidan ikki marta yig‘ib, MSI, Setup va manifestni baytma-bayt solishtiradi. `verify.py` ikkala versiyada ham MSI fayllarini chiqarib, yo‘l va xeshlarni publish bilan to‘liq taqqoslaydi. Setup ichidan chiqarilgan yagona faylning xeshi tarqatiladigan MSI xeshiga teng bo‘lishi shart. MSI jadvallarida x64/per-user doirasi, versiya chegaralari, tranzaksiya tartibi, ichki CAB, yorliq, HKCU komponentlari va o‘chirish doirasi tekshiriladi.
2. **Alohida Windows CI.** `check-windows.ps1` bo‘sh profilda eski MSI ni o‘rnatadi va yangi Setup orqali yangilaydi. Har bosqichda fayl xeshlari, Start yorlig‘i va HKCU dastur qaydi tekshiriladi. Eski versiyani qayta o‘rnatish rad qilinishi, eski fayl va qayd ketishi, uninstall begona fayl va begona HKCU qiymatini saqlashi tekshiriladi. Test o‘qituvchi ilovasini ochmaydi. Eski paket faqat yangilash testi uchun sun’iy oldingi versiya.
3. **Ochiq qabul bandlari.** Windows hosted runner natijasi workflow bajarilganda olinadi. Internetsiz, oldindan .NET o‘rnatilmagan jismoniy Windows x64 kompyuterida oddiy foydalanuvchi bilan tekshiruv, tashkilot siyosati ostidagi ishga tushirish va haqiqiy N−1 relizdan o‘tish alohida dalil talab qiladi. MSI, Setup va manifest laboratoriya uchun imzosiz; SHA-256 fayllarni solishtiradi, noshirni tasdiqlash uchun Authenticode va reliz imzosi hali kerak. Talaba o‘rnatgichi alohida B04 ishi.

2026-12-21 kuni macOS xostidagi Debian arm64 konteynerida tarmoq uzilgan holda yuqoridagi yig‘ish sinovi o‘tdi. Berilgan publish katalogidan 412 fayl, sun’iy oldingi paketdan 413 fayl to‘liq chiqarib solishtirildi. Joriy `0.1.1` uchun ikkala yig‘ish bir xil MSI (87 878 656 bayt) va Setup (87 984 112 bayt) berdi. Windows tekshiruv skripti PowerShell parseridan o‘tdi; shu mahalliy sinovda Windows Installer ishga tushirilmadi.
