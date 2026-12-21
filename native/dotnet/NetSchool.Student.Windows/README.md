# B02 · Windows talaba ko‘ruvchisi

Talaba **O‘qituvchi namoyishini ochish** tugmasini bosganda alohida WinForms oynasi joriy namoyishga ulanadi. Oyna odatiy foydalanuvchi huquqlarida ishlaydi. **Namoyishni yopish**, Esc va oynaning × tugmasi sessiyani tugatadi. Qulf, foydalanuvchi almashishidagi konsol uzilishi, RDP uzilishi yoki logoff haqida Win32 xabari kelganda oyna yopiladi. Bildirishnomaga obuna bo‘lish ishlamasa, tomosha boshlanmaydi. Qayta ochish uchun talabaning yangi tanlovi kerak.

`StudentWatchSession.RunAsync` fonga beriladi. Uning tugashi yoki xatosi ko‘ruvchini yopadi. Dekoder yuqoridan pastga zich joylangan BGRA massivini topshiradi. Har sessiya faqat oxirgi yaroqli kadrga havolani saqlaydi. Yangi kadr kelganda dekoder UI oqimiga chizish kerakligini bildiradi. Oyna band bo‘lsa, bitta bildirishnoma kutadi. UI bo‘shagach eng yangi kadrni chizadi. Chizish vaqtida massiv xotirada mahkamlanadi va asl nisbatida joylanadi. Kadrlar uchun disk yoki UI xabarlari navbati ishlatilmaydi.

20 soniya birinchi kadrgacha ham, ketma-ket kadrlar orasida ham amal qiladi. Monoton taymer UI oqimidan mustaqil. To‘xtashda oxirgi kadr tashlanadi va sessiya tokeni bekor qilinadi. Oldingi chaqiruv tugaguncha ochish tugmasi faol bo‘lmaydi. Kech kelgan callback avvalgi sessiya holatiga murojaat qiladi. [Namoyish qarori](../../../docs/adr/0020-teacher-screen-share.md)

## Windows x64 paketini yig‘ish

Media yoqilgan hubda `2bdce73` dagi qurilma tomosha marshrutlari yoki mos yangiroq talqin kerak. Kompyuter Companion profilida avval ro‘yxatdan o‘tgan va hub CA sertifikati Windows’da ishonchli bo‘lishi kerak. [Go brokeri](../../helper/cmd/netschool-watch) profilga odatiy foydalanuvchi huquqi bilan murojaat qiladi. U faol dars va namoyish ID sini tekshiradi, faqat shu namoyishni ko‘rish ruxsatini oladi va holatni har 5 soniyada qayta so‘raydi. Tasdiq 12 soniya kelmasa, oyna ikkala Go jarayonini ham yopadi.

Repo ildizida .NET 10 SDK va Go 1.26.12 bilan bajaring.

```sh
dotnet publish native/dotnet/NetSchool.Student.Windows/NetSchool.Student.Windows.csproj -c Release -r win-x64 --self-contained true
```

`bin/Release/net10.0-windows10.0.19041.0/win-x64/publish/` katalogini butunligicha saqlang. Kirish nuqtasi — `NetSchool.Student.exe`. Publish vaqtida `native/helper/cmd/netschool-watch` manbasidan `NetSchool.Watch.exe`, `native/media` manbasidan `NetSchool.Media.exe` yig‘ilib, yig‘ma yoniga yoziladi. `NetSchool.Media.Windows.dll` Windows dekoderini beradi.

## Sinov

Birinchi buyruqni repo ildizidan .NET 10 muhitida bajaring. Ikkinchisi Windows’dagi grafik sessiyada oynani ochadi. Oxirgi buyruq Windows’da ikkita sinov jarayonini ishga tushirib, ishlab chiqarishdagi kanal o‘quvchisi va Media Foundation dekoderiga H.264 uzatadi.

```sh
dotnet run -c Release --project native/dotnet/NetSchool.Student.Windows/checks/FrameCheck.csproj
dotnet run -c Release --project native/dotnet/NetSchool.Student.Windows/checks/windows/WindowCheck.csproj
dotnet run -c Release --project native/dotnet/NetSchool.Student.Windows/checks/windows/WindowCheck.csproj -- --repaint
dotnet run -c Release --project tests/migration/WatchPipeCheck/WatchPipeCheck.csproj
```

`--repaint` har ikki profilda tayyor BGRA kadri topshirilganidan oddiy `WM_PAINT` tugab, oyna markazida kutilgan piksel o‘qilguncha vaqtni o‘lchaydi. Sinov har profil uchun 64 ta namunadan p50 va p95 ni chiqaradi. Kamera orqali ekrandan ekrangacha o‘lchov alohida bajariladi. [Kamera sinovi](../../../docs/poc/migration-display-latency.md)

- **Bajarildi.** Portativ sinov mingta kadr ortidan faqat eng so‘nggisi qolishini, qayta chizish so‘rovlarining birlashishini, BGRA uzunligi va o‘lchamlarini, birinchi va keyingi kadr muddatlarini, to‘xtashdan keyingi callback’larni tekshirdi. Windows x64 paketi haqiqiy sessiya, dekoder va Go manbalari bilan kross-yig‘ildi. Uchta bajariladigan faylning PE x64 sarlavhasi va ikkala Go dasturining modul yo‘li tekshirildi.
- **Oyna va MSI.** Wine 10 x64 va alohida Xvfb displeyida `WindowCheck` joriy yig‘ma bilan 7/7 holatdan o‘tdi. Student 0.1.3 MSI paketidan chiqarilgan `NetSchool.Student.dll` va `NetSchool.Media.Windows.dll` bilan ayni sinov ham 7/7 natija berdi. Sinov 1280×720 va 1920×1080 BGRA kadrlari bilan yuqori qizil va pastki ko‘k qismni hamda qora hoshiyani tekshiradi. Oyna tugma, Esc, sintetik qulf, RDP va konsol uzilishi xabarlari, sessiya xatosi hamda 20 soniyalik jimlikda yopildi.
- **Kanal va dekoder.** `WatchPipeCheck` bitta tomosha sessiyasida avval yashil 720p/15, keyin qizil 1080p/30 kadrlarini uzatadi. Sinov dekodlangan o‘lcham, BGRA qiymatlari, ketma-ketlik va sessiyaning yopilishini tekshiradi. Broker vazifasidagi jarayon har besh soniyada dars tasdig‘ini yuboradi. Wine 10 ARM64 va GStreamer OpenH264 bilan sinov o‘tdi. Ikkinchi profil rangi ataylab buzilganda dastur kod 1 bilan tugadi va ikkala sinov jarayoni yopildi.
- **x64 emulyatsiyasi.** Rosetta ostidagi Wine 10’da ikkala rang ham dekodlandi. Standart .NET sozlamalarida sessiya yopilayotganda Rosetta jarayonni `SIGTRAP` bilan to‘xtatdi (133). Aynan o‘sha EXE sinov muhitida `DOTNET_gcConcurrent=0` va `DOTNET_TieredCompilation=0` bilan kod 0 qaytardi. Bu sozlamalar faqat taqqoslash yurishida berildi.
- **Fizik qabul.** Windows x64 da tizimning o‘zi yuborgan qulf va RDP xabarlarini, Media Foundation dekoderini, haqiqiy dars namoyishini va ekrandan ekrangacha kechikishni tekshirish kerak.

Windows x64 o‘rnatish sinovida talaba oynasi, Watch, Media va alohida LocalService uchun bitta MSI yig‘iladi. [B04 talaba paketi](../../../packaging/windows/student/README.md)
