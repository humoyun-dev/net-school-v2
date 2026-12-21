# NetSchool.Service · talaba xizmati (D01) va B03 o‘lchagichi

`NetSchool.Service.exe` ikki rejimda ishlaydi. `--student-service` — `NetSchoolStudent` SYSTEM xizmati. Argumentsiz va `--self-check` rejimi B03 o‘lchagichi sifatida o‘zgarmay qoldi. Loyiha `net10.0-windows10.0.19041.0`, `win-x64`, self-contained.

## `NetSchoolStudent` (`--student-service`)

Xizmat Session 0 da `LocalSystem` hisobi bilan ishlaydi va qurilmaning yagona imzolovchisi hisoblanadi. SCM’dan tashqarida yoki boshqa hisobda ishga tushirilsa, kod 1 bilan chiqadi. Xizmat DACL’i ADR 0014 dagi satrga teng bo‘lishi kerak (`ProcessSecurity.ServiceSddl`): oddiy foydalanuvchi xizmatni to‘xtata yoki o‘chira olmaydi. Qulaganda xizmat 1 s, 1 s va 5 s dan keyin qayta ishga tushishi kerak, hisoblagich 86 400 s da nollanadi, nol bo‘lmagan kod bilan chiqish ham qulash hisoblanadi. Ikkalasini ham o‘rnatuvchi (administrator) yozadi, Go helper’da ham shunday edi. Xizmatning o‘zi yoza olmaydi, chunki shu DACL’da SYSTEM’ga `SERVICE_CHANGE_CONFIG` berilmagan. Talaba MSI’si buni Task 18 da yozadi. Xizmat ishga tushganda recovery’ni faqat o‘qiydi va sozlanmagan bo‘lsa, EventLog’ga ogohlantirish yozadi.

| Qism | Fayl | Vazifasi |
| --- | --- | --- |
| Xizmat sikli | `StudentService.cs` | Har 0,5 s da bitta qadam. Eski stek har 60 s da tekshiriladi. Agent ishlaydi, konsol sessiyasi kuzatiladi, UI supervisori ishlaydi. UI ochilgandan yoki uzilgandan keyin 15 s ichida ulanmasa, u o‘ldirilib qayta ochiladi (kutish tez yiqilishdagidek oshadi) va agent holatida `UiDown` ko‘rinadi. 15 s sovuq start va quvurning 10 s lik hello timeoutidan uzunroq |
| Eski stek | `Windows/LegacyStack.cs` | Quyidagilardan biri bo‘lsa, xizmat agentni ishga tushirmaydi: `NetSchoolHelper` SCM qaydi, HKLM `Run\NetSchool Companion` yoki `%ProgramFiles%\NetSchool\companion\NetSchool Companion.exe` dan ishlayotgan jarayon. Jarayon yo‘li `QueryFullProcessImageNameW` bilan tekshiriladi, shuning uchun boshqa joydagi shu nomli exe darvozani yopmaydi. Hech qaysi kalit bilan imzo qo‘yilmaydi, UI ochilmaydi. SCM yoki reyestr so‘rovi xatosi «bor» deb hisoblanadi. Stek qaytsa, agent va UI to‘xtatiladi. O‘tish Task 18 da |
| Sessiya | `Windows/ConsoleSessions.cs` | `WTSGetActiveConsoleSessionId` va `WTSQueryUserToken`. Foydalanuvchi topilgach token sessiya raqami o‘zgarganda yoki SCM `SessionChange` hodisasida qayta so‘raladi. Foydalanuvchi yo‘q paytida token har qadamda so‘raladi |
| UI ni ochish | `Windows/SessionLauncher.cs` | `CreateProcessAsUserW` sessiya foydalanuvchisi tokeni bilan `winsta0\default` da ishlaydi. Jarayon `CREATE_SUSPENDED` bilan yaratiladi. Kill-on-close Job’ga qo‘shilgach, quvurga kutilgan PID beriladi, keyin jarayon davom ettiriladi |
| Muhit | `Windows/EnvironmentFilter.cs` | Go `env.go` ro‘yxatiga `DOTNET_`, `COMPlus_`, `CORECLR_`, `CORE_LIBRARIES` qo‘shilgan, ular harf kattaligidan qat’i nazar olib tashlanadi. Known Folders, `Path`, `PATHEXT` va `ComSpec` majburan qo‘yiladi |
| Jarayon SD | `Windows/ProcessSecurity.cs` | Go `sddl.go` satri faqat UI jarayon obyektini va birinchi ipini himoyalaydi. O‘quvchi ularni `OpenProcess`/`OpenThread` orqali to‘xtata (`taskkill /f`), muzlata, xotirasiga yoza yoki DACL’ni o‘zgartira olmaydi. Quyidagilar himoyalanmaydi (ADR 0014 §3, Go bilan bir xil): UI keyin yaratadigan iplar va bola jarayonlar, bir ish stolidagi oyna xabarlari, global `SetWindowsHookEx`/`SetWinEventHook` hook’lari, HKCU dagi COM almashtirishlari. O‘quvchi o‘z sessiyasidan shu yo‘llar bilan UI ga kod kiritishi hali mumkin |
| Supervisor | `Windows/Supervisor.cs` | 5 s dan kam yashagan jarayon uchun kutish 1, 2, 4 … 30 s bo‘ladi, aks holda 1 s. Sessiya almashsa, `Move` chaqiriladi. Ulanmagan UI uchun `Recycle` ishlatiladi |
| Quvur | `Windows/StudentPipeServer.cs`, `Windows/StudentPipeClient.cs` | Nomi `\\.\pipe\netschool-student-<sessiya>-<128 bit tasodifiy hex>`. U har sessiya quvuri uchun UI dan oldin yaratiladi va UI ga `--pipe <nom>` bilan beriladi. Nom oldindan ma’lum bo‘lmagani uchun o‘quvchi uni egallab, UI ni jim to‘sib qo‘ya olmaydi. DACL `D:P(A;;GA;;;SY)(A;;GRGW;;;<SID>)`, bitta nusxa, `FILE_FLAG_FIRST_PIPE_INSTANCE`. Har ulanishda mijoz PID i UI PID i bilan solishtiriladi. Bayt tashimaydigan turdagi `bytes>0` bufer ajratilishidan oldin rad etiladi. Hub’dagi `help` so‘rovi tugamaguncha yangi `help` tashlanadi. UI tomoni (`StudentPipeClient`, alohida fayl; `NetSchool.Student.exe` uni havola orqali ulaydi) nom shaklini va server PID ini (SCM’dagi `NetSchoolStudent`) tekshiradi |
| Miniatura | `ThumbnailSource.cs`, `NetSchool.Device/ThumbnailUploader.cs` | Heartbeat yo‘riqnomasi (`lesson.thumbnails` yoki darssiz kuzatuvda yuqori daraja `thumbnails`) bo‘lsa va capability `available` bo‘lsa `ThumbnailUploader` `wss://hub/api/v1/device/thumbnails` ga imzolangan handshake bilan ulanadi (`PinnedCa`, proxy yo‘q). Har `intervalMs` (≥ 500 ms) da `ThumbnailSource` quvurdan `captureThumbnail{maxWidth}` so‘raydi (so‘rovga `id`, kutish 5 s) va JPEG ni soketga yozadi. Bo‘sh, 262 144 baytdan katta yoki JPEG (`FF D8 FF`) bo‘lmagan kadr, ulanmagan UI, `thumbnailNone` va muddatida kelmagan javob: kadr yuborilmaydi. Hub 4409 (qurilma darsda ham kuzatuvda ham emas) yoki 4000 (shu qurilmaning boshqa oqimi almashtirdi) bilan yopsa, keyingi heartbeat yo‘riqnomasigacha (`Start`) qayta ulanilmaydi. Boshqa uzilishlarda `Backoff` 1–30 s. Dars almashsa avval `Stop`, keyin `Start`. Kadr diskka, logga va JSON holatga yozilmaydi |
| Holat katalogi | `Windows/DataDir.cs` | `%ProgramData%\NetSchool\service`: faqat SYSTEM va BA, meros olinmaydi, egasi BA. Ishonchsiz katalog chetga qayta nomlanadi va o‘rniga yangisi yaratiladi. Chetga olingan katalogning o‘ziga havolani kuzatmaydigan dastak orqali Private ACL qo‘yiladi, ichidagi fayllarga tegilmaydi. `companion` profili faqat ishonchli bo‘lsa o‘qiladi va o‘zgartirilmaydi |

Quvur kadri `NetSchool.Device/Ipc` da belgilangan. Avval 4 baytli LE uzunlik, keyin 64 KiB gacha qat’iy JSON sarlavha, so‘ng 32 MiB gacha xom bayt keladi. UI faqat `hello`, `rendered`, `help`, `thumbnail` (JPEG baytlari bilan, ≤ 262 144) va `thumbnailNone` yuboradi. `captureThumbnail` faqat xizmatdan keladi. Xom bayt faqat `thumbnail` da (≤ 262 144), qolgan turlarda `bytes>0` bufer ajratilishidan oldin rad etiladi. Agent ishga tushmasa xizmat `enrollment` (`NotEnrolled`: profil yo‘q, `Broken`: katalog ishonchsiz yoki fayllar buzilgan) yuboradi, holat kelgach u bekor qilinadi. Hech bir turda fayl yo‘li maydoni yo‘q. UI exe `Service\..\NetSchool.Student.exe`. Uning publish natijasida `System.StartupHookProvider.IsSupported` qiymati `false`.

Bu vazifada B04 MSI hali `NetSchoolStudent` ni `LocalService` sifatida qayd etadi. Shuning uchun xizmat u yerda kod 1 bilan chiqadi. SYSTEM qaydi va Go helper’dan o‘tish Task 18 da qilinadi.

## Sinov

Buyruqlar repo ildizidan bajariladi. `nsdotnet` va `nswine` rejaning sarlavhasida berilgan (`df53b2a` dan beri `nswine` quyidagi bilan bir xil):

```sh
nswine() { docker run --rm --init --platform linux/amd64 --network none --cap-drop ALL --security-opt=no-new-privileges \
  -e WINEPREFIX=/home/tester/.wine-ns -e WINEARCH=win64 -e WINEDEBUG=-all -e DOTNET_gcConcurrent=0 -e DOTNET_TieredCompilation=0 \
  -v "$PWD:/repo:ro" -w /repo netschool-student-b04-wine timeout 300s sh -c \
  'WINEDLLOVERRIDES="mscoree,mshtml=" xvfb-run -a /usr/lib/wine/wine64 wineboot -i >/dev/null 2>&1
   WINEDLLOVERRIDES="mshtml=;mscoree=b;winedbg.exe=d" xvfb-run -a /usr/lib/wine/wine64 "$@"' sh "$@"; }
nsdotnet run -c Release --no-restore --project native/dotnet/NetSchool.Service/checks/ServiceCheck.csproj -- --portable
nsdotnet publish native/dotnet/NetSchool.Service/checks/ServiceCheck.csproj -c Release --no-restore -p:CheckRid=win-x64 -o native/dotnet/NetSchool.Service/checks/bin/wine
nswine native/dotnet/NetSchool.Service/checks/bin/wine/ServiceCheck.exe --windows
```

Prefiks `mscoree` o‘chirilgan holda yaratiladi (`wineboot -i`), shunda mono o‘rnatish so‘rovi chiqmaydi. Sinov esa o‘rnatilgan `mscoree=b` bilan ishga tushiriladi. Wine yuklovchisi IL-only assembly’larni (`System.Runtime.dll`) faqat shu `mscoree` orqali ochadi. U o‘chirilsa, «Module not found» xatosi chiqadi, bu Rosetta x64 va ARM64 Wine’da bir xil. `winedbg.exe=d` qo‘yilmasa, yiqilgan jarayon Wine debuggerida timeoutgacha osilib qoladi. ARM64 Wine uchun `-p:CheckRid=win-arm64` ishlatiladi, obraz esa debian trixie `wine64=10.0~repack-6` dan `--platform linux/arm64` bilan yig‘iladi.

`--portable` qamrovi: muhit filtri va Go vektorlari, supervisor vektorlari, kadr chegaralari va qat’iy sxema, SDDL satrlari, quvur sessiyasi, eski stek darvozasi. Darvoza sinovi soxta soat bilan 3 daqiqa hubga so‘rov ketmasligini tekshiradi. Stek yo‘qolgach, birinchi heartbeat ≤ 60 s da yuborilishi kerak. `--windows` (Wine) qamrovi: SDDL’lar `ConvertStringSecurityDescriptorToSecurityDescriptorW` dan o‘tishi, begona PID uzilishi, ikkinchi va oldindan egallangan server nusxasi rad etilishi, UI tomonidagi server PID tekshiruvi. Shuningdek, `SessionLauncher` bilan bola jarayon ishga tushiriladi: `setx` orqali qo‘yilgan `DOTNET_STARTUP_HOOKS` va `COMPlus_*` unga o‘tmaydi, `Kill` va Job yopilishi jarayonni to‘xtatadi. `Open`/`Launch` bilan ochilgan UI tasodifiy nomli quvurga ulanadi va PID tekshiruvidan o‘tadi. SCM so‘rovi va eski stek darvozasi toza prefiksda ochiq ekani ham tekshiriladi. Downloads’dagi `NetSchool Companion.exe` darvozani yopmaydi, Program Files’dagisi esa yopadi. Program Files’dagi haqiqiy `NetSchool\companion` allaqachon bor bo‘lsa (eski Companion o‘rnatilgan laboratoriya kompyuteri), ijobiy nazorat `SKIP` beradi va unga tegilmaydi. Aks holda sinov faqat o‘zi yaratgan fayl va kataloglarni olib tashlaydi (`StagedTree`, rekursivsiz). Wine `FILE_FLAG_FIRST_PIPE_INSTANCE` ni qo‘llamaydi, `QueryServiceConfig2W` ning recovery darajasini bajarmaydi (124) va katalog yaratishda berilgan egani hamda DACL’ni saqlamaydi. Bu uch holatda sinov `SKIP` beradi, Windows’da esa ularni tekshiradi. Rosetta x64 Wine ba’zan quvur sinovida `invalid gdt selector` bilan yiqiladi. Qayta yurgizish yoki ARM64 Wine bunga yechim. `--publish-dir <katalog>` Student publish natijasidagi runtimeconfig’ni tekshiradi.

Fizik Windows’da quyidagilar tekshiriladi: SCM orqali SYSTEM bilan start/stop, UI kirgan foydalanuvchi sessiyasida ishlashi, standart o‘quvchi `taskkill /f` qilganda «Access denied» chiqishi, administrator o‘ldirgan UI ≤ 3 s da qaytishi, foydalanuvchi almashganda UI yangi sessiyaga o‘tishi, DACL va `DataDir` qoidalari. Recovery yo‘qligi haqidagi ogohlantirish va o‘rnatuvchi yozgan recovery ham (Task 18) shu yerda tekshiriladi. Miniatura (Task 6): SYSTEM xizmati sessiyadagi UI dan kadr olib, haqiqiy hubga imzolangan WSS bilan yuborishi, UAC so‘rovi va Win+L vaqtida kadr to‘xtashi, 30 ta kompyuter har soniyada yuborganda hub yuki, xizmat qayta ishga tushganda oqim tiklanishi fizik Windows’da tekshiriladi. Wine ACL, WTS izolyatsiyasi va SCM’ni tasdiqlamaydi.

## B03 · bo‘sh holat o‘lchagichi

Argumentsiz rejim har soniyada bitta mahalliy namuna oladi: tartib raqami, tizim ishga tushganidan beri o‘tgan millisekundlar va boshqariladigan uyum hajmi. `GC.GetTotalMemory(false)` majburiy GC chaqirmaydi. Oxirgi to‘rtta namuna bir xil massivga yoziladi.

| Parametr | Qiymat |
| --- | --- |
| ServiceName | `NetSchoolB03Idle` |
| ObjectName | `NT AUTHORITY\LocalService` (SID `S-1-5-19`) |
| ServiceType | `SERVICE_WIN32_OWN_PROCESS` |
| StartType | `SERVICE_DEMAND_START` (qo‘lda) |
| BinaryPathName | `NetSchool.Service.exe` ning qo‘shtirnoqqa olingan mutlaq yo‘li, argumentsiz |

SCM ishga tushirgan xost LocalService SID ini tekshiradi, boshqa hisob bo‘lsa kod 1 bilan chiqadi. `--self-check` beshinchi namuna birinchisini almashtirgach xostni to‘xtatadi. Natija kodlari: 0 muvaffaqiyat, 1 tekshiruv xatosi, 2 noma’lum argument. Muddat 10 s.

```powershell
Get-CimInstance Win32_Service -Filter "Name='NetSchoolB03Idle' AND State='Running'" | Select-Object Name, StartName, ProcessId
```

11-betdagi B03 mezoni: tashqi o‘lchagich PID ni oynasiz va videosiz 15 daqiqa kuzatadi. Maqsad CPU p95 ≤ 1% va RAM ≤ 80 MB. Ochiq savol 3 bo‘yicha o‘lchov yakuniy fizik sessiyada `NetSchoolStudent` (SYSTEM) uchun qayta bajariladi. Loyiha Windows TFM’ga o‘tgani uchun B03 endi Linux’da ishga tushirilmaydi. `--self-check` win-x64 publish natijasida Wine’da yoki Windows’da bajariladi.

```sh
nsdotnet publish native/dotnet/NetSchool.Service/NetSchool.Service.csproj -c Release --no-restore -o native/dotnet/NetSchool.Service/bin/wine
nswine native/dotnet/NetSchool.Service/bin/wine/NetSchool.Service.exe --self-check
```
