# NetSchool.Service · talaba xizmati (D01) va B03 o‘lchagichi

`NetSchool.Service.exe` ning asosiy rejimi `--student-service` — `NetSchoolStudent` SYSTEM xizmati. Argumentsiz va `--self-check` rejimi B03 o‘lchagichi sifatida o‘zgarmay qoldi. `enroll`, `setup` va `uninstall` [quyida](#royxatdan-otish-ornatish-va-ochirish-task-17). Loyiha `net10.0-windows10.0.19041.0`, `win-x64`, self-contained.

## `NetSchoolStudent` (`--student-service`)

Xizmat Session 0 da `LocalSystem` hisobi bilan ishlaydi va qurilmaning yagona imzolovchisi hisoblanadi. SCM’dan tashqarida yoki boshqa hisobda ishga tushirilsa, kod 1 bilan chiqadi. Xizmat DACL’i ADR 0014 dagi satrga teng bo‘lishi kerak (`ProcessSecurity.ServiceSddl`): oddiy foydalanuvchi xizmatni to‘xtata yoki o‘chira olmaydi. Qulaganda xizmat 1 s, 1 s va 5 s dan keyin qayta ishga tushishi kerak, hisoblagich 86 400 s da nollanadi, nol bo‘lmagan kod bilan chiqish ham qulash hisoblanadi. Ikkalasini ham o‘rnatuvchi (administrator) yozadi, Go helper’da ham shunday edi. Xizmatning o‘zi yozmaydi. Talaba MSI’si ularni `MsiServiceConfig`, `MsiServiceConfigFailureActions` va `MsiLockPermissionsEx` jadvallari bilan yozadi. Xizmat ishga tushganda recovery’ni faqat o‘qiydi va sozlanmagan bo‘lsa, EventLog’ga ogohlantirish yozadi.

| Qism | Fayl | Vazifasi |
| --- | --- | --- |
| Xizmat sikli | `StudentService.cs` | Har 0,5 s da bitta qadam. Eski stek har 60 s da tekshiriladi. Agent ishlaydi, konsol sessiyasi kuzatiladi, UI supervisori ishlaydi. UI ochilgandan yoki uzilgandan keyin 15 s ichida ulanmasa, u o‘ldirilib qayta ochiladi (kutish tez yiqilishdagidek oshadi) va agent holatida `UiDown` ko‘rinadi. 15 s sovuq start va quvurning 10 s lik hello timeoutidan uzunroq |
| Eski stek | `Windows/LegacyStack.cs` | Quyidagilardan biri bo‘lsa, xizmat agentni ishga tushirmaydi: `NetSchoolHelper` SCM qaydi, HKLM `Run\NetSchool Companion` yoki `%ProgramFiles%\NetSchool\companion\NetSchool Companion.exe` dan ishlayotgan jarayon. Jarayon yo‘li `QueryFullProcessImageNameW` bilan tekshiriladi, shuning uchun boshqa joydagi shu nomli exe darvozani yopmaydi. Hech qaysi kalit bilan imzo qo‘yilmaydi, UI ochilmaydi, bloklash yurmaydi. SCM yoki reyestr so‘rovi xatosida oxirgi javob qoladi; hali javob bo‘lmasa hech narsa ishga tushmaydi. Stek qaytsa, agent va UI to‘xtatiladi. O‘tish [quyida](#go-helperdan-otish-va-ozini-yangilash-task-18) |
| Sessiya | `Windows/ConsoleSessions.cs` | `WTSGetActiveConsoleSessionId` va `WTSQueryUserToken`. Foydalanuvchi topilgach token sessiya raqami o‘zgarganda yoki SCM `SessionChange` hodisasida qayta so‘raladi. Foydalanuvchi yo‘q paytida token har qadamda so‘raladi |
| UI ni ochish | `Windows/SessionLauncher.cs` | `CreateProcessAsUserW` sessiya foydalanuvchisi tokeni bilan `winsta0\default` da ishlaydi. Jarayon `CREATE_SUSPENDED` bilan yaratiladi. Kill-on-close Job’ga qo‘shilgach, quvurga kutilgan PID beriladi, keyin jarayon davom ettiriladi |
| Muhit | `Windows/EnvironmentFilter.cs` | Go `env.go` ro‘yxatiga `DOTNET_`, `COMPlus_`, `COREHOST_`, `CORECLR_`, `CORE_LIBRARIES`, `WEBVIEW2_` qo‘shilgan, ular harf kattaligidan qat’i nazar olib tashlanadi. Known Folders, `Path`, `PATHEXT` va `ComSpec` majburan qo‘yiladi |
| Jarayon SD | `Windows/ProcessSecurity.cs` | Go `sddl.go` satri faqat UI jarayon obyektini va birinchi ipini himoyalaydi. O‘quvchi ularni `OpenProcess`/`OpenThread` orqali to‘xtata (`taskkill /f`), muzlata, xotirasiga yoza yoki DACL’ni o‘zgartira olmaydi. Quyidagilar himoyalanmaydi (ADR 0014 §3, Go bilan bir xil): UI keyin yaratadigan iplar va bola jarayonlar, bir ish stolidagi oyna xabarlari, global `SetWindowsHookEx`/`SetWinEventHook` hook’lari, HKCU dagi COM almashtirishlari. O‘quvchi o‘z sessiyasidan shu yo‘llar bilan UI ga kod kiritishi hali mumkin |
| Supervisor | `Windows/Supervisor.cs` | 5 s dan kam yashagan jarayon uchun kutish 1, 2, 4 … 30 s bo‘ladi, aks holda 1 s. Sessiya almashsa, `Move` chaqiriladi. Ulanmagan UI uchun `Recycle` ishlatiladi |
| Quvur | `Windows/StudentPipeServer.cs`, `Windows/StudentPipeClient.cs` | Nomi `\\.\pipe\netschool-student-<sessiya>-<128 bit tasodifiy hex>`. U har sessiya quvuri uchun UI dan oldin yaratiladi va UI ga `--pipe <nom>` bilan beriladi. Nom oldindan ma’lum bo‘lmagani uchun o‘quvchi uni egallab, UI ni jim to‘sib qo‘ya olmaydi. DACL `D:P(A;;GA;;;SY)(A;;GRGW;;;<SID>)`, bitta nusxa, `FILE_FLAG_FIRST_PIPE_INSTANCE`. Har ulanishda mijoz PID i UI PID i bilan solishtiriladi. Bayt tashimaydigan turdagi `bytes>0` bufer ajratilishidan oldin rad etiladi. Hub’dagi `help` so‘rovi tugamaguncha yangi `help` tashlanadi. UI tomoni (`StudentPipeClient`, alohida fayl; `NetSchool.Student.exe` uni havola orqali ulaydi) nom shaklini va server PID ini (SCM’dagi `NetSchoolStudent`) tekshiradi |
| Miniatura | `ThumbnailSource.cs`, `NetSchool.Device/ThumbnailUploader.cs` | Heartbeat yo‘riqnomasi (`lesson.thumbnails` yoki darssiz kuzatuvda yuqori daraja `thumbnails`) bo‘lsa va capability `available` bo‘lsa `ThumbnailUploader` `wss://hub/api/v1/device/thumbnails` ga imzolangan handshake bilan ulanadi (`PinnedCa`, proxy yo‘q). Har `intervalMs` (≥ 500 ms) da `ThumbnailSource` quvurdan `captureThumbnail{maxWidth}` so‘raydi (so‘rovga `id`, kutish 5 s) va JPEG ni soketga yozadi. Bo‘sh, 262 144 baytdan katta yoki JPEG (`FF D8 FF`) bo‘lmagan kadr, ulanmagan UI, `thumbnailNone` va muddatida kelmagan javob: kadr yuborilmaydi. Hub 4409 (qurilma darsda ham kuzatuvda ham emas) yoki 4000 (shu qurilmaning boshqa oqimi almashtirdi) bilan yopsa, keyingi heartbeat yo‘riqnomasigacha (`Start`) qayta ulanilmaydi. Boshqa uzilishlarda `Backoff` 1–30 s. Dars almashsa avval `Stop`, keyin `Start`. Kadr diskka, logga va JSON holatga yozilmaydi |
| Ekran yozuvi | `RecordingSink.cs`, `Windows/RecordingDirs.cs`, `Windows/StudentPipeServer.cs`, `NetSchool.Device/{Recorder,RecordingSpool,SpoolUploader,RecordingRetention,Mp4SegmentWriter}.cs` | Faqat hubning `recordingLease` + `lessonId` ruxsati bilan (heartbeat `?recording=visible-lesson`, o‘chiq bo‘lsa `recordingLease` kelmaydi). Xizmat UI ga `recording{gen,segmentSeconds,fps,maxWidth,bitrateKbps,leaseMs}` yuboradi, UI belgini chizib `recordingStarted` bilan tasdiqlamaguncha start tugamaydi. UI MP4 bo‘laklarini (`recordingSegment{gen,startedAt,durationMs}` + baytlar, ≤ 32 MiB) quvurga beradi; xizmat ularni faqat shu sessiyaga, o‘zi bergan darsga, sessiya vaqtiga mos va `ftyp` sarlavhali bo‘lsa spool'ga yozadi (dars identifikatori, fayl nomi va yo‘li UI dan kelmaydi). To‘xtash vaqti `min(expiresAt−hozir, leaseMs−o‘tgan) − 500 ms`; heartbeat, poll yoki capability xatosida, UI uzilsa yoki belgi yo‘qolsa darhol. Hub ruxsati ko‘pi bilan 20 s: har heartbeat'da `Recorder` ishlayotgan yozuv uchun `recordingLease{gen,leaseMs}` yuboradi, UI muddatini shu paytdan suradi (yangilanish kelmasa UI o‘zi `lease_expired` bilan to‘xtaydi). Spool: D: doimiy NTFS bo‘lsa `D:\NetSchool\yozuvlar\service\{spool,archive,upload-tmp}`, aks holda (yoki D: zanjiri ishonchsiz, masalan eski Companion `D:\NetSchool\yozuvlar` ni o‘quvchi sifatida yaratgan) `%ProgramData%\NetSchool\service\recordings\...`; sabab jurnalga yoziladi. ACL `DataDir` bilan (SYSTEM va BA). Spool chegarasi 1 GiB (eng eskisidan o‘chiriladi), arxiv 7 kun / 2 GiB. Yuklovchi darsga bog‘liq emas: avval e’lon, so‘ng baytlar spool faylidan oqim bilan; hub 409 (`capability_unavailable`), 401, 408, 429, 5xx va tarmoq xatosida bo‘lak saqlanadi, boshqa 4xx da tashlanadi. Saqlash muddati tozalagichi (`StudentService`, `startMaintenance`) faqat eski stek (Electron, Go helper) yo‘q bo‘lganda va agentdan oldin, undan mustaqil ishga tushadi (profil buzilgan bo‘lsa ham ishlaydi; eski stek qaytsa to‘xtaydi); papkalar tayyorlanmasa (masalan, ProgramData ishonchsiz) xizmat yiqilmaydi, agent yozuvsiz ishlaydi va har 60 s da qayta uriniladi. Eski Companion (Electron) papkalariga (profil `AppData\Roaming\netschool-companion\recordings-*` va D: dagi `<nom>-<12 hex>`) SYSTEM xizmati hech qachon tegmaydi: ularni o‘quvchi boshqaradi (junction, object-manager havolasi), ichidagi fayl nomi tekshiruvi esa faqat oxirgi komponentni qamraydi. Yuborilmagan eski `.webm` bo‘laklar yuklanmaydi (qabul qilingan yo‘qotish); profildagi eskilarini o‘quvchi sessiyasidagi UI o‘z huquqi bilan tozalaydi (`LegacyRecordingCleanup`). D: dagi o‘quvchi papkalari o‘z ACL’ida qoladi va o‘chirilmaydi; o‘tishda faqat `D:\NetSchool` va `yozuvlar` darajalarining o‘zi qayta egallanadi. Xizmatning O‘Z arxivi (7 kun / 2 GiB) va spool (1 GiB) alohida hisoblanadi. Zanjir (`D:` ildizi, har daraja, `Verify`) har yozish, arxivlash va tozalashdan oldin qayta tekshiriladi; ildizning egasi begona bo‘lsa yoki u o‘quvchiga DELETE_CHILD, WRITE_DAC, WRITE_OWNER (yoki GENERIC_ALL) bersa D: tanlanmaydi. Ishonchli darajaning DACL’i ham har safar Private’ga qayta qo‘yiladi. `Verify` Win32 xatosini `IOException` ga o‘raydi (yuklovchi sikli va quvur seansi faqat IO/Unauthorized ni kutadi); tozalash o‘tishida tekshiruv yiqilsa spool ajratiladi (`trust(false)`), `recording` yuborishdan oldin ham `Verify` chaqiriladi (`spool_unavailable`), bo‘lak yozilmasa UI to‘xtatiladi va Recorder `degraded` bo‘ladi. Spool keyinroq tayyor bo‘lsa ham (`SpoolHolder`) yozuv yoqiladi, `upload-tmp` dagi qolib ketgan `.part` ishga tushganda tozalanadi va spool hajmiga kiradi. Baytlar faqat spool fayllarida: DB, outbox, audit, jurnal va JSON holatga yozilmaydi |
| Dars fayllari | `NetSchool.Device/LessonFiles.cs`, `Windows/StudentPipeServer.cs` | `file.deliver`: xizmat faylni `service\files\<commandId>.part` ga yuklaydi, hajm va SHA-256 ni tekshiradi va baytlarni quvurdan `saveFile`/`saveData` bilan UI ga beradi. UI ulanmagan yoki tarmoq uzilgan bo‘lsa natija yozilmaydi va hub buyruqni qayta beradi. Disk to‘la bo‘lsa `failed/error` va bildirishnoma. Quvurda yo‘l maydoni yo‘q: xizmat o‘quvchi papkasiga hech narsa yozmaydi. Fizik Windows’da OneDrive yoki Folder Redirection bilan `Documents` va faylni ushlab turgan antivirus tekshiriladi |
| Topshiriqlar navbati | `NetSchool.Device/SubmissionQueue.cs` | UI o‘qigan baytlar `submit` bo‘laklarida keladi va `service\submissions\<id>\{meta.json,data}` ga yoziladi (jami 1 GiB gacha). Qayta ulanish va qayta ishga tushishda asl `lessonId` bilan qayta e’lon qilinadi, `pending` bo‘lsa butun fayl yuklanadi (bayt diapazoni bilan tiklash yo‘q). `403`/`409` da yozuv tashlanadi va «dars tugagan» bildirishnomasi chiqadi (kvota to‘lgani alohida: umumiy xato). Topshiriq boshqa darsga hech qachon o‘tmaydi. Natija (`result.json`) yuboruvchining SID i (quvur sessiyasidan) bilan diskda saqlanadi, faqat o‘sha foydalanuvchining oynasiga fayl nomi bilan boradi va oyna `rendered{id}` bilan tasdiqlagach o‘chadi (tasdiq yetmasa qayta ko‘rsatiladi) |
| Holat katalogi | `Windows/DataDir.cs` | `%ProgramData%\NetSchool\service`: faqat SYSTEM va BA, meros olinmaydi, egasi BA. Ishonchsiz katalog chetga qayta nomlanadi va o‘rniga yangisi yaratiladi. Chetga olingan katalogning o‘ziga havolani kuzatmaydigan dastak orqali Private ACL qo‘yiladi, ichidagi fayllarga tegilmaydi. `companion` profili faqat ishonchli bo‘lsa o‘qiladi. O‘qilishidan oldin `TightenInPlace`: profil `fsacl` Readable qoidasida (egasi BA/SYSTEM, boshqalar faqat o‘qiydi) bo‘lsa, katalog va fayllar DACL’i baytlar o‘zgarmasdan Private’ga o‘tadi; reparse point yoki ko‘p nomli fayl bo‘lsa hech narsa o‘zgarmaydi |
| Process guard | `Windows/ProcScanner.cs`, `NetSchool.Device/Helper/ProcDecision.cs` | Go `procguard` porti (ADR 0014 §4): bloklashda har 250 ms da o‘quvchi sessiyasidagi baseline’dan keyin ochilgan jarayonlar va `taskmgr` to‘xtatiladi. NetSchool exe’lari `%ProgramFiles%\NetSchool` va MSI katalogida (`NetSchool Student`, faqat `%ProgramFiles%` ichida) faqat xizmatdan boshlangan zanjir bilan yashaydi. Bo‘sh baseline, session 0 yoki noma’lum Windows kataloglarida guard yoqilmaydi (`failed`). Lease tugasa yoki xizmat sikli 15 s jim tursa hech narsa o‘ldirilmaydi. Kritik (`BreakOnTermination`) jarayon to‘xtatilmaydi. Yangi sessiyada baseline explorer’gacha (ko‘pi bilan 60 s) kutadi, ochilgandan keyin explorer yo‘q bo‘lsa qayta ochiladi |
| Ctrl+Alt+Del | `Windows/KeyboardFilter.cs`, `NetSchool.Device/Helper/CadGuard.cs` | Go `cad` porti: Keyboard Filter (`Ctrl+Alt+Del`, `Win+L`) mutlaq yo‘ldagi `powershell.exe` va qat’iy skriptlar bilan, kill-on-close Job ichida, ko‘pi bilan 30 s, xizmat siklidan tashqarida. Bloklashdan oldin `%ProgramData%\NetSchool\helper\cad-journal.json` yoziladi va faqat muvaffaqiyatli qaytarishda o‘chadi; qoldiq har 30 s da (eski stek turganda Go helper qaydi yo‘q bo‘lsa har 60 s da) qaytariladi. Pro/Home’da holat `unavailable` (`edition`). Xizmat to‘xtashida qaytarish uchun SCM’dan qo‘shimcha vaqt so‘raladi |

Quvur kadri `NetSchool.Device/Ipc` da belgilangan. Avval 4 baytli LE uzunlik, keyin 64 KiB gacha qat’iy JSON sarlavha, so‘ng 32 MiB gacha xom bayt keladi. UI faqat `hello`, `rendered`, `help`, `thumbnail` (JPEG baytlari bilan, ≤ 262 144) va `thumbnailNone` yuboradi. `captureThumbnail` faqat xizmatdan keladi. Xom bayt faqat `thumbnail` da (≤ 262 144), qolgan turlarda `bytes>0` bufer ajratilishidan oldin rad etiladi. Agent ishga tushmasa xizmat `enrollment` (`NotEnrolled`: profil yo‘q, `Broken`: katalog ishonchsiz yoki fayllar buzilgan) yuboradi, holat kelgach u bekor qilinadi. Hech bir turda fayl yo‘li maydoni yo‘q. UI exe `Service\..\NetSchool.Student.exe`. Uning publish natijasida `System.StartupHookProvider.IsSupported` qiymati `false`.

Talaba MSI’si `NetSchoolStudent` ni `LocalSystem`, avtomatik start bilan qayd etadi va o‘rnatishda ishga tushiradi.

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

`--portable` qamrovi: muhit filtri va Go vektorlari, supervisor vektorlari, kadr chegaralari va qat’iy sxema, SDDL satrlari, quvur sessiyasi, eski stek darvozasi. Darvoza sinovi soxta soat bilan 3 daqiqa hubga so‘rov ketmasligini tekshiradi. Stek yo‘qolgach, birinchi heartbeat ≤ 60 s da yuborilishi kerak. `--windows` (Wine) qamrovi: SDDL’lar `ConvertStringSecurityDescriptorToSecurityDescriptorW` dan o‘tishi, begona PID uzilishi, ikkinchi va oldindan egallangan server nusxasi rad etilishi, UI tomonidagi server PID tekshiruvi. Shuningdek, `SessionLauncher` bilan bola jarayon ishga tushiriladi: `setx` orqali qo‘yilgan `DOTNET_STARTUP_HOOKS` va `COMPlus_*` unga o‘tmaydi, `Kill` va Job yopilishi jarayonni to‘xtatadi. `Open`/`Launch` bilan ochilgan UI tasodifiy nomli quvurga ulanadi va PID tekshiruvidan o‘tadi. SCM so‘rovi va eski stek darvozasi toza prefiksda ochiq ekani ham tekshiriladi. Downloads’dagi `NetSchool Companion.exe` darvozani yopmaydi, Program Files’dagisi esa yopadi. Program Files’dagi haqiqiy `NetSchool\companion` allaqachon bor bo‘lsa (eski Companion o‘rnatilgan laboratoriya kompyuteri), ijobiy nazorat `SKIP` beradi va unga tegilmaydi. Aks holda sinov faqat o‘zi yaratgan fayl va kataloglarni olib tashlaydi (`StagedTree`, rekursivsiz). Wine `FILE_FLAG_FIRST_PIPE_INSTANCE` ni qo‘llamaydi, `QueryServiceConfig2W` ning recovery darajasini bajarmaydi (124) va katalog yaratishda berilgan egani hamda DACL’ni saqlamaydi. Bu uch holatda sinov `SKIP` beradi, Windows’da esa ularni tekshiradi. Rosetta x64 Wine ba’zan quvur sinovida `invalid gdt selector` bilan yiqiladi. Qayta yurgizish yoki ARM64 Wine bunga yechim. `--publish-dir <katalog>` Student publish natijasidagi runtimeconfig’ni tekshiradi. Process guard va Keyboard Filter: `--portable` da soxta jarayonlar jadvali va Go skriptlari bilan solishtirish, `--windows` da haqiqiy Toolhelp, `TerminateProcess` va Job.

Fizik Windows’da quyidagilar tekshiriladi: SCM orqali SYSTEM bilan start/stop, UI kirgan foydalanuvchi sessiyasida ishlashi, standart o‘quvchi `taskkill /f` qilganda «Access denied» chiqishi, administrator o‘ldirgan UI ≤ 3 s da qaytishi, foydalanuvchi almashganda UI yangi sessiyaga o‘tishi, DACL va `DataDir` qoidalari. Recovery yo‘qligi haqidagi ogohlantirish va o‘rnatuvchi yozgan recovery ham (Task 18) shu yerda tekshiriladi. Miniatura (Task 6): SYSTEM xizmati sessiyadagi UI dan kadr olib, haqiqiy hubga imzolangan WSS bilan yuborishi, UAC so‘rovi va Win+L vaqtida kadr to‘xtashi, 30 ta kompyuter har soniyada yuborganda hub yuki, xizmat qayta ishga tushganda oqim tiklanishi fizik Windows’da tekshiriladi. Ekran yozuvi (Task 7): D: da `service\\{spool,archive,upload-tmp}` ACL (faqat SYSTEM va BA, o‘quvchi ko‘ra va o‘chira olmaydi), eski Companion yaratgan `D:\\NetSchool\\yozuvlar` bor PC da ProgramData'ga o‘tish va jurnaldagi sabab, NTFS bo‘lmagan D:, 60 s yozuv MP4 sifatida panelda ijro etilishi va hajmi (1080p/30 profili, 2 kadr/s), Win+L dan keyin `degraded` va 30 s da tiklanish, logoff spool'ni yo‘qotmasligi, xizmat qayta ishga tushganda spool qayta yuklanishi fizik Windows’da tekshiriladi. Wine ACL, WTS izolyatsiyasi va SCM’ni tasdiqlamaydi. Process guard va Ctrl+Alt+Del (Task 13): bloklashda baseline dasturlar yashashi va yangi begona exe o‘lishi, UI, `NetSchool.Media.exe` va Mesh masofaviy ish stoli omon qolishi, bloklash davomida va ochilgach Windows ish stoli sog‘ligi (explorer qaytishi, ko‘k ekran yo‘qligi), logon grace, Education nashrida Ctrl+Alt+Del va Win+L to‘silishi va ochilgach (shu jumladan xizmat o‘ldirilib qayta ishga tushgach) qaytishi, Pro nashrida `sas_block` = `unsupported/edition` fizik Windows’da tekshiriladi. Wine WEKF, PowerShell, kritik jarayon belgisi va SYSTEM tokenini tasdiqlamaydi.

## Ro‘yxatdan o‘tish, o‘rnatish va o‘chirish (Task 17)

Uchala buyruq ham `NetSchoolHelper` (Go helper) turgan kompyuterda hech narsani o‘zgartirmaydi: mashina kataloglari va jurnallar uniki (o‘tishni xizmat o‘zi bajaradi). `enroll` va `setup` Electron Companion turganda ham rad etadi.

| Buyruq | Kim chaqiradi | Vazifasi |
| --- | --- | --- |
| `enroll --hub <origin> [--ca <pem>] [--force] [--token-stdin]` | administrator | Qurilma va helper kalitlarini yaratadi, `NSCLAIM1` proof bilan claim qiladi. `companion\` (5 maydonli `device.json`, `device.key`, `hub-ca.pem`) va `helper\` (Go formatidagi `device.json`, `helper.key`, `hub-ca.pem`) ni yozadi. Chiqish: 0, 2, 3, 4 |
| `setup --hub <origin> [--ca <mutlaq yo‘l>] [--force] [--no-meshagent] [--quiet] [--token-stdin]` | Setup.exe yoki administrator | ADR 0031 qadamlari: administrator, `certutil -addstore -f Root`, ro‘yxatdan o‘tish (bo‘lsa imzolangan heartbeat, `401` → 4), xizmat, MeshAgent, avto-bog‘lash (12 × 10 s). Chiqish: 0–6 |
| `uninstall` | talaba MSI si (faqat LocalSystem) | Cheklovlarni qaytaradi (quyida). Boshqa hisobda hech narsaga tegmaydi va 1 qaytaradi. Chiqish: 0 yoki 1 |

Token argumentda berilmaydi: faqat `NETSCHOOL_ENROLL_TOKEN` yoki stdin. Muhitdagi token o‘qilgach darhol olib tashlanadi, shuning uchun `certutil`, `sc.exe` va MeshAgent jarayonlariga o‘tmaydi.

`%ProgramData%\NetSchool` ni oddiy foydalanuvchi ham oldindan yarata oladi. `enroll` va `setup` uni o‘qishdan oldin tekshiradi (Go `HardenHelperData` kabi): egasi SYSTEM yoki Administrators emas yoxud DACL meros oladigan bo‘lsa, katalog `NetSchool.untrusted-…` ga chetga olinadi va yangisi yaratiladi. Undagi fayllarga ishonilmaydi. Bir qadamli Setup.exe ham shunday katalogdagi «profil»ni to‘siq deb hisoblamaydi.

`companion` katalogi `companion.new` dan bitta rename bilan paydo bo‘ladi, `device.json` esa ro‘yxatdan o‘tganlik belgisidir. Yozuv yarmida uzilsa, yarim profil qolmaydi va Setup preflight uni `Blocked` demaydi. `setup` ikkinchi marta yurgizilsa, bajarilgan qadamlar o‘tkaziladi va ishlayotgan xizmat qayta ishga tushirilmaydi. Bitta holat o‘zi tuzalmaydi: hub claim’ni qabul qilgan, lekin javob yetib kelmagan yoki fayllar yozilmagan bo‘lsa, qurilmani panelda chiqarib, yangi token bilan qayta ishga tushirish kerak (claim idempotent emas).

MSI xizmatni SYSTEM, avtomatik start, DACL va recovery bilan qayd etadi; `setup` xuddi shularni `sc.exe` bilan yana qo‘yadi. MSI yangilanishidan keyin `setup` ni qayta yurgizish shart emas.

### `uninstall` nima qaytaradi

MSI uni faqat to‘liq o‘chirishda (`REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE`) chaqiradi: xizmat to‘xtagach, o‘chirilishi va fayllardan oldin. Yangilashda cheklovlar qoladi. Qadamlar bir-biridan mustaqil, biri yiqilsa qolganlari baribir bajariladi:

1. Bloklash siyosati (`policy-journal.json`), kerak bo‘lsa chiqib ketgan foydalanuvchining hive’i yuklanadi.
2. Oboi qulfi (`wallpaper-<SID>.json`), kirmagan foydalanuvchilar ham (Go `UnlockForUninstall`). O‘chirilgan profilning jurnali tashlanadi.
3. Ctrl+Alt+Del (`cad-journal.json`).
4. Brauzer siyosati (`browser-journal.json`): faqat o‘zimiz yozgan qiymatlar.
5. AppLocker: jurnal bo‘yicha, jurnalsiz esa faqat bizning ParentID ostidagi yozuvlar.

Ishonchsiz `helper` katalogi (masalan, qo‘lda yaratilgan) o‘chirishni to‘smaydi: undagi jurnallar ishlatilmaydi va Application jurnaliga (bo‘lsa natija fayliga) ogohlantirish yoziladi. U faqat ota katalog ishonchli va reparse point emasligida chetga olinadi. Aks holda unga umuman tegilmaydi: o‘quvchi `NetSchool` ni junction qilib, SYSTEM o‘chirishiga boshqa joydagi `helper` katalogini qayta nomlatishi yoki egallatishi mumkin edi. `ServiceCheck --junction <katalog>` shu holatni tekshiradi (`<katalog>\link` → `<katalog>\target`, `target\helper\keep`; Windows’da `mklink /J`). Aniqlanmaydigan bitta profil (`.bak`, tarmoq profili) qolgan qiymatlarni to‘xtatmaydi: HKLM va boshqa foydalanuvchilarniki qaytariladi, xato esa baribir aytiladi.

Boshqa mahsulot sozlamalariga tegilmaydi. Natija Application jurnaliga (`NetSchoolStudent` manbasi) va, himoyalangan `helper` katalogi bor bo‘lsa, `%ProgramData%\NetSchool\helper\uninstall-result.txt` ga yoziladi. Katalog yo‘q bo‘lsa, bu kompyuterda hech narsa qo‘llanmagan: faqat jurnalsiz qolgan AppLocker yozuvlari tekshiriladi.

**Qaytarib bo‘lmasa:** amal 1 qaytaradi, Windows Installer o‘chirishni bekor qiladi (1603), mahsulot o‘rnatilgan holda qoladi va xizmat qayta ishga tushiriladi. Kompyuter jimgina qulflanib qolmaydi: sabab natija faylida, administrator uni bartaraf etib qayta o‘chiradi. Masalan, `.bak` profilli foydalanuvchi uchun «o‘sha foydalanuvchi bo‘lib kiring» deb yoziladi.

Go helper’dan farqli, `companion` va `helper` kataloglari (kalitlar) o‘chirilmaydi: qayta o‘rnatish token talab qilmaydi. Kompyuter hisobdan chiqarilsa, qurilmani panelda chiqaring. MeshAgent, `Root` omboridagi hub CA va standartga o‘tkazilgan hisoblar ham qaytarilmaydi.

## Go helper’dan o‘tish va o‘zini yangilash (Task 18)

### O‘tish

Go helper panelning P2g «o‘rnatish» amali bilan talaba MSI’sini o‘rnatadi. MSI `NetSchoolStudent` ni ishga tushiradi, qolganini xizmat o‘zi bajaradi (`Windows/Cutover.cs`). `NetSchoolHelper` qayd etilgan ekan, .NET agent, UI, bloklash, web quvuri va imzolangan so‘rov yo‘q.

1. Tekshiruv: `%ProgramData%\NetSchool\helper` dagi `device.json` va `helper.key` o‘qiladi. Bo‘lmasa hech narsaga tegilmaydi.
2. Windows Installer (`Global\_MSIExecute`) bo‘shagach yana 30 s kutiladi: Go o‘rnatish natijasini jurnalga yozib yuboradi.
3. Hub pinlangan CA bilan javob berishi tekshiriladi (imzosiz so‘rov). Javob bo‘lmasa Go helper boshqarishda davom etadi.
4. `NetSchoolHelper`: disabled, to‘xtatish (90 s da to‘xtamasa jarayon tugatiladi), `%ProgramFiles%\NetSchool` jarayonlari tugatiladi, qayd olib tashlanadi.
5. Tozalash: Go jurnali bo‘yicha bloklash siyosati, Electron’ning HKCU qiymatlari (kirmagan foydalanuvchilar ham), HKLM `Run\NetSchool Companion`, eski brauzer manifesti, `D:\NetSchool[\yozuvlar]` egaligi, `companion` profili (`TightenInPlace`), `%ProgramFiles%\NetSchool`.

`helper.key`, ikkala `device.json`, `hub-ca.pem`, `device.key` va jurnallar o‘sha joyda va formatda qoladi. Holat alohida saqlanmaydi, shuning uchun elektr uzilishidan keyin qadamlar boshidan xavfsiz takrorlanadi. Go jurnalidagi yuborilmagan P2g natijasini .NET yuboradi; Go natijani yozishga ulgurmagan bo‘lsa, hub amalni qayta beradi va .NET o‘sha MSI’ni yana yurgizadi (o‘rnatilgan mahsulotda hech narsa o‘zgarmaydi).

Eski fayllar band bo‘lsa, .NET baribir ishlaydi va o‘chirish har 60 s da qayta uriniladi. Faqat Electron turgan (helper kaliti yo‘q) kompyuterga tegilmaydi: u boshqarilmay qolmasin. `netschool-helper uninstall` o‘tish uchun ishlatilmaydi: u `baseline.json` ni o‘chiradi va brauzer kalitlarini qoldiradi.

### O‘zini yangilash

Faqat `-p:UpdatePublicKey` va `-p:UpdateSequence` bilan yig‘ilgan xizmat `features` da `update` ni e’lon qiladi. Paket — `.nsu` (`NSUPDATE1`), zip ichida faqat `NetSchool-Student.msi`.

1. Xizmat paketni `helper\packages` ga yuklaydi, imzo, maqsad, arch (`amd64`), OS, `sequence`, hajm va SHA-256 ni tekshiradi.
2. MSI `service\update\msi\<sequence>.msi` ga chiqariladi; oilasi, mashina doirasi va `NETSCHOOLSEQUENCE` tekshiriladi. Hozirgi versiya paketi (N−1) saqlanmagan bo‘lsa, yangilanmaydi (`no_rollback_package`).
3. Dars paytida o‘rnatilmaydi. `service\update\plan.json` yoziladi va Task Scheduler’da `NetSchoolUpdate` (SYSTEM, hozir va har yonishda) qat’iy drayverni yurgizadi (`NetSchool.Device/Helper/update-driver.ps1`).
4. Drayver: `msiexec /i N`. Yangi xizmat hubga yetgach `service\update\alive` ga o‘z raqamini yozadi. 180 s da yozmasa: `msiexec /i N−1 NETSCHOOLROLLBACK=1` (bitta tranzaksiya, `/x` yo‘q, cheklovlar qoladi).
5. Ishlayotgan xizmat natijani yuboradi: `done`, `failed/install_failed` yoki `failed/rolled_back`.

N−1 nusxasi: MSI `[OriginalDatabase]` ni `HKLM\SOFTWARE\NetSchool\StudentInstaller\Package` ga yozadi, xizmat manbani SCM’ga javob berishdan oldin ochadi va fonda (`sequence` i o‘ziniki bo‘lsa) saqlaydi.

### Nosozliklar

| Belgi | Sabab va amal |
| --- | --- |
| EventLog: «hubga TLS bilan yetib bo‘lmadi», Go helper ishlayapti | Hub yoki `hub-ca.pem`. Tuzatilgach o‘tish 60 s ichida davom etadi |
| EventLog: «helper katalogida device.json yoki helper.key o‘qilmadi» | Helper ro‘yxatdan o‘tmagan yoki katalog ishonchsiz. Go helper qoladi |
| Qayd «o‘chirish uchun belgilangan» bo‘lib qoldi | `services.msc` yoki boshqa dastak ochiq. Kompyuterni qayta yuklang |
| Panelda agent oflayn, holat oynasi «buzilgan» | `companion` Readable qoidasiga mos emas edi: qayta ro‘yxatdan o‘tkazing |
| `browser.*` = `apply_failed` doim | Go’ning siyosat keshi o‘qilmaydi: ataylab ko‘rinadigan xato. `helper\baseline.json` qo‘lda ko‘rib chiqiladi |
| Brauzerda Go yozgan qiymatlar qoldi | Go keshi bo‘sh bo‘lsa, ular begona deb qoladi va qo‘lda o‘chiriladi |
| `D:\NetSchool\yozuvlar\<o‘quvchi>-…` papkalari | Eski Companion yozuvlari, faqat egasi va administratorlar o‘qiydi. Kerak bo‘lmasa administrator o‘chiradi |
| Yangilanish `no_rollback_package` | Avval panel orqali shu yoki yangiroq MSI’ni «o‘rnatish» amali bilan qo‘ying |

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
