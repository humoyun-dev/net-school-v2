# D02 · Windows talaba oynasi

`NetSchool.Student.exe` o‘quvchi sessiyasida `NetSchoolStudent` xizmati tomonidan `--pipe <nom>` bilan ishga tushiriladi. Jarayonda asosiy oyna yo‘q. U hubga ulanmaydi: hub bilan faqat xizmat gaplashadi, UI esa xizmat bergan quvurga ulanib, faqat chizadi (`NetSchool.Device/Ipc` kadrlari). Nom shakli `^netschool-student-<sessiya>-<32 hex>\z` bilan tekshiriladi, ulangach server PID i SCM’dagi `NetSchoolStudent` PID i bilan solishtiriladi (`StudentPipeClient`, xizmat loyihasidagi fayl havola orqali ulangan), so‘ng `hello` yuboriladi. Xizmat 15 s ichida ulanmagan UI ni o‘ldiradi, shuning uchun ulanish darhol boshlanadi. Uzilsa yoki xizmat protokolni buzsa, UI qayta ulanadi (0,25 s dan 3 s gacha).

| Fayl | Vazifasi |
| --- | --- |
| `Program.cs` | `--pipe` tekshiruvi, `StudentApp`, `Ctrl+Alt+Y` (`RegisterHotKey`) |
| `ServiceLink.cs` | Quvur mijozi: `status`, `message`, `notice` ni UI oqimiga uzatadi, `rendered` va `help` yuboradi. `captureThumbnail` ni alohida ipda bajarib, `thumbnail` (JPEG baytlari bilan) yoki `thumbnailNone` qaytaradi |
| `ScreenCapture.cs` | Miniatura (D02 Task 6): asosiy displey GDI `StretchBlt` (`HALFTONE`, `CAPTUREBLT`) bilan to‘g‘ridan-to‘g‘ri `min(1, maxWidth/eni)` o‘lchamli bitmapga olinadi va JPEG (sifat 60, Companion `capture.ts` bilan bir xil) qilinadi. `maxWidth` 1..480 bilan cheklanadi |
| `StatusWindow.cs` | Holat oynasi: 5 ta hub holati, ro‘yxatdan o‘tmagan, dars, overlay darajasi, miniatura, yozuv, yordam |
| `MessageWindow.cs`, `RenderConfirm.cs` | Har xabar alohida eng ustki oynada. Tasdiq: matnli yorliqning birinchi `Paint` i, ikki `DwmFlush`, oyna ko‘rinib turgani va kichraytirilmagani, so‘ng `rendered{ok:true}`. 10 s, TTL, yopilish yoki kichrayish `ok:false` |
| `OverlayWindows.cs` | Dars qulflanganda har displeyga (`Screen.AllScreens`) bitta chegarasiz, `TopMost`, `WS_EX_TOOLWINDOW` oyna. Sarlavha, daraja («Yumshoq bloklash» / «Bloklangan», `status.enforcement` dan) va o‘qituvchi sababi (200 belgigacha, faqat `Label.Text`). Alt+F4, `WM_CLOSE`, tizim menyusi va kichraytirish oynani yopmaydi (`FormClosing` faqat `Release` yoki tizim o‘chirilishida ruxsat beradi). `DisplaySettingsChanged` va har 250 ms da oynalar qayta joylanadi, eng ustki holat yo‘qolsa qaytariladi |
| `NoticeWindow.cs` | Fayl keldi / diskda joy yo‘q bildirishnomasi: fokus olmaydi, 8 s. Fayl nomidan boshqaruv va yo‘nalish belgilari olib tashlanadi |
| `Strings.cs` | `uz`/`ru`/`en`; `Strings.For(CurrentUICulture)` faqat `ru` va `en` ni tanlaydi, qolgani `uz`. Kalitlar `i18n.ts` bilan bir xil + 4 ta qo‘shimcha (yozuv holati, band hotkey) |

**Miniatura.** UI hubga ulanmaydi va kadrni o‘zi yubormaydi. Xizmat heartbeat yo‘riqnomasi (`intervalMs` ≥ 500 ms, `maxWidth`) bo‘yicha quvurdan `captureThumbnail{id, maxWidth}` so‘raydi. UI shu so‘rovni bajaradi va `thumbnail{id}` (JPEG baytlari sarlavhadan keyin, ≤ 262 144) yoki `thumbnailNone{id}` qaytaradi. `thumbnailNone` quyidagi hollarda yuboriladi: kirish ish stoli `Default` emas (`OpenInputDesktop` ochilmaydi yoki nomi boshqa: UAC secure desktop, Win+L, Ctrl+Alt+Del), olish xatosi, kadr bo‘sh yoki 262 144 baytdan katta (sig‘masa quvur uni yozmaydi va ulanishni uzib yuborardi) yoki oldingi olish hali tugamagan (bir vaqtda bitta olish, navbat yo‘q). Hech qachon bo‘sh kadr yuborilmaydi. Olish UI oqimida emas: oynalar chizilishi to‘xtamaydi. Kadr faqat xotirada: diskka, logga va xizmat JSON holatiga yozilmaydi.

**Holat xizmatniki.** Oyna oxirgi `status` kadrini ko‘rsatadi. Yordam tugmasi holatni o‘zi o‘zgartirmaydi: `help{raise|withdraw}` yuboradi va tugma xizmat holati kelguncha o‘chiq turadi. Xizmat `help` kadrini tashlasa (oldingi so‘rov hubda tugamagan), 15 s dan keyin «Yordam so‘rovini yuborib bo‘lmadi» chiqadi va tugma qayta bosiladi. Birinchi holat kelguncha (ro‘yxatdan o‘tgan kompyuter ham) «Ulanmoqda…» ko‘rinadi. Agent ishga tushmasa, xizmat `enrollment` kadrini yuboradi: profil katalogi yo‘q yoki `device.json` yo‘q bo‘lsa «Kompyuter ro‘yxatdan o‘tmagan», katalog ishonchsiz yoki fayllar buzilgan bo‘lsa «sozlamalar buzilgan». Holat kelishi uni bekor qiladi. `Ctrl+Alt+Y` band bo‘lsa, holat oynasi darhol ochiladi, sabab doimiy izohda (yordam xatosi uni o‘chirmaydi) va yopilgach dars boshlanganda qayta ochiladi (10 minutda ko‘pi bilan bir marta). Bitta nusxani mutex emas, xizmat ta’minlaydi: u bitta UI ni tasodifiy quvur nomi bilan ochadi va faqat uning PID ini qabul qiladi (`Local\...` nomini o‘quvchi oldindan egallab UI ni to‘sa olmasligi uchun). Xabar matni 500 belgi bilan cheklanadi (contract), sig‘masa aylantiriladi. Oyna yopilganda yashiriladi.

**Overlay ijarasi.** UI `status.overlayRemainingMs` ni o‘zining monoton soatida sanaydi (`Stopwatch`): quvur uzilsa ham oyna ijaradan uzoq turmaydi, eskirgan lock ekranda qolmaydi (spec §10). Har yangi `status` ijarani yangilaydi, `locked=false` yoki `remaining<=0` oynalarni darhol yopadi. Daraja yoki sabab o‘zgarsa oynalar qayta ochilmaydi, faqat matn almashadi. UI ijarani 120 s bilan cheklaydi; xizmat (`PipeStudentUi`) saqlangan holatni UI ga yozganda ijara qoldig‘ini o‘tgan vaqtga kamaytiradi (qayta ulanish hisobni yangidan boshlamaydi) va agent to‘xtaganda lock holatini bo‘shatadi. `Application.Exit()` overlay ko‘rinib turganda ham chiqadi (`ApplicationExitCall` veto qilinmaydi). `WM_QUERYENDSESSION` xizmatga TRUE qaytariladi, lekin WinForms'ga berilmaydi: boshqa jarayon yuborgan soxta o‘chirish xabari keyingi `WM_CLOSE` ni o‘tkazib yubormaydi. Overlay ~1 s da displey ro‘yxatini qayta o‘qiydi (hodisa yo‘qolsa ham) va yashirilgan oynani qaytaradi. Klaviatura bilan qattiq bloklash (Win+D, Win+Tab, Ctrl+Alt+Del) bu yerda emas: u SYSTEM tomonida (Task 12). Eng ustki holat faqat yo‘qolganda tiklanadi, har tickda ko‘tarilmaydi (keyin ochilgan xabar oynasi overlay ustida qolsin deb; Wine’da tekshirilmagan). Holat oynasi (`Ctrl+Alt+Y`) eng ustki emas, shuning uchun qulf vaqtida overlay ostida qoladi.

Xabar va bildirishnomalar fokusni olmaydi (o‘quvchi yozayotganda tasodifiy Enter xabarni yopib yubormasin). Hubdan kelgan matn faqat `Label.Text` ga beriladi, `UseMnemonic=false`.

## Sinov

```sh
# Portable: i18n kalitlari va matnlari companion-vectors.json bilan
dotnet run -c Release --project native/dotnet/NetSchool.Device/checks/DeviceCheck.csproj -- --portable
# Wine (win-x64, README’dagi nswine o‘rami): fake quvur serveri sinov ichida
dotnet publish native/dotnet/NetSchool.Student.Windows/checks/windows/WindowCheck.csproj -c Release -o native/dotnet/NetSchool.Student.Windows/checks/windows/bin/wine
nswine native/dotnet/NetSchool.Student.Windows/checks/windows/bin/wine/WindowCheck.exe --message
nswine native/dotnet/NetSchool.Student.Windows/checks/windows/bin/wine/WindowCheck.exe --status
nswine native/dotnet/NetSchool.Student.Windows/checks/windows/bin/wine/WindowCheck.exe --references
nswine native/dotnet/NetSchool.Student.Windows/checks/windows/bin/wine/WindowCheck.exe --mutex
nswine native/dotnet/NetSchool.Student.Windows/checks/windows/bin/wine/WindowCheck.exe --overlay
nswine native/dotnet/NetSchool.Student.Windows/checks/windows/bin/wine/WindowCheck.exe --capture
```

`--message` xabar tasdig‘ini (matn piksellari, TTL, yopilgan va kichraytirilgan oyna), 64 namunada p50/p95 ni, bildirishnomani va uzilishdan keyingi qayta ulanishni tekshiradi. `--status` hub holatlarini, `Ctrl+Alt+Y` ni, yordam tugmasi va tashlangan `withdraw` ni tekshiradi. `--mutex` boshqa jarayon `Local\NetSchool.Student` ni egallagan holda `Program.Run` ni alohida jarayonda ishga tushiradi: UI baribir ulanadi va xabarni chizadi. `--overlay` (boshqa jarayon `--post` bilan xabar yuboradi, `--overlay-exit` `Application.Exit()` ni tekshiradi) quvur orqali kelgan holat bilan: oyna displeyni aynan qoplaydi va to‘rt burchak pikseli overlay rangida (`CopyFromScreen`), `WM_CLOSE`/`SC_CLOSE`/Alt+F4/kichraytirish/siljitish oynani yopmaydi, unlock ≤ 1 s da yopadi, quvur uzilgach `remaining=3000` bo‘lsa oyna ~3 s da tushadi, `remaining=0` oyna ochmaydi, yangi status ijarani uzaytiradi, ekranlar ro‘yxati almashtirilgan holda (Xvfb’da bitta displey bor) ikki va uch displey hamda `WM_DISPLAYCHANGE` orqali `SystemEvents.DisplaySettingsChanged`. `--capture` quvur mantiqini (soxta olish: `thumbnail{id}` va baytlar, `null`/istisno/bo‘sh/262 145 bayt `thumbnailNone`, olish UI oqimida emasligi, band UI darhol `thumbnailNone`) va haqiqiy GDI olishni tekshiradi: butun ekranni qoplagan oyna rangi JPEG markazida va burchagida chiqadi, kenglik `min(maxWidth, displey eni)`, `maxWidth=10000` 480 ga tushadi, kirish ish stoli `Default` emas bo‘lsa kadr yo‘q va quvurga `thumbnailNone` ketadi. Wine kirish ish stolini `Default` deb bermaydi (`OpenInputDesktop`), shuning uchun u yerda rang tekshiruvi qoidani almashtirib o‘tkaziladi (`INFO` qatori). `--references` `NetSchool.Student.dll` havolalarida `System.Net.Http` va `System.Net.WebSockets` yo‘qligini tasdiqlaydi. Argumentsiz `WindowCheck` va `--repaint` B02 ko‘ruvchi oynasini tekshiradi. «uzilish» va «jimlik» sabablari asosiy oyna bilan birga ketdi, ular Task 9 da ko‘ruvchi sessiyasi xizmatga o‘tganda qaytadi.

**Fizik Windows (oxirgi qo‘shma sessiya):** o‘qituvchi tugmani bosgandan hubda `succeeded` paydo bo‘lguncha va kamerada matn ko‘ringuncha 30 ta PC da vaqt o‘lchanadi. `Ctrl+Alt+Y` standart o‘quvchida ishlaydi. ru/uz tizim tilida to‘g‘ri matn chiqadi. Xabar tasdig‘i (`DwmFlush`) real DWM da, RDP da va kompozitsiya o‘chiq mashinada tekshiriladi. **Overlay:** ikki monitor va proyektor ulanib-uzilganda qoplam yo‘qolmasligi, fokus (overlay ostidagi oyna yozuvni olmasligi), DWM va ko‘p displeyda eng ustki tartib (xabar va holat oynasi bilan), per-monitor DPI, Win+D va Win+Tab, `Alt+Tab`da ko‘rinmasligi tekshiriladi. Win+D/Win+Tab bilan qattiq bloklash D08 (Task 12) bilan birga. **Miniatura (Task 6):** `OpenInputDesktop` oddiy ish stolida `Default` beradi (aks holda miniatura umuman chiqmaydi: birinchi tekshiriladi). UAC so‘rovi (secure desktop), Win+L va Ctrl+Alt+Del vaqtida o‘qituvchi paneliga bo‘sh (qora) kadr tushmaydi, eski kadr 10 s dan keyin yo‘qoladi. DPI 150% va 125% da miniatura butun displeyni qoplaydi (jarayon DPI e‘lon qilmaydi, GDI mantiqiy o‘lchamni oladi: tiniqligi va chekkalar tekshiriladi), ikki monitorda faqat asosiy displey olinadi, qatlamli (layered) oynalar kadrda ko‘rinadi, DRM himoyali oyna (qora yoki bo‘sh) kadrni buzmaydi. Olish vaqti va CPU (1080p va 1440p, har 1 s da, bo‘sh kompyuterda va yuk ostida) o‘lchanadi, GC bosimi va xotira o‘smasligi 30 daqiqalik darsda tekshiriladi.

---

# B02 · Windows talaba ko‘ruvchisi (Task 9 gacha ishlatilmaydi)

D02 dan beri tugma yo‘q va bu oyna hozircha hech qayerdan ochilmaydi (Task 9 uni xizmat orqali qayta ulaydi). Ko‘ruvchi `WatchWindow` alohida WinForms oynasi sifatida joriy namoyishga ulanadi. Oyna odatiy foydalanuvchi huquqlarida ishlaydi. **Namoyishni yopish**, Esc va oynaning × tugmasi sessiyani tugatadi. Qulf, foydalanuvchi almashishidagi konsol uzilishi, RDP uzilishi yoki logoff haqida Win32 xabari kelganda oyna yopiladi. Bildirishnomaga obuna bo‘lish ishlamasa, tomosha boshlanmaydi. Qayta ochish uchun talabaning yangi tanlovi kerak.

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
